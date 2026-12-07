import { getEventListeners } from 'node:events';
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
	delay,
	is_retryable_error,
	retry_with_backoff,
} from './retry.js';
import { ErrorType, ProviderError } from './types.js';

const START = new Date('2026-11-01T00:00:00.000Z');
const WAIT_BUDGET_MS = 30_000;

describe('is_retryable_error', () => {
	// PROVED over the abstract domain below, by enumerating all of it:
	// 6 error types x 4 retryable flags x 3 causes x 15 statuses (1080
	// ProviderErrors) and 6 values that are not ProviderErrors.
	// Abstraction: the predicate reads only the type, the flag
	// "retryable", the cause "network" and whether the status is a
	// number and which of 408/425/429/502/503/504 it is; the statuses
	// chosen cover each listed value, the neighbours 400, 500, 501 and
	// 599, a non-number and NaN. The rules, stated independently:
	//  1. only a ProviderError is ever retried;
	//  2. an explicit retryable=false always wins;
	//  3. a rate limit is retried;
	//  4. an API error marked retryable after a network failure is;
	//  5. an API or provider error with a numeric status is retried
	//     only for 408, 425, 429, 502, 503 and 504, and one without a
	//     numeric status only if it is a PROVIDER_ERROR;
	//  6. nothing else (input, entitlement, endpoint errors) is.
	it('retries exactly the transient, non-vetoed provider errors', () => {
		const flags: unknown[] = [undefined, true, false, 'false'];
		const causes = [undefined, 'network', 'other'];
		const statuses: unknown[] = [
			undefined,
			400,
			401,
			403,
			404,
			408,
			425,
			429,
			500,
			501,
			502,
			503,
			504,
			599,
			'503',
		];
		const TRANSIENT = [408, 425, 429, 502, 503, 504];
		let checked = 0;
		for (const type of Object.values(ErrorType))
			for (const retryable of flags)
				for (const cause of causes)
					for (const status of statuses) {
						const error = new ProviderError(type, 'fixture', 'p', {
							retryable,
							cause,
							status,
						});
						let expected: boolean;
						if (retryable === false) expected = false;
						else if (type === ErrorType.RATE_LIMIT) expected = true;
						else if (
							type === ErrorType.API_ERROR &&
							retryable === true &&
							cause === 'network'
						)
							expected = true;
						else if (
							type === ErrorType.API_ERROR ||
							type === ErrorType.PROVIDER_ERROR
						)
							expected =
								typeof status === 'number'
									? TRANSIENT.includes(status)
									: type === ErrorType.PROVIDER_ERROR;
						else expected = false;
						if (is_retryable_error(error) !== expected)
							expect.fail(
								'wrong for ' +
									JSON.stringify({ type, retryable, cause, status }),
							);
						checked++;
					}
		expect(checked).toBe(1080);
		for (const other of [
			undefined,
			null,
			'429',
			new Error('rate limit'),
			new TypeError('fetch failed'),
			Object.assign(new Error('x'), { type: ErrorType.RATE_LIMIT }),
		])
			expect(is_retryable_error(other)).toBe(false);
	});
});

type Step =
	| { ok: true }
	| {
			ok: false;
			retryable: boolean;
			retry_after_ms: number | undefined;
	  };

