import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	delay,
	is_retryable_error,
	retry_with_backoff,
} from './retry.js';
import { ErrorType, ProviderError } from './types.js';

// Property tests for the retry rules fixed in 3ca94a9, c56613e,
// c05d136, 8e625ab (retry only transient failures, full jitter),
// 3bf71aa and 65977a9 (an upstream delay is never shortened, a bad
// option is refused up front) and 4eb4245 and 70d3f50 (the total
// budget).

afterEach(() => {
	vi.useRealTimers();
});

const error_types = Object.values(ErrorType);
const unknown_value = fc.oneof(
	fc.constant(undefined),
	fc.constant(null),
	fc.integer(),
	fc.double(),
	fc.string({ maxLength: 6 }),
	fc.boolean(),
);
const status_value = fc.oneof(
	fc.integer({ min: 100, max: 599 }),
	unknown_value,
);
const details_arbitrary = fc.oneof(
	fc.constant(undefined),
	fc.record(
		{
			status: status_value,
			retryable: fc.oneof(fc.boolean(), unknown_value),
			cause: fc.oneof(
				fc.constantFrom('network', 'timeout', 'cancelled', 'x'),
				unknown_value,
			),
		},
		{ requiredKeys: [] },
	),
);

const model = (
	type: ErrorType,
	details: Record<string, unknown> | undefined,
) => {
	if (details?.retryable === false) return false;
	if (
		type === ErrorType.API_ERROR &&
		details?.retryable === true &&
		details?.cause === 'network'
	)
		return true;
	if (type === ErrorType.RATE_LIMIT) return true;
	if (
		type === ErrorType.API_ERROR ||
		type === ErrorType.PROVIDER_ERROR
	) {
		const status = details?.status;
		if (typeof status !== 'number')
			return type === ErrorType.PROVIDER_ERROR;
		return [408, 425, 429, 502, 503, 504].includes(status);
	}
	return false;
};

describe('is_retryable_error', () => {
	it('retries only transient provider failures', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(...error_types),
				details_arbitrary,
				(type, details) => {
					const error = new ProviderError(type, 'x', 'p', details);
					expect(is_retryable_error(error)).toBe(
						model(type, details),
					);
				},
			),
			{ numRuns: 500 },
		);
	});

	it('never retries a failure that is not a ProviderError', () => {
		// 3bf71aa: timeouts, cancellations and unknown errors fail once.
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string().map((message) => new Error(message)),
					fc.string().map((message) => new TypeError(message)),
					fc
						.constantFrom('TimeoutError', 'AbortError', 'Error')
						.map((name) => new DOMException('x', name)),
					unknown_value,
				),
				(error) => {
					expect(is_retryable_error(error)).toBe(false);
				},
			),
		);
	});

	it('lets retryable: false veto every other signal', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(...error_types),
				status_value,
				(type, status) => {
					const error = new ProviderError(type, 'x', 'p', {
						status,
						retryable: false,
						cause: 'network',
					});
					expect(is_retryable_error(error)).toBe(false);
				},
			),
		);
	});

	it('does not retry a 500 or an ordinary 4xx', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(
					ErrorType.API_ERROR,
					ErrorType.PROVIDER_ERROR,
				),
				fc
					.integer({ min: 400, max: 599 })
					.filter(
						(status) =>
							![408, 425, 429, 502, 503, 504].includes(status),
					),
				(type, status) => {
					expect(
						is_retryable_error(
							new ProviderError(type, 'x', 'p', { status }),
						),
					).toBe(false);
				},
			),
		);
	});
});

describe('retry_with_backoff attempts', () => {
	const transient = () =>
		new ProviderError(ErrorType.RATE_LIMIT, 'limited', 'p');

	it('runs at most max_retries + 1 attempts of a retryable failure', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 5 }),
				fc.integer({ min: 0, max: 8 }),
				async (max_retries, failures) => {
					let attempts = 0;
					const run = retry_with_backoff(
						async () => {
							attempts++;
							if (attempts <= failures) throw transient();
							return attempts;
						},
						{ max_retries, initial_delay: 0 },
					);
					if (failures <= max_retries) {
						expect(await run).toBe(failures + 1);
					} else {
						await expect(run).rejects.toBeInstanceOf(ProviderError);
						expect(attempts).toBe(max_retries + 1);
					}
				},
			),
			{ numRuns: 100 },
		);
	});

	it('fails a non-retryable error exactly once, as the same error', async () => {
		// #114, 8e625ab: an invalid key or input is never retried.
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					fc
						.constantFrom(
							ErrorType.INVALID_INPUT,
							ErrorType.ENTITLEMENT_REQUIRED,
							ErrorType.ENDPOINT_NOT_FOUND,
						)
						.map((type) => new ProviderError(type, 'x', 'p')),
					fc.constantFrom(...error_types).map(
						(type) =>
							new ProviderError(type, 'x', 'p', {
								retryable: false,
							}),
					),
					fc.string().map((message) => new Error(message)),
					fc.string().map((message) => new TypeError(message)),
				),
				fc.integer({ min: 0, max: 5 }),
				async (error, max_retries) => {
					let attempts = 0;
					await expect(
						retry_with_backoff(
							async () => {
								attempts++;
								throw error;
							},
							{ max_retries, initial_delay: 0 },
						),
					).rejects.toBe(error);
					expect(attempts).toBe(1);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('refuses an out-of-range option before running anything', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					fc.record({
						max_retries: fc.oneof(
							fc.integer({ min: -100, max: -1 }),
							fc.integer({ min: 6, max: 100 }),
							fc.double({ noInteger: true }),
							fc.constantFrom(NaN, Infinity),
						),
					}),
					fc.record({
						initial_delay: fc.oneof(
							fc.integer({ min: -100000, max: -1 }),
							fc.constantFrom(NaN, Infinity, -Infinity),
						),
					}),
					fc.record({
						timeout_ms: fc.oneof(
							fc.integer({ min: -100, max: 0 }),
							fc.integer({ min: 2 ** 31, max: 2 ** 40 }),
							fc.double({ noInteger: true }),
							fc.constantFrom(NaN, Infinity),
						),
					}),
				),
				async (options) => {
					const fn = vi.fn(async () => 1);
					await expect(
						retry_with_backoff(fn, options),
					).rejects.toBeInstanceOf(RangeError);
					expect(fn).not.toHaveBeenCalled();
				},
			),
			{ numRuns: 100 },
		);
	});

	it('does not run an attempt once the caller has cancelled', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 5 }),
				async (max_retries) => {
					const fn = vi.fn(async () => 1);
					const controller = new AbortController();
					controller.abort();
					await expect(
						retry_with_backoff(fn, {
							max_retries,
							initial_delay: 0,
							signal: controller.signal,
						}),
					).rejects.toMatchObject({ name: 'AbortError' });
					expect(fn).not.toHaveBeenCalled();
				},
			),
			{ numRuns: 30 },
		);
	});
});

