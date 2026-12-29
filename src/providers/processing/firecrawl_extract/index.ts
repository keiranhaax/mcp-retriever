import * as v from 'valibot';
import {
	count_words,
	terminal_error,
} from '../../../common/provider_request.js';
import { handle_provider_error } from '../../../common/errors.js';
import {
	firecrawl_credits,
	firecrawl_scrape_credits,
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
} from '../../../common/types.js';
import { validate_api_key } from '../../../common/validation.js';
import { config } from '../../../config/env.js';
import {
	get_request_signal,
	throw_if_aborted,
} from '../../../common/request_context.js';

const firecrawl_extract_start_schema = v.object({
	success: v.boolean(),
	// A job ID is one opaque route segment, never a URL to repair.
	id: v.pipe(v.string(), v.regex(/^[a-z0-9_-]+$/i)),
	error: v.optional(v.string()),
});

const firecrawl_extract_status_schema = v.object({
	success: v.optional(v.boolean()),
	id: v.optional(v.string()),
	status: firecrawl_poll_status_schema,
	data: v.optional(v.unknown()),
	creditsUsed: v.optional(v.unknown()),
	error: v.optional(v.string()),
});

const firecrawl_json_scrape_schema = v.object({
	success: v.boolean(),
	data: v.nullish(
		v.object({
			json: v.optional(v.unknown()),
			metadata: v.optional(v.unknown()),
		}),
	),
	error: v.nullish(v.string()),
});

// Firecrawl Cloud retired its extract jobs on 17 December 2026 in
// favour of a scrape with a JSON format. A backend of the operator's
// own keeps the extract route it was configured with.
const RETIRED_CLOUD_EXTRACT = 'https://api.firecrawl.dev/v2/extract';
const CLOUD_SCRAPE = 'https://api.firecrawl.dev/v2/scrape';

const POLL_INTERVAL_MS = 3000;

const no_data_error = (provider_name: string, job_id?: string) =>
	terminal_error('No data extracted from URL', provider_name, {
		cause: 'no_content',
		...(job_id !== undefined ? { job_id } : {}),
	});

/**
 * The wait budget ran out while the job was still accepted remotely.
 * The text is fixed and safe to show; extraction has no resume or
 * status action, so the job id is for reference only.
 */
const extract_timeout_error = (
	provider_name: string,
	job_id: string,
) =>
	terminal_error(
		'Extraction did not finish in time; the job may still finish at the provider but cannot be resumed through this tool',
		provider_name,
		{ cause: 'timeout', public: true, job_id },
	);

export class FirecrawlExtractProvider implements ProcessingProvider {
	name = 'firecrawl_extract';
	description =
		'Structured data extraction with AI using natural language prompts via Firecrawl. Extracts specific information from web pages based on custom extraction instructions. Best for targeted data collection, information extraction, and converting unstructured web content into structured data.';

	/** One scrape that returns its page as JSON; there is no job. */
	private async scrape_json(
		url: string,
		prompt: string,
		api_key: string,
		signal: AbortSignal,
		observe: (billed: unknown) => void,
	): Promise<unknown> {
		const response = await make_firecrawl_request(
			this.name,
			CLOUD_SCRAPE,
			api_key,
			{
				url,
				formats: [{ type: 'json', prompt }],
				onlyMainContent: true,
			},
			config.processing.firecrawl_extract.timeout,
			firecrawl_json_scrape_schema,
			signal,
			{ read_usage: firecrawl_scrape_credits },
		);
		observe(response.data);
		validate_firecrawl_response(
			response,
			this.name,
			'Error scraping URL',
		);
		// Firecrawl scrapes an error page like any other, and a prompt
		// answered from one is not evidence about the page asked for.
		const status = failed_target_status(response.data);
		if (status !== undefined)
			throw terminal_error(
				`The page answered HTTP ${status}; nothing was extracted`,
				this.name,
				{ cause: 'no_content', public: true },
			);
		// Firecrawl sends null for a format it did not produce.
		const json = response.data?.json;
		if (json === undefined || json === null)
			throw no_data_error(this.name);
		return json;
	}