describe('retry_with_backoff schedule', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(START);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	const step = fc.oneof(
		{ weight: 1, arbitrary: fc.constant<Step>({ ok: true }) },
		{
			weight: 4,
			arbitrary: fc.record({
				ok: fc.constant<false>(false),
				retryable: fc.boolean(),
				retry_after_ms: fc.option(
					fc.integer({ min: -2_000, max: 40_000 }),
					{ nil: undefined },
				),
			}),
		},
	);

	// TESTED against a simulation of the documented schedule, over
	// scripts of 1 to 8 outcomes (the last repeats), 0 to 5 retries,
	// base delays 0 ms to 40 s, jitter fractions 0 to 0.75 and
	// optional total budgets of 1 ms to 2 minutes. Invariants:
	//  1. at most max_retries + 1 attempts;
	//  2. a retry never starts before the provider's Retry-After, and
	//     the waits add up to at most 30 s;
	//  3. with a total budget, no attempt starts at or after it, and a
	//     wait that cannot fit is not started: the last provider error
	//     is thrown at once;
	//  4. the error thrown is the very object the last attempt threw;
	//  5. no timer is left behind, on any path.
	it('retries within the wait and time budgets and leaves no timer', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(step, { minLength: 1, maxLength: 8 }),
				fc.integer({ min: 0, max: 5 }),
				fc.constantFrom(0, 4, 100, 1000, 5000, 40_000),
				fc.constantFrom(0, 0.25, 0.5, 0.75),
				fc.option(fc.integer({ min: 1, max: 120_000 }), {
					nil: undefined,
				}),
				async (
					script,
					max_retries,
					initial_delay,
					jitter,
					timeout_ms,
				) => {
					vi.setSystemTime(START);
					vi.spyOn(Math, 'random').mockReturnValue(jitter);
					const attempts: number[] = [];
					const errors: unknown[] = [];
					const fn = async () => {
						const index = attempts.length;
						attempts.push(Date.now());
						const entry = script[Math.min(index, script.length - 1)];
						if (entry.ok) return 'value';
						const error = new ProviderError(
							entry.retryable
								? ErrorType.RATE_LIMIT
								: ErrorType.ENTITLEMENT_REQUIRED,
							'fixture',
							'p',
							entry.retry_after_ms === undefined
								? {}
								: {
										reset_time: new Date(
											Date.now() + entry.retry_after_ms,
										),
									},
						);
						errors.push(error);
						throw error;
					};
					const settled = retry_with_backoff(fn, {
						max_retries,
						initial_delay,
						...(timeout_ms === undefined ? {} : { timeout_ms }),
					}).then(
						(value) => ({ value }),
						(error: unknown) => ({ error }),
					);
					await vi.runAllTimersAsync();
					const outcome = await settled;

					// The simulation.
					const expected: number[] = [];
					let now = START.getTime();
					let wait_left = WAIT_BUDGET_MS;
					const deadline =
						timeout_ms === undefined ? undefined : now + timeout_ms;
					let retries = 0;
					let thrown_at: number | undefined;
					for (let index = 0; ; index++) {
						expected.push(now);
						const entry = script[Math.min(index, script.length - 1)];
						if (entry.ok) break;
						if (retries >= max_retries || !entry.retryable) {
							thrown_at = index;
							break;
						}
						const retry_after = Math.max(
							0,
							entry.retry_after_ms ?? 0,
						);
						const wait = Math.max(
							retry_after,
							jitter * initial_delay * 2 ** retries,
						);
						if (
							wait > wait_left ||
							(deadline !== undefined && wait >= deadline - now)
						) {
							thrown_at = index;
							break;
						}
						wait_left -= wait;
						now += wait;
						retries++;
					}
					expect(attempts).toEqual(expected);
					if (thrown_at === undefined)
						expect(outcome).toEqual({ value: 'value' });
					else {
						expect('error' in outcome).toBe(true);
						if ('error' in outcome)
							expect(outcome.error).toBe(errors[thrown_at]);
					}

					// Invariants that do not depend on the simulation.
					expect(attempts.length).toBeLessThanOrEqual(
						max_retries + 1,
					);
					for (let index = 1; index < attempts.length; index++) {
						const entry =
							script[Math.min(index - 1, script.length - 1)];
						if (entry.ok) continue;
						expect(
							attempts[index] - attempts[index - 1],
						).toBeGreaterThanOrEqual(
							Math.max(0, entry.retry_after_ms ?? 0),
						);
					}
					expect(
						attempts[attempts.length - 1] - attempts[0],
					).toBeLessThanOrEqual(WAIT_BUDGET_MS);
					if (timeout_ms !== undefined)
						expect(
							attempts[attempts.length - 1] - attempts[0],
						).toBeLessThan(timeout_ms);
					expect(vi.getTimerCount()).toBe(0);
					vi.restoreAllMocks();
				},
			),
			{ numRuns: 200 },
		);
	});
});

