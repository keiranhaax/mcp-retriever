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
	http_json,
	rate_limit_reset_details,
	retry_after_details,
} from './http.js';
import {
	commit_cached_response,
	reset_http_cache,
	was_served_from_cache,
} from './http_cache.js';
import {
	consume_response_bytes,
	MAX_REQUEST_RESPONSE_BYTES,
	release_response_bytes,
	run_with_request_context,
} from './request_context.js';
import { get_resource_snapshot } from './resource_limits.js';

describe('retry_after_details', () => {
	const now = fc.oneof(
		fc.integer({ min: 0, max: 4_000_000_000_000 }),
		fc.constantFrom(
			8_640_000_000_000_000 - 1,
			8_640_000_000_000_000 - 5_000,
		),
	);
	const text = fc.oneof(
		fc.string({ maxLength: 40 }),
		fc.stringMatching(/^\s{0,2}[0-9]{1,25}\s{0,2}$/),
		fc
			.date({ noInvalidDate: true })
			.map((date) => date.toUTCString()),
		fc.constantFrom(
			'',
			'   ',
			'-1',
			'1.5',
			'1e3',
			'0x10',
			'Infinity',
		),
	);

	// TESTED over random header text (including 25-digit numbers and
	// HTTP dates) and clocks up to the last representable instant. The
	// header is never trusted into a bad value: the result is nothing,
	// a valid future-or-equal delay for a delay in seconds, a valid
	// date for an HTTP date, or "do not retry"; never both a time and
	// "do not retry"; a number of seconds never simply disappears.
	it('yields a valid time, nothing, or an explicit "do not retry"', () => {
		fc.assert(
			fc.property(
				fc.option(text, { nil: null }),
				now,
				(value, at) => {
					const result = retry_after_details(value, at);
					expect(
						Object.keys(result).every(
							(k) => k === 'reset_time' || k === 'retryable',
						),
					).toBe(true);
					if ('reset_time' in result) {
						expect(result.reset_time).toBeInstanceOf(Date);
						expect(
							Number.isFinite(result.reset_time!.getTime()),
						).toBe(true);
						expect('retryable' in result).toBe(false);
					}
					if ('retryable' in result)
						expect(result.retryable).toBe(false);
					const trimmed = value?.trim() ?? '';
					if (/^\d+$/.test(trimmed)) {
						// Seconds: a time at or after now, or retry disabled.
						if ('reset_time' in result)
							expect(
								result.reset_time!.getTime(),
							).toBeGreaterThanOrEqual(at);
						else expect(result).toEqual({ retryable: false });
						const seconds = Number(trimmed);
						if (
							Number.isSafeInteger(seconds) &&
							seconds * 1000 + at <= 8_640_000_000_000_000
						)
							expect(result.reset_time?.getTime()).toBe(
								at + seconds * 1000,
							);
					} else {
						expect('retryable' in result).toBe(false);
					}
				},
			),
			{ numRuns: 500 },
		);
	});
});

describe('rate_limit_reset_details', () => {
	const list = (items: number[]) => items.join(', ');

	// TESTED over random header text: whatever the provider sends,
	// the result is nothing or a valid time no earlier than a second
	// before now and no later than 24 h after it (the epoch branch
	// can start up to 999 ms before now, because it works in whole
	// seconds).
	it('only ever yields a reset within a day of now', () => {
		fc.assert(
			fc.property(
				fc.option(
					fc.oneof(
						fc.string({ maxLength: 30 }),
						fc.stringMatching(/^[0-9]{1,16}(, ?[0-9]{1,16}){0,3}$/),
					),
					{ nil: null },
				),
				fc.option(
					fc.stringMatching(/^[0-9]{1,3}(, ?[0-9]{1,3}){0,3}$/),
					{
						nil: null,
					},
				),
				fc.integer({ min: 0, max: 4_000_000_000_000 }),
				(reset, remaining, at) => {
					const { reset_time } = rate_limit_reset_details(
						reset,
						remaining,
						at,
					);
					if (reset_time === undefined) return;
					expect(Number.isFinite(reset_time.getTime())).toBe(true);
					expect(reset_time.getTime()).toBeGreaterThanOrEqual(
						at - 999,
					);
					expect(reset_time.getTime()).toBeLessThanOrEqual(
						at + 86_400_000,
					);
				},
			),
			{ numRuns: 500 },
		);
	});

	// TESTED: with several windows (Brave sends one per window) the
	// binding reset is the largest among windows with nothing left, or
	// the smallest when none is spent; counts that do not pair up give
	// no answer.
	it('picks the binding window of several', () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.tuple(
						fc.integer({ min: 1, max: 86_400 }),
						fc.integer({ min: 0, max: 3 }),
					),
					{ minLength: 2, maxLength: 4 },
				),
				fc.integer({ min: 0, max: 4_000_000_000_000 }),
				(windows, at) => {
					const resets = windows.map(([reset]) => reset);
					const left = windows.map(([, remaining]) => remaining);
					const spent = resets.filter(
						(_, index) => left[index] === 0,
					);
					const seconds = spent.length
						? Math.max(...spent)
						: Math.min(...resets);
					expect(
						rate_limit_reset_details(
							list(resets),
							list(left),
							at,
						).reset_time?.getTime(),
					).toBe(at + seconds * 1000);
					expect(
						rate_limit_reset_details(
							list(resets),
							list(left.slice(1)),
							at,
						),
					).toEqual({});
				},
			),
			{ numRuns: 200 },
		);
	});
});

