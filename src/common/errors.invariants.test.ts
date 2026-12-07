import fc from 'fast-check';
import * as v from 'valibot';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	create_error_response,
	handle_provider_error,
	handle_rate_limit,
	input_error,
	local_fetch_error,
	MAX_PUBLIC_ERROR_LENGTH,
	public_error_message,
	public_error_metadata,
	retention_error,
	safe_endpoint,
	sanitize_query,
	with_cause,
	type LocalFetchFailure,
	type PublicErrorKind,
	type PublicErrorMetadata,
} from './errors.js';
import {
	search_read_data_schema,
	type SearchReadResult,
} from './search_read_result.js';
import {
	error_metadata_schema,
	output_schema,
	tool_error,
} from './tool_output.js';
import { ErrorType, ProviderError } from './types.js';

// Invariants of the public error boundary. Each property runs a fixed
// number of cases from a fixed seed; set INVARIANT_SEED and
// INVARIANT_SCALE to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);
const config = { numRuns: 500 * scale, seed };

beforeEach(() => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
});

// ---- Compile-time invariants (PROVED by the type checker; vp check).
type Same<A, B> = [A] extends [B]
	? [B] extends [A]
		? true
		: never
	: never;
// The kinds the metadata type, the output schema and the search-and-read
// source schema accept are one and the same set.
type SchemaKind = v.InferOutput<typeof error_metadata_schema>['kind'];
type SourceKind = NonNullable<
	SearchReadResult['sources'][number]['error']
>['kind'];
export const kinds_agree: [
	Same<SchemaKind, PublicErrorKind>,
	Same<SourceKind, PublicErrorKind>,
] = [true, true];
// The schema's metadata object accepts every PublicErrorMetadata.
export const metadata_assignable: PublicErrorMetadata extends v.InferOutput<
	typeof error_metadata_schema
>
	? true
	: never = true;
// handle_provider_error and handle_rate_limit never return.
export const never_returns: [
	ReturnType<typeof handle_provider_error>,
	ReturnType<typeof handle_rate_limit>,
] extends [never, never]
	? true
	: never = true;
// Referenced so the exports above are used and type-checked.
void search_read_data_schema;

const kinds = new Set<PublicErrorKind>([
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
]);
const SECRET = 'SECRET.7f3a9c';

const error_type = fc.constantFrom(...Object.values(ErrorType));
const provider = fc.oneof(
	fc.constantFrom(
		'tavily',
		'firecrawl_agent',
		'firecrawl_crawl',
		'firecrawl_extract',
		'tavily_research',
		'brave',
		'a-b_c',
	),
	fc.string({ maxLength: 20 }),
);
const cause = fc.constantFrom(
	undefined,
	'timeout',
	'cancelled',
	'storage',
	'request_budget',
	'concurrency_limit',
	'no_content',
	'no_results',
	'spend_cap',
	'provider_cooldown',
	'unsafe_url',
	'other',
);
const dates = fc.oneof(
	fc.date({ noInvalidDate: false }),
	fc.constant('2026-01-01'),
	fc.integer(),
	fc.constant(undefined),
);
const details = fc.oneof(
	fc.constant(undefined),
	fc.constant(null),
	fc.string(),
	fc.array(fc.anything(), { maxLength: 3 }),
	fc.record(
		{
			status: fc.oneof(
				fc.integer({ min: 0, max: 700 }),
				fc.double(),
				fc.string(),
				fc.constant(null),
			),
			cause,
			retryable: fc.boolean(),
			reset_time: dates,
			retry_time: dates,
			trigger_status: fc.oneof(
				fc.integer({ min: 0, max: 700 }),
				fc.string(),
			),
			job_id: fc.oneof(fc.uuid(), fc.string({ maxLength: 40 })),
			request_id: fc.oneof(
				fc.stringMatching(/^[A-Za-z0-9_-]{1,40}$/),
				fc.string({ maxLength: 40 }),
			),
			url: fc.oneof(
				fc.constantFrom(
					`https://user:${SECRET}@api.test:8443/v1/${SECRET}?key=${SECRET}#${SECRET}`,
					'ftp://x',
					'not a url',
				),
				fc.string(),
			),
		},
		{ requiredKeys: [] },
	),
);
const provider_error = fc
	.tuple(
		error_type,
		fc.oneof(
			fc.string({ maxLength: 60 }),
			fc.constant(`boom ${SECRET}`),
		),
		provider,
		details,
	)
	.map(
		([type, message, name, extra]) =>
			new ProviderError(type, message, name, extra),
	);

