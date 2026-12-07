import * as v from 'valibot';
import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { create_error_response } from './errors.js';
import { reset_http_cache } from './http_cache.js';
import { provider_json_request } from './provider_request.js';
import {
	get_response_metadata,
	set_response_metadata,
} from './response_metadata.js';
import { ErrorType, ProviderError } from './types.js';

// Property tests for the one request path the simple providers share
// (2684dc0, 4eb4245, 70d3f50): a body is replayed only after it passed
// the schema, was mapped and was judged complete; a replay is marked
// and carries no usage; and a failure of the mapping says what the
// operation was and nothing the provider or the code threw.

const fetch_mock = vi.fn();
const schema = v.object({ value: v.number() });
const URL_OF = 'https://api.example.test/v1/search';

beforeEach(() => {
	fetch_mock.mockReset();
	vi.stubGlobal('fetch', fetch_mock);
	process.env.RETRIEVER_HTTP_CACHE_BYTES = '1000000';
	process.env.RETRIEVER_HTTP_CACHE_TTL_MS = '600000';
	reset_http_cache();
});
afterEach(() => {
	vi.unstubAllGlobals();
	delete process.env.RETRIEVER_HTTP_CACHE_BYTES;
	delete process.env.RETRIEVER_HTTP_CACHE_TTL_MS;
	reset_http_cache();
});

const json_response = (text: string, status = 200) =>
	new Response(text, {
		status,
		headers: { 'content-type': 'application/json' },
	});

const call = (
	map: (data: { value: number }) => unknown,
	options: {
		cacheable?: boolean;
		cache_if?: (result: never, data: { value: number }) => boolean;
		operation?: string;
	} = {},
) =>
	provider_json_request(
		'tavily',
		{
			url: URL_OF,
			headers: { authorization: 'Bearer test' },
			timeout_ms: 5000,
			max_retries: 0,
			schema,
			operation: options.operation ?? 'search',
			...(options.cacheable === undefined
				? {}
				: { cacheable: options.cacheable }),
			...(options.cache_if
				? { cache_if: options.cache_if as never }
				: {}),
		},
		map as never,
	) as Promise<{ n: number }>;

const caught = async (promise: Promise<unknown>) => {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	return undefined;
};

describe('provider_json_request cache', () => {
	// A body is one of: a good number, a number the caller judges
	// incomplete (odd), a body the schema refuses, or text that is not JSON.
	const body = fc.oneof(
		fc.integer({ min: 0, max: 9 }).map((value) => ({
			kind: 'number' as const,
			value,
			text: JSON.stringify({ value }),
		})),
		fc.constantFrom(
			{ kind: 'schema' as const, text: '{"value":"x"}' },
			{ kind: 'schema' as const, text: '{}' },
			{ kind: 'text' as const, text: 'not json' },
		),
	);

	it('replays a body only if it passed the schema and the caller judged it complete', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(body, { minLength: 1, maxLength: 8 }),
				fc.integer({ min: 1, max: 8 }),
				async (bodies, calls) => {
					reset_http_cache();
					fetch_mock.mockReset();
					let next = 0;
					fetch_mock.mockImplementation(async () =>
						json_response(bodies[next++ % bodies.length].text),
					);
					let cached: number | undefined;
					let expected_fetches = 0;
					for (let attempt = 0; attempt < calls; attempt++) {
						const outcome = await caught(
							call((data) => ({ n: data.value }), {
								cache_if: (_result, data) => data.value % 2 === 0,
							}),
						);
						if (cached !== undefined) {
							// Served from the cache: it succeeds with no new request.
							expect(outcome).toBeUndefined();
							continue;
						}
						expected_fetches++;
						const used =
							bodies[(expected_fetches - 1) % bodies.length];
						if (used.kind !== 'number') {
							expect(outcome).toBeInstanceOf(ProviderError);
						} else {
							expect(outcome).toBeUndefined();
							if (used.value % 2 === 0) cached = used.value;
						}
					}
					expect(fetch_mock).toHaveBeenCalledTimes(expected_fetches);
				},
			),
			{ numRuns: 150 },
		);
	});

	it('marks a replay as cached and drops the usage it carried, and a fresh result keeps it', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 9 }),
				fc.integer({ min: 1, max: 5 }),
				async (value, replays) => {
					reset_http_cache();
					fetch_mock.mockReset();
					fetch_mock.mockImplementation(async () =>
						json_response(
							JSON.stringify({ value, usage: { credits: 3 } }),
						),
					);
					const run = () =>
						call((data) => {
							const result = { n: data.value };
							set_response_metadata(
								result,
								{ usage: { credits: 3 } },
								'tavily',
							);
							return result;
						});
					const fresh = await run();
					expect(get_response_metadata(fresh)?.usage).toEqual({
						credits: 3,
					});
					expect(
						get_response_metadata(fresh)?.cached,
					).toBeUndefined();
					for (let index = 0; index < replays; index++) {
						const replay = await run();
						expect(replay.n).toBe(value);
						expect(get_response_metadata(replay)?.cached).toBe(true);
						expect(
							get_response_metadata(replay)?.usage,
						).toBeUndefined();
					}
					expect(fetch_mock).toHaveBeenCalledTimes(1);
				},
			),
			{ numRuns: 60 },
		);
	});

	it('never replays a call that is not cacheable, or whose mapping failed', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(
					'not_cacheable',
					'map_throws',
					'cache_if_false',
				),
				fc.integer({ min: 2, max: 5 }),
				async (kind, calls) => {
					reset_http_cache();
					fetch_mock.mockReset();
					fetch_mock.mockImplementation(async () =>
						json_response('{"value":4}'),
					);
					for (let index = 0; index < calls; index++) {
						if (kind === 'not_cacheable')
							await call((data) => ({ n: data.value }), {
								cacheable: false,
							});
						else if (kind === 'map_throws')
							expect(
								await caught(
									call(() => {
										throw new TypeError('mapping broke');
									}),
								),
							).toBeInstanceOf(ProviderError);
						else
							await call((data) => ({ n: data.value }), {
								cache_if: () => false,
							});
					}
					expect(fetch_mock).toHaveBeenCalledTimes(calls);
				},
			),
			{ numRuns: 40 },
		);
	});
});

