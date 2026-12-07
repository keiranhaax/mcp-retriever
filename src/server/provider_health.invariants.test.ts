import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { ErrorType, ProviderError } from '../common/types.js';
import {
	get_provider_health_snapshot,
	get_provider_health_summary,
	mark_provider_error,
	mark_provider_success,
	register_provider,
	reset_provider_health,
	type ProviderRuntimeStatus,
} from './provider_health.js';

const T0 = new Date('2026-11-01T00:00:00.000Z');

beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.stubEnv('RETRIEVER_PROVIDER_COOLDOWN_MS', '0');
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(T0);
	reset_provider_health();
});

afterEach(() => {
	reset_provider_health();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const provider_error = (
	type: ErrorType,
	details: Record<string, unknown> = {},
) => new ProviderError(type, 'fixture failure', 'fixture', details);

interface Event {
	name: string;
	/** Applies the event to a provider of the search category. */
	apply: (provider: string) => void;
	/** Status after the event, given the status before it. */
	next: (before: ProviderRuntimeStatus) => ProviderRuntimeStatus;
}
const success = (): Event => ({
	name: 'success',
	apply: (provider) => mark_provider_success('search', provider),
	next: () => 'ok',
});
const failure = (
	name: string,
	make: () => unknown,
	next: (before: ProviderRuntimeStatus) => ProviderRuntimeStatus,
): Event => ({
	name,
	apply: (provider) =>
		mark_provider_error('search', provider, make()),
	next,
});
const keeps = (before: ProviderRuntimeStatus) => before;
const EVENTS: Event[] = [
	success(),
	failure(
		'entitlement',
		() =>
			provider_error(ErrorType.ENTITLEMENT_REQUIRED, { status: 403 }),
		() => 'entitlement_required',
	),
	failure(
		'endpoint',
		() =>
			provider_error(ErrorType.ENDPOINT_NOT_FOUND, { status: 404 }),
		() => 'endpoint_missing',
	),
	failure(
		'api',
		() => provider_error(ErrorType.API_ERROR, { status: 401 }),
		() => 'provider_error',
	),
	failure(
		'server',
		() => provider_error(ErrorType.PROVIDER_ERROR, { status: 500 }),
		() => 'provider_error',
	),
	failure(
		'rate_limit',
		() => provider_error(ErrorType.RATE_LIMIT, { status: 429 }),
		() => 'provider_error',
	),
	// Local decisions and empty outcomes say nothing about the provider.
	failure(
		'invalid_input',
		() => provider_error(ErrorType.INVALID_INPUT),
		keeps,
	),
	failure(
		'cancelled',
		() => new DOMException('Operation cancelled', 'AbortError'),
		keeps,
	),
	failure('plain_error', () => new Error('handler bug'), keeps),
	...(
		[
			'no_content',
			'no_results',
			'spend_cap',
			'provider_cooldown',
			'storage',
			'concurrency_limit',
		] as const
	).map((cause) =>
		failure(
			'cause_' + cause,
			() =>
				provider_error(ErrorType.PROVIDER_ERROR, {
					cause,
					status: 500,
					retryable: false,
				}),
			keeps,
		),
	),
];

const observe = () => {
	const state = get_provider_health_snapshot().search.fixture;
	return state;
};

describe('provider health state machine', () => {
	// PROVED by exhaustive exploration of the reachable state space
	// of one registered provider under the 16 events above (a success,
	// five provider failures and ten events that must leave health
	// alone). Abstraction: a state is its last_runtime_status, since
	// every event rewrites or clears all other fields, and the clock
	// advances by 1 ms per event, so wall-clock comparisons cannot
	// differ (this assumption is what the KNOWN BUG test below
	// breaks). Breadth-first search replays each path on the real
	// implementation, applies every event, and stops when no new
	// abstract state appears. At every reachable state:
	//  - ok means no error fields and no active error;
	//  - an error status means an active error with kind, time and
	//    message;
	//  - the status after an event is the one the rules above give;
	//  - the summary counts the provider once, in exactly one bucket.
	it('keeps status, error fields and summary consistent in every reachable state', () => {
		const replay = (path: Event[]) => {
			reset_provider_health();
			vi.setSystemTime(T0);
			register_provider('search', 'fixture');
			for (const event of path) {
				vi.setSystemTime(new Date(Date.now() + 1));
				event.apply('fixture');
			}
		};
		const check_state = (status: ProviderRuntimeStatus) => {
			const state = observe();
			expect(state.last_runtime_status).toBe(status);
			const summary = get_provider_health_summary();
			expect(summary.total).toBe(1);
			expect(summary.ok + summary.unknown + summary.degraded).toBe(1);
			expect(summary.ok).toBe(status === 'ok' ? 1 : 0);
			expect(summary.unknown).toBe(status === 'unknown' ? 1 : 0);
			if (status === 'ok') {
				expect(state.active_error).toBe(false);
				for (const field of [
					'last_error',
					'last_error_at',
					'last_error_type',
					'last_error_kind',
					'last_endpoint',
				] as const)
					expect(state[field]).toBeUndefined();
				expect(state.last_success_at).toBeDefined();
			} else if (status === 'unknown') {
				expect(state.active_error).toBe(false);
			} else {
				expect(state.active_error).toBe(true);
				expect(state.last_error).toBeDefined();
				expect(state.last_error_kind).toBeDefined();
				expect(state.last_error_at).toBeDefined();
			}
		};
		const seen = new Map<ProviderRuntimeStatus, Event[]>([
			['unknown', []],
		]);
		const queue: ProviderRuntimeStatus[] = ['unknown'];
		let explored = 0;
		while (queue.length) {
			const status = queue.shift()!;
			const path = seen.get(status)!;
			replay(path);
			check_state(status);
			for (const event of EVENTS) {
				replay(path);
				vi.setSystemTime(new Date(Date.now() + 1));
				event.apply('fixture');
				const after = event.next(status);
				check_state(after);
				explored++;
				if (!seen.has(after)) {
					seen.set(after, [...path, event]);
					queue.push(after);
				}
			}
		}
		expect([...seen.keys()].sort()).toEqual(
			[
				'endpoint_missing',
				'entitlement_required',
				'ok',
				'provider_error',
				'unknown',
			].sort(),
		);
		expect(explored).toBe(5 * EVENTS.length);
	});

	// TESTED: with a clock that never goes back, the reported status of
	// every provider is the status its last counted event left, for
	// any interleaving of up to 30 events over 3 providers. This also
	// shows that the "a success newer than the error" comparison in
	// get_effective_runtime_status never changes an answer: a success
	// deletes the error time, and an error never carries an earlier
	// time than the success before it.
	it('reports each provider as its last counted event left it', () => {
		const names = ['alpha', 'beta', 'gamma'];
		fc.assert(
			fc.property(
				fc.array(
					fc.tuple(
						fc.constantFrom(...names),
						fc.integer({ min: 0, max: EVENTS.length - 1 }),
						fc.integer({ min: 0, max: 3 }),
					),
					{ maxLength: 30 },
				),
				(steps) => {
					reset_provider_health();
					vi.setSystemTime(T0);
					const expected = new Map<string, ProviderRuntimeStatus>();
					for (const name of names) {
						register_provider('search', name);
						expected.set(name, 'unknown');
					}
					for (const [name, index, pause] of steps) {
						vi.setSystemTime(new Date(Date.now() + pause));
						const event = EVENTS[index];
						event.apply(name);
						expected.set(name, event.next(expected.get(name)!));
					}
					const snapshot = get_provider_health_snapshot().search;
					let degraded = 0;
					let ok = 0;
					let unknown = 0;
					for (const name of names) {
						const status = expected.get(name)!;
						expect(snapshot[name].last_runtime_status).toBe(status);
						expect(snapshot[name].active_error).toBe(
							status !== 'ok' && status !== 'unknown',
						);
						if (status === 'ok') ok++;
						else if (status === 'unknown') unknown++;
						else degraded++;
					}
					expect(get_provider_health_summary()).toEqual({
						ok,
						unknown,
						degraded,
						total: names.length,
					});
				},
			),
			{ numRuns: 100 },
		);
	});

	// REFUTED. The reported status compares the ISO wall-clock times of
	// the last success and the last error. After the system clock
	// steps back, a failure is stamped earlier than the success before
	// it, so it is reported as "ok" with no active error, and the
	// summary counts the provider as healthy while its latest call
	// failed. With a monotonic clock the comparison never matters
	// (see the property above), so the branch is dead code there.
	it.fails('KNOWN BUG: a failure after a backwards clock step is reported as ok', () => {
		register_provider('search', 'fixture');
		mark_provider_success('search', 'fixture');
		vi.setSystemTime(new Date(T0.getTime() - 5_000));
		mark_provider_error(
			'search',
			'fixture',
			provider_error(ErrorType.PROVIDER_ERROR, { status: 500 }),
		);
		expect(observe().last_runtime_status).toBe('provider_error');
		expect(observe().active_error).toBe(true);
		expect(get_provider_health_summary().degraded).toBe(1);
	});
});

describe('the runtime-issue log line', () => {
	const warned = () =>
		vi.mocked(console.warn).mock.calls.map((call) => String(call[0]));

	/** An error with its failure code "depth" levels down the cause chain. */
	const with_code = (depth: number, code: unknown) => {
		const error = new ProviderError(
			ErrorType.PROVIDER_ERROR,
			'fixture failure',
			'fixture',
			{
				status: 500,
				retryable: false,
			},
		);
		if (depth === 0) return Object.assign(error, { code });
		let inner: Record<string, unknown> = { code };
		for (let level = 1; level < depth; level++)
			inner = { cause: inner };
		(error as { cause?: unknown }).cause = inner;
		return error;
	};

	// TESTED over 8 depths x 7 codes = 56 errors: a system failure
	// code is put in the log line when it is found within the first 5
	// levels of the cause chain (the error itself and 4 below it) and
	// is a plausible code (2 to 41 upper-case letters, digits and
	// underscores, starting with a letter); deeper, lower-case, too
	// short, too long, containing a blank or not a string, it is left
	// out. The chain walk ends, even on a cycle.
	it('reports a failure code only from the first 5 levels, and only if well formed', () => {
		const codes: [unknown, boolean][] = [
			['ECONNREFUSED', true],
			['UND_ERR_CONNECT_TIMEOUT', true],
			['E2', true],
			['econnrefused', false],
			['E', false],
			['X' + 'Y'.repeat(41), false],
			['ECONN REFUSED', false],
		];
		for (let depth = 0; depth <= 7; depth++)
			for (const [code, valid] of codes) {
				vi.mocked(console.warn).mockClear();
				reset_provider_health();
				mark_provider_error(
					'search',
					'fixture',
					with_code(depth, code),
					{ tool: 't' },
				);
				const lines = warned();
				expect(lines, depth + ' ' + String(code)).toHaveLength(1);
				expect(
					lines[0].includes('code=' + String(code)),
					depth + ' ' + String(code),
				).toBe(valid && depth <= 4);
				if (!(valid && depth <= 4))
					expect(lines[0]).not.toContain('code=');
			}
		const cyclic: Record<string, unknown> = { code: 'lower' };
		cyclic.cause = cyclic;
		vi.mocked(console.warn).mockClear();
		mark_provider_error(
			'search',
			'fixture',
			Object.assign(
				provider_error(ErrorType.PROVIDER_ERROR, { status: 500 }),
				{ cause: cyclic },
			),
			{ tool: 't' },
		);
		expect(warned()).toHaveLength(1);
	});

	// TESTED over random message, URL path, query, fragment and
	// credentials (each carrying a marker word): the log line names
	// the category, provider, tool, kind and status, and never holds the
	// error's message, the URL's path, query, fragment or user
	// information, or a stack.
	it('never puts message text, URL details or a stack in the line', () => {
		const word = fc.stringMatching(/^[a-z0-9]{3,12}$/);
		fc.assert(
			fc.property(
				word,
				word,
				word,
				word,
				word,
				word,
				(message, user, pass, path, query, fragment) => {
					vi.mocked(console.warn).mockClear();
					reset_provider_health();
					const error = new ProviderError(
						ErrorType.PROVIDER_ERROR,
						'MSG_' + message,
						'fixture',
						{
							status: 500,
							retryable: false,
							url:
								'https://UINFO_' +
								user +
								':PASS_' +
								pass +
								'@api.example.com/PATH_' +
								path +
								'?QRY_' +
								query +
								'#FRAG_' +
								fragment,
						},
					);
					mark_provider_error('search', 'fixture', error, {
						tool: 'fixture_tool',
					});
					const lines = warned();
					expect(lines).toHaveLength(1);
					for (const marker of [
						'MSG_',
						'UINFO_',
						'PASS_',
						'PATH_',
						'QRY_',
						'FRAG_',
						'stack',
						'    at ',
					])
						expect(lines[0], marker).not.toContain(marker);
					for (const field of [
						'category=search',
						'provider=fixture',
						'tool=fixture_tool',
						'kind=',
						'http_status=500',
					])
						expect(lines[0]).toContain(field);
				},
			),
			{ numRuns: 100 },
		);
	});
});
