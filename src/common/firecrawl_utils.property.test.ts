import fc from 'fast-check';
import * as v from 'valibot';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A plain function, not vi.fn(): vitest's spy bookkeeping for rejected
// promises intermittently fails the running test with the mock's own
// rejection, which says nothing about the code under test.
const http = vi.hoisted(() => ({
	calls: 0,
	impl: (async () => ({})) as () => Promise<unknown>,
}));
vi.mock('./http.js', () => ({
	http_json: () => {
		http.calls++;
		return http.impl();
	},
}));
vi.mock('./http_cache.js', () => ({
	commit_cached_response: vi.fn(),
	was_served_from_cache: vi.fn(() => false),
}));

import {
	allows_local_cache,
	firecrawl_credits,
	make_firecrawl_request,
	poll_firecrawl_job,
} from './firecrawl_utils.js';
import { commit_cached_response } from './http_cache.js';
import { ErrorType, ProviderError } from './types.js';

// Property tests for the Firecrawl bugs fixed by ee25e53 (transient
// poll failures must count toward max_attempts), 7ee4be5 (a missing
// status must fail at once, not poll to the timeout), 2684dc0 and
// 70d3f50 (tolerant polling, job ids on exhaustion, credits, caching
// rules).

const commit_mock = vi.mocked(commit_cached_response);

type Step =
	| 'pending'
	| 'transient'
	| 'server_500'
	| 'rate_limit'
	| 'completed';

const api_error = (status: number) =>
	new ProviderError(
		ErrorType.API_ERROR,
		'status failed',
		'firecrawl',
		{
			status,
		},
	);
const stop = () => new DOMException('script exhausted', 'AbortError');

const play = (steps: Step[]) => {
	http.calls = 0;
	http.impl = async () => {
		const step = steps[http.calls - 1];
		switch (step) {
			case 'pending':
				return { status: http.calls % 2 ? 'scraping' : 'processing' };
			case 'completed':
				return { status: 'completed' };
			case 'transient':
				throw api_error(503);
			case 'server_500':
				throw api_error(500);
			case 'rate_limit':
				throw new ProviderError(
					ErrorType.RATE_LIMIT,
					'slow down',
					'firecrawl',
				);
			default:
				// Past the script: a call the model says must not happen.
				throw stop();
		}
	};
};

const job_schema = v.object({
	status: v.optional(v.string()),
	data: v.optional(v.unknown()),
});
const config = (overrides: Record<string, unknown> = {}) => ({
	provider_name: 'firecrawl',
	status_url: 'https://api.firecrawl.dev/v2/crawl/job-1',
	api_key: 'fixture-key',
	job_id: 'job-1',
	max_attempts: 4,
	poll_interval: 0,
	timeout: 5000,
	...overrides,
});
const steps = fc.array(
	fc.constantFrom<Step>(
		'pending',
		'transient',
		'server_500',
		'rate_limit',
		'completed',
	),
	// Long enough that the script never runs out before max_attempts.
	{ minLength: 8, maxLength: 10 },
);

interface Expected {
	calls: number;
	outcome: 'completed' | 'threw_status' | 'exhausted' | 'tolerance';
	last_pending: boolean;
}

// The contract, written once more as a plain loop.
const model = (
	script: Step[],
	max_attempts: number,
	tolerance: number | undefined,
): Expected => {
	let calls = 0;
	let consecutive = 0;
	let last_pending = false;
	for (let attempt = 0; attempt < max_attempts; attempt++) {
		const step = script[calls++];
		if (step === 'completed')
			return { calls, outcome: 'completed', last_pending };
		if (step === 'pending') {
			consecutive = 0;
			last_pending = true;
			continue;
		}
		// transient (503), server_500 or rate_limit
		if (step === 'server_500' && tolerance === undefined)
			return { calls, outcome: 'threw_status', last_pending };
		if (step !== 'rate_limit' && tolerance !== undefined) {
			consecutive++;
			if (consecutive >= tolerance)
				return { calls, outcome: 'tolerance', last_pending };
		}
	}
	return { calls, outcome: 'exhausted', last_pending };
};

