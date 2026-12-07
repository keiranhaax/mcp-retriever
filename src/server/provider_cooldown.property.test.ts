import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	assert_provider_not_cooling,
	cooldown_settings,
	cooldown_trigger,
	get_provider_cooldown,
	note_provider_failure,
	reset_provider_cooldowns,
	type CooldownCategory,
} from './provider_cooldown.js';
import { ErrorType, ProviderError } from '../common/types.js';

// Property tests for the provider cooldown (ce978ef, 2684dc0): only a
// rate limit or a 5xx opens a window, local causes never do, the
// window is bounded and never shortened, and a rate limit belongs to
// the whole credential while a 5xx belongs to one endpoint.

const MINUTE = 60_000;
const MAX_WINDOW = 15 * MINUTE;
const NOW = 1_800_000_000_000;
const saved = process.env.RETRIEVER_PROVIDER_COOLDOWN_MS;

beforeEach(() => {
	delete process.env.RETRIEVER_PROVIDER_COOLDOWN_MS;
	reset_provider_cooldowns();
});
afterEach(() => {
	if (saved === undefined)
		delete process.env.RETRIEVER_PROVIDER_COOLDOWN_MS;
	else process.env.RETRIEVER_PROVIDER_COOLDOWN_MS = saved;
	reset_provider_cooldowns();
});

const categories: CooldownCategory[] = [
	'search',
	'ai_response',
	'processing',
];
const category = fc.constantFrom(...categories);
const providers = [
	'brave',
	'brave_news',
	'brave_media',
	'brave_llm_context',
	'tavily',
	'tavily_research',
	'exa',
	'exa_answer',
	'firecrawl',
	'firecrawl_agent',
	'context',
	'context_dev',
	'linkup',
	'you',
	'searxng',
	'github',
];
const provider = fc.constantFrom(...providers);
// What a credential covers, written out here and not read from the code.
const family_of = (name: string) =>
	/^(firecrawl|brave|tavily|exa|context)(_|$)/.exec(name)?.[1] ??
	name;

const local_causes = [
	'cancelled',
	'timeout',
	'storage',
	'request_budget',
	'spend_cap',
	'provider_cooldown',
	'network',
	'concurrency_limit',
	'no_content',
	'no_results',
];
const error_type = fc.constantFrom(...Object.values(ErrorType));
const cause = fc.oneof(
	fc.constant(undefined),
	fc.constantFrom(...local_causes),
	fc.constantFrom('transport', 'other', '', 'RATE_LIMIT'),
	fc.constantFrom(429, null, {}, ['storage']),
);
const status = fc.oneof(
	fc.constant(undefined),
	fc.constantFrom(
		0,
		99,
		100,
		428,
		429,
		430,
		499,
		500,
		503,
		599,
		600,
		1e9,
	),
	fc.integer({ min: -1000, max: 1000 }),
	fc.constantFrom(1.5, NaN, Infinity, '429', '503', null),
);
const make = (type: ErrorType, details: unknown) =>
	new ProviderError(type, 'failure', 'prov', details as never);

describe('cooldown_trigger', () => {
	it('names exactly the rate limits and the 5xx that are not local causes', () => {
		fc.assert(
			fc.property(error_type, cause, status, (type, why, code) => {
				const trigger = cooldown_trigger(
					make(type, { cause: why, status: code }),
				);
				const integer =
					typeof code === 'number' && Number.isInteger(code);
				const expected =
					!(typeof why === 'string' && local_causes.includes(why)) &&
					(type === ErrorType.RATE_LIMIT ||
						(integer && code === 429) ||
						(integer && code >= 500 && code <= 599));
				expect(trigger !== undefined).toBe(expected);
				if (trigger && integer) expect(trigger.status).toBe(code);
				if (trigger && !integer)
					expect(trigger).not.toHaveProperty('status');
			}),
			{ numRuns: 600 },
		);
	});

	it('never starts from anything that is not a provider error, or one with odd details', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.anything(),
					fc.constant(new Error('429')),
					fc.constant(Object.assign(new Error('x'), { status: 503 })),
				),
				fc.anything(),
				(value, details) => {
					expect(cooldown_trigger(value)).toBeUndefined();
					const failure = make(ErrorType.PROVIDER_ERROR, details);
					expect(() => cooldown_trigger(failure)).not.toThrow();
				},
			),
			{ numRuns: 300 },
		);
	});

	it('keeps only a valid Retry-After date in the trigger', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.date({ noInvalidDate: false }),
					fc.constantFrom('2026-01-01', 1700000000, null, {}, 'soon'),
				),
				(reset_time) => {
					const trigger = cooldown_trigger(
						make(ErrorType.RATE_LIMIT, { reset_time }),
					);
					const valid =
						reset_time instanceof Date &&
						Number.isFinite(reset_time.getTime());
					if (valid) expect(trigger?.reset_time).toBe(reset_time);
					else expect(trigger).not.toHaveProperty('reset_time');
				},
			),
			{ numRuns: 200 },
		);
	});
});

