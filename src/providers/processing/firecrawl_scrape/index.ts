import * as v from 'valibot';
import { is_gone_status } from '../../../common/archive_fallback.js';
import {
	handle_provider_error,
	input_error,
} from '../../../common/errors.js';
import {
	allows_local_cache,
	make_firecrawl_request,
	create_firecrawl_budget,
	validate_firecrawl_formats,
	validate_firecrawl_response,
} from '../../../common/firecrawl_utils.js';
import {
	get_response_metadata,
	mark_response_cached,
	merge_response_metadata,
	set_response_metadata,
} from '../../../common/response_metadata.js';
import {
	aggregate_url_results,
	type ProcessedUrlResult,
} from '../../../common/results.js';
import { retry_with_backoff } from '../../../common/retry.js';
import {
	ErrorType,
	ProcessingProvider,
	ProcessingResult,
	ProviderError,
} from '../../../common/types.js';
import {
	validate_api_key,
	validate_processing_urls,
} from '../../../common/validation.js';
import { config } from '../../../config/env.js';
import {
	get_request_signal,
	throw_if_aborted,
} from '../../../common/request_context.js';
import {
	sanitize_firecrawl_document,
	type SanitizedFirecrawlDocument,
} from '../../../common/provider_sanitization.js';

type FirecrawlScrapeFormat =
	| string
	| { type: string; [key: string]: unknown };

export interface FirecrawlScrapeOptions {
	formats?: FirecrawlScrapeFormat[];
	question?: string;
	highlights_query?: string;
	wait_for_ms?: number;
	lockdown?: boolean;
	maxAge?: number;
	minAge?: number;
	storeInCache?: boolean;
	zeroDataRetention?: boolean;
	redactPII?: boolean;
	onlyMainContent?: boolean;
	onlyCleanContent?: boolean;
	removeBase64Images?: boolean;
}

// Optional strings and arrays accept null: Firecrawl sends null for a
// format it did not produce, and that alone must not fail a page.
const firecrawl_scrape_response_schema = v.object({
	success: v.boolean(),
	data: v.optional(
		v.looseObject({
			markdown: v.nullish(v.string()),
			summary: v.nullish(v.string()),
			html: v.nullish(v.string()),
			rawHtml: v.nullish(v.string()),
			screenshot: v.nullish(v.string()),
			answer: v.nullish(v.string()),
			highlights: v.nullish(v.string()),
			links: v.nullish(v.array(v.string())),
			metadata: v.optional(v.unknown()),
			llm_extraction: v.optional(v.unknown()),
			warning: v.optional(v.unknown()),
		}),
	),
	error: v.nullish(v.string()),
});

const normalize_options = (
	options?: Record<string, unknown>,
): FirecrawlScrapeOptions =>
	(options || {}) as FirecrawlScrapeOptions;

const assert_valid_options = (
	options: FirecrawlScrapeOptions,
	provider_name: string,
) => {
	for (const key of ['maxAge', 'minAge', 'wait_for_ms'] as const) {
		const value = options[key];
		if (
			value !== undefined &&
			(!Number.isSafeInteger(value) || value < 0)
		) {
			throw input_error(
				`${key} must be a nonnegative integer`,
				provider_name,
			);
		}
	}
	validate_firecrawl_formats(options.formats, provider_name);
	if (
		options.formats &&
		(options.question || options.highlights_query)
	) {
		throw new ProviderError(
			ErrorType.INVALID_INPUT,
			'formats cannot be combined with question or highlights_query',
			provider_name,
		);
	}
	if (options.question && options.highlights_query) {
		throw new ProviderError(
			ErrorType.INVALID_INPUT,
			'question and highlights_query cannot both be set',
			provider_name,
		);
	}
	if (options.zeroDataRetention && options.storeInCache === true) {
		throw new ProviderError(
			ErrorType.INVALID_INPUT,
			'storeInCache cannot be true when zeroDataRetention is enabled',
			provider_name,
		);
	}
	if (options.zeroDataRetention && options.onlyCleanContent) {
		throw new ProviderError(
			ErrorType.INVALID_INPUT,
			'onlyCleanContent is not supported with zeroDataRetention',
			provider_name,
		);
	}
};