	/** Start an extract job and poll it to its end. */
	private async run_job(
		url: string,
		prompt: string,
		api_key: string,
		budget: ReturnType<typeof create_firecrawl_budget>,
		observe: (billed: unknown) => void,
	): Promise<unknown> {
		const extract_data = await make_firecrawl_request(
			this.name,
			config.processing.firecrawl_extract.base_url,
			api_key,
			{
				urls: [url],
				prompt,
				showSources: true,
				scrapeOptions: {
					formats: ['markdown'],
					onlyMainContent: true,
				},
			},
			config.processing.firecrawl_extract.timeout,
			firecrawl_extract_start_schema,
			budget.signal,
		);

		validate_firecrawl_response(
			extract_data,
			this.name,
			'Error starting extraction',
		);

		// Poll for extraction completion until the budget runs out;
		// the attempt count is only a backstop above it.
		const job_id = extract_data.id;
		try {
			const { data } = await poll_firecrawl_job(
				{
					provider_name: this.name,
					status_url: `${config.processing.firecrawl_extract.base_url}/${job_id}`,
					api_key,
					job_id,
					max_attempts:
						Math.ceil(
							config.processing.firecrawl_extract.timeout /
								POLL_INTERVAL_MS,
						) + 1,
					poll_interval: POLL_INTERVAL_MS,
					timeout: 30000,
					max_consecutive_failures: 3,
					signal: budget.signal,
					on_status: observe,
				},
				firecrawl_extract_status_schema,
			);
			if (data !== undefined) return data;
		} catch (error) {
			throw_if_aborted(get_request_signal());
			if (budget.deadline.aborted)
				throw extract_timeout_error(this.name, job_id);
			throw error;
		}
		throw no_data_error(this.name, job_id);
	}

	async process_content(
		url: string | string[],
		extract_depth: 'basic' | 'advanced' = 'basic',
		options?: Record<string, unknown>,
	): Promise<ProcessingResult> {
		// The caller's instruction, when given, is the extraction prompt.
		const query =
			typeof options?.query === 'string' ? options.query.trim() : '';
		// Extract works with a single URL at a time
		const extract_url = single_firecrawl_url(url, this.name);

		const extract_request = async () => {
			const api_key = validate_api_key(
				config.processing.firecrawl_extract.api_key,
				this.name,
			);

			const budget = create_firecrawl_budget(
				config.processing.firecrawl_extract.timeout,
			);
			// The latest status read or scraped page; either was billed
			// whatever the outcome, so an error carries its credits too.
			let observed: unknown;
			try {
				// Without a caller instruction, the depth picks a fixed one.
				const extraction_prompt =
					query ||
					(extract_depth === 'advanced'
						? 'Extract all relevant information from this page including: title, author, date published, main content, categories or tags, related links, and any structured data like product information, pricing, or specifications. Format the data in a well-structured way.'
						: 'Extract the main content, title, and author from this page. Summarize the key information.');

				const observe = (billed: unknown) => {
					observed = billed;
				};
				const data =
					config.processing.firecrawl_extract.base_url ===
					RETIRED_CLOUD_EXTRACT
						? await this.scrape_json(
								extract_url,
								extraction_prompt,
								api_key,
								budget.signal,
								observe,
							)
						: await this.run_job(
								extract_url,
								extraction_prompt,
								api_key,
								budget,
								observe,
							);

				const formatted_content = `# Extracted Data from ${extract_url}\n\n${JSON.stringify(data, null, 2)}`;
				// Create a single raw_content entry
				const raw_contents = [
					{
						url: extract_url,
						content: formatted_content,
					},
				];

				// Get title if available
				const title =
					data !== null &&
					typeof data === 'object' &&
					'title' in data &&
					typeof data.title === 'string'
						? data.title
						: `Extracted Data from ${extract_url}`;

				// Count words in the formatted content
				const word_count = count_words(formatted_content);

				const result: ProcessingResult = {
					content: formatted_content,
					raw_contents,
					metadata: {
						structured_data: data,
						title,
						word_count,
						urls_processed: 1,
						successful_extractions: 1,
						extract_depth,
					},
					source_provider: this.name,
				};
				record_firecrawl_credits(
					result,
					this.name,
					firecrawl_credits(observed),
				);
				return result;
			} catch (error) {
				try {
					handle_provider_error(error, this.name, 'extract data');
				} catch (typed) {
					record_firecrawl_credits(
						typed,
						this.name,
						firecrawl_credits(observed),
					);
					throw typed;
				}
			} finally {
				budget.dispose();
			}
		};

		return retry_with_backoff(extract_request, { max_retries: 0 });
	}
}