describe('retry_with_backoff waits', () => {
	const run_with_delay = async (
		retry_after_ms: number,
		options: { timeout_ms?: number } = {},
	) => {
		vi.useFakeTimers();
		const attempt_times: number[] = [];
		const failure = (): ProviderError =>
			new ProviderError(ErrorType.RATE_LIMIT, 'limited', 'p', {
				reset_time: new Date(Date.now() + retry_after_ms),
			});
		const outcome = retry_with_backoff(
			async () => {
				attempt_times.push(Date.now());
				if (attempt_times.length === 1) throw failure();
				return 'ok';
			},
			{ max_retries: 1, initial_delay: 0, ...options },
		).then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);
		return { attempt_times, outcome };
	};

	it('never retries earlier than Retry-After, nor after one beyond 30 s', async () => {
		// 3bf71aa: an upstream minimum delay is never turned into an
		// earlier paid retry, and an absurdly long one is not waited out.
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 60_000 }),
				async (retry_after) => {
					const { attempt_times, outcome } =
						await run_with_delay(retry_after);
					await vi.advanceTimersByTimeAsync(retry_after - 1);
					expect(attempt_times).toHaveLength(1);
					await vi.advanceTimersByTimeAsync(1);
					const result = await outcome;
					if (retry_after <= 30_000) {
						expect(result).toEqual({ value: 'ok' });
						expect(attempt_times[1] - attempt_times[0]).toBe(
							retry_after,
						);
					} else {
						expect('error' in result).toBe(true);
						expect(attempt_times).toHaveLength(1);
					}
					vi.useRealTimers();
				},
			),
			{ numRuns: 60 },
		);
	});

	it('reports the provider error when the total budget cannot cover the wait', async () => {
		// 70d3f50: a wait that would only end in the budget expiring
		// reports the provider error now, without sitting out the wait.
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 20_000 }),
				fc.integer({ min: 1, max: 20_000 }),
				async (retry_after, budget) => {
					fc.pre(retry_after >= budget);
					const { attempt_times, outcome } = await run_with_delay(
						retry_after,
						{ timeout_ms: budget },
					);
					await vi.advanceTimersByTimeAsync(0);
					const result = await outcome;
					expect(result).toHaveProperty('error');
					const error = (result as { error: unknown }).error;
					expect(error).toBeInstanceOf(ProviderError);
					expect((error as ProviderError).type).toBe(
						ErrorType.RATE_LIMIT,
					);
					expect(attempt_times).toHaveLength(1);
					expect(vi.getTimerCount()).toBe(0);
					vi.useRealTimers();
				},
			),
			{ numRuns: 60 },
		);
	});

	it('ends an attempt that never settles with a timeout, not a hang', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 100_000 }),
				async (budget) => {
					vi.useFakeTimers();
					const outcome = retry_with_backoff(
						() => new Promise<never>(() => {}),
						{
							timeout_ms: budget,
						},
					).then(
						() => undefined,
						(error: unknown) => error,
					);
					await vi.advanceTimersByTimeAsync(budget);
					expect(await outcome).toMatchObject({
						name: 'TimeoutError',
					});
					vi.useRealTimers();
				},
			),
			{ numRuns: 40 },
		);
	});
});

describe('delay', () => {
	it('never resolves before the requested time, even beyond the timer limit', async () => {
		// 65977a9: Node turns waits above 2^31-1 ms into 1 ms timers.
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					fc.integer({ min: 1, max: 5000 }),
					fc.integer({ min: 2 ** 31 - 5, max: 2 ** 31 + 5 }),
					fc.integer({ min: 2 ** 31, max: 2 ** 34 }),
				),
				async (ms) => {
					vi.useFakeTimers();
					let done = false;
					const waited = delay(ms).then(() => {
						done = true;
					});
					await vi.advanceTimersByTimeAsync(ms - 1);
					expect(done).toBe(false);
					await vi.advanceTimersByTimeAsync(1);
					await waited;
					expect(done).toBe(true);
					expect(vi.getTimerCount()).toBe(0);
					vi.useRealTimers();
				},
			),
			{ numRuns: 40 },
		);
	});

	it('refuses a wait that is negative or not finite', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					fc.integer({ min: -1_000_000, max: -1 }),
					fc.constantFrom(NaN, Infinity, -Infinity),
				),
				async (ms) => {
					await expect(delay(ms)).rejects.toBeInstanceOf(RangeError);
				},
			),
		);
	});
});
