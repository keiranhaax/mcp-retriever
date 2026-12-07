import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	get_provider_health_snapshot,
	get_provider_health_summary,
	mark_provider_error,
	mark_provider_success,
	register_provider,
	reset_provider_health,
	type ProviderCategory,
} from './provider_health.js';
import {
	cooldown_trigger,
	get_provider_cooldown,
} from './provider_cooldown.js';
import {
	get_spend_snapshot,
	reset_spend_ledger,
} from './spend_caps.js';
import { ErrorType, ProviderError } from '../common/types.js';

// Property tests for provider health (4eb4245, ce978ef, 2684dc0): a
// provider is marked unhealthy only by what is its own fault, nothing
// that a failure carries can reach the snapshot or the log, and spend
// is counted once, from real calls only.

let ledger_dir: string;
let warnings: string[];
const saved = {
	dir: process.env.RETRIEVER_RESULT_DIR,
	caps: process.env.RETRIEVER_SPEND_CAPS,
};

beforeEach(() => {
	ledger_dir = mkdtempSync(join(tmpdir(), 'retriever-health-prop-'));
	process.env.RETRIEVER_RESULT_DIR = ledger_dir;
	delete process.env.RETRIEVER_SPEND_CAPS;
	reset_provider_health();
	reset_spend_ledger();
	warnings = [];
	vi.spyOn(console, 'warn').mockImplementation((...args) => {
		warnings.push(args.join(' '));
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	if (saved.dir === undefined)
		delete process.env.RETRIEVER_RESULT_DIR;
	else process.env.RETRIEVER_RESULT_DIR = saved.dir;
	if (saved.caps === undefined)
		delete process.env.RETRIEVER_SPEND_CAPS;
	else process.env.RETRIEVER_SPEND_CAPS = saved.caps;
	reset_provider_health();
	reset_spend_ledger();
	rmSync(ledger_dir, { recursive: true, force: true });
});

const categories: ProviderCategory[] = [
	'search',
	'ai_response',
	'processing',
];
const category = fc.constantFrom(...categories);
const provider = fc.constantFrom(
	'tavily',
	'brave',
	'exa',
	'firecrawl',
	'linkup',
	'searxng',
);
const entry = (cat: ProviderCategory, name: string) =>
	get_provider_health_snapshot()[cat][name];

// Causes that say something about this server, not the provider, and
// the two that are an answer rather than a failure.
const not_the_provider = [
	'cancelled',
	'storage',
	'spend_cap',
	'provider_cooldown',
	'concurrency_limit',
	'no_content',
	'no_results',
];
const error_type = fc.constantFrom(...Object.values(ErrorType));
const fault_cause = fc.constantFrom(
	undefined,
	'network',
	'other',
	'',
);
const status = fc.oneof(
	fc.constant(undefined),
	fc.integer({ min: 100, max: 599 }),
	fc.constantFrom(429, 503, 0, 1.5, NaN, '500'),
);
const expected_status = (type: ErrorType) =>
	type === ErrorType.ENTITLEMENT_REQUIRED
		? 'entitlement_required'
		: type === ErrorType.ENDPOINT_NOT_FOUND
			? 'endpoint_missing'
			: 'provider_error';
const make = (
	type: ErrorType,
	details: Record<string, unknown>,
	message = 'failure',
) => new ProviderError(type, message, 'prov', details as never);

describe('mark_provider_error', () => {
	it('changes health only for a fault of the provider, and says which kind', () => {
		fc.assert(
			fc.property(
				category,
				provider,
				error_type,
				fc.oneof(
					fc
						.constantFrom(...not_the_provider)
						.map((why) => ({ why, skipped: true })),
					fault_cause.map((why) => ({ why, skipped: false })),
				),
				status,
				(cat, name, type, { why, skipped }, code) => {
					reset_provider_health();
					mark_provider_error(
						cat,
						name,
						make(type, { cause: why, status: code }),
					);
					const state = entry(cat, name);
					if (skipped || type === ErrorType.INVALID_INPUT) {
						expect(state).toBeUndefined();
						return;
					}
					expect(state.last_runtime_status).toBe(
						expected_status(type),
					);
					expect(state.active_error).toBe(true);
					expect(state.last_error_type).toBe(type);
					expect(typeof state.last_error).toBe('string');
				},
			),
			{ numRuns: 400 },
		);
	});

	it('changes nothing for a failure that is not a ProviderError, and never throws', () => {
		fc.assert(
			fc.property(
				category,
				provider,
				fc.oneof(
					fc.anything(),
					fc.constant(new Error('x')),
					fc.constant(
						Object.assign(new Error('x'), { name: 'AbortError' }),
					),
					fc.constant(
						Object.assign(new TypeError('x'), {
							cause: { cause: undefined },
						}),
					),
				),
				(cat, name, failure) => {
					reset_provider_health();
					expect(() =>
						mark_provider_error(cat, name, failure),
					).not.toThrow();
					expect(entry(cat, name)).toBeUndefined();
				},
			),
			{ numRuns: 200 },
		);
	});

	it('reports the last thing said about a provider, in any order', () => {
		const step = fc.oneof(
			fc.constant({ op: 'register' as const }),
			fc.constant({ op: 'success' as const }),
			error_type.map((type) => ({ op: 'fault' as const, type })),
			fc
				.constantFrom(...not_the_provider)
				.map((why) => ({ op: 'local' as const, why })),
			fc.constant({ op: 'bad_input' as const }),
		);
		fc.assert(
			fc.property(
				category,
				provider,
				fc.array(step, { maxLength: 12 }),
				(cat, name, steps) => {
					reset_provider_health();
					let expected: string | undefined;
					for (const item of steps) {
						if (item.op === 'register') {
							register_provider(cat, name);
							expected ??= 'unknown';
						} else if (item.op === 'success') {
							mark_provider_success(cat, name);
							expected = 'ok';
						} else if (item.op === 'fault') {
							mark_provider_error(
								cat,
								name,
								make(item.type, {
									url: 'https://api.example.com/v1/x?q=1',
								}),
							);
							// A caller's own mistake says nothing about the provider.
							if (item.type !== ErrorType.INVALID_INPUT)
								expected = expected_status(item.type);
						} else if (item.op === 'local') {
							mark_provider_error(
								cat,
								name,
								make(ErrorType.PROVIDER_ERROR, { cause: item.why }),
							);
						} else {
							mark_provider_error(
								cat,
								name,
								make(ErrorType.INVALID_INPUT, {}),
							);
						}
					}
					const state = entry(cat, name);
					if (expected === undefined) {
						expect(state).toBeUndefined();
					} else {
						expect(state.last_runtime_status).toBe(expected);
						expect(state.active_error).toBe(
							expected !== 'ok' && expected !== 'unknown',
						);
						if (expected === 'ok') {
							// A success clears what the last failure left behind.
							for (const key of [
								'last_error',
								'last_error_at',
								'last_error_type',
								'last_error_kind',
								'last_endpoint',
							])
								expect(state).not.toHaveProperty(key);
						}
					}
					const summary = get_provider_health_summary();
					expect(summary).toEqual({
						ok: expected === 'ok' ? 1 : 0,
						unknown: expected === 'unknown' ? 1 : 0,
						degraded:
							expected === undefined ||
							expected === 'ok' ||
							expected === 'unknown'
								? 0
								: 1,
						total: expected === undefined ? 0 : 1,
					});
				},
			),
			{ numRuns: 300 },
		);
	});

	// 2684dc0 added the other local decisions to this list; the request
	// budget is the same kind of decision and the cooldown already treats
	// it as one.
	it.fails('KNOWN BUG: a spent request budget marks the provider unhealthy', () => {
		// Counterexample: mark_provider_error('search', 'tavily',
		//   new ProviderError(PROVIDER_ERROR, 'Provider request budget
		//   exhausted', 'resource_limits', { retryable: false,
		//   cause: 'request_budget' }))
		// leaves tavily with last_runtime_status 'provider_error' and
		// active_error true, although consume_http_request threw before
		// any request left this server. Source: provider_health.ts, the
		// kind list that returns before ensure_state (the check on
		// kind === 'provider_cooldown'); cooldown_trigger already lists
		// request_budget in local_causes.
		fc.assert(
			fc.property(category, provider, (cat, name) => {
				reset_provider_health();
				mark_provider_error(
					cat,
					name,
					make(
						ErrorType.PROVIDER_ERROR,
						{ retryable: false, cause: 'request_budget' },
						'Provider request budget exhausted',
					),
				);
				expect(entry(cat, name)?.active_error ?? false).toBe(false);
			}),
			{ numRuns: 20 },
		);
	});

	it('starts a cooldown exactly when the classifier does, and shows it', () => {
		fc.assert(
			fc.property(
				category,
				provider,
				error_type,
				fc.constantFrom(undefined, ...not_the_provider, 'network'),
				status,
				(cat, name, type, why, code) => {
					reset_provider_health();
					const error = make(type, { cause: why, status: code });
					mark_provider_error(cat, name, error);
					const cooling = get_provider_cooldown(cat, name);
					expect(cooling !== undefined).toBe(
						cooldown_trigger(error) !== undefined,
					);
					const state = entry(cat, name);
					if (state && cooling) {
						expect(state.cooldown_until).toBe(
							cooling.until.toISOString(),
						);
						expect(state.cooldown_status).toBe(cooling.status);
					} else if (state) {
						expect(state).not.toHaveProperty('cooldown_until');
					}
				},
			),
			{ numRuns: 300 },
		);
	});
});

describe('what a failure may disclose', () => {
	const marker = 'SECRETMARK';
	const url_arbitrary = fc
		.tuple(
			fc.constantFrom('http', 'https'),
			fc.constantFrom(
				'',
				marker + 'user:' + marker + 'pw@',
				marker + '@',
			),
			fc.constantFrom(
				'api.example.com',
				'localhost',
				'127.0.0.1',
				'[::1]',
			),
			fc.constantFrom('', ':8443'),
			fc.constantFrom('', '/' + marker + 'path/x', '/v1/' + marker),
			fc.constantFrom('', '?key=' + marker, '?' + marker + '=1'),
			fc.constantFrom('', '#' + marker),
		)
		.map(
			([scheme, user, host, port, path, query, hash]) =>
				scheme + '://' + user + host + port + path + query + hash,
		);

	it('keeps message text, paths, queries and credentials out of the snapshot and the log', () => {
		fc.assert(
			fc.property(
				category,
				provider,
				error_type,
				fc.oneof(
					url_arbitrary,
					fc
						.string({ unit: 'binary', maxLength: 40 })
						.map((text) => marker + text),
				),
				status,
				(cat, name, type, url, code) => {
					reset_provider_health();
					warnings.length = 0;
					mark_provider_error(
						cat,
						name,
						make(
							type,
							{ url, status: code, body: marker + ' body' },
							'bad ' + marker + ' text',
						),
					);
					const text = JSON.stringify(get_provider_health_snapshot());
					expect(text).not.toContain(marker);
					for (const line of warnings)
						expect(line).not.toContain(marker);
					const state = entry(cat, name);
					if (state && state.last_endpoint !== undefined) {
						expect(
							state.last_endpoint === '[redacted endpoint]' ||
								/^https?:\/\/[^\s/?#@]+$/.test(state.last_endpoint),
						).toBe(true);
						for (const line of warnings)
							expect(line).toContain(
								'endpoint=' + state.last_endpoint,
							);
					}
				},
			),
			{ numRuns: 250 },
		);
	});

	it('logs a failure code from the failure or the four causes under it, and only a code', () => {
		const code = fc.oneof(
			fc.stringMatching(/^[A-Z][A-Z0-9_]{1,40}$/),
			fc.string({ unit: 'binary', maxLength: 60 }),
			fc.constantFrom(
				'ECONNREFUSED',
				'UND_ERR_CONNECT_TIMEOUT',
				'E',
				'A'.repeat(41),
				'A'.repeat(42),
				'econnreset',
				'A B',
			),
		);
		fc.assert(
			fc.property(
				code,
				fc.integer({ min: 0, max: 7 }),
				(found, depth) => {
					reset_provider_health();
					warnings.length = 0;
					let cause: unknown = Object.assign(new Error(marker), {
						code: found,
					});
					for (let index = 0; index < depth; index++)
						cause = Object.assign(new Error(marker), { cause });
					const error = Object.assign(
						make(ErrorType.PROVIDER_ERROR, {}),
						{ cause },
					);
					mark_provider_error('search', 'tavily', error);
					const line = warnings.join('\n');
					const is_code = /^[A-Z][A-Z0-9_]{1,40}$/.test(found);
					// The error is level one; its cause chain adds one level per link.
					expect(line.includes('code=' + found)).toBe(
						is_code && depth + 1 < 5,
					);
					expect(line).not.toContain(marker);
				},
			),
			{ numRuns: 300 },
		);
	});
});

describe('usage reported by a call', () => {
	const call = fc.record({
		credits: fc.oneof(
			fc.integer({ min: 0, max: 500 }),
			fc.constantFrom(-1, NaN, Infinity),
		),
		cached: fc.boolean(),
		failed: fc.boolean(),
	});

	it('is spend once, from real calls only, whether the call worked or failed', () => {
		// fa05cd4: a replay from the cache cost nothing; 2684dc0: a failed
		// job's usage was spent all the same.
		fc.assert(
			fc.property(fc.array(call, { maxLength: 10 }), (calls) => {
				process.env.RETRIEVER_SPEND_CAPS =
					'firecrawl:daily:credits=1000000000';
				reset_provider_health();
				reset_spend_ledger();
				rmSync(join(ledger_dir, 'spend-ledger.json'), {
					force: true,
				});
				let expected = 0;
				for (const item of calls) {
					const outcome = {
						usage: { credits: item.credits },
						cached: item.cached,
					};
					if (item.failed)
						mark_provider_error(
							'processing',
							'firecrawl',
							make(ErrorType.INVALID_INPUT, {}),
							outcome,
						);
					else
						mark_provider_success('processing', 'firecrawl', outcome);
					if (
						!item.cached &&
						Number.isFinite(item.credits) &&
						item.credits >= 0
					)
						expected += item.credits;
				}
				const snapshot = get_spend_snapshot();
				expect(snapshot.enabled).toBe(true);
				if (snapshot.enabled)
					expect(snapshot.accounts.firecrawl?.day.credits ?? 0).toBe(
						expected,
					);
			}),
			{ numRuns: 150 },
		);
	});
});
