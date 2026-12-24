import * as v from 'valibot';
import {
	count_words,
	terminal_error,
} from '../../../common/provider_request.js';
import { handle_provider_error } from '../../../common/errors.js';
import {
	cancel_firecrawl_job,
	firecrawl_credits,
	firecrawl_job_timeout_error,
	firecrawl_poll_status_schema,
	create_firecrawl_budget,
	failed_target_status,
	make_firecrawl_request,
	poll_firecrawl_job,
	record_firecrawl_credits,
	single_firecrawl_url,
	validate_firecrawl_response,
} from '../../../common/firecrawl_utils.js';
import { retry_with_backoff } from '../../../common/retry.js';
import {
	ProcessingProvider,
	ProcessingResult,
	ProviderError,
} from '../../../common/types.js';
import { validate_api_key } from '../../../common/validation.js';
import { config } from '../../../config/env.js';
import { http_json } from '../../../common/http.js';
import { parse_provider_response } from '../../../common/provider_response.js';
import {
	get_request_signal,
	throw_if_aborted,
	with_abort_signal,
} from '../../../common/request_context.js';

// Optional strings and arrays accept null, which Firecrawl sends for a
// field it has no value for; that alone must not fail a crawl.
const firecrawl_crawl_start_schema = v.object({
	success: v.boolean(),
	id: v.string(),
	url: v.nullish(v.string()),
	error: v.nullish(v.string()),
});

const firecrawl_crawl_status_schema = v.object({
	success: v.optional(v.boolean()),
	status: firecrawl_poll_status_schema,
	total: v.optional(v.number()),
	completed: v.optional(v.number()),
	next: v.nullish(v.string()),
	creditsUsed: v.optional(v.unknown()),
	data: v.nullish(
		v.array(
			v.object({
				url: v.nullish(v.string()),
				markdown: v.optional(v.nullable(v.string())),
				html: v.optional(v.nullable(v.string())),
				rawHtml: v.optional(v.nullable(v.string())),
				metadata: v.optional(v.record(v.string(), v.unknown())),
				error: v.optional(v.nullable(v.string())),
			}),
		),
	),
	error: v.nullish(v.string()),
});

type CrawlStatus = v.InferOutput<
	typeof firecrawl_crawl_status_schema
>;

/**
 * The credits a crawl reports: the job total on its status, else the
 * sum of the pages' own, so a total is never counted twice.
 */
const crawl_credits = (status: CrawlStatus | undefined) => {
	if (!status) return undefined;
	const total = firecrawl_credits(status);
	if (total !== undefined) return total;
	const pages = (status.data ?? [])
		.map(firecrawl_credits)
		.filter((credits) => credits !== undefined);
	return pages.length
		? pages.reduce((sum, credits) => sum + credits, 0)
		: undefined;
};

// Each status poll and each continuation page gets its own timer.
const PAGE_TIMEOUT_MS = 30_000;
const MAX_RESULT_PAGES = 10;
const TERMINAL_STATUSES = new Set([
	'completed',
	'failed',
	'cancelled',
	'error',
]);

type TruncationReason =
	| 'poll_exhausted'
	| 'poll_failed'
	| 'job_failed'
	| 'job_cancelled'
	| 'continuation_failed'
	| 'page_limit';

// Reasons where the remote job itself did not finish successfully.
const job_warnings: Partial<Record<TruncationReason, string>> = {
	poll_exhausted:
		'Crawl did not finish within the polling budget; returning the pages received so far.',
	poll_failed:
		'Crawl status could not be read; returning the pages received so far.',
	job_failed:
		'Crawl ended unsuccessfully; returning the pages it delivered.',
	job_cancelled:
		'Crawl was cancelled; returning the pages it delivered.',
};

const get_firecrawl_page_url = (
	page: {
		url?: string | null;
		metadata?: Record<string, unknown>;
	},
	fallback_url: string,
) => {
	const metadata_url = page.metadata?.sourceURL ?? page.metadata?.url;
	return (
		page.url ??
		(typeof metadata_url === 'string' ? metadata_url : fallback_url)
	);
};

const get_firecrawl_page_error = (page: {
	error?: string | null;
	metadata?: Record<string, unknown>;
}) => {
	const metadata_error = page.metadata?.error;
	return (
		page.error ??
		(typeof metadata_error === 'string' ? metadata_error : undefined)
	);
};

/** An error Firecrawl named, or a target that answered 4xx or 5xx. */
const is_failed_page = (
	page: Parameters<typeof get_firecrawl_page_error>[0],
) =>
	Boolean(get_firecrawl_page_error(page)) ||
	failed_target_status(page) !== undefined;

/** Resolve `next` and refuse anything but this job's status route. */
const safe_continuation = (
	next: string,
	status_url: string,
	provider_name: string,
	job_id: string,
): string => {
	let continuation: URL;
	try {
		continuation = new URL(next, status_url);
	} catch {
		throw terminal_error(
			'Invalid crawl continuation URL',
			provider_name,
			{ job_id },
		);
	}
	const expected = new URL(status_url);
	if (
		continuation.origin !== expected.origin ||
		continuation.pathname !== expected.pathname ||
		continuation.username ||
		continuation.password ||
		continuation.hash
	) {
		throw terminal_error(
			'Unsafe crawl continuation URL',
			provider_name,
			{ job_id },
		);
	}
	return continuation.href;
};

