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
	MAX_HTTP_RESPONSE_BYTES,
	rate_limit_reset_details,
	retry_after_details,
} from './http.js';
import {
	commit_cached_response,
	reset_http_cache,
	was_served_from_cache,
} from './http_cache.js';
import { create_error_response } from './errors.js';
import {
	consume_response_bytes,
	MAX_REQUEST_RESPONSE_BYTES,
	run_with_request_context,
} from './request_context.js';
import { ErrorType, ProviderError } from './types.js';

// Property tests for the rules behind past fixes in http_json:
// 3bf71aa and 65977a9 (bounded, budgeted body reads, Retry-After),
// 8e625ab (no endpoint paths or raw bodies in errors), 4eb4245 (only
// structured fields classify an error, a 5xx stays transient, a
// discarded body returns its budget), 2684dc0 (redirects are never
// followed, a 403 is an entitlement only when the provider says so,
// a body is cached only after the caller validated it) and 70d3f50
// (X-RateLimit-Reset is read only when it means one thing).

const fetch_mock = vi.fn();
const encoder = new TextEncoder();

beforeEach(() => {
	fetch_mock.mockReset();
	vi.stubGlobal('fetch', fetch_mock);
	reset_http_cache();
});

afterEach(() => {
	vi.unstubAllGlobals();
	delete process.env.RETRIEVER_HTTP_CACHE_BYTES;
	delete process.env.RETRIEVER_HTTP_CACHE_TTL_MS;
	reset_http_cache();
});

const split_at = (bytes: Uint8Array, cuts: number[]) => {
	const points = [
		...new Set(cuts.map((cut) => cut % (bytes.length + 1))),
	].sort((left, right) => left - right);
	const chunks: Uint8Array[] = [];
	let start = 0;
	for (const point of [...points, bytes.length]) {
		if (point > start) chunks.push(bytes.slice(start, point));
		start = Math.max(start, point);
	}
	return chunks;
};

const response_of = (
	body: string | Uint8Array,
	cuts: number[] = [],
	init: ResponseInit = { status: 200 },
) => {
	const bytes =
		typeof body === 'string' ? encoder.encode(body) : body;
	const chunks = split_at(bytes, cuts);
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(chunk);
				controller.close();
			},
		}),
		init,
	);
};

const caught = async (promise: Promise<unknown>) => {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error('expected the call to fail');
};

const cuts_arbitrary = fc.array(fc.nat(), { maxLength: 8 });

describe('retry_after_details', () => {
	it('never yields an invalid date, a past delay or a throw', () => {
		// Rule: an upstream delay is either representable, a later
		// instant than now, or disables retry; it never disappears into
		// an Invalid Date or overflows into an immediate timer.
		const now = Date.UTC(2026, 10, 20);
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ unit: 'binary' }),
					fc.stringMatching(/^\s*\d{1,40}\s*$/),
					fc
						.date({ noInvalidDate: true })
						.map((date) => date.toUTCString()),
					fc.constant(null),
				),
				(value) => {
					const details = retry_after_details(value, now);
					if (details.reset_time) {
						expect(
							Number.isFinite(details.reset_time.getTime()),
						).toBe(true);
					}
					if (value && /^\s*\d+\s*$/.test(value)) {
						const seconds = Number(value.trim());
						if (details.reset_time)
							expect(details.reset_time.getTime()).toBe(
								now + seconds * 1000,
							);
						else expect(details).toEqual({ retryable: false });
					}
				},
			),
			{ numRuns: 300 },
		);
	});

	it('turns every unrepresentable delta into retryable: false', () => {
		const now = Date.UTC(2026, 10, 20);
		fc.assert(
			fc.property(
				fc.bigInt({
					min:
						BigInt(Math.ceil((8_640_000_000_000_000 - now) / 1000)) +
						1n,
					max: 10n ** 40n,
				}),
				(seconds) => {
					expect(
						retry_after_details(seconds.toString(), now),
					).toEqual({
						retryable: false,
					});
				},
			),
		);
	});
});