describe('cooldown_settings', () => {
	it('reads only a plain safe integer, clamped to fifteen minutes', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constant(undefined),
					fc.nat(10_000_000).map(String),
					fc.constantFrom(
						'',
						' 5',
						'5 ',
						'+5',
						'-5',
						'1e3',
						'0x10',
						'1.5',
						'1_000',
						'9007199254740993',
						'99999999999999999999',
						'٣',
						'０',
					),
					fc.string({ unit: 'binary', maxLength: 12 }),
				),
				(raw) => {
					if (raw === undefined)
						delete process.env.RETRIEVER_PROVIDER_COOLDOWN_MS;
					else process.env.RETRIEVER_PROVIDER_COOLDOWN_MS = raw;
					const plain =
						raw !== undefined &&
						/^[0-9]+$/.test(raw) &&
						Number.isSafeInteger(Number(raw));
					const expected = plain
						? Math.min(Number(raw), MAX_WINDOW)
						: MINUTE;
					expect(cooldown_settings()).toEqual({
						default_ms: expected,
						max_ms: MAX_WINDOW,
					});
				},
			),
			{ numRuns: 300 },
		);
	});

	it('opens no window at all when the default is 0', () => {
		process.env.RETRIEVER_PROVIDER_COOLDOWN_MS = '0';
		fc.assert(
			fc.property(category, provider, status, (cat, name, code) => {
				// Even a provider that names its own wait opens nothing.
				note_provider_failure(
					cat,
					name,
					make(ErrorType.RATE_LIMIT, {
						status: code,
						reset_time: new Date(NOW + 30_000),
					}),
					NOW,
				);
				expect(get_provider_cooldown(cat, name, NOW)).toBeUndefined();
			}),
			{ numRuns: 60 },
		);
	});
});

describe('note_provider_failure', () => {
	const offset = fc.oneof(
		fc.integer({ min: -2 * MAX_WINDOW, max: 2 * MAX_WINDOW }),
		fc.constantFrom(
			-1,
			0,
			1,
			MAX_WINDOW - 1,
			MAX_WINDOW,
			MAX_WINDOW + 1,
			2 ** 40,
		),
	);

	it('lasts the Retry-After, capped at 15 minutes, else the default', () => {
		fc.assert(
			fc.property(
				category,
				provider,
				offset,
				fc.constantFrom(undefined, '1', '5000', '60000', '99999999'),
				fc.boolean(),
				(cat, name, ahead, configured, as_rate_limit) => {
					reset_provider_cooldowns();
					if (configured === undefined)
						delete process.env.RETRIEVER_PROVIDER_COOLDOWN_MS;
					else
						process.env.RETRIEVER_PROVIDER_COOLDOWN_MS = configured;
					const default_ms =
						configured === undefined
							? MINUTE
							: Math.min(Number(configured), MAX_WINDOW);
					const error = as_rate_limit
						? make(ErrorType.RATE_LIMIT, {
								reset_time: new Date(NOW + ahead),
							})
						: make(ErrorType.PROVIDER_ERROR, {
								status: 503,
								reset_time: new Date(NOW + ahead),
							});
					note_provider_failure(cat, name, error, NOW);
					const window =
						ahead > 0 ? Math.min(ahead, MAX_WINDOW) : default_ms;
					const until = NOW + window;
					expect(
						get_provider_cooldown(
							cat,
							name,
							until - 1,
						)?.until.getTime(),
					).toBe(until);
					// It ends on the dot.
					expect(
						get_provider_cooldown(cat, name, until),
					).toBeUndefined();
				},
			),
			{ numRuns: 300 },
		);
	});

	it('ignores a Retry-After that is not a date', () => {
		fc.assert(
			fc.property(category, provider, (cat, name) => {
				reset_provider_cooldowns();
				for (const reset_time of [new Date(NaN), 'tomorrow', 5, {}]) {
					note_provider_failure(
						cat,
						name,
						make(ErrorType.RATE_LIMIT, { reset_time }),
						NOW,
					);
					const found = get_provider_cooldown(cat, name, NOW);
					expect(found?.until.getTime()).toBe(NOW + MINUTE);
					reset_provider_cooldowns();
				}
			}),
			{ numRuns: 40 },
		);
	});

	it('never opens one for a local cause, whatever the status says', () => {
		// 2684dc0: our own deadline, queue or policy is not the provider.
		fc.assert(
			fc.property(
				category,
				provider,
				fc.constantFrom(...local_causes),
				fc.constantFrom(429, 500, 503),
				error_type,
				(cat, name, why, code, type) => {
					note_provider_failure(
						cat,
						name,
						make(type, { cause: why, status: code }),
						NOW,
					);
					for (const other of categories)
						for (const peer of providers)
							expect(
								get_provider_cooldown(other, peer, NOW),
							).toBeUndefined();
				},
			),
			{ numRuns: 150 },
		);
	});

	it('cools the whole credential for a rate limit and one endpoint for a 5xx', () => {
		fc.assert(
			fc.property(
				category,
				provider,
				fc.constantFrom(
					'rate_limit_type',
					'rate_limit_status',
					'server_error',
				),
				fc.integer({ min: 500, max: 599 }),
				(cat, name, how, code) => {
					reset_provider_cooldowns();
					const error =
						how === 'rate_limit_type'
							? make(ErrorType.RATE_LIMIT, {})
							: how === 'rate_limit_status'
								? make(ErrorType.API_ERROR, { status: 429 })
								: make(ErrorType.PROVIDER_ERROR, { status: code });
					note_provider_failure(cat, name, error, NOW);
					for (const other of categories) {
						for (const peer of providers) {
							const cooling =
								get_provider_cooldown(other, peer, NOW) !== undefined;
							const expected =
								how === 'server_error'
									? other === cat && peer === name
									: family_of(peer) === family_of(name);
							expect(cooling).toBe(expected);
						}
					}
				},
			),
			{ numRuns: 150 },
		);
	});

	it('shows the later of the endpoint window and the credential window', () => {
		fc.assert(
			fc.property(
				category,
				provider,
				fc.integer({ min: 1, max: MAX_WINDOW }),
				fc.integer({ min: 1, max: MAX_WINDOW }),
				fc.boolean(),
				(cat, name, own_ms, family_ms, family_first) => {
					reset_provider_cooldowns();
					const own = () =>
						note_provider_failure(
							cat,
							name,
							make(ErrorType.PROVIDER_ERROR, {
								status: 502,
								reset_time: new Date(NOW + own_ms),
							}),
							NOW,
						);
					const family = () =>
						note_provider_failure(
							cat,
							name,
							make(ErrorType.RATE_LIMIT, {
								status: 429,
								reset_time: new Date(NOW + family_ms),
							}),
							NOW,
						);
					if (family_first) {
						family();
						own();
					} else {
						own();
						family();
					}
					const found = get_provider_cooldown(cat, name, NOW);
					expect(found?.until.getTime()).toBe(
						NOW + Math.max(own_ms, family_ms),
					);
					// The status shown is the trigger of the window that is shown.
					if (own_ms !== family_ms)
						expect(found?.status).toBe(
							own_ms > family_ms ? 502 : 429,
						);
				},
			),
			{ numRuns: 200 },
		);
	});

	it('never shortens a window that is already running, in any order', () => {
		fc.assert(
			fc.property(
				category,
				provider,
				fc.array(
					fc.record({
						at: fc.integer({ min: 0, max: 20 * MINUTE }),
						ahead: fc.integer({ min: -MINUTE, max: 2 * MAX_WINDOW }),
					}),
					{ minLength: 1, maxLength: 8 },
				),
				(cat, name, failures) => {
					reset_provider_cooldowns();
					let latest = 0;
					for (const { at, ahead } of failures) {
						const now = NOW + at;
						note_provider_failure(
							cat,
							name,
							make(ErrorType.PROVIDER_ERROR, {
								status: 503,
								reset_time: new Date(now + ahead),
							}),
							now,
						);
						latest = Math.max(
							latest,
							now +
								(ahead > 0 ? Math.min(ahead, MAX_WINDOW) : MINUTE),
						);
					}
					expect(
						get_provider_cooldown(
							cat,
							name,
							latest - 1,
						)?.until.getTime(),
					).toBe(latest);
				},
			),
			{ numRuns: 200 },
		);
	});
});

