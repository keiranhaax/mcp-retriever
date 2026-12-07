import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { provider_family } from '../common/provider_family.js';
import { ErrorType, ProviderError } from '../common/types.js';
import {
	assert_provider_not_cooling,
	cooldown_settings,
	cooldown_trigger,
	get_provider_cooldown,
	note_provider_failure,
	reset_provider_cooldowns,
	type CooldownCategory,
} from './provider_cooldown.js';

const MAX_WINDOW_MS = 15 * 60_000;
const DEFAULT_WINDOW_MS = 30_000;

beforeEach(() => {
	vi.stubEnv(
		'RETRIEVER_PROVIDER_COOLDOWN_MS',
		String(DEFAULT_WINDOW_MS),
	);
	reset_provider_cooldowns();
});

afterEach(() => {
	reset_provider_cooldowns();
	vi.unstubAllEnvs();
});

const LOCAL_CAUSES = [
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

describe('cooldown_trigger', () => {
	// PROVED over the abstract domain below, by enumerating all of it
	// (6 error types x 12 causes x 11 statuses x 4 reset values =
	// 3168 errors, plus 5 values that are not ProviderErrors).
	// Abstraction: the classifier reads the status only through
	// "is it an integer, is it 429, is it 500-599" and the cause only
	// through "is it one of the ten local causes", so the status values
	// chosen cover each side of every boundary and each non-integer
	// kind. The rule, stated independently of the code: a final failure
	// starts a cooldown exactly when it is a rate limit or an integer
	// 5xx and did not come from a local cause (deadline, cancellation,
	// back-pressure, policy refusal, empty outcome).
	it('starts a cooldown exactly for rate limits and 5xx that are not local', () => {
		const types = Object.values(ErrorType);
		const causes = [undefined, ...LOCAL_CAUSES, 'upstream'];
		const statuses: unknown[] = [
			undefined,
			200,
			399,
			400,
			429,
			499,
			500,
			599,
			600,
			1.5,
			'503',
		];
		const resets: unknown[] = [
			undefined,
			new Date(1_800_000_000_000),
			new Date(Number.NaN),
			'2026-01-01',
		];
		let checked = 0;
		for (const type of types)
			for (const cause of causes)
				for (const status of statuses)
					for (const reset_time of resets) {
						const error = new ProviderError(
							type,
							'fixture',
							'tavily',
							{
								cause,
								status,
								reset_time,
							},
						);
						const trigger = cooldown_trigger(error);
						const local =
							cause !== undefined && LOCAL_CAUSES.includes(cause);
						const integer =
							typeof status === 'number' && Number.isInteger(status);
						const rate_limited =
							type === ErrorType.RATE_LIMIT || status === 429;
						const server_failure =
							integer &&
							(status as number) >= 500 &&
							(status as number) <= 599;
						const expected =
							!local && (rate_limited || server_failure);
						const label = JSON.stringify({ type, cause, status });
						if ((trigger !== undefined) !== expected)
							expect.fail('trigger mismatch for ' + label);
						checked++;
						if (!trigger) continue;
						if ((trigger.status !== undefined) !== integer)
							expect.fail('status mismatch for ' + label);
						if (integer && trigger.status !== status)
							expect.fail('status value for ' + label);
						const usable =
							reset_time instanceof Date &&
							Number.isFinite(reset_time.getTime());
						if ((trigger.reset_time !== undefined) !== usable)
							expect.fail('reset_time mismatch for ' + label);
					}
		expect(checked).toBe(3168);
		for (const other of [
			undefined,
			null,
			'429',
			new Error('429'),
			Object.assign(new Error('x'), { details: { status: 429 } }),
		])
			expect(cooldown_trigger(other)).toBeUndefined();
	});
});

type Failure =
	| { kind: 'rate_limit'; retry_after_ms: number | undefined }
	| {
			kind: 'server';
			status: number;
			retry_after_ms: number | undefined;
	  };
interface Step {
	advance_ms: number;
	category: CooldownCategory;
	provider: string;
	failure: Failure;
}

describe('cooldown windows', () => {
	const category = fc.constantFrom<CooldownCategory>(
		'search',
		'ai_response',
		'processing',
	);
	// brave_answers is left out: its credential depends on configuration.
	const provider = fc.constantFrom(
		'tavily',
		'tavily_extract',
		'exa',
		'exa_answer',
		'firecrawl',
		'firecrawl_agent',
		'brave',
		'brave_news',
		'searxng',
	);
	const retry_after = fc.option(
		fc.integer({ min: -5_000, max: 40 * 60_000 }),
		{ nil: undefined },
	);
	const failure = fc.oneof(
		retry_after.map(
			(retry_after_ms): Failure => ({
				kind: 'rate_limit',
				retry_after_ms,
			}),
		),
		fc.tuple(fc.integer({ min: 500, max: 599 }), retry_after).map(
			([status, retry_after_ms]): Failure => ({
				kind: 'server',
				status,
				retry_after_ms,
			}),
		),
	);
	const step = fc.record({
		advance_ms: fc.integer({ min: 0, max: 20 * 60_000 }),
		category,
		provider,
		failure,
	});

	const error_for = (failure: Failure, now: number) =>
		new ProviderError(
			failure.kind === 'rate_limit'
				? ErrorType.RATE_LIMIT
				: ErrorType.PROVIDER_ERROR,
			'fixture',
			'tavily',
			{
				...(failure.kind === 'server'
					? { status: failure.status }
					: {}),
				...(failure.retry_after_ms === undefined
					? {}
					: { reset_time: new Date(now + failure.retry_after_ms) }),
			},
		);

	// TESTED against a reference model over random sequences of up to
	// 20 failures with advancing clocks, 9 providers in 3 categories.
	// Invariants:
	//  1. a window is at most 15 minutes and at least 1 ms; without a
	//     usable Retry-After it is the configured default;
	//  2. a running window is never shortened by a later failure;
	//  3. a rate limit cools every provider of the credential family in
	//     every category; a 5xx cools only its own category:provider;
	//  4. a cooldown is active strictly before its end instant and gone
	//     at it (the model's "until > now"), and the refusal helper
	//     throws exactly while it is.
	// Queries only move forward in time: reading a cooldown evicts it
	// once it has ended, so a read with a later clock would hide the
	// window from a read with an earlier one.
	it('follows the window rules for any sequence of failures', () => {
		fc.assert(
			fc.property(
				fc.array(step, { maxLength: 20 }),
				(steps: Step[]) => {
					reset_provider_cooldowns();
					const own = new Map<string, number>();
					const family = new Map<string, number>();
					let now = 1_800_000_000_000;
					const query = (
						cat: CooldownCategory,
						name: string,
						at: number,
					) => {
						const mine = own.get(cat + ':' + name) ?? 0;
						const shared = family.get(provider_family(name)) ?? 0;
						const until = Math.max(mine, shared);
						return until > at ? until : undefined;
					};
					for (const entry of steps) {
						now += entry.advance_ms;
						const error = error_for(entry.failure, now);
						note_provider_failure(
							entry.category,
							entry.provider,
							error,
							now,
						);
						const requested =
							entry.failure.retry_after_ms === undefined
								? 0
								: entry.failure.retry_after_ms;
						const window =
							requested > 0
								? Math.min(requested, MAX_WINDOW_MS)
								: DEFAULT_WINDOW_MS;
						expect(window).toBeGreaterThan(0);
						expect(window).toBeLessThanOrEqual(MAX_WINDOW_MS);
						const until = now + window;
						const book =
							entry.failure.kind === 'rate_limit' ? family : own;
						const key =
							entry.failure.kind === 'rate_limit'
								? provider_family(entry.provider)
								: entry.category + ':' + entry.provider;
						book.set(key, Math.max(book.get(key) ?? 0, until));
						for (const cat of [
							'search',
							'ai_response',
							'processing',
						] as const)
							for (const name of [
								'tavily',
								'tavily_extract',
								'exa',
								'exa_answer',
								'firecrawl',
								'firecrawl_agent',
								'brave',
								'brave_news',
								'searxng',
							]) {
								const expected = query(cat, name, now);
								const actual = get_provider_cooldown(cat, name, now);
								expect(actual?.until.getTime()).toBe(expected);
								if (expected === undefined) {
									expect(() =>
										assert_provider_not_cooling(cat, name, now),
									).not.toThrow();
								} else {
									expect(() =>
										assert_provider_not_cooling(cat, name, now),
									).toThrow(/cooling down/);
								}
							}
					}
				},
			),
			{ numRuns: 150 },
		);
	});
});

describe('cooldown settings and window edges', () => {
	// TESTED over the enumerated values of the setting (14): unset,
	// empty and anything that is not a plain whole number (letters,
	// fractions, signs, blanks, exponents, numbers too big to be exact)
	// give the default of 60 s; 0 turns cooldowns off; a whole number
	// is taken as it is, up to the 15-minute ceiling, and clamped to it
	// above.
	it('reads the window from the environment, falling back on anything unreadable', () => {
		const cases: [string | undefined, number][] = [
			[undefined, 60_000],
			['', 60_000],
			['abc', 60_000],
			['1.5', 60_000],
			['-1', 60_000],
			[' 5', 60_000],
			['5 ', 60_000],
			['1e3', 60_000],
			['99999999999999999999', 60_000],
			['0', 0],
			['5', 5],
			['007', 7],
			['900000', MAX_WINDOW_MS],
			['900001', MAX_WINDOW_MS],
		];
		for (const [raw, expected] of cases) {
			vi.stubEnv('RETRIEVER_PROVIDER_COOLDOWN_MS', raw);
			expect(cooldown_settings().default_ms, String(raw)).toBe(
				expected,
			);
		}
	});

	// TESTED at the edge with the clock passed in: a window opened at
	// t lasts exactly the default length. One millisecond before its
	// end the provider is cooling (and a call is refused); at the end
	// it is free again.
	it('ends a window exactly at its end, not a millisecond later', () => {
		const start = 1_000_000;
		const error = new ProviderError(
			ErrorType.PROVIDER_ERROR,
			'down',
			'firecrawl',
			{
				status: 503,
				retryable: false,
			},
		);
		note_provider_failure('processing', 'firecrawl', error, start);
		const last = start + DEFAULT_WINDOW_MS;
		expect(
			get_provider_cooldown('processing', 'firecrawl', last - 1),
		).toMatchObject({
			until: expect.anything(),
		});
		expect(() =>
			assert_provider_not_cooling(
				'processing',
				'firecrawl',
				last - 1,
			),
		).toThrow();
		expect(
			get_provider_cooldown('processing', 'firecrawl', last),
		).toBeUndefined();
		expect(() =>
			assert_provider_not_cooling('processing', 'firecrawl', last),
		).not.toThrow();
	});
});