const build_scrape_body = (
	url: string,
	extract_depth: 'basic' | 'advanced',
	options: FirecrawlScrapeOptions,
): Record<string, unknown> => {
	assert_valid_options(options, 'firecrawl_scrape');

	const body: Record<string, unknown> = {
		url,
		formats: options.formats?.length ? options.formats : ['markdown'],
		onlyMainContent: options.onlyMainContent ?? true,
	};

	if (options.wait_for_ms !== undefined && options.wait_for_ms > 0) {
		body.waitFor = Math.min(options.wait_for_ms, 15000);
	}

	if (options.question) {
		body.formats = [{ type: 'question', question: options.question }];
	}
	if (options.highlights_query) {
		body.formats = [
			{ type: 'highlights', query: options.highlights_query },
		];
	}

	for (const key of [
		'lockdown',
		'maxAge',
		'minAge',
		'storeInCache',
		'zeroDataRetention',
		'redactPII',
		'onlyCleanContent',
		'removeBase64Images',
	] as const) {
		if (options[key] !== undefined) body[key] = options[key];
	}

	return body;
};

// String representations promoted into `content` are removed from the
// per-URL document so a page is not retained twice; structured `json`
// and `links` stay because `content` only holds a rendering of them.
const promotable_fields = [
	'markdown',
	'summary',
	'answer',
	'highlights',
	'html',
	'rawHtml',
] as const;
type PromotableField = (typeof promotable_fields)[number];

const extract_content = (
	data: SanitizedFirecrawlDocument,
): { content: string; promoted?: PromotableField } => {
	if (!data) return { content: '' };
	for (const field of promotable_fields) {
		const value = data[field];
		if (value) return { content: value, promoted: field };
	}
	if (data.links?.length) return { content: data.links.join('\n') };
	if (Object.hasOwn(data, 'json'))
		return { content: JSON.stringify(data.json, null, 2) };
	if (data.screenshot) return { content: data.screenshot };
	return { content: '' };
};

// A null answer/highlights is an explicit, valid "no match".
const is_no_match = (document: SanitizedFirecrawlDocument) =>
	document.answer === null || document.highlights === null;

// Whether a scrape body yields a page. The checks in the provider and
// the cache share this rule, so an empty answer is never replayed.
const yields_page = (
	data: v.InferOutput<typeof firecrawl_scrape_response_schema>,
) => {
	if (!data.data) return false;
	const document = sanitize_firecrawl_document(data.data);
	return (
		Boolean(extract_content(document).content) ||
		is_no_match(document)
	);
};

const document_without_content = (
	document: SanitizedFirecrawlDocument,
	promoted: PromotableField | undefined,
) => {
	if (!promoted) return document;
	const { [promoted]: _content, ...rest } = document;
	return { ...rest, content_format: promoted };
};

// Bounded concurrency: at most 4 simultaneous paid requests.
const BATCH_CONCURRENCY = 4;
const MAX_BATCH_BUDGET_MS = 5 * 60_000;

/**
 * One request timeout per wave of concurrent scrapes, capped at five
 * minutes but never shorter than a single request.
 */
const batch_budget_ms = (url_count: number, timeout: number) =>
	Math.max(
		timeout,
		Math.min(
			Math.ceil(url_count / BATCH_CONCURRENCY) * timeout,
			MAX_BATCH_BUDGET_MS,
		),
	);

/** Fixed per-URL failure classes; never carries provider text. */
type ScrapeFailureKind =
	| 'blocked'
	| 'not_found'
	| 'timeout'
	| 'upstream_error'
	| 'bad_request'
	| 'no_content'
	| 'network'
	// Not read because the batch stopped: this URL got the 429, or
	// it triggered another stop or was never sent.
	| 'rate_limited'
	| 'stopped';

const error_details = (error: unknown): Record<string, unknown> =>
	error instanceof ProviderError &&
	error.details !== null &&
	typeof error.details === 'object'
		? error.details
		: {};

const error_status = (error: unknown) => {
	const status = error_details(error).status;
	return typeof status === 'number' ? status : undefined;
};

const systemic_causes = new Set([
	'cancelled',
	'request_budget',
	'concurrency_limit',
	'spend_cap',
	'provider_cooldown',
]);