describe('retry_with_backoff cleanup', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(START);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	const transient = (retry_after_ms?: number) =>
		new ProviderError(
			ErrorType.RATE_LIMIT,
			'fixture',
			'p',
			retry_after_ms === undefined
				? {}
				: { reset_time: new Date(Date.now() + retry_after_ms) },
		);

	// PROVED over the enumerated exit paths, each with and without a
	// total budget (16 runs): success, retries exhausted, a
	// non-retryable error, caller abort during an attempt that never
	// settles, caller abort during the wait between attempts, the
	// total budget expiring during an attempt that never settles, and a
	// signal aborted before the call. Abstraction: these are every way
	// retry_with_backoff can leave; on each, no abort listener stays on
	// the caller's signal and no timer stays armed.
	it.each([undefined, 60_000])(
		'releases listeners and timers on every exit path (budget %s)',
		async (timeout_ms) => {
			const options = (signal: AbortSignal) => ({
				signal,
				max_retries: 1,
				initial_delay: 0,
				...(timeout_ms === undefined ? {} : { timeout_ms }),
			});
			const paths: Record<
				string,
				(
					signal: AbortSignal,
					controller: AbortController,
				) => Promise<unknown>
			> = {
				success: (signal) =>
					retry_with_backoff(async () => 'ok', options(signal)),
				exhausted: (signal) =>
					retry_with_backoff(async () => {
						throw transient();
					}, options(signal)),
				non_retryable: (signal) =>
					retry_with_backoff(async () => {
						throw new ProviderError(
							ErrorType.INVALID_INPUT,
							'x',
							'p',
						);
					}, options(signal)),
				abort_in_attempt: (signal, controller) => {
					const run = retry_with_backoff(
						() => new Promise<never>(() => {}),
						options(signal),
					);
					setTimeout(() => controller.abort(), 10);
					return run;
				},
				abort_in_backoff: (signal, controller) => {
					const run = retry_with_backoff(async () => {
						throw transient(20_000);
					}, options(signal));
					setTimeout(() => controller.abort(), 1_000);
					return run;
				},
				own_timeout_in_attempt: (signal) =>
					retry_with_backoff(() => new Promise<never>(() => {}), {
						signal,
						max_retries: 1,
						timeout_ms: 50,
					}),
				aborted_before: (signal, controller) => {
					controller.abort();
					return retry_with_backoff(
						async () => 'ok',
						options(signal),
					);
				},
			};
			for (const [name, start] of Object.entries(paths)) {
				const controller = new AbortController();
				const settled = start(controller.signal, controller).then(
					() => 'settled',
					() => 'settled',
				);
				await vi.runAllTimersAsync();
				expect(await settled, name).toBe('settled');
				expect(
					getEventListeners(controller.signal, 'abort').length,
					name + ' listeners',
				).toBe(0);
				expect(vi.getTimerCount(), name + ' timers').toBe(0);
			}
		},
	);
});