/**
 * Read one continuation page of a completed crawl with its own timer,
 * so a page does not fail because the polling budget is used up.
 */
const read_continuation = async (
	provider_name: string,
	url: string,
	api_key: string,
): Promise<CrawlStatus> => {
	const page_budget = create_firecrawl_budget(PAGE_TIMEOUT_MS);
	try {
		const raw = await with_abort_signal(
			() =>
				http_json(provider_name, url, {
					method: 'GET',
					headers: { Authorization: `Bearer ${api_key}` },
					signal: page_budget.signal,
					redirect: 'error',
				}),
			page_budget.signal,
		);
		const page = parse_provider_response(
			provider_name,
			firecrawl_crawl_status_schema,
			raw,
		);
		validate_firecrawl_response(
			page,
			provider_name,
			'Crawl pagination failed',
		);
		if (page.status !== 'completed') {
			throw terminal_error(
				'Crawl pagination did not complete',
				provider_name,
			);
		}
		return page;
	} finally {
		page_budget.dispose();
	}
};

export class FirecrawlCrawlProvider implements ProcessingProvider {
	name = 'firecrawl_crawl';
	description =
		'Deep crawling of all accessible subpages on a website with configurable depth limits using Firecrawl. Efficiently discovers and extracts content from multiple pages within a domain. Best for comprehensive site analysis, content indexing, and data collection from entire websites.';

