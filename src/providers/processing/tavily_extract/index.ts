import * as v from 'valibot';
import { is_gone_message } from '../../../common/archive_fallback.js';
import {
	count_words,
	provider_json_request,
	terminal_error,
} from '../../../common/provider_request.js';
import { set_response_metadata } from '../../../common/response_metadata.js';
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

export const tavily_extract_format_schema = v.picklist([
	'markdown',
	'text',
]);

const tavily_extract_response_schema = v.object({
	results: v.array(
		v.object({
			url: v.string(),
			raw_content: v.string(),
			images: v.optional(v.array(v.string())),
		}),
	),
	failed_results: v.array(
		v.object({
			url: v.string(),
			error: v.string(),
		}),
	),
	// Optional diagnostics must not invalidate otherwise valid content.
	request_id: v.optional(v.unknown()),
	response_time: v.optional(v.unknown()),
	usage: v.optional(v.unknown()),
});

export class TavilyExtractProvider implements ProcessingProvider {
	name = 'tavily_extract';
	description =
		'Extract web page content from single or multiple URLs using Tavily Extract. Efficiently converts web content into clean, processable text with configurable extraction depth and optional image extraction. Returns both combined and individual URL content. Best for content analysis, data collection, and research.';

	async process_content(
		url: string | string[],
		extract_depth: 'basic' | 'advanced' = 'basic',
		options?: {
			query?: string;
			chunks_per_source?: number;
			format?: 'markdown' | 'text';
		},
	): Promise<ProcessingResult> {
		const urls = validate_processing_urls(url, this.name);
		if (
			options?.format !== undefined &&
			!v.safeParse(tavily_extract_format_schema, options.format)
				.success
		) {
			throw new ProviderError(
				ErrorType.INVALID_INPUT,
				'Tavily extraction format must be markdown or text',
				this.name,
				{ retryable: false },
			);
		}
		if (
			(options?.query !== undefined &&
				(typeof options.query !== 'string' ||
					!options.query.trim())) ||
			(options?.chunks_per_source !== undefined &&
				(!options.query?.trim() ||
					!Number.isInteger(options.chunks_per_source) ||
					options.chunks_per_source < 1 ||
					options.chunks_per_source > 5))
		) {
			throw new ProviderError(
				ErrorType.INVALID_INPUT,
				'Tavily chunk reranking requires a non-empty query and chunks_per_source must be an integer from 1 to 5',
				this.name,
				{ retryable: false },
			);
		}

		const api_key = validate_api_key(
			config.processing.tavily_extract.api_key,
			this.name,
		);

		return provider_json_request(
			this.name,
			{
				url: `${config.processing.tavily_extract.base_url}/extract`,
				method: 'POST',
				headers: {
					Authorization: `Bearer ${api_key}`,
					'Content-Type': 'application/json',
				},
				body: {
					urls: urls,
					include_images: false,
					// Off by default at Tavily; without it the spend ledger
					// never sees extract credits.
					include_usage: true,
					extract_depth,
					query: options?.query,
					chunks_per_source: options?.chunks_per_source,
					format: options?.format,
				},
				timeout_ms: config.processing.tavily_extract.timeout,
				schema: tavily_extract_response_schema,
				operation: 'extract content',
				// A batch with failed URLs is returned but not replayed.
				cache_if: (result) => !result.metadata.failed_urls,
			},
			(data) => {
				// Pages Tavily reports gone (404/410 or equivalent text) are
				// listed by URL only, so an opt-in archive fallback can act on
				// them; the provider's text itself is never stored.
				const gone_urls = data.failed_results
					.filter((failed) => is_gone_message(failed.error))
					.map((failed) => failed.url);
				const failed_urls = data.failed_results.map((row) => row.url);
				const raw_contents = data.results.flatMap(
					({ url, raw_content }) => {
						if (raw_content.trim())
							return [{ url, content: raw_content }];
						failed_urls.push(url);
						return [];
					},
				);
				if (!raw_contents.length) {
					// A deterministic empty extraction must not be retried:
					// the second paid call returns the same nothing.
					const empty = terminal_error(
						'No content extracted from URL',
						this.name,
						{
							cause: 'no_content',
							// Only Tavily's generic extraction miss is eligible.
							// Keep unknown reasons and target failures terminal.
							...(data.failed_results.some(
								(row) =>
									!/^failed to retrieve content[.]?$/i.test(
										row.error.trim(),
									),
							)
								? { failed_target: true }
								: {}),
							...(gone_urls.length ? { gone_urls } : {}),
						},
					);
					set_response_metadata(empty, data);
					throw empty;
				}

				// Combine all results into a single content string
				const combined_content = raw_contents
					.map((result) => result.content)
					.join('\n\n');

				// Calculate total word count
				const word_count = count_words(combined_content);

				const result: ProcessingResult = {
					content: combined_content,
					raw_contents,
					metadata: {
						word_count,
						failed_urls: failed_urls.length ? failed_urls : undefined,
						...(gone_urls.length ? { gone_urls } : {}),
						urls_processed: urls.length,
						successful_extractions: raw_contents.length,
						extract_depth,
					},
					source_provider: this.name,
				};
				set_response_metadata(result, data);
				return result;
			},
		);
	}
}
