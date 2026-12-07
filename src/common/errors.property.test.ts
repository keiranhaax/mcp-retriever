import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	create_error_response,
	handle_rate_limit,
	MAX_PUBLIC_ERROR_LENGTH,
	public_error_message,
	public_error_metadata,
	safe_endpoint,
	type PublicErrorKind,
} from './errors.js';
import { ErrorType, ProviderError } from './types.js';

// Property tests for the public error boundary: only bounded
// identifiers and fixed text leave the server (3bf71aa, 65977a9,
// 8e625ab, 2684dc0). Raw provider text, URL paths, queries and
// credentials never do.

const kinds: PublicErrorKind[] = [
	'authentication',
	'entitlement',
	'rate_limit',
	'timeout',
	'cancelled',
	'endpoint_mismatch',
	'bad_input',
	'storage_failure',
	'request_budget',
	'queue_full',
	'spend_cap',
	'provider_cooldown',
	'no_content',
	'no_results',
	'upstream_failure',
];
const allowed_keys = new Set([
	'kind',
	'retryable',
	'provider',
	'http_status',
	'job_id',
	'request_id',
	'reset_at',
	'retry_at',
	'trigger_status',
]);
const error_types = Object.values(ErrorType);
// Invalid Dates are rare in fc.date(), so name them.
const date_value = fc.oneof(
	fc.date({ noInvalidDate: false }),
	fc.constant(new Date(NaN)),
	fc.constantFrom(new Date(8.64e15), new Date(-8.64e15)),
);
// Exactly n UTF-16 code units; fc.string counts code points.
const exact_length = (n: number) =>
	fc
		.array(
			fc
				.integer({ min: 0, max: 0xd7ff })
				.map((unit) => String.fromCharCode(unit)),
			{ minLength: n, maxLength: n },
		)
		.map((units) => units.join(''));
const any_value = fc.oneof(
	fc.constant(undefined),
	fc.constant(null),
	fc.integer(),
	fc.double(),
	fc.string({ unit: 'binary', maxLength: 12 }),
	fc.boolean(),
	date_value,
	fc.array(fc.integer(), { maxLength: 3 }),
);
const details_arbitrary = fc.oneof(
	fc.constant(undefined),
	fc.record(
		{
			status: fc.oneof(fc.integer({ min: 0, max: 700 }), any_value),
			cause: fc.oneof(
				fc.constantFrom(
					'cancelled',
					'timeout',
					'storage',
					'request_budget',
					'concurrency_limit',
					'no_content',
					'no_results',
					'spend_cap',
					'provider_cooldown',
					'network',
				),
				any_value,
			),
			reset_time: fc.oneof(date_value, any_value),
			retry_time: fc.oneof(date_value, any_value),
			trigger_status: any_value,
			job_id: fc.oneof(fc.uuid(), exact_length(36), any_value),
			request_id: fc.oneof(
				fc.stringMatching(/^[A-Za-z0-9_-]{1,40}$/),
				fc.string({ unit: 'binary', maxLength: 20 }),
				any_value,
			),
			url: any_value,
			public: fc.boolean(),
		},
		{ requiredKeys: [] },
	),
);
const providers = fc.oneof(
	fc.constantFrom(
		'firecrawl_agent',
		'firecrawl_crawl',
		'firecrawl_extract',
		'tavily_research',
		'exa',
		'brave',
	),
	fc.string({ unit: 'binary', maxLength: 80 }),
);
const provider_error = fc
	.tuple(
		fc.constantFrom(...error_types),
		fc.string({ unit: 'binary', maxLength: 60 }),
		providers,
		details_arbitrary,
	)
	.map(
		([type, message, provider, details]) =>
			new ProviderError(
				type,
				message,
				provider,
				details as Record<string, unknown> | undefined,
			),
	);
const iso = /^[+-]?\d{4,6}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe('handle_rate_limit', () => {
	it('never throws anything but a RATE_LIMIT, whatever the reset time', () => {
		// 3bf71aa: an unrepresentable reset must fail closed, not throw a
		// RangeError out of toISOString().
		fc.assert(
			fc.property(
				date_value,
				fc.string({ unit: 'binary', maxLength: 20 }),
				(reset, provider) => {
					let caught: unknown;
					try {
						handle_rate_limit(provider, reset);
					} catch (error) {
						caught = error;
					}
					expect(caught).toBeInstanceOf(ProviderError);
					const error = caught as ProviderError;
					expect(error.type).toBe(ErrorType.RATE_LIMIT);
					if (Number.isFinite(reset.getTime())) {
						expect(error.details?.reset_time).toBe(reset);
						expect(error.message).toContain(reset.toISOString());
					} else {
						expect(error.details?.retryable).toBe(false);
						expect(error.details?.reset_time).toBeUndefined();
					}
				},
			),
			{ numRuns: 200 },
		);
	});
});