/**
 * Failures that every remaining URL would hit the same way: credentials,
 * credits, rate limits, cancellation, local limits, a missing endpoint,
 * or a response that breaks the provider contract. They stop the batch;
 * anything else only fails its own URL.
 */
const stops_batch = (error: unknown): boolean => {
	if (!(error instanceof ProviderError)) return false;
	const details = error_details(error);
	const status = error_status(error);
	return (
		(typeof details.cause === 'string' &&
			systemic_causes.has(details.cause)) ||
		error.provider === 'resource_limits' ||
		error.type === ErrorType.RATE_LIMIT ||
		error.type === ErrorType.ENDPOINT_NOT_FOUND ||
		status === 401 ||
		status === 402 ||
		status === 429 ||
		details.cause === 'invalid_json' ||
		typeof details.issue_count === 'number'
	);
};

const is_rate_limit = (error: unknown) =>
	error instanceof ProviderError &&
	(error.type === ErrorType.RATE_LIMIT ||
		error_status(error) === 429);

const local_causes = new Set([
	'cancelled',
	'request_budget',
	'concurrency_limit',
	'spend_cap',
	'provider_cooldown',
]);

/** A response that broke the provider contract: bad JSON or shape. */
const is_malformed = (error: unknown) => {
	const details = error_details(error);
	return (
		details.cause === 'invalid_json' ||
		typeof details.issue_count === 'number'
	);
};

const is_local_limit = (error: unknown) => {
	if (!(error instanceof ProviderError)) return false;
	const cause = error_details(error).cause;
	return (
		error.provider === 'resource_limits' ||
		(typeof cause === 'string' && local_causes.has(cause))
	);
};

/** The fixed notice for a batch that kept the pages before a stop. */
const stop_warning = (
	error: unknown,
	unread: number,
	total: number,
) =>
	`Scrape batch stopped early ${
		is_rate_limit(error)
			? 'by a provider rate limit'
			: is_local_limit(error)
				? 'by a local limit'
				: is_malformed(error)
					? 'because a provider response failed validation'
					: 'because the provider refused further requests'
	}: ${unread} of ${total} URLs were not read. Retry the URLs listed in metadata.failed with kind rate_limited or stopped.`;

const failure_kind = (error: unknown): ScrapeFailureKind => {
	if (error instanceof Error && error.name === 'TimeoutError')
		return 'timeout';
	const details = error_details(error);
	if (details.cause === 'timeout') return 'timeout';
	if (details.cause === 'network') return 'network';
	if (details.cause === 'no_content') return 'no_content';
	const status = error_status(error);
	if (status === 408) return 'timeout';
	if (status === 403) return 'blocked';
	if (status === 404 || status === 410) return 'not_found';
	if (status !== undefined && status >= 400 && status < 500)
		return 'bad_request';
	return 'upstream_error';
};

interface ScrapeOutcome {
	item: ProcessedUrlResult;
	/** Carries this URL's reported credits or its cache-replay flag. */
	usage?: object;
	/** Firecrawl reported the page itself with HTTP 404 or 410. */
	gone?: true;
	error?: unknown;
	kind?: ScrapeFailureKind;
	/** Every later URL would fail the same way; dispatching stops. */
	stops?: boolean;
}

const failed_outcome = (
	url: string,
	kind: ScrapeFailureKind,
	error?: unknown,
	usage?: object,
): ScrapeOutcome => ({
	item: { url, content: '', success: false, error: kind },
	usage,
	error,
	kind,
});

const is_upstream_failure = (outcome: ScrapeOutcome) => {
	const status = error_status(outcome.error);
	return status !== undefined && status >= 500 && status <= 599;
};

const is_entitlement_failure = (outcome: ScrapeOutcome) =>
	outcome.error instanceof ProviderError &&
	outcome.error.type === ErrorType.ENTITLEMENT_REQUIRED;

/**
 * Every URL of a batch failed. A batch of 5xx answers rethrows the
 * upstream error so its status still drives the provider cooldown, and
 * a batch the key may not read rethrows the entitlement error so health
 * records it; a batch that only timed out reports the timeout; anything
 * else means the URLs yielded no extractable content.
 */