describe('rate_limit_reset_details', () => {
	const now = Date.UTC(2026, 10, 20, 12, 0, 0);
	const now_s = Math.floor(now / 1000);
	const second_values = fc.oneof(
		fc.integer({ min: 0, max: 100_000 }),
		fc.integer({ min: now_s - 5, max: now_s + 100_000 }),
	);

	// An independent reading of the documented rule.
	const model = (resets: number[], remaining?: number[]) => {
		let seconds = resets[0];
		if (resets.length > 1) {
			if (!remaining || remaining.length !== resets.length)
				return undefined;
			const spent = resets.filter(
				(_, index) => remaining[index] === 0,
			);
			seconds = spent.length
				? Math.max(...spent)
				: Math.min(...resets);
		}
		if (seconds <= 86_400) return now + seconds * 1000;
		return seconds >= now_s && seconds <= now_s + 86_400
			? seconds * 1000
			: undefined;
	};

	it('agrees with the documented reading for every window layout', () => {
		fc.assert(
			fc.property(
				fc.array(second_values, { minLength: 1, maxLength: 4 }),
				fc.array(fc.constantFrom(0, 1, 7, 1000), {
					minLength: 0,
					maxLength: 5,
				}),
				fc.boolean(),
				(resets, remaining, drop_remaining) => {
					const header = resets.join(', ');
					const remaining_header = drop_remaining
						? null
						: remaining.join(',');
					const actual = rate_limit_reset_details(
						header,
						remaining_header,
						now,
					).reset_time?.getTime();
					expect(actual).toBe(
						model(resets, drop_remaining ? undefined : remaining),
					);
				},
			),
			{ numRuns: 400 },
		);
	});

	it('never reports a reset later than a day or in the far past', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ unit: 'binary' }),
					fc
						.array(fc.nat({ max: 2 ** 40 }), { maxLength: 4 })
						.map((values) => values.join(',')),
				),
				fc.option(fc.string({ unit: 'binary' }), { nil: null }),
				(value, remaining) => {
					const reset = rate_limit_reset_details(
						value,
						remaining,
						now,
					).reset_time;
					if (reset) {
						expect(reset.getTime()).toBeGreaterThanOrEqual(
							now - 1000,
						);
						expect(reset.getTime()).toBeLessThanOrEqual(
							now + 86_400_000,
						);
					}
				},
			),
			{ numRuns: 400 },
		);
	});
});

describe('http_json bounded body reads', () => {
	it('returns the same value however the bytes are chunked', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.jsonValue({ depthSize: 'small' }),
				fc.string({ unit: 'grapheme' }),
				cuts_arbitrary,
				async (value, text, cuts) => {
					const body = JSON.stringify({ value, text });
					fetch_mock.mockImplementation(async () =>
						response_of(body, cuts),
					);
					expect(
						await http_json('tavily', 'https://api.test/x'),
					).toEqual(JSON.parse(body));
				},
			),
			{ numRuns: 150 },
		);
	});

	it('accepts a body of up to the limit and refuses one byte more', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 2, max: 400 }),
				fc.integer({ min: 1, max: 400 }),
				cuts_arbitrary,
				async (size, limit, cuts) => {
					const body = '"' + 'a'.repeat(size - 2) + '"';
					fetch_mock.mockImplementation(async () =>
						response_of(body, cuts),
					);
					const call = http_json('tavily', 'https://api.test/x', {
						max_response_bytes: limit,
					});
					if (size <= limit) {
						expect(await call).toBe(body.slice(1, -1));
					} else {
						const error = await caught(call);
						expect(error).toBeInstanceOf(ProviderError);
						expect((error as ProviderError).details).toMatchObject({
							cause: 'response_too_large',
							retryable: false,
						});
					}
				},
			),
			{ numRuns: 200 },
		);
	});

	it('returns the aggregate byte budget of a body it discards', async () => {
		// 4eb4245: one oversized body must not fail every later call.
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 3, max: 200 }),
				fc.integer({ min: 1, max: 50 }),
				async (size, limit) => {
					fc.pre(size > limit);
					fetch_mock.mockImplementation(async () =>
						response_of('"' + 'a'.repeat(size - 2) + '"', [
							1,
							Math.floor(size / 2),
						]),
					);
					await run_with_request_context(undefined, async () => {
						await caught(
							http_json('tavily', 'https://api.test/x', {
								max_response_bytes: limit,
							}),
						);
						// Nothing stays charged: the whole budget is free again.
						expect(() =>
							consume_response_bytes(MAX_REQUEST_RESPONSE_BYTES),
						).not.toThrow();
					});
				},
			),
			{ numRuns: 100 },
		);
	});

	it('rejects every max_response_bytes outside 1 byte to 25 MiB before any fetch', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					fc.integer({ min: -1000, max: 0 }),
					fc.integer({
						min: MAX_HTTP_RESPONSE_BYTES + 1,
						max: Number.MAX_SAFE_INTEGER,
					}),
					fc.double({ noInteger: true }),
					fc.constantFrom(NaN, Infinity, -Infinity),
				),
				async (limit) => {
					fetch_mock.mockClear();
					await expect(
						http_json('tavily', 'https://api.test/x', {
							max_response_bytes: limit,
						}),
					).rejects.toBeInstanceOf(RangeError);
					expect(fetch_mock).not.toHaveBeenCalled();
				},
			),
			{ numRuns: 100 },
		);
	});

	it('never hands back unparseable text as if it were the answer', async () => {
		// 3bf71aa: a 2xx body that is not JSON used to come back raw.
		await fc.assert(
			fc.asyncProperty(
				fc
					.string({ unit: 'binary', maxLength: 60 })
					.filter((text) => {
						try {
							JSON.parse(text);
							return false;
						} catch {
							return true;
						}
					}),
				async (text) => {
					fetch_mock.mockImplementation(async () =>
						response_of(text),
					);
					const error = await caught(
						http_json('tavily', 'https://api.test/x'),
					);
					expect(error).toBeInstanceOf(ProviderError);
					expect((error as ProviderError).details).toMatchObject({
						cause: 'invalid_json',
						retryable: false,
					});
				},
			),
			{ numRuns: 150 },
		);
	});
});