describe('limits at their exact edges', () => {
	const NOW = 1_800_000_000_000;
	const NOW_S = NOW / 1000;

	// TESTED at the edges by enumeration (10 values): a reset read as
	// seconds is accepted up to a day and refused beyond it unless
	// it is an epoch time; an epoch time is accepted from now to a
	// day ahead and refused outside; and a Retry-After in seconds is
	// accepted up to the last representable date and gives "do not
	// retry" one second beyond.
	it('draws the line exactly at a day, at now and at the last date', () => {
		const at = (seconds: number) =>
			rate_limit_reset_details(
				String(seconds),
				null,
				NOW,
			).reset_time?.getTime();
		expect(at(0)).toBe(NOW);
		expect(at(86_400)).toBe(NOW + 86_400_000);
		expect(at(86_401)).toBeUndefined();
		expect(at(NOW_S - 1)).toBeUndefined();
		expect(at(NOW_S)).toBe(NOW);
		expect(at(NOW_S + 86_400)).toBe((NOW_S + 86_400) * 1000);
		expect(at(NOW_S + 86_401)).toBeUndefined();
		const last = 8_640_000_000_000_000;
		const clock = 1_000_000_000_000_000;
		const fit = (last - clock) / 1000;
		expect(
			retry_after_details(String(fit), clock).reset_time?.getTime(),
		).toBe(last);
		expect(retry_after_details(String(fit + 1), clock)).toEqual({
			retryable: false,
		});
		expect(
			retry_after_details('0', clock).reset_time?.getTime(),
		).toBe(clock);
	});
});

describe('http_json response cache gating', () => {
	const fetch_mock = vi.fn();
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		reset_http_cache();
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		reset_http_cache();
	});

	// PROVED over the 24 combinations of: the caller asks for caching
	// or not, the cache is off or on (2), the provider answers with
	// success, an error status or text that is not JSON (3), and the
	// caller accepts the first answer or not (2). The second of two
	// identical calls is served from the cache exactly when the caller
	// asked, the cache is on, the answer was a success and it was
	// accepted; in every other case the provider is called again, and
	// each provider call, and only a provider call, is charged to the
	// request's attempt budget.
	it('reuses an answer only when asked, enabled, successful and accepted', async () => {
		for (const cacheable of [false, true])
			for (const bytes of ['0', '1048576'])
				for (const response of ['ok', 'error', 'not_json'] as const)
					for (const accept of [false, true]) {
						const label = [cacheable, bytes, response, accept].join(
							' ',
						);
						reset_http_cache();
						fetch_mock.mockReset();
						fetch_mock.mockImplementation(async () =>
							response === 'ok'
								? new Response('{"a":1}', { status: 200 })
								: response === 'error'
									? new Response('{}', { status: 500 })
									: new Response('<html>', { status: 200 }),
						);
						vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', bytes);
						const budget = { limit: 10, used: 0 };
						let second: { value?: unknown; error?: unknown } = {};
						await run_with_request_context(
							undefined,
							async () => {
								const call = () =>
									http_json(
										'cache_fixture',
										'https://api.example.com/x',
										{ cacheable },
									).then(
										(value) => ({ value }),
										(error: unknown) => ({ error }),
									);
								const first = await call();
								if (accept && 'value' in first)
									commit_cached_response(first.value);
								second = await call();
							},
							{ http_budget: budget },
						);
						const reused =
							cacheable &&
							bytes !== '0' &&
							response === 'ok' &&
							accept;
						expect(fetch_mock, label).toHaveBeenCalledTimes(
							reused ? 1 : 2,
						);
						expect(budget.used, label).toBe(reused ? 1 : 2);
						if ('value' in second)
							expect(was_served_from_cache(second.value), label).toBe(
								reused,
							);
					}
	});
});

