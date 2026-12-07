import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	MAX_REQUEST_RESPONSE_BYTES,
	consume_http_request,
	consume_response_bytes,
	release_response_bytes,
	run_with_request_context,
	throw_if_aborted,
} from './request_context.js';

// Property tests for the per-request budgets: 4eb4245 (a rejected
// response chunk never counts against the byte budget; discarded bytes
// can be refunded, never below zero) and 65977a9 (one aggregate budget
// for a request however deeply provider calls nest).

type Operation = { kind: 'consume' | 'release'; bytes: number };
const bytes = fc.oneof(
	fc.integer({ min: 0, max: 1000 }),
	fc.integer({ min: 0, max: MAX_REQUEST_RESPONSE_BYTES }),
	fc.integer({
		min: MAX_REQUEST_RESPONSE_BYTES - 10,
		max: MAX_REQUEST_RESPONSE_BYTES + 10,
	}),
);
const operations = fc.array(
	fc.record({
		kind: fc.constantFrom('consume', 'release'),
		bytes,
	}) as fc.Arbitrary<Operation>,
	{ maxLength: 40, size: 'max' },
);

// The rule: a chunk is accepted exactly when it fits, a rejection
// leaves the budget as it was, a refund clamps at zero.
const replay = (steps: Operation[]) => {
	let used = 0;
	return steps.map((step) => {
		if (step.kind === 'release') {
			used = Math.max(0, used - step.bytes);
			return { rejected: false, used };
		}
		const rejected = used + step.bytes > MAX_REQUEST_RESPONSE_BYTES;
		if (!rejected) used += step.bytes;
		return { rejected, used };
	});
};

describe('response byte budget (4eb4245, 65977a9)', () => {
	it('accepts a chunk exactly when it fits, leaves the budget untouched on rejection and never refunds below zero', () => {
		fc.assert(
			fc.property(operations, (steps) => {
				const expected = replay(steps);
				const seen = run_with_request_context(undefined, () =>
					steps.map((step) => {
						try {
							if (step.kind === 'consume')
								consume_response_bytes(step.bytes);
							else release_response_bytes(step.bytes);
							return false;
						} catch (error) {
							expect(error).toMatchObject({
								type: 'PROVIDER_ERROR',
								details: { retryable: false },
							});
							return true;
						}
					}),
				);
				expect(seen).toEqual(expected.map((entry) => entry.rejected));
				// What is left is what the model says: probe with one more
				// chunk that fits exactly when the model has room for it.
				const used = expected.at(-1)?.used ?? 0;
				run_with_request_context(undefined, () => {
					for (const step of steps) {
						try {
							if (step.kind === 'consume')
								consume_response_bytes(step.bytes);
							else release_response_bytes(step.bytes);
						} catch {
							// Same rejections as above.
						}
					}
					expect(() =>
						consume_response_bytes(MAX_REQUEST_RESPONSE_BYTES - used),
					).not.toThrow();
					expect(() => consume_response_bytes(1)).toThrow();
				});
			}),
			{ numRuns: 150 },
		);
	});

	it('shares one budget across nested contexts, and has none outside a context', () => {
		fc.assert(
			fc.property(
				fc.array(bytes, { maxLength: 12, size: 'max' }),
				fc.integer({ min: 1, max: 4 }),
				(chunks, depth) => {
					// Outside a context nothing is limited or counted.
					expect(() =>
						consume_response_bytes(MAX_REQUEST_RESPONSE_BYTES * 2),
					).not.toThrow();
					const nest = (level: number, fn: () => void): void => {
						if (level === 0) fn();
						else
							run_with_request_context(undefined, () =>
								nest(level - 1, fn),
							);
					};
					let model = 0;
					run_with_request_context(undefined, () => {
						chunks.forEach((chunk, index) => {
							const fits =
								model + chunk <= MAX_REQUEST_RESPONSE_BYTES;
							if (fits) model += chunk;
							let threw = false;
							// Each chunk arrives from a different nesting depth.
							nest((index % depth) + 1, () => {
								try {
									consume_response_bytes(chunk);
								} catch {
									threw = true;
								}
							});
							expect(threw).toBe(!fits);
						});
					});
				},
			),
			{ numRuns: 100 },
		);
	});
});

describe('provider request budget (65977a9)', () => {
	it('allows exactly the budgeted number of requests, then refuses with a non-retryable request_budget error; outside a budget nothing is counted', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 12 }),
				fc.integer({ min: 0, max: 20 }),
				fc.integer({ min: 1, max: 3 }),
				(limit, attempts, depth) => {
					expect(consume_http_request()).toBe(false);
					const http_budget = { limit, used: 0 };
					let allowed = 0;
					const nest = (level: number): void => {
						if (level > 0) {
							// An inner context keeps the outer budget, even when
							// it is given a larger one of its own.
							run_with_request_context(
								undefined,
								() => nest(level - 1),
								{ http_budget: { limit: 1000, used: 0 } },
							);
							return;
						}
						for (let index = 0; index < attempts; index++) {
							try {
								expect(consume_http_request()).toBe(true);
								allowed++;
							} catch (error) {
								expect(error).toMatchObject({
									details: {
										retryable: false,
										cause: 'request_budget',
									},
								});
							}
						}
					};
					run_with_request_context(undefined, () => nest(depth), {
						http_budget,
					});
					expect(allowed).toBe(Math.min(limit, attempts));
					expect(http_budget.used).toBe(Math.min(limit, attempts));
				},
			),
			{ numRuns: 100 },
		);
	});
});

describe('throw_if_aborted', () => {
	it('names a timeout and a cancellation differently, and does nothing for a live or missing signal', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(
					'timeout',
					'cancel',
					'plain-reason',
					'live',
					'none',
				),
				(kind) => {
					const controller = new AbortController();
					if (kind === 'timeout')
						controller.abort(new DOMException('t', 'TimeoutError'));
					else if (kind === 'cancel') controller.abort();
					else if (kind === 'plain-reason') controller.abort('stop');
					const signal =
						kind === 'none' ? undefined : controller.signal;
					if (kind === 'none' || kind === 'live') {
						expect(() => throw_if_aborted(signal)).not.toThrow();
						return;
					}
					expect(() => throw_if_aborted(signal)).toThrow(
						expect.objectContaining({
							name:
								kind === 'timeout' ? 'TimeoutError' : 'AbortError',
							message:
								kind === 'timeout'
									? 'Operation timed out'
									: 'Operation cancelled',
						}),
					);
				},
			),
			{ numRuns: 20 },
		);
	});
});