	async process_content(
		url: string | string[],
		extract_depth: 'basic' | 'advanced' = 'basic',
	): Promise<ProcessingResult> {
		// Crawl only works with a single URL (the starting point)
		const crawl_url = single_firecrawl_url(url, this.name);

		const crawl_request = async () => {
			const api_key = validate_api_key(
				config.processing.firecrawl_crawl.api_key,
				this.name,
			);

			const budget = create_firecrawl_budget(
				config.processing.firecrawl_crawl.timeout,
			);
			// The latest status read; a job that ran was billed whatever
			// the outcome, so an error carries its credits too.
			let observed: CrawlStatus | undefined;
			try {
				// Start the crawl
				const crawl_data = await make_firecrawl_request(
					this.name,
					config.processing.firecrawl_crawl.base_url,
					api_key,
					{
						url: crawl_url,
						scrapeOptions: {
							formats: ['markdown'],
							onlyMainContent: true,
						},
						maxDiscoveryDepth: extract_depth === 'advanced' ? 3 : 1,
						limit: extract_depth === 'advanced' ? 50 : 20,
					},
					config.processing.firecrawl_crawl.timeout,
					firecrawl_crawl_start_schema,
					budget.signal,
				);

				validate_firecrawl_response(
					crawl_data,
					this.name,
					'Error starting crawl',
				);

				const job_id = crawl_data.id;
				const status_url = `${config.processing.firecrawl_crawl.base_url}/${encodeURIComponent(job_id)}`;
				// Poll for crawl completion. Exhaustion returns the last pending
				// status and the crawl reads failed and cancelled statuses
				// itself, so pages already paid for are not discarded.
				let last_status: CrawlStatus | undefined;
				let polled: CrawlStatus | undefined;
				let wait_error: unknown;
				try {
					polled = await poll_firecrawl_job(
						{
							provider_name: this.name,
							status_url,
							api_key,
							job_id,
							max_attempts: 20,
							poll_interval: 5000,
							timeout: PAGE_TIMEOUT_MS,
							return_on_exhaustion: true,
							return_terminal_status: true,
							max_consecutive_failures: 3,
							on_status: (status) => {
								last_status = status as CrawlStatus;
								observed = last_status;
							},
							signal: budget.signal,
						},
						firecrawl_crawl_status_schema,
					);
				} catch (error) {
					wait_error = error;
				}
				observed = polled ?? observed;

				// A job the wait gave up on keeps crawling and billing; stop
				// it. Best effort: a failed cancel never replaces the outcome.
				const remote_cancelled =
					polled !== undefined && TERMINAL_STATUSES.has(polled.status)
						? false
						: await cancel_firecrawl_job(
								this.name,
								status_url,
								api_key,
							);

				let status_data: CrawlStatus;
				let reason: TruncationReason | undefined;
				if (polled === undefined) {
					throw_if_aborted(get_request_signal());
					if (!last_status?.data?.length) {
						if (
							wait_error instanceof Error &&
							wait_error.name === 'TimeoutError'
						)
							throw firecrawl_job_timeout_error(this.name, job_id, {
								budget_expired: true,
							});
						throw wait_error;
					}
					status_data = last_status;
					reason = 'poll_failed';
				} else if (
					polled.success === false ||
					['failed', 'cancelled', 'error'].includes(polled.status)
				) {
					if (!polled.data?.length) {
						throw terminal_error(
							`Job failed: ${polled.status}`,
							this.name,
							{ job_id },
						);
					}
					status_data = polled;
					reason =
						polled.status === 'cancelled'
							? 'job_cancelled'
							: 'job_failed';
				} else if (polled.status !== 'completed') {
					if (!polled.data?.length) {
						throw firecrawl_job_timeout_error(this.name, job_id, {
							budget_expired: budget.signal.aborted,
						});
					}
					status_data = polled;
					reason = 'poll_exhausted';
				} else {
					status_data = polled;
				}

				const pages = [...(status_data.data ?? [])];
				// Continuation pages only exist for a completed job.
				let next = reason ? null : (status_data.next ?? null);
				let continuation_error: unknown;
				let page_count = 1;
				while (next) {
					next = safe_continuation(
						next,
						status_url,
						this.name,
						job_id,
					);
					if (page_count >= MAX_RESULT_PAGES) break;
					let page: CrawlStatus;
					try {
						page = await read_continuation(this.name, next, api_key);
					} catch (error) {
						throw_if_aborted(get_request_signal());
						// Keep the pages already read; `next` stays the page
						// that could not be fetched.
						continuation_error = error;
						reason = 'continuation_failed';
						break;
					}
					pages.push(...(page.data ?? []));
					page_count++;
					next = page.next ?? null;
				}
				status_data.data = pages;
				// Verify we have data
				if (status_data.data.length === 0) {
					if (continuation_error instanceof ProviderError) {
						continuation_error.details = {
							...continuation_error.details,
							retryable: false,
							job_id,
						};
						throw continuation_error;
					}
					throw terminal_error('Crawl returned no data', this.name, {
						cause: 'no_content',
						job_id,
					});
				}

				// Filter out failed pages
				const successful_pages = status_data.data.filter(
					(page) =>
						!is_failed_page(page) &&
						(page.markdown || page.html || page.rawHtml),
				);

				if (successful_pages.length === 0) {
					throw terminal_error(
						'All crawled pages failed to extract content',
						this.name,
						{ cause: 'no_content', job_id },
					);
				}

				// Map results to raw_contents array
				const raw_contents = successful_pages.map((page) => ({
					url: get_firecrawl_page_url(page, crawl_url),
					content: page.markdown || page.html || page.rawHtml || '',
				}));

				// Combine all results into a single content string
				const combined_content = raw_contents
					.map(
						(result) =>
							`# ${result.url}\n\n${result.content}\n\n---\n\n`,
					)
					.join('\n\n');

				// Calculate total word count
				const word_count = count_words(combined_content);

				// Get title from first successful result if available
				const title_value = successful_pages[0]?.metadata?.title;
				const title =
					typeof title_value === 'string' ? title_value : undefined;

				// Track failed URLs; never fall back to the crawl root here,
				// which would misreport the root itself as failed.
				const failed_urls = status_data.data
					.filter(is_failed_page)
					.map((page) =>
						get_firecrawl_page_url(page, '(unknown url)'),
					);
				// Firecrawl reads and bills an error page like any other. Its
				// text is kept here, apart from the pages that are evidence.
				const error_documents = status_data.data.flatMap((page) => {
					const status = failed_target_status(page);
					return status === undefined
						? []
						: [
								{
									url: get_firecrawl_page_url(page, '(unknown url)'),
									status,
									content:
										page.markdown || page.html || page.rawHtml || '',
								},
							];
				});

				const job_warning = reason ? job_warnings[reason] : undefined;
				const result: ProcessingResult = {
					content: combined_content,
					raw_contents,
					metadata: {
						title,
						word_count,
						failed_urls:
							failed_urls.length > 0 ? failed_urls : undefined,
						...(error_documents.length ? { error_documents } : {}),
						urls_processed:
							status_data.completed ?? status_data.data.length,
						total: status_data.total,
						completed: status_data.completed,
						returned_pages: status_data.data.length,
						truncated: reason !== undefined || next !== null,
						next,
						truncation_reason:
							reason ?? (next ? 'page_limit' : undefined),
						successful_extractions: successful_pages.length,
						extract_depth,
						job_id,
						...(job_warning
							? {
									partial: true,
									job_status: status_data.status,
									remote_cancelled,
									warning: job_warning,
								}
							: {}),
						...(reason === 'continuation_failed'
							? {
									warning:
										'Crawl finished but a continuation page could not be read; returning the pages received so far.',
								}
							: {}),
					},
					source_provider: this.name,
				};
				record_firecrawl_credits(
					result,
					this.name,
					crawl_credits(status_data),
				);
				return result;
			} catch (error) {
				try {
					handle_provider_error(error, this.name, 'crawl website');
				} catch (typed) {
					record_firecrawl_credits(
						typed,
						this.name,
						crawl_credits(observed),
					);
					throw typed;
				}
			} finally {
				budget.dispose();
			}
		};

		return retry_with_backoff(crawl_request, { max_retries: 0 });
	}
}