describe('http_json status handling', () => {
	const fetch_mock = vi.fn();
	const NOW = 1_800_000_000_000;
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '');
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});
	const failure_of = async (
		status: number,
		headers: Record<string, string>,
	) => {
		fetch_mock.mockResolvedValue(
			new Response('{}', { status, headers }),
		);
		try {
			await http_json('status_fixture', 'https://api.example.com/x');
		} catch (error) {
			return error as {
				message: string;
				type: string;
				details?: { reset_time?: Date };
			};
		}
		throw new Error('expected a failure');
	};

	// TESTED over the enumerated headers (4 cases): when a provider
	// says how long to wait, the reset time follows the header it
	// sent. A Retry-After wins on any status, and the rate-limit reset
	// headers are read only for a 429 that carries no Retry-After; a
	// reset header on any other status says nothing.
	it('takes the reset time from Retry-After first and from the rate-limit headers only on a 429', async () => {
		const reset = async (
			status: number,
			headers: Record<string, string>,
		) =>
			(
				await failure_of(status, headers)
			).details?.reset_time?.getTime();
		expect(
			await reset(429, {
				'Retry-After': '2',
				'X-RateLimit-Reset': '3600',
			}),
		).toBe(NOW + 2000);
		expect(await reset(429, { 'X-RateLimit-Reset': '30' })).toBe(
			NOW + 30_000,
		);
		expect(
			await reset(500, { 'X-RateLimit-Reset': '30' }),
		).toBeUndefined();
		expect(await reset(503, { 'Retry-After': '5' })).toBe(NOW + 5000);
	});

	// TESTED at the edges of the 5xx class (statuses 399, 400, 499, 500,
	// 501, 599): exactly the statuses from 500 up are reported as the
	// provider's own internal error; the others are not.
	it('calls exactly the 5xx statuses an internal error', async () => {
		for (const status of [399, 400, 499, 500, 501, 599]) {
			const error = await failure_of(status, {});
			expect(
				error.message.includes('API internal error'),
				String(status),
			).toBe(status >= 500);
		}
	});
});