describe('public_error_metadata', () => {
	it('exposes only bounded identifiers and classifications', () => {
		fc.assert(
			fc.property(provider_error, (error) => {
				const metadata = public_error_metadata(error);
				expect(
					Object.keys(metadata).every((key) => allowed_keys.has(key)),
				).toBe(true);
				expect(kinds).toContain(metadata.kind);
				expect(typeof metadata.retryable).toBe('boolean');
				if (metadata.provider !== undefined)
					expect(metadata.provider).toMatch(/^[a-z0-9_-]{1,64}$/i);
				for (const status of [
					metadata.http_status,
					metadata.trigger_status,
				]) {
					if (status === undefined) continue;
					expect(Number.isInteger(status)).toBe(true);
					expect(status).toBeGreaterThanOrEqual(100);
					expect(status).toBeLessThanOrEqual(599);
				}
				for (const stamp of [metadata.reset_at, metadata.retry_at]) {
					if (stamp === undefined) continue;
					expect(stamp).toMatch(iso);
					expect(new Date(stamp).toISOString()).toBe(stamp);
				}
				if (metadata.job_id !== undefined) {
					expect(metadata.job_id).toMatch(
						/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
					);
					expect([
						'firecrawl_agent',
						'firecrawl_crawl',
						'firecrawl_extract',
					]).toContain(metadata.provider);
				}
				if (metadata.request_id !== undefined) {
					expect(metadata.request_id).toMatch(
						/^[A-Za-z0-9_-]{1,200}$/,
					);
					expect(metadata.provider).toBe('tavily_research');
				}
			}),
			{ numRuns: 600 },
		);
	});

	it('exposes a job or request id only when it is well formed', () => {
		// 3bf71aa, c188f5d: recovery ids are echoed to the client, so only
		// a UUID job id and a short safe request id may pass.
		fc.assert(
			fc.property(
				fc.constantFrom(
					'firecrawl_agent',
					'firecrawl_crawl',
					'firecrawl_extract',
					'tavily_research',
					'exa',
				),
				fc.oneof(
					fc.uuid(),
					exact_length(36),
					fc.string({ unit: 'binary', maxLength: 40 }),
				),
				(provider, id) => {
					const metadata = public_error_metadata(
						new ProviderError(
							ErrorType.PROVIDER_ERROR,
							'x',
							provider,
							{
								job_id: id,
								request_id: id,
							},
						),
					);
					const job_ok =
						provider.startsWith('firecrawl_') &&
						/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
							id,
						);
					const request_ok =
						provider === 'tavily_research' &&
						/^[A-Za-z0-9_-]{1,200}$/.test(id);
					expect(metadata.job_id).toBe(job_ok ? id : undefined);
					expect(metadata.request_id).toBe(
						request_ok ? id : undefined,
					);
				},
			),
			{ numRuns: 300 },
		);
	});

	it('never calls an empty outcome retryable', () => {
		// 2684dc0: asking again returns the same nothing.
		fc.assert(
			fc.property(
				fc.constantFrom(...error_types),
				fc.constantFrom('no_content', 'no_results'),
				fc.integer({ min: 100, max: 599 }),
				(type, cause, status) => {
					const metadata = public_error_metadata(
						new ProviderError(type, 'x', 'exa', { cause, status }),
					);
					expect(metadata.kind).toBe(cause);
					expect(metadata.retryable).toBe(false);
				},
			),
		);
	});

	it('ignores every status outside 100 to 599 and every non-integer one', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.integer({ min: -1000, max: 99 }),
					fc.integer({ min: 600, max: 100000 }),
					fc.double({ noInteger: true }),
					fc.constantFrom(NaN, Infinity),
				),
				(status) => {
					const metadata = public_error_metadata(
						new ProviderError(ErrorType.API_ERROR, 'x', 'exa', {
							status,
						}),
					);
					expect(metadata.http_status).toBeUndefined();
				},
			),
		);
	});

	it('classifies a plain Error only by its name', () => {
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', maxLength: 30 }),
				(message) => {
					expect(public_error_metadata(new Error(message)).kind).toBe(
						'upstream_failure',
					);
					const timeout = new DOMException(message, 'TimeoutError');
					expect(public_error_metadata(timeout).kind).toBe('timeout');
				},
			),
		);
	});
});