describe('delay and unusual error details', () => {
	// TESTED over 6 enumerated waits: a wait that is negative, not a
	// number or not finite is refused with a RangeError before any
	// timer is armed; a wait of zero and a short one are allowed.
	it('refuses a wait that is not a finite, non-negative number', async () => {
		vi.useFakeTimers();
		try {
			for (const ms of [
				-1,
				-0.001,
				-1e9,
				Number.NaN,
				Number.POSITIVE_INFINITY,
				Number.NEGATIVE_INFINITY,
			]) {
				await expect(delay(ms), String(ms)).rejects.toBeInstanceOf(
					RangeError,
				);
				expect(vi.getTimerCount(), String(ms)).toBe(0);
			}
			const zero = delay(0);
			await vi.advanceTimersByTimeAsync(0);
			await expect(zero).resolves.toBeUndefined();
			const short = delay(5);
			await vi.advanceTimersByTimeAsync(5);
			await expect(short).resolves.toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	// TESTED over every error type x 7 forms of the details field
	// (absent, null, text, a number, a boolean, an array, an empty
	// object): details that carry no status are read as having none,
	// without throwing. Such an error is retried exactly when it is a
	// rate limit or a plain provider error.
	it('reads details that are not a record as carrying no status', () => {
		for (const type of Object.values(ErrorType))
			for (const details of [
				undefined,
				null,
				'text',
				5,
				true,
				[],
				{},
			]) {
				const error = Object.assign(
					new ProviderError(type, 'fixture', 'fixture'),
					{ details },
				);
				expect(
					is_retryable_error(error),
					`${type} ${JSON.stringify(details)}`,
				).toBe(
					type === ErrorType.RATE_LIMIT ||
						type === ErrorType.PROVIDER_ERROR,
				);
			}
	});
});

describe('total budget limits', () => {
	// TESTED at the edges of the setting: a total budget is an integer
	// from 1 to 2147483647 ms; 0, a negative, a fraction, NaN, infinity
	// and one more than the ceiling are refused with a RangeError, the
	// others are armed and cleared again.
	it('accepts a total budget from 1 ms to 2147483647 ms and refuses anything else', async () => {
		vi.useFakeTimers();
		try {
			for (const [timeout_ms, accepted] of [
				[1, true],
				[2, true],
				[2_147_483_646, true],
				[2_147_483_647, true],
				[0, false],
				[-1, false],
				[1.5, false],
				[Number.NaN, false],
				[Number.POSITIVE_INFINITY, false],
				[2_147_483_648, false],
			] as const) {
				const run = retry_with_backoff(async () => 'ok', {
					timeout_ms,
				});
				if (accepted)
					await expect(run, String(timeout_ms)).resolves.toBe('ok');
				else
					await expect(
						run,
						String(timeout_ms),
					).rejects.toBeInstanceOf(RangeError);
				expect(vi.getTimerCount(), String(timeout_ms)).toBe(0);
			}
		} finally {
			vi.useRealTimers();
		}
	});

	// TESTED at the edge, with the jitter pinned to zero: a retry
	// that would wait exactly what is left of the 1 s total budget (or
	// more) cannot be covered, so the provider's own error is reported
	// at once; one millisecond less is waited out and the retry runs.
	it('reports the error at once when the wait would use up the whole budget', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(START);
		vi.spyOn(Math, 'random').mockReturnValue(0);
		try {
			for (const [wait_ms, waits] of [
				[999, true],
				[1000, false],
				[1001, false],
			] as const) {
				let calls = 0;
				const error = new ProviderError(
					ErrorType.RATE_LIMIT,
					'limited',
					'fixture',
					{ reset_time: new Date(Date.now() + wait_ms) },
				);
				let settled = false;
				const run = retry_with_backoff(
					async () => {
						calls++;
						if (calls === 1) throw error;
						return 'ok';
					},
					{ timeout_ms: 1000, max_retries: 1 },
				).then(
					(value) => {
						settled = true;
						return value;
					},
					(reason: unknown) => {
						settled = true;
						return reason;
					},
				);
				await vi.advanceTimersByTimeAsync(0);
				expect(settled, String(wait_ms)).toBe(!waits);
				if (waits) {
					await vi.advanceTimersByTimeAsync(wait_ms);
					expect(await run).toBe('ok');
				} else expect(await run).toBe(error);
				expect(vi.getTimerCount(), String(wait_ms)).toBe(0);
			}
		} finally {
			vi.restoreAllMocks();
			vi.useRealTimers();
		}
	});
});