describe('poll_firecrawl_job (ee25e53, 2684dc0, 4eb4245)', () => {
	beforeEach(() => {
		http.calls = 0;
	});

	it('never polls more than max_attempts times, however the status endpoint fails (ee25e53)', async () => {
		await fc.assert(
			fc.asyncProperty(
				steps,
				fc.integer({ min: 1, max: 8 }),
				fc.boolean(),
				async (script, max_attempts, resume) => {
					play(script);
					const expected = model(script, max_attempts, undefined);
					const result = await poll_firecrawl_job(
						config({ max_attempts, return_on_exhaustion: resume }),
						job_schema,
					).then(
						(value) => ({ value }),
						(error: unknown) => ({ error }),
					);
					expect(http.calls).toBe(expected.calls);
					expect(expected.calls).toBeLessThanOrEqual(max_attempts);
					if ('error' in result) {
						expect(result.error).toBeInstanceOf(ProviderError);
					}
					if (expected.outcome === 'completed') {
						expect(result).toMatchObject({
							value: { status: 'completed' },
						});
					} else if (expected.outcome === 'threw_status') {
						expect(result).toMatchObject({
							error: { details: { status: 500 } },
						});
					} else if (resume && expected.last_pending) {
						expect(result).toHaveProperty('value');
						expect(['scraping', 'processing']).toContain(
							(result as { value: { status: string } }).value.status,
						);
					} else {
						// The wait ran out: the job id survives for a resume or a
						// cancel and a retry would start a second paid job.
						expect(result).toMatchObject({
							error: {
								details: {
									job_id: 'job-1',
									retryable: false,
									cause: 'poll_exhausted',
								},
							},
						});
					}
				},
			),
			{ numRuns: 60 },
		);
	});

	it('with a failure tolerance, ends the wait on that many consecutive failures, never counts rate limits and resets on a good poll (2684dc0)', async () => {
		await fc.assert(
			fc.asyncProperty(
				steps,
				fc.integer({ min: 1, max: 8 }),
				fc.integer({ min: 1, max: 4 }),
				async (script, max_attempts, tolerance) => {
					play(script);
					const expected = model(script, max_attempts, tolerance);
					const result = await poll_firecrawl_job(
						config({
							max_attempts,
							max_consecutive_failures: tolerance,
						}),
						job_schema,
					).then(
						(value) => ({ value }),
						(error: unknown) => ({ error }),
					);
					expect(http.calls).toBe(expected.calls);
					if (expected.outcome === 'completed')
						expect(result).toMatchObject({
							value: { status: 'completed' },
						});
					else if (expected.outcome === 'tolerance')
						expect(result).toMatchObject({
							error: { details: { status: expect.any(Number) } },
						});
					else expect(result).toHaveProperty('error');
				},
			),
			{ numRuns: 60 },
		);
	});

	it('rejects a status that is missing or not recognised on the first poll instead of polling to the timeout (7ee4be5)', async () => {
		const recognised = [
			'scraping',
			'processing',
			'completed',
			'failed',
			'cancelled',
			'error',
		];
		const bad_status = fc
			.anything()
			.filter((value) => !recognised.includes(value as string));
		await fc.assert(
			fc.asyncProperty(
				bad_status,
				fc.boolean(),
				fc.integer({ min: 2, max: 6 }),
				async (status, include, max_attempts) => {
					http.calls = 0;
					http.impl = async () =>
						include ? { status } : { data: [] };
					await expect(
						poll_firecrawl_job(config({ max_attempts }), job_schema),
					).rejects.toMatchObject({
						type: ErrorType.PROVIDER_ERROR,
						details: { retryable: false, job_id: 'job-1' },
					});
					expect(http.calls).toBe(1);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('a body that is not an object is rejected on the first poll as well', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					fc.constant(null),
					fc.string(),
					fc.double(),
					fc.boolean(),
					fc.array(fc.anything(), { maxLength: 3 }),
				),
				async (body) => {
					http.calls = 0;
					http.impl = async () => body;
					await expect(
						poll_firecrawl_job(config(), job_schema),
					).rejects.toBeInstanceOf(ProviderError);
					expect(http.calls).toBe(1);
				},
			),
			{ numRuns: 60 },
		);
	});

	it('a failed, cancelled or errored job is an error, or a result when the caller asks to read terminal states', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom('failed', 'cancelled', 'error'),
				fc.boolean(),
				async (status, terminal) => {
					http.calls = 0;
					http.impl = async () => ({ status });
					const polled = poll_firecrawl_job(
						config({ return_terminal_status: terminal }),
						job_schema,
					);
					if (terminal)
						await expect(polled).resolves.toMatchObject({ status });
					else
						await expect(polled).rejects.toMatchObject({
							message: `Job failed: ${status}`,
						});
					expect(http.calls).toBe(1);
				},
			),
		);
	});
});