describe('public_error_metadata invariants', () => {
	// TESTED: 500 random ProviderErrors (arbitrary details of every
	// shape) and 500 arbitrary values. The result is always a member of
	// the public schema, with only bounded, well-formed fields.
	it('is total and always yields schema-valid, bounded metadata', () => {
		const check = (error: unknown) => {
			const metadata = public_error_metadata(error);
			expect(kinds.has(metadata.kind)).toBe(true);
			expect(typeof metadata.retryable).toBe('boolean');
			expect(
				v.safeParse(error_metadata_schema, metadata).success,
			).toBe(true);
			if (metadata.provider !== undefined)
				expect(metadata.provider).toMatch(/^[a-z0-9_-]{1,64}$/i);
			for (const status of [
				metadata.http_status,
				metadata.trigger_status,
			])
				if (status !== undefined) {
					expect(Number.isInteger(status)).toBe(true);
					expect(status).toBeGreaterThanOrEqual(100);
					expect(status).toBeLessThanOrEqual(599);
				}
			for (const when of [metadata.reset_at, metadata.retry_at])
				if (when !== undefined)
					expect(new Date(when).toISOString()).toBe(when);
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
				expect(metadata.provider).toBe('tavily_research');
				expect(metadata.request_id).toMatch(/^[a-z0-9_-]{1,200}$/i);
			}
			if (
				metadata.kind === 'no_content' ||
				metadata.kind === 'no_results'
			)
				expect(metadata.retryable).toBe(false);
			expect(JSON.parse(JSON.stringify(metadata))).toEqual(metadata);
		};
		fc.assert(fc.property(provider_error, check), config);
		fc.assert(fc.property(fc.anything(), check), config);
	});

	// PROVED by enumeration of every (ErrorType x cause) pair that the
	// classifier reads: each combination maps to a kind in the set, and
	// the cause takes priority over the type in the documented order.
	it('classifies every error type and cause combination', () => {
		const causes = [
			undefined,
			'timeout',
			'cancelled',
			'storage',
			'request_budget',
			'concurrency_limit',
			'no_content',
			'no_results',
			'spend_cap',
			'provider_cooldown',
			'x',
		];
		const expected: Record<string, PublicErrorKind> = {
			timeout: 'timeout',
			cancelled: 'cancelled',
			storage: 'storage_failure',
			request_budget: 'request_budget',
			concurrency_limit: 'queue_full',
			no_content: 'no_content',
			no_results: 'no_results',
			spend_cap: 'spend_cap',
			provider_cooldown: 'provider_cooldown',
		};
		const by_type: Record<ErrorType, PublicErrorKind> = {
			[ErrorType.ENTITLEMENT_REQUIRED]: 'entitlement',
			[ErrorType.ENDPOINT_NOT_FOUND]: 'endpoint_mismatch',
			[ErrorType.RATE_LIMIT]: 'rate_limit',
			[ErrorType.INVALID_INPUT]: 'bad_input',
			[ErrorType.API_ERROR]: 'upstream_failure',
			[ErrorType.PROVIDER_ERROR]: 'upstream_failure',
		};
		for (const type of Object.values(ErrorType))
			for (const c of causes) {
				const metadata = public_error_metadata(
					new ProviderError(type, 'm', 'p', c ? { cause: c } : {}),
				);
				expect(metadata.kind, `${type}/${c}`).toBe(
					c && c in expected ? expected[c] : by_type[type],
				);
			}
		// A bare status classifies when the type does not.
		for (const [status, kind] of [
			[401, 'authentication'],
			[402, 'entitlement'],
			[429, 'rate_limit'],
			[408, 'timeout'],
			[504, 'timeout'],
			[400, 'bad_input'],
			[422, 'bad_input'],
			[403, 'upstream_failure'],
			[500, 'upstream_failure'],
		] as const)
			expect(
				public_error_metadata(
					new ProviderError(ErrorType.API_ERROR, 'm', 'p', {
						status,
					}),
				).kind,
				String(status),
			).toBe(kind);
	});

	// TESTED: abort and timeout errors that are not ProviderErrors keep
	// their meaning, and nothing else is guessed from a message.
	it('reads only the name of a foreign error, never its message', () => {
		fc.assert(
			fc.property(
				fc.string({ maxLength: 40 }),
				fc.constantFrom(
					'Error',
					'TypeError',
					'AbortError',
					'TimeoutError',
					'X',
				),
				(message, name) => {
					const error = Object.assign(new Error(message), { name });
					const expected =
						name === 'TimeoutError'
							? 'timeout'
							: name === 'AbortError'
								? 'cancelled'
								: 'upstream_failure';
					expect(public_error_metadata(error).kind).toBe(expected);
				},
			),
			config,
		);
	});
});