describe('provider_json_request failures', () => {
	const marker = 'SECRETMARK';

	it('names the operation and nothing the failure carried', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.stringMatching(/^[a-z]{1,12}( [a-z]{1,12}){0,2}$/),
				fc.constantFrom(
					'type_error',
					'plain_error',
					'string',
					'object',
				),
				async (operation, thrown_kind) => {
					reset_http_cache();
					fetch_mock.mockReset();
					fetch_mock.mockImplementation(async () =>
						json_response('{"value":1}'),
					);
					const thrown: unknown =
						thrown_kind === 'type_error'
							? new TypeError(marker)
							: thrown_kind === 'plain_error'
								? Object.assign(new Error(marker), {
										code: 'ECODE',
										body: marker,
									})
								: thrown_kind === 'string'
									? marker
									: { message: marker };
					const failure = await caught(
						call(
							() => {
								throw thrown;
							},
							{ operation },
						),
					);
					expect(failure).toBeInstanceOf(ProviderError);
					const error = failure as ProviderError;
					expect(error.type).toBe(ErrorType.API_ERROR);
					expect(error.message).toBe('Failed to ' + operation);
					expect(error.details).toEqual({ retryable: false });
					expect(JSON.stringify(error)).not.toContain(marker);
					expect(create_error_response(error).error).not.toContain(
						marker,
					);
					// The original stays available to a debugger, not to a client.
					expect(Object.keys(error)).not.toContain('cause');
					expect((error as { cause?: unknown }).cause).toBe(thrown);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('reports a deadline or a cancellation as that, not as a failed operation', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom('TimeoutError', 'AbortError'),
				async (name) => {
					reset_http_cache();
					fetch_mock.mockReset();
					fetch_mock.mockImplementation(async () =>
						json_response('{"value":1}'),
					);
					const failure = (await caught(
						call(() => {
							throw Object.assign(new Error(marker), { name });
						}),
					)) as ProviderError;
					expect(failure).toBeInstanceOf(ProviderError);
					expect(failure.message).toBe(
						name === 'TimeoutError'
							? 'Operation timed out'
							: 'Operation cancelled',
					);
					expect(failure.details).toEqual({
						retryable: false,
						cause: name === 'TimeoutError' ? 'timeout' : 'cancelled',
					});
					expect(failure.message).not.toContain(marker);
				},
			),
			{ numRuns: 20 },
		);
	});

	it('refuses a malformed body without a retry and without echoing it', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(
					'{"value":"' + marker + '"}',
					'{"other":"' + marker + '"}',
					'[' + JSON.stringify(marker) + ']',
					'null',
					'"' + marker + '"',
				),
				async (text) => {
					reset_http_cache();
					fetch_mock.mockReset();
					fetch_mock.mockImplementation(async () =>
						json_response(text),
					);
					const failure = (await caught(
						call((data) => ({ n: data.value })),
					)) as ProviderError;
					expect(failure).toBeInstanceOf(ProviderError);
					expect(failure.message).toBe('Malformed tavily response');
					expect(failure.details).toMatchObject({ retryable: false });
					expect(JSON.stringify(failure)).not.toContain(marker);
					expect(fetch_mock).toHaveBeenCalledTimes(1);
				},
			),
			{ numRuns: 30 },
		);
	});
});