describe('http_json redirects', () => {
	it('never follows a redirect and never retries one', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(301, 302, 303, 307, 308),
				fc.webUrl(),
				async (status, location) => {
					fetch_mock.mockReset();
					fetch_mock.mockImplementation(
						async () =>
							new Response(null, { status, headers: { location } }),
					);
					const error = await caught(
						http_json('firecrawl', 'https://api.test/v2/scrape', {
							method: 'POST',
							headers: { authorization: 'Bearer fixture-key' },
							body: '{}',
						}),
					);
					expect(error).toBeInstanceOf(ProviderError);
					expect((error as ProviderError).details).toMatchObject({
						status,
						cause: 'redirect',
						retryable: false,
					});
					expect(fetch_mock).toHaveBeenCalledTimes(1);
					expect(fetch_mock.mock.calls[0][1].redirect).toBe('manual');
				},
			),
			{ numRuns: 60 },
		);
	});

	it('asks fetch not to follow redirects on every successful call too', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom('GET', 'POST', 'PUT', 'DELETE'),
				async (method) => {
					fetch_mock.mockReset();
					fetch_mock.mockImplementation(async () =>
						response_of('{}'),
					);
					await http_json('exa', 'https://api.test/x', { method });
					expect(fetch_mock.mock.calls[0][1].redirect).toBe('manual');
				},
			),
		);
	});
});