describe('assert_provider_not_cooling', () => {
	it('refuses with a public, typed, non-retryable error that cannot start another cooldown', () => {
		fc.assert(
			fc.property(
				category,
				provider,
				fc.oneof(
					fc.constant(undefined),
					fc.integer({ min: 500, max: 599 }),
					fc.constant(429),
				),
				(cat, name, code) => {
					reset_provider_cooldowns();
					const error =
						code === undefined
							? make(ErrorType.RATE_LIMIT, {})
							: make(ErrorType.PROVIDER_ERROR, { status: code });
					note_provider_failure(cat, name, error, NOW);
					expect(() =>
						assert_provider_not_cooling(cat, name, NOW - 1 + MINUTE),
					).toThrow();
					let refusal: unknown;
					try {
						assert_provider_not_cooling(cat, name, NOW);
					} catch (thrown) {
						refusal = thrown;
					}
					expect(refusal).toBeInstanceOf(ProviderError);
					const refused = refusal as ProviderError;
					expect(refused.details).toMatchObject({
						retryable: false,
						cause: 'provider_cooldown',
						public: true,
					});
					expect(refused.details.retry_time).toBeInstanceOf(Date);
					// 2684dc0: a refusal never feeds the cooldown that caused it.
					expect(cooldown_trigger(refused)).toBeUndefined();
					expect(refused.message).toBe(
						'Provider ' +
							name +
							' is cooling down after ' +
							(code === undefined ? 'a rate limit' : 'HTTP ' + code) +
							'; retry at ' +
							refused.details.retry_time.toISOString(),
					);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('passes a provider nothing has failed', () => {
		fc.assert(
			fc.property(
				category,
				provider,
				fc.integer({ min: 0, max: 2 ** 41 }),
				(cat, name, now) => {
					expect(() =>
						assert_provider_not_cooling(cat, name, now),
					).not.toThrow();
				},
			),
		);
	});
});
