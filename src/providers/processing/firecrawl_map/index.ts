import * as v from 'valibot';
import { handle_provider_error } from '../../../common/errors.js';
import {
	firecrawl_credits,
	make_firecrawl_request,
	record_firecrawl_credits,
	validate_firecrawl_response,
} from '../../../common/firecrawl_utils.js';
import {
	get_response_metadata,
	mark_response_cached,
} from '../../../common/response_metadata.js';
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

const firecrawl_map_response_schema = v.object({
	success: v.boolean(),
	links: v.optional(
		v.array(
			v.object({
				url: v.string(),
				title: v.optional(v.string()),
				description: v.optional(v.string()),
			}),
		),
	),
	creditsUsed: v.optional(v.unknown()),
	error: v.optional(v.string()),
});

type FirecrawlMapResponse = v.InferOutput<
	typeof firecrawl_map_response_schema
>;

// Whether a map discovered any URL. The check below and the cache
// share this rule, so an empty answer is never replayed.
const found_links = (
	data: FirecrawlMapResponse,
): data is FirecrawlMapResponse & {
	links: NonNullable<FirecrawlMapResponse['links']>;
} => Boolean(data.links?.length);

export class FirecrawlMapProvider implements ProcessingProvider {
	name = 'firecrawl_map';
	description =
		'Fast URL collection from websites for comprehensive site mapping using Firecrawl. Efficiently discovers all accessible URLs within a domain without extracting content. Best for site auditing, URL discovery, and preparing for targeted content extraction.';

	async process_content(
		url: string | string[],
		extract_depth: 'basic' | 'advanced' = 'basic',
	): Promise<ProcessingResult> {
		// Map only works with a single URL (the starting point)
		const urls = validate_processing_urls(url, this.name);
		if (urls.length !== 1) {
			throw new ProviderError(
				ErrorType.INVALID_INPUT,
				'This mode requires exactly one URL',
				this.name,
			);
		}
		const map_url = urls[0];

		const map_request = async () => {
			const api_key = validate_api_key(
				config.processing.firecrawl_map.api_key,
				this.name,
			);

			try {
				// Start the map operation
				const map_data = await make_firecrawl_request(
					this.name,
					config.processing.firecrawl_map.base_url,
					api_key,
					{
						url: map_url,
						limit: extract_depth === 'advanced' ? 200 : 50,
						includeSubdomains: false,
					},
					config.processing.firecrawl_map.timeout,
					firecrawl_map_response_schema,
					undefined,
					// Mapping a site is an idempotent lookup.
					{ cacheable: true, cache_if: found_links },
				);

				validate_firecrawl_response(
					map_data,
					this.name,
					'Error mapping website',
				);
				// A replay was charged when the cache was filled.
				const replayed =
					get_response_metadata(map_data)?.cached === true;
				const credits = replayed
					? undefined
					: firecrawl_credits(map_data);

				if (!found_links(map_data)) {
					const empty = new ProviderError(
						ErrorType.PROVIDER_ERROR,
						'No URLs discovered during mapping',
						this.name,
						{ retryable: false, cause: 'no_results' },
					);
					// The map ran and was charged; the ledger keeps it.
					record_firecrawl_credits(empty, this.name, credits);
					throw empty;
				}

				// Format the links as a list with descriptions
				const formatted_content =
					`# Site Map for ${map_url}\n\n` +
					`Found ${map_data.links.length} URLs:\n\n` +
					map_data.links
						.map((link) =>
							link.title
								? `- ${link.url} — ${link.title}`
								: `- ${link.url}`,
						)
						.join('\n');

				// Create a single raw_content entry with all URLs
				const raw_contents = [
					{
						url: map_url,
						content: formatted_content,
					},
				];

				const result: ProcessingResult = {
					content: formatted_content,
					raw_contents,
					metadata: {
						title: `Site Map for ${map_url}`,
						word_count: map_data.links.length, // Count URLs as "words"
						urls_processed: 1, // We only processed the starting URL
						successful_extractions: 1,
						extract_depth,
					},
					source_provider: this.name,
				};
				if (replayed) mark_response_cached(result);
				else record_firecrawl_credits(result, this.name, credits);
				return result;
			} catch (error) {
				handle_provider_error(error, this.name, 'map website');
			}
		};

		return retry_with_backoff(map_request, { max_retries: 0 });
	}
}