describe('http_json error classification', () => {
	const entitlement_words = fc.constantFrom(
		'forbidden',
		'not authorized',
		'upgrade your plan',
		'requires a paid plan',
		'subscription expired',
		'insufficient permissions',
		'entitlement missing',
		'not.subscribed',
	);
	const neutral_text = fc.string({
		unit: 'grapheme-ascii',
		maxLength: 30,
	});
	const failure = async (
		status: number,
		body: string,
		url = 'https://api.test/v1/token-in-path/search?api_key=SECRETQUERY',
	) => {
		fetch_mock.mockReset();
		fetch_mock.mockImplementation(async () =>
			response_of(body, [], { status }),
		);
		return (await caught(http_json('tavily', url))) as ProviderError;
	};

	it('keeps every 5xx transient whatever the body says', async () => {
		// 4eb4245: a maintenance page that mentions upgrades or a missing
		// route must not turn a 5xx into a permanent verdict.
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 500, max: 599 }),
				fc.oneof(
					entitlement_words,
					fc.constant('Cannot GET /v1'),
					neutral_text,
				),
				fc.boolean(),
				async (status, text, structured) => {
					const body = structured
						? JSON.stringify({ message: text })
						: text;
					const error = await failure(status, body);
					expect(error.type).toBe(ErrorType.PROVIDER_ERROR);
					expect(error.details?.status).toBe(status);
					expect(error.details?.retryable).not.toBe(false);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('never reads an entitlement verdict out of a raw, unstructured body', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(400, 404, 405, 409, 410, 418, 422),
				entitlement_words,
				neutral_text,
				async (status, words, filler) => {
					// A body that is not JSON; the words alone must not classify.
					const error = await failure(
						status,
						'html ' + words + ' ' + filler,
					);
					expect(error.type).not.toBe(ErrorType.ENTITLEMENT_REQUIRED);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('calls a 403 an entitlement only when the provider says so', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					entitlement_words.map((words) => ({ words, access: true })),
					neutral_text
						.filter((text) => text.trim().length > 0)
						.filter(
							(text) =>
								!/(does not have access|not authorized|forbidden|entitlement|requires?.*plan|upgrade|subscription|insufficient permissions|option.not.in.plan|not.subscribed)/i.test(
									text,
								),
						)
						.map((words) => ({ words, access: false })),
				),
				async ({ words, access }) => {
					const error = await failure(
						403,
						JSON.stringify({ message: words }),
					);
					expect(error.type).toBe(
						access
							? ErrorType.ENTITLEMENT_REQUIRED
							: ErrorType.API_ERROR,
					);
					expect(error.details?.status).toBe(403);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('leaks neither provider text nor URL secrets into the error', async () => {
		// 3bf71aa, 8e625ab: the body, the query string and the path stay
		// out of the message, the details and the client-facing text.
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(
					400,
					401,
					402,
					403,
					404,
					409,
					422,
					429,
					500,
					503,
				),
				fc.stringMatching(/^[A-Za-z0-9]{12,24}$/),
				fc.constantFrom('json', 'text', 'nested'),
				async (status, secret, shape) => {
					const marker = 'LEAK' + secret;
					const body =
						shape === 'json'
							? JSON.stringify({ message: marker })
							: shape === 'nested'
								? JSON.stringify({
										error: { detail: { deep: marker } },
									})
								: 'plain ' + marker;
					const error = await failure(
						status,
						body,
						'https://user:pw@api.test/v1/' +
							marker +
							'/path?key=' +
							marker,
					);
					const surfaces = [
						error.message,
						JSON.stringify(error.details ?? {}),
						create_error_response(error).error,
					];
					for (const surface of surfaces)
						expect(surface).not.toContain(marker);
					if (typeof error.details?.url === 'string')
						expect(error.details.url).toBe('https://api.test');
					expect(error.message).not.toContain('[object Object]');
				},
			),
			{ numRuns: 150 },
		);
	});
});

describe('http_json cache candidates', () => {
	it('stores a body only after the caller commits it', async () => {
		// 2684dc0: an answer the caller rejects must reach the provider
		// again, never be replayed.
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.boolean(), { minLength: 1, maxLength: 7 }),
				fc.dictionary(
					fc.string({ maxLength: 6 }),
					fc.jsonValue({ depthSize: 'small' }),
					{ maxKeys: 4 },
				),
				async (commits, payload) => {
					process.env.RETRIEVER_HTTP_CACHE_BYTES = '1048576';
					reset_http_cache();
					fetch_mock.mockReset();
					fetch_mock.mockImplementation(async () =>
						response_of(JSON.stringify(payload)),
					);
					let stored = false;
					let expected_fetches = 0;
					for (const commit of commits) {
						const body = await http_json(
							'exa',
							'https://api.test/x',
							{
								cacheable: true,
							},
						);
						expect(was_served_from_cache(body)).toBe(stored);
						if (!stored) expected_fetches++;
						if (commit) {
							commit_cached_response(body);
							stored = true;
						}
						expect(fetch_mock).toHaveBeenCalledTimes(
							expected_fetches,
						);
					}
				},
			),
			{ numRuns: 100 },
		);
	});

	it('never stores a body the provider did not accept with 2xx', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(404, 409, 422),
				async (status) => {
					process.env.RETRIEVER_HTTP_CACHE_BYTES = '1048576';
					reset_http_cache();
					fetch_mock.mockReset();
					fetch_mock.mockImplementation(async () =>
						response_of('{"ok":true}', [], { status }),
					);
					for (let attempt = 0; attempt < 2; attempt++) {
						const body = await http_json(
							'exa',
							'https://api.test/x',
							{
								cacheable: true,
								expectedStatuses: [status],
							},
						);
						commit_cached_response(body);
					}
					expect(fetch_mock).toHaveBeenCalledTimes(2);
				},
			),
		);
	});
});