describe('create_error_response invariants', () => {
	// TESTED: 500 random errors. The text is bounded and carries no
	// credential from the message, the URL, or the details.
	it('is bounded and never echoes unlisted messages or URL secrets', () => {
		fc.assert(
			fc.property(
				provider_error.filter(
					(error) => error.details?.public !== true,
				),
				fc.boolean(),
				(error, include_recovery) => {
					const { error: text } = create_error_response(error, {
						include_recovery,
					});
					expect(text.length).toBeLessThanOrEqual(
						MAX_PUBLIC_ERROR_LENGTH,
					);
					// The message is shown only when it is on a fixed list; a
					// message that carries the secret never is.
					if (error.message.includes(SECRET))
						expect(text).not.toContain(SECRET);
					if (
						typeof error.details?.url === 'string' &&
						error.details.url.includes(SECRET)
					)
						expect(text).not.toContain(SECRET);
					expect(text).not.toMatch(/user:|@api\.test/);
					expect(text).toMatch(/^[a-z0-9_-]+ error \[/i);
				},
			),
			config,
		);
	});

	// TESTED: every non-ProviderError collapses to one of three fixed texts.
	it('maps foreign errors to fixed texts', () => {
		fc.assert(
			fc.property(fc.anything(), (value) => {
				expect(create_error_response(value)).toEqual({
					error: 'Unexpected error: operation failed',
				});
			}),
			{ ...config, numRuns: 200 * scale },
		);
		for (const [name, text] of [
			['TimeoutError', 'Operation timed out'],
			['AbortError', 'Operation cancelled'],
		] as const)
			expect(
				create_error_response(
					Object.assign(new Error(SECRET), { name }),
				),
			).toEqual({ error: text });
		expect(create_error_response(new Error(SECRET))).toEqual({
			error: 'Unexpected error: operation failed',
		});
	});

	// PROVED by enumeration of the whole LocalFetchFailure union (the
	// object below fails to compile if a member is added or removed):
	// each reason has a fixed public message that reaches the client
	// unchanged, with a retry-safe classification.
	it('shows every local fetch failure with its fixed message', () => {
		const reasons = {
			unsafe_address: true,
			dns_failure: true,
			peer_mismatch: true,
			connection_failed: true,
			tls_failed: true,
			redirect_limit: true,
			redirect_downgrade: true,
			invalid_redirect: true,
			headers_too_large: true,
			response_too_large: true,
			unsupported_content: true,
			unsupported_encoding: true,
			invalid_encoding: true,
			upstream_status: true,
		} satisfies Record<LocalFetchFailure, true>;
		for (const reason of Object.keys(
			reasons,
		) as LocalFetchFailure[]) {
			const error = local_fetch_error(reason);
			expect(public_error_message(error), reason).toBe(error.message);
			expect(error.details).toEqual({
				retryable: false,
				cause: reason,
			});
			expect(error.type).toBe(
				reason === 'unsafe_address'
					? ErrorType.INVALID_INPUT
					: ErrorType.PROVIDER_ERROR,
			);
			expect(public_error_metadata(error).retryable).toBe(false);
			expect(create_error_response(error).error).toContain(
				error.message,
			);
		}
	});

	// TESTED: input_error text is shown verbatim, which is why its
	// contract forbids caller data; no other INVALID_INPUT text is.
	it('shows INVALID_INPUT text only for allowlisted or public-marked messages', () => {
		fc.assert(
			fc.property(
				fc.string({ maxLength: 40 }).map((s) => `${SECRET} ${s}`),
				(message) => {
					expect(
						public_error_message(
							new ProviderError(
								ErrorType.INVALID_INPUT,
								message,
								'p',
							),
						),
					).not.toContain(SECRET);
					expect(
						public_error_message(
							new ProviderError(ErrorType.API_ERROR, message, 'p'),
						),
					).not.toContain(SECRET);
					expect(
						public_error_message(input_error(message, 'p')),
					).toBe(message);
				},
			),
			config,
		);
	});
});

describe('tool_error invariants', () => {
	// TESTED: the envelope's structured part is accepted by the output
	// schema and the text part is the public error text.
	it('builds schema-valid envelopes whose text is the public error text', () => {
		fc.assert(
			fc.property(
				fc.oneof(provider_error, fc.anything()),
				(error) => {
					const result = tool_error(error);
					expect(result.isError).toBe(true);
					expect(result.content).toHaveLength(1);
					expect(result.content[0].text).toBe(
						create_error_response(error).error,
					);
					expect(result.structuredContent.ok).toBe(false);
					expect(
						v.safeParse(output_schema, result.structuredContent)
							.success,
					).toBe(true);
					expect(result.structuredContent.error).toEqual(
						public_error_metadata(error),
					);
				},
			),
			config,
		);
	});
});

describe('handler and helper invariants', () => {
	// TESTED: handle_provider_error always throws, keeps ProviderErrors
	// as they are, and wraps anything else in fixed text, with the
	// original reachable only through a non-enumerable cause.
	it('rethrows ProviderErrors and wraps everything else without its message', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					provider_error,
					fc.anything(),
					fc
						.string({ maxLength: 20 })
						.map((m) => new Error(`${SECRET} ${m}`)),
					fc
						.constantFrom('TimeoutError', 'AbortError')
						.map((name) =>
							Object.assign(new Error(SECRET), { name }),
						),
				),
				fc.string({ maxLength: 20 }),
				(error, operation) => {
					let thrown: unknown;
					try {
						handle_provider_error(error, 'p', operation);
					} catch (caught) {
						thrown = caught;
					}
					expect(thrown).toBeInstanceOf(ProviderError);
					const wrapped = thrown as ProviderError;
					if (error instanceof ProviderError) {
						expect(wrapped).toBe(error);
						return;
					}
					expect(wrapped.provider).toBe('p');
					expect(wrapped.message).not.toContain(SECRET);
					expect(JSON.stringify(wrapped)).not.toContain(SECRET);
					expect(Object.keys(wrapped)).not.toContain('cause');
					expect(wrapped.details.retryable).toBe(false);
					if (
						error instanceof Error &&
						['TimeoutError', 'AbortError'].includes(error.name)
					)
						expect(wrapped.details.cause).toBe(
							error.name === 'TimeoutError' ? 'timeout' : 'cancelled',
						);
					else
						expect(
							(wrapped as Error & { cause?: unknown }).cause,
						).toBe(error === undefined ? undefined : error);
				},
			),
			config,
		);
	});

	// TESTED: a reset time that is not a real date never reaches
	// toISOString, drops the reset text and clears retryability.
	it('handle_rate_limit survives invalid reset times', () => {
		fc.assert(
			fc.property(
				fc.date({ noInvalidDate: false }),
				fc.boolean(),
				(date, with_details) => {
					let thrown: ProviderError | undefined;
					try {
						handle_rate_limit(
							'p',
							date,
							with_details ? { retryable: true, status: 429 } : {},
						);
					} catch (caught) {
						thrown = caught as ProviderError;
					}
					expect(thrown).toBeInstanceOf(ProviderError);
					expect(thrown!.type).toBe(ErrorType.RATE_LIMIT);
					if (Number.isFinite(date.getTime())) {
						expect(thrown!.message).toContain(date.toISOString());
						expect(thrown!.details.reset_time).toBe(date);
					} else {
						expect(thrown!.message).toBe('Rate limit exceeded for p');
						expect(thrown!.details.retryable).toBe(false);
						expect(thrown!.details.reset_time).toBeUndefined();
					}
				},
			),
			config,
		);
	});

	// TESTED: the retained-result error and its log line carry a code
	// and a class name only, never the failure's message.
	it('retention_error logs a bounded code and shows fixed text', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.anything(),
					fc
						.constantFrom('ENOSPC', 'EACCES', 'weird code!')
						.map((code) =>
							Object.assign(new Error(SECRET), { code }),
						),
				),
				(failure) => {
					const log = vi.mocked(console.error);
					log.mockClear();
					const error = retention_error('p', failure);
					expect(error.message).toBe(
						'Cannot retain complete canonical result; no evidence was returned',
					);
					expect(error.details).toEqual({
						retryable: false,
						cause: 'storage',
					});
					expect(public_error_metadata(error).kind).toBe(
						'storage_failure',
					);
					const line = String(log.mock.calls[0]?.[0]);
					expect(line).not.toContain(SECRET);
					expect(line).toMatch(
						/^Result retention failed for p: (?:[A-Z0-9_]{1,32}|[A-Za-z]+|unknown)$/,
					);
				},
			),
			config,
		);
	});

	// TESTED: with_cause never changes enumerable output.
	it('with_cause keeps the cause out of enumeration and serialization', () => {
		fc.assert(
			fc.property(fc.anything(), (cause_value) => {
				const error = with_cause(new Error('m'), cause_value);
				expect(Object.keys(error)).toEqual([]);
				expect(JSON.stringify(error)).toBe('{}');
				if (cause_value !== undefined)
					expect(error.cause).toBe(cause_value);
				else expect('cause' in error).toBe(false);
			}),
			config,
		);
	});

	// TESTED: only an origin ever leaves safe_endpoint.
	it('safe_endpoint returns an origin or the redaction marker, never a path, query or userinfo', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ unit: 'binary', maxLength: 60 }),
					fc
						.tuple(
							fc.constantFrom('http', 'https', 'ftp', 'file'),
							fc.constantFrom('a.test', 'a.test:8443', '[::1]:9'),
							fc.constantFrom('', '/p', `/${SECRET}`),
							fc.constantFrom('', `?k=${SECRET}`),
							fc.constantFrom('', `#${SECRET}`),
							fc.constantFrom('', `u:${SECRET}@`),
						)
						.map(
							([s, h, p, q, f, u]) => `${s}://${u}${h}${p}${q}${f}`,
						),
				),
				(value) => {
					const out = safe_endpoint(value);
					expect(out.length).toBeLessThanOrEqual(256);
					expect(
						out === '[redacted endpoint]' ||
							/^https?:\/\/[^/?#@]+$/.test(out),
					).toBe(true);
					expect(out).not.toContain(SECRET);
				},
			),
			config,
		);
	});

	// TESTED: queries lose line breaks and edges, once and for all.
	it('sanitize_query removes CR/LF runs, trims, and is idempotent', () => {
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', maxLength: 40 }),
				(query) => {
					const out = sanitize_query(query);
					expect(out).not.toMatch(/[\r\n]/);
					expect(out).toBe(out.trim());
					expect(sanitize_query(out)).toBe(out);
				},
			),
			config,
		);
	});
});