describe('firecrawl_credits (2684dc0, 70d3f50)', () => {
	const usable = (value: unknown) =>
		typeof value === 'number' && Number.isFinite(value) && value >= 0;

	it('reads only a finite, nonnegative number, from the top level first and then from metadata', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.anything(),
					fc.record(
						{
							creditsUsed: fc.oneof(
								fc.anything(),
								fc.double({ noNaN: false }),
								fc.integer(),
							),
							metadata: fc.oneof(
								fc.anything(),
								fc.record({
									creditsUsed: fc.oneof(
										fc.anything(),
										fc.double({ noNaN: false }),
									),
								}),
							),
						},
						{ requiredKeys: [] },
					),
				),
				(body) => {
					const result = firecrawl_credits(body);
					const top = (body as { creditsUsed?: unknown } | null)
						?.creditsUsed;
					const nested = (
						(body as { metadata?: { creditsUsed?: unknown } } | null)
							?.metadata as { creditsUsed?: unknown } | undefined
					)?.creditsUsed;
					const isObject = body !== null && typeof body === 'object';
					const expected = !isObject
						? undefined
						: usable(top)
							? top
							: usable(nested)
								? nested
								: undefined;
					expect(result).toEqual(expected);
					if (result !== undefined) {
						expect(Number.isFinite(result)).toBe(true);
						expect(result).toBeGreaterThanOrEqual(0);
					}
				},
			),
			{ numRuns: 400 },
		);
	});
});

describe('allows_local_cache (70d3f50)', () => {
	it('never answers from the local cache for any maxAge, zero-retention or storeInCache:false request', () => {
		fc.assert(
			fc.property(
				fc.anything().filter((value) => value !== undefined),
				fc.dictionary(
					fc
						.string()
						.filter(
							(key) =>
								!/maxAge|zeroDataRetention|storeInCache/.test(key),
						),
					fc.anything(),
					{ maxKeys: 3 },
				),
				(max_age, other) => {
					expect(
						allows_local_cache({ ...other, maxAge: max_age }),
					).toBe(false);
					expect(
						allows_local_cache({}, { ...other, maxAge: max_age }),
					).toBe(false);
					expect(
						allows_local_cache({ ...other, zeroDataRetention: true }),
					).toBe(false);
					expect(
						allows_local_cache({ ...other, storeInCache: false }),
					).toBe(false);
					expect(allows_local_cache(other, undefined)).toBe(true);
					expect(
						allows_local_cache({
							...other,
							zeroDataRetention: false,
							storeInCache: true,
						}),
					).toBe(true);
				},
			),
		);
	});
});

describe('make_firecrawl_request caching (2684dc0, 70d3f50)', () => {
	const schema = v.object({
		success: v.optional(v.boolean()),
		error: v.optional(v.nullable(v.string())),
		data: v.optional(v.unknown()),
	});
	it('commits a response to the cache only when it validated, reports no failure and passes cache_if', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					fc.record(
						{
							success: fc.oneof(fc.boolean(), fc.constant(undefined)),
							error: fc.oneof(
								fc.string(),
								fc.constant(null),
								fc.constant(undefined),
							),
							data: fc.anything(),
						},
						{ requiredKeys: [] },
					),
					fc.anything(),
				),
				fc.boolean(),
				async (body, accept) => {
					http.calls = 0;
					commit_mock.mockClear();
					http.impl = async () => body;
					const parsed = v.safeParse(schema, body);
					const result = await make_firecrawl_request(
						'firecrawl',
						'https://api.firecrawl.dev/v2/scrape',
						'fixture-key',
						{ url: 'https://example.test' },
						5000,
						schema,
						undefined,
						{ cacheable: true, cache_if: () => accept },
					).then(
						() => true,
						() => false,
					);
					expect(result).toBe(parsed.success);
					const failed =
						parsed.success &&
						((body as { success?: unknown }).success === false ||
							Boolean((body as { error?: unknown }).error));
					expect(commit_mock).toHaveBeenCalledTimes(
						parsed.success && !failed && accept ? 1 : 0,
					);
				},
			),
			{ numRuns: 150 },
		);
	});
});