describe('create_error_response', () => {
	it('keeps provider text, caller input and URL parts out of the reply', () => {
		// 65977a9, 2684dc0: a message nobody allowlisted, the path or
		// query of a URL and its credentials never reach the client.
		fc.assert(
			fc.property(
				fc.constantFrom(...error_types),
				fc.stringMatching(/^[A-Za-z0-9]{10,24}$/),
				fc.constantFrom(null, 400, 403, 429, 500, 503),
				(type, secret, status) => {
					const marker = 'ZZ' + secret;
					const error = new ProviderError(
						type,
						'Failure ' + marker + ' at /v1/' + marker,
						'exa',
						{
							status: status ?? undefined,
							url:
								'https://user:' +
								marker +
								'@api.test/v1/' +
								marker +
								'?key=' +
								marker +
								'#' +
								marker,
							response: marker,
							request_body: marker,
						},
					);
					const text = create_error_response(error).error;
					expect(text).not.toContain(marker);
					expect(text).not.toContain('user:');
					expect(text).not.toContain('/v1/');
					expect(public_error_message(error)).not.toContain(marker);
				},
			),
			{ numRuns: 200 },
		);
	});

	it('is never longer than the public limit, recovery hints included', () => {
		// A message marked public is shown verbatim, so only the cap
		// keeps it, and the recovery hint after it, within the limit.
		const long_public_error = fc
			.tuple(
				fc.constantFrom(...error_types),
				fc.string({
					unit: 'binary',
					minLength: 900,
					maxLength: 3000,
				}),
				fc.constantFrom(
					'firecrawl_agent',
					'firecrawl_crawl',
					'tavily_research',
				),
				fc.uuid(),
				fc.stringMatching(/^[A-Za-z0-9_-]{1,200}$/),
			)
			.map(
				([type, message, provider, job_id, request_id]) =>
					new ProviderError(type, message, provider, {
						public: true,
						job_id,
						request_id,
					}),
			);
		fc.assert(
			fc.property(
				fc.oneof(provider_error, long_public_error),
				fc.boolean(),
				(error, include_recovery) => {
					const text = create_error_response(error, {
						include_recovery,
					}).error;
					expect(typeof text).toBe('string');
					expect(text.length).toBeLessThanOrEqual(
						MAX_PUBLIC_ERROR_LENGTH,
					);
				},
			),
			{ numRuns: 400 },
		);
	});

	it('says nothing of an error that is not a ProviderError', () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^[A-Za-z0-9]{10,24}$/),
				fc.constantFrom(
					'Error',
					'RangeError',
					'SyntaxError',
					'Custom',
				),
				(secret, name) => {
					const error = new Error('boom ' + secret);
					error.name = name;
					expect(create_error_response(error).error).not.toContain(
						secret,
					);
					expect(
						create_error_response('boom ' + secret).error,
					).not.toContain(secret);
				},
			),
		);
	});
});

describe('safe_endpoint', () => {
	it('keeps the origin and nothing else of any URL', () => {
		// 8e625ab: query strings leaked; later, paths too (they can hold
		// bearer tokens).
		fc.assert(
			fc.property(
				fc.oneof(
					fc.webUrl({
						withQueryParameters: true,
						withFragments: true,
					}),
					fc
						.tuple(
							fc.constantFrom('http', 'https'),
							fc.stringMatching(/^[a-z0-9]{1,12}$/),
							fc.stringMatching(/^[a-z0-9]{1,12}$/),
							fc.string({ unit: 'grapheme-ascii', maxLength: 30 }),
						)
						.map(
							([scheme, user, host, rest]) =>
								scheme +
								'://' +
								user +
								':pw@' +
								host +
								'.test/' +
								rest,
						),
					fc.string({ unit: 'binary', maxLength: 40 }),
				),
				(url) => {
					const safe = safe_endpoint(url);
					if (safe !== '[redacted endpoint]') {
						expect(safe).not.toMatch(/[@?#\s]/);
						expect(safe).toMatch(/^https?:\/\/[^/]+$/);
						expect(safe).toBe(new URL(url).origin.slice(0, 256));
					}
				},
			),
			{ numRuns: 300 },
		);
	});
});
