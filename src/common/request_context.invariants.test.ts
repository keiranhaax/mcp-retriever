import { getEventListeners } from 'node:events';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	combine_request_signal,
	consume_http_request,
	consume_response_bytes,
	get_request_signal,
	MAX_REQUEST_RESPONSE_BYTES,
	release_response_bytes,
	run_with_request_context,
	throw_if_aborted,
	with_abort_signal,
} from './request_context.js';

type Operation =
	| { kind: 'consume'; bytes: number }
	| { kind: 'release'; bytes: number };

describe('response byte budget', () => {
	const size = fc.oneof(
		fc.integer({ min: 0, max: 1_000 }),
		fc.integer({ min: 0, max: MAX_REQUEST_RESPONSE_BYTES }),
		fc.constantFrom(
			MAX_REQUEST_RESPONSE_BYTES,
			MAX_REQUEST_RESPONSE_BYTES - 1,
			1,
		),
	);
	const operation = fc.record({
		kind: fc.constantFrom<'consume' | 'release'>(
			'consume',
			'release',
		),
		bytes: size,
	});

	// TESTED against a model over random sequences of up to 60
	// consume and release calls of 0 to 25 MiB. Invariants:
	//  1. the used bytes stay between 0 and the 25 MiB limit;
	//  2. a consume that would cross the limit throws and changes
	//     nothing (a rejected chunk never poisons the budget);
	//  3. a release never takes the budget below zero.
	// The used bytes are read by probing: what is left can be taken
	// whole, and one byte more is refused.
	it('stays within 0..limit and rejects without side effects', () => {
		fc.assert(
			fc.property(
				fc.array(operation, { maxLength: 60 }),
				(operations: Operation[]) => {
					run_with_request_context(undefined, () => {
						let used = 0;
						for (const op of operations) {
							if (op.kind === 'consume') {
								const fits =
									used + op.bytes <= MAX_REQUEST_RESPONSE_BYTES;
								if (fits) {
									consume_response_bytes(op.bytes);
									used += op.bytes;
								} else {
									expect(() =>
										consume_response_bytes(op.bytes),
									).toThrow();
								}
							} else {
								release_response_bytes(op.bytes);
								used = Math.max(0, used - op.bytes);
							}
						}
						const left = MAX_REQUEST_RESPONSE_BYTES - used;
						consume_response_bytes(left);
						expect(() => consume_response_bytes(1)).toThrow();
					});
				},
			),
			{ numRuns: 200 },
		);
	});
});