describe('http_json resource pairing', () => {
	const fetch_mock = vi.fn();
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '');
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	const json = (
		status: number,
		body: string,
		headers: HeadersInit = {},
	) => new Response(body, { status, headers });
	interface Scenario {
		name: string;
		/** Bytes of the body left on the aggregate budget afterwards. */
		counted: number;
		setup: (signal: AbortController) => void;
		options?: { max_response_bytes?: number };
		/** The fetch is never reached. */
		skips_fetch?: boolean;
		/** What the call settles with. */
		outcome:
			| 'value'
			| { cause?: string; type?: string; name?: string };
	}
	const scenarios: Scenario[] = [
		{
			name: 'ok',
			counted: 7,
			setup: () => fetch_mock.mockResolvedValue(json(200, '{"a":1}')),
			outcome: 'value',
		},
		{
			name: 'empty body',
			counted: 0,
			setup: () => fetch_mock.mockResolvedValue(json(200, '')),
			outcome: { cause: 'invalid_json' },
		},
		{
			name: 'invalid json',
			counted: 6,
			setup: () => fetch_mock.mockResolvedValue(json(200, '<html>')),
			outcome: { cause: 'invalid_json' },
		},
		{
			name: 'redirect',
			counted: 0,
			setup: () =>
				fetch_mock.mockResolvedValue(
					json(302, '', { Location: 'https://elsewhere.example/' }),
				),
			outcome: { cause: 'redirect' },
		},
		...[401, 402, 403, 404, 500, 503].map(
			(status): Scenario => ({
				name: 'status ' + status,
				counted: 2,
				setup: () => fetch_mock.mockResolvedValue(json(status, '{}')),
				outcome: {},
			}),
		),
		{
			name: 'status 429 with Retry-After',
			counted: 2,
			setup: () =>
				fetch_mock.mockResolvedValue(
					json(429, '{}', { 'Retry-After': '2' }),
				),
			outcome: { type: 'RATE_LIMIT' },
		},
		{
			name: 'network failure',
			counted: 0,
			setup: () =>
				fetch_mock.mockRejectedValue(new TypeError('fetch failed')),
			outcome: { cause: 'network' },
		},
		{
			name: 'fetch throws at once',
			counted: 0,
			setup: () =>
				fetch_mock.mockImplementation(() => {
					throw new TypeError('sync failure');
				}),
			outcome: { cause: 'network' },
		},
		{
			name: 'body over the limit',
			counted: 0,
			setup: () => fetch_mock.mockResolvedValue(json(200, '{"a":1}')),
			options: { max_response_bytes: 4 },
			outcome: { cause: 'response_too_large' },
		},
		{
			name: 'body exactly at the limit',
			counted: 7,
			setup: () => fetch_mock.mockResolvedValue(json(200, '{"a":1}')),
			options: { max_response_bytes: 7 },
			outcome: 'value',
		},
		{
			name: 'body one byte over the limit',
			counted: 0,
			setup: () => fetch_mock.mockResolvedValue(json(200, '{"a":1}')),
			options: { max_response_bytes: 6 },
			outcome: { cause: 'response_too_large' },
		},
		{
			name: 'abort before the call',
			counted: 0,
			skips_fetch: true,
			setup: (controller) => controller.abort(),
			outcome: { name: 'AbortError' },
		},
		{
			name: 'abort while the body is streaming',
			counted: 0,
			setup: (controller) => {
				fetch_mock.mockImplementation(async () => {
					queueMicrotask(() =>
						setTimeout(() => controller.abort(), 5),
					);
					return new Response(
						new ReadableStream({
							start(stream) {
								stream.enqueue(new TextEncoder().encode('{"a"'));
							},
						}),
						{ status: 200 },
					);
				});
			},
			outcome: { name: 'AbortError' },
		},
	];

	// TESTED over the enumerated outcomes (20 scenarios: success,
	// empty and invalid bodies, a redirect, six error statuses, a rate
	// limit, a network failure, a throwing fetch, an oversized body,
	// a body exactly at the limit and one byte over it, an abort before
	// the call and an abort mid-body), each run on the
	// real http_json against a stubbed fetch. On every one:
	//  1. the provider slot is free again afterwards, none is queued;
	//  2. exactly one request is charged to the request's HTTP budget
	//     when fetch was reached, none otherwise;
	//  3. fetch was called with redirect "manual" and a signal;
	//  4. the aggregate response budget holds exactly the bytes of the
	//     body that was read in full, and none from a body that failed
	//     to read.
	it.each(scenarios)('$name', async (scenario) => {
		const controller = new AbortController();
		scenario.setup(controller);
		const budget = { limit: 5, used: 0 };
		const provider = 'http_invariants_fixture';
		await run_with_request_context(
			controller.signal,
			async () => {
				const settled = await http_json(
					provider,
					'https://api.example.com/x',
					{
						signal: controller.signal,
						...scenario.options,
					},
				).then(
					(value) => ({ value }),
					(error: unknown) => ({ error }),
				);
				if (scenario.outcome === 'value') {
					expect(settled).toEqual({ value: { a: 1 } });
				} else {
					expect('error' in settled).toBe(true);
					expect(
						'error' in settled ? settled.error : undefined,
					).toMatchObject(
						scenario.outcome.name
							? { name: scenario.outcome.name }
							: {
									...(scenario.outcome.type
										? { type: scenario.outcome.type }
										: {}),
									...(scenario.outcome.cause
										? { details: { cause: scenario.outcome.cause } }
										: {}),
								},
					);
				}
				// 4. the response budget.
				consume_response_bytes(
					MAX_REQUEST_RESPONSE_BYTES - scenario.counted,
				);
				expect(() => consume_response_bytes(1)).toThrow();
				release_response_bytes(MAX_REQUEST_RESPONSE_BYTES);
			},
			{ http_budget: budget },
		);
		// 2.
		expect(budget.used).toBe(scenario.skips_fetch ? 0 : 1);
		expect(fetch_mock).toHaveBeenCalledTimes(
			scenario.skips_fetch ? 0 : 1,
		);
		// 3.
		if (!scenario.skips_fetch)
			expect(fetch_mock.mock.calls[0][1]).toMatchObject({
				redirect: 'manual',
				signal: expect.any(AbortSignal),
			});
		// 1.
		await vi.waitFor(() => {
			const load =
				get_resource_snapshot().providers['http_invariants_fixture'];
			expect(load).toMatchObject({ active: 0, queued: 0 });
		});
	});

	// REFUTED (low impact). A response that is read in full and then
	// turned into an error (any 4xx or 5xx, or a 200 that is not JSON)
	// keeps its bytes on the request's aggregate budget, although the
	// body is discarded. A body that fails to read is refunded, as the
	// comment in read_bounded_body intends ("a discarded response must
	// not count"). Counterexample: a 500 with a 1 KiB body leaves 1 KiB
	// used. Impact: error pages of a retried call add up against the
	// 25 MiB request budget, so a provider returning very large error
	// bodies can turn the second attempt into a budget error instead
	// of the provider's own error.
	it.fails('KNOWN BUG: a failed call keeps the bytes of its discarded error body', async () => {
		fetch_mock.mockResolvedValue(json(500, 'x'.repeat(1024)));
		await run_with_request_context(undefined, async () => {
			await expect(
				http_json(
					'http_invariants_fixture',
					'https://api.example.com/x',
				),
			).rejects.toBeDefined();
			expect(() =>
				consume_response_bytes(MAX_REQUEST_RESPONSE_BYTES),
			).not.toThrow();
		});
	});
});