const all_failed_error = (
	outcomes: ScrapeOutcome[],
	provider_name: string,
): unknown => {
	if (outcomes.every(is_upstream_failure)) return outcomes[0].error;
	if (outcomes.every(is_entitlement_failure))
		return outcomes[0].error;
	if (outcomes.every((outcome) => outcome.kind === 'timeout'))
		return new DOMException('Operation timed out', 'TimeoutError');
	const gone_urls = outcomes
		.filter((outcome) => outcome.gone)
		.map((outcome) => outcome.item.url);
	return new ProviderError(
		ErrorType.PROVIDER_ERROR,
		'Failed to extract content from all URLs',
		provider_name,
		{
			retryable: false,
			cause: 'no_content',
			...(gone_urls.length ? { gone_urls } : {}),
		},
	);
};

export class FirecrawlScrapeProvider implements ProcessingProvider {
	name = 'firecrawl_scrape';
	description =
		'Extract clean, LLM-ready data from single URLs with enhanced formatting options using Firecrawl. Efficiently converts web content into markdown, plain text, or structured data with configurable extraction options. Best for content analysis, data collection, and AI training data preparation.';

	async process_content(
		url: string | string[],
		extract_depth: 'basic' | 'advanced' = 'basic',
		options?: Record<string, unknown>,
	): Promise<ProcessingResult> {
		const urls = validate_processing_urls(url, this.name);
		// A URL listed twice is scraped and billed once.
		const targets = [...new Set(urls)];
		const scrape_options = normalize_options(options);
		assert_valid_options(scrape_options, this.name);

		const scrape_request = async () => {
			const api_key = validate_api_key(
				config.processing.firecrawl_scrape.api_key,
				this.name,
			);

			const budget = create_firecrawl_budget(
				batch_budget_ms(
					targets.length,
					config.processing.firecrawl_scrape.timeout,
				),
			);
			const workers = new AbortController();
			const signal = AbortSignal.any([budget.signal, workers.signal]);
			const outcomes: ScrapeOutcome[] = Array.from({
				length: targets.length,
			});
			// Whatever the call throws carries the credits of every real
			// response, so the ledger records pages delivered or billed.
			const with_usage = (error: unknown) => {
				if (error && typeof error === 'object')
					merge_response_metadata(error, [
						error,
						...outcomes.map((outcome) => outcome?.usage ?? {}),
					]);
				return error;
			};
			try {
				const scrape_single = async (
					single_url: string,
				): Promise<ScrapeOutcome> => {
					let usage: object | undefined;
					let gone = false;
					try {
						const data = await make_firecrawl_request(
							this.name,
							config.processing.firecrawl_scrape.base_url,
							api_key,
							build_scrape_body(
								single_url,
								extract_depth,
								scrape_options,
							),
							config.processing.firecrawl_scrape.timeout,
							firecrawl_scrape_response_schema,
							signal,
							// A scrape of the same URL with the same options is
							// an idempotent lookup, unless it asks for a live
							// or private fetch.
							{
								cacheable: allows_local_cache(scrape_options),
								cache_if: yields_page,
							},
						);

						validate_firecrawl_response(
							data,
							this.name,
							'Error scraping URL',
						);

						if (!data.data) {
							throw new ProviderError(
								ErrorType.PROVIDER_ERROR,
								'No data returned from API',
								this.name,
								{ retryable: false, cause: 'no_content' },
							);
						}

						const document = sanitize_firecrawl_document(data.data);
						// Firecrawl reads a missing page like any other and
						// reports its status; a 404/410 is listed as gone,
						// with or without text, so the opt-in archive
						// fallback can replace it.
						gone = is_gone_status(document.metadata?.statusCode);
						usage = {};
						if (get_response_metadata(data)?.cached === true) {
							// The credits were charged when the cache was filled.
							mark_response_cached(usage);
							delete document.metadata?.creditsUsed;
						} else if (
							typeof document.metadata?.creditsUsed === 'number'
						) {
							set_response_metadata(
								usage,
								{ creditsUsed: document.metadata.creditsUsed },
								this.name,
							);
						}
						const { content, promoted } = extract_content(document);

						if (!content && !is_no_match(document)) {
							throw new ProviderError(
								ErrorType.PROVIDER_ERROR,
								'No content extracted from URL',
								this.name,
								{
									retryable: false,
									cause: 'no_content',
									...(gone ? { gone_urls: [single_url] } : {}),
								},
							);
						}

						return {
							item: {
								url: single_url,
								content,
								metadata: {
									...document.metadata,
									warning: document.warning,
									document: document_without_content(
										document,
										promoted,
									),
								},
								success: true,
							},
							usage,
							...(gone ? { gone: true as const } : {}),
						};
					} catch (error) {
						throw_if_aborted(get_request_signal());
						// Another worker already stopped the batch.
						if (workers.signal.aborted) throw error;
						// A single URL keeps its own typed error, with the
						// credits its response reported.
						if (targets.length === 1) {
							if (usage && error && typeof error === 'object')
								merge_response_metadata(error, [usage]);
							throw error;
						}
						// Later URLs would hit the same failure: stop sending
						// them, but let the requests in flight finish.
						if (stops_batch(error))
							return {
								...failed_outcome(
									single_url,
									is_rate_limit(error) ? 'rate_limited' : 'stopped',
									error,
									usage,
								),
								stops: true,
							};
						return {
							...failed_outcome(
								single_url,
								failure_kind(error),
								error,
								usage,
							),
							...(gone ? { gone: true as const } : {}),
						};
					}
				};

				let stop: ScrapeOutcome | undefined;
				let next_index = 0;
				await Promise.all(
					Array.from(
						{
							length: Math.min(BATCH_CONCURRENCY, targets.length),
						},
						async () => {
							try {
								// An expired batch budget keeps what finished.
								while (
									next_index < targets.length &&
									!budget.deadline.aborted &&
									!stop
								) {
									throw_if_aborted(signal);
									const i = next_index++;
									outcomes[i] = await scrape_single(targets[i]);
									if (outcomes[i].stops) stop ??= outcomes[i];
								}
							} catch (error) {
								workers.abort();
								throw error;
							}
						},
					),
				);
				targets.forEach((single_url, i) => {
					outcomes[i] ??= failed_outcome(
						single_url,
						stop ? 'stopped' : 'timeout',
					);
				});

				const delivered = outcomes.some(
					(outcome) => outcome.item.success,
				);
				const unauthorized = outcomes.find(
					(outcome) =>
						outcome.stops && error_status(outcome.error) === 401,
				);
				if (unauthorized) throw unauthorized.error;
				if (stop && !delivered) throw stop.error;
				if (!delivered) throw all_failed_error(outcomes, this.name);
				// Every input position gets the outcome of its URL.
				const by_url = new Map(
					targets.map((single_url, i) => [single_url, outcomes[i]]),
				);
				const positional = urls.map(
					(single_url) => by_url.get(single_url)!,
				);
				const results = positional.map((outcome) => outcome.item);
				const failed = positional
					.filter((outcome) => outcome.kind !== undefined)
					.map((outcome) => ({
						url: outcome.item.url,
						kind: outcome.kind,
					}));

				const result = aggregate_url_results(
					results,
					this.name,
					urls,
					extract_depth,
				);
				// A gone page is listed whether its body was read or not.
				const gone_urls = outcomes
					.filter((outcome) => outcome.gone)
					.map((outcome) => outcome.item.url);
				const unread = failed.filter(
					(entry) =>
						entry.kind === 'rate_limited' || entry.kind === 'stopped',
				).length;
				const batch_result = {
					...result,
					metadata: {
						...result.metadata,
						...(failed.length ? { failed } : {}),
						...(stop
							? {
									warnings: [
										stop_warning(stop.error, unread, urls.length),
									],
								}
							: {}),
						...(gone_urls.length ? { gone_urls } : {}),
						documents: results
							.filter((item) => item.success)
							.map((item) => ({
								url: item.url,
								...item.metadata.document,
							})),
					},
				};
				// Credits are the sum of the real scrapes; the batch is
				// cached only when every scrape was a replay.
				merge_response_metadata(
					batch_result,
					outcomes.map((outcome) => outcome.usage ?? {}),
				);
				return batch_result;
			} catch (error) {
				try {
					handle_provider_error(error, this.name, 'extract content');
				} catch (typed) {
					throw with_usage(typed);
				}
			} finally {
				budget.dispose();
			}
		};

		return retry_with_backoff(scrape_request, { max_retries: 0 });
	}
}

export const __private__ = {
	build_scrape_body,
};