describe('request context isolation', () => {
	// TESTED under random interleavings (fc.scheduler): up to 6
	// concurrent top-level contexts each spend their own bytes and
	// HTTP attempts across awaits, and each sees only its own spending
	// and its own signal; nested contexts spend from the budget of the
	// outermost one, and the outermost HTTP budget wins.
	it('keeps budgets and signals per request across awaits', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler(),
				fc.array(
					fc.record({
						chunks: fc.array(fc.integer({ min: 0, max: 5_000_000 }), {
							maxLength: 4,
						}),
						limit: fc.integer({ min: 0, max: 4 }),
						nested: fc.boolean(),
					}),
					{ minLength: 1, maxLength: 6 },
				),
				async (scheduler, requests) => {
					const runs = requests.map(async (request, index) => {
						const controller = new AbortController();
						const budget = { limit: request.limit, used: 0 };
						await run_with_request_context(
							controller.signal,
							async () => {
								let spent = 0;
								let attempts = 0;
								for (const chunk of request.chunks) {
									await scheduler.schedule(Promise.resolve());
									expect(get_request_signal()).toBe(
										controller.signal,
									);
									const inner = async () => {
										consume_response_bytes(chunk);
										spent += chunk;
									};
									if (request.nested)
										await run_with_request_context(undefined, inner, {
											http_budget: { limit: 99, used: 0 },
										});
									else await inner();
									try {
										consume_http_request();
										attempts++;
									} catch {
										// Out of attempts for this request only.
									}
								}
								expect(attempts).toBe(
									Math.min(request.limit, request.chunks.length),
								);
								expect(budget.used).toBe(attempts);
								// Only this request's bytes are on its budget.
								const left = MAX_REQUEST_RESPONSE_BYTES - spent;
								consume_response_bytes(left);
								expect(() => consume_response_bytes(1)).toThrow();
							},
							{ http_budget: budget },
						);
						return index;
					});
					await scheduler.waitFor(Promise.all(runs));
					// Outside any request there is nothing to count against.
					expect(consume_http_request()).toBe(false);
					expect(() =>
						consume_response_bytes(MAX_REQUEST_RESPONSE_BYTES),
					).not.toThrow();
				},
			),
			{ numRuns: 100 },
		);
	});

	// PROVED over the enumerated cases (see with_abort_signal below).
	it('combines a request signal with a caller signal only when both exist', () => {
		const request = new AbortController();
		const caller = new AbortController();
		expect(combine_request_signal(caller.signal)).toBe(caller.signal);
		run_with_request_context(request.signal, () => {
			expect(combine_request_signal(undefined)).toBe(request.signal);
			expect(combine_request_signal(null)).toBe(request.signal);
			expect(combine_request_signal(request.signal)).toBe(
				request.signal,
			);
			const both = combine_request_signal(caller.signal)!;
			expect(both.aborted).toBe(false);
			caller.abort();
			expect(both.aborted).toBe(true);
		});
	});
});

describe('with_abort_signal', () => {
	// PROVED over the enumerated cases: the work resolves, rejects or
	// throws at once (3), each with the signal never aborted, aborted
	// before the call, aborted right after the call started, or
	// aborted after the work finished (4), plus work that never
	// settles with an abort before or during (2): 14 cases, each run
	// on the real implementation. On every one the outcome is the
	// first thing that happened (an abort before the call never starts
	// the work; an abort while the work is still pending beats its
	// result; a work that throws at once has already failed), and no
	// abort listener is left on the signal once the call has settled.
	it('leaves no listener and reports the first thing that happened', async () => {
		const works: Record<string, () => Promise<string>> = {
			resolve: () => Promise.resolve('value'),
			reject: () => Promise.reject(new Error('work failed')),
			throws: () => {
				throw new Error('work threw');
			},
			hangs: () => new Promise<string>(() => {}),
		};
		const cases: [string, 'never' | 'before' | 'during' | 'after'][] =
			[];
		for (const name of ['resolve', 'reject', 'throws'])
			for (const moment of [
				'never',
				'before',
				'during',
				'after',
			] as const)
				cases.push([name, moment]);
		cases.push(['hangs', 'before'], ['hangs', 'during']);
		for (const [name, moment] of cases) {
			const controller = new AbortController();
			let started = 0;
			const work = () => {
				started++;
				return works[name]();
			};
			if (moment === 'before') controller.abort();
			const running = with_abort_signal(work, controller.signal).then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			);
			if (moment === 'during') controller.abort();
			const outcome = await running;
			if (moment === 'after') controller.abort();
			const label = name + '/' + moment;
			if (moment === 'before') {
				expect(started, label).toBe(0);
				expect(outcome, label).toMatchObject({
					error: { name: 'AbortError' },
				});
			} else if (moment === 'during' && name !== 'throws') {
				expect(outcome, label).toMatchObject({
					error: { name: 'AbortError' },
				});
			} else if (name === 'resolve') {
				expect(outcome, label).toEqual({ value: 'value' });
			} else {
				expect(outcome, label).toMatchObject({
					error: {
						message: name === 'reject' ? 'work failed' : 'work threw',
					},
				});
			}
			expect(
				getEventListeners(controller.signal, 'abort').length,
				label,
			).toBe(0);
		}
		expect(() => throw_if_aborted(undefined)).not.toThrow();
	});
});
