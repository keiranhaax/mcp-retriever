import * as v from 'valibot';
import { provider_json_request } from '../../../common/provider_request.js';
import { sanitize_exa_control_metadata } from '../../../common/provider_sanitization.js';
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

interface ExaSimilarRequest {
	url: string;
	numResults?: number;
	contents?: {
		text?: { maxCharacters?: number };
		highlights?: boolean;
		summary?: boolean;
	};
	includeDomains?: string[];
	excludeDomains?: string[];
}

const exa_similar_response_schema = v.object({
	results: v.array(
		v.object({
			id: v.string(),
			title: v.nullish(v.string()),
			url: v.string(),
			text: v.nullish(v.string()),
			highlights: v.nullish(v.array(v.string())),
			summary: v.nullish(v.string()),
			publishedDate: v.nullish(v.string()),
			author: v.nullish(v.string()),
			score: v.nullish(v.number()),
		}),
	),
	requestId: v.optional(v.unknown()),
	costDollars: v.optional(v.unknown()),
});

export class ExaSimilarProvider implements ProcessingProvider {
	name = 'exa_similar';
	description =
		'Find web pages semantically similar to a given URL using Exa';

	async process_content(
		url: string | string[],
		extract_depth: 'basic' | 'advanced' = 'basic',
	): Promise<ProcessingResult> {
		const api_key = validate_api_key(
			config.processing.exa_similar.api_key,
			this.name,
		);

		if (Array.isArray(url) && url.length !== 1) {
			throw new ProviderError(
				ErrorType.INVALID_INPUT,
				'This mode requires exactly one URL',
				this.name,
			);
		}
		// This provider only accepts a single URL
		const target_url = Array.isArray(url) ? url[0] : url;

		if (!target_url) {
			throw new ProviderError(
				ErrorType.INVALID_INPUT,
				'A URL must be provided',
				this.name,
			);
		}

		// Validate URL format
		validate_processing_urls(target_url, this.name);

		const request_body: ExaSimilarRequest = {
			url: target_url,
			numResults: extract_depth === 'advanced' ? 15 : 10,
			contents: {
				text: {
					maxCharacters: extract_depth === 'advanced' ? 3000 : 1500,
				},
				highlights: extract_depth === 'advanced',
				summary: extract_depth === 'advanced',
			},
		};

		return provider_json_request(
			this.name,
			{
				url: `${config.processing.exa_similar.base_url}/findSimilar`,
				method: 'POST',
				headers: {
					'x-api-key': api_key,
					Authorization: `Bearer ${api_key}`,
					'Content-Type': 'application/json',
				},
				body: request_body,
				timeout_ms: config.processing.exa_similar.timeout,
				schema: exa_similar_response_schema,
				operation: 'find similar pages',
			},
			(data) => {
				const controls = sanitize_exa_control_metadata(data);
				// The search worked and found nothing, which no retry
				// changes. Thrown before the cache commit; the paid call
				// still reports its cost.
				if (data.results.length === 0) {
					const empty = new ProviderError(
						ErrorType.PROVIDER_ERROR,
						'No similar pages found',
						this.name,
						{ retryable: false, cause: 'no_results' },
					);
					set_response_metadata(empty, controls, this.name);
					throw empty;
				}

				// Combine all content
				let combined_content = `# Similar Pages to ${target_url}\n\n`;
				combined_content += `Found ${data.results.length} similar pages:\n\n`;

				const raw_contents: Array<{ url: string; content: string }> =
					[];
				let total_word_count = 0;

				for (const result of data.results) {
					const content =
						result.text || result.summary || 'No content available';
					const word_count = content.split(/\s+/).length;
					total_word_count += word_count;

					// Add to combined content
					combined_content += `## ${result.title ?? result.url}\n\n`;
					if (result.author) {
						combined_content += `**Author:** ${result.author}\n`;
					}
					if (result.publishedDate) {
						combined_content += `**Published:** ${result.publishedDate}\n`;
					}
					if (result.score) {
						combined_content += `**Similarity Score:** ${result.score.toFixed(
							3,
						)}\n`;
					}
					combined_content += `**URL:** ${result.url}\n\n`;

					if (result.highlights && result.highlights.length > 0) {
						combined_content += `**Key Highlights:**\n`;
						for (const highlight of result.highlights) {
							combined_content += `- ${highlight}\n`;
						}
						combined_content += '\n';
					}

					if (result.summary && result.text) {
						combined_content += `**Summary:** ${result.summary}\n\n`;
						combined_content += `**Content Preview:**\n${result.text.substring(
							0,
							500,
						)}${result.text.length > 500 ? '...' : ''}\n\n`;
					} else {
						combined_content += `${content.substring(0, 500)}${
							content.length > 500 ? '...' : ''
						}\n\n`;
					}

					combined_content += '---\n\n';

					// Add to raw contents
					raw_contents.push({
						url: result.url,
						content: content,
					});
				}

				const result: ProcessingResult = {
					content: combined_content,
					raw_contents,
					metadata: {
						title: `Similar pages to ${target_url}`,
						word_count: total_word_count,
						urls_processed: data.results.length,
						successful_extractions: data.results.length,
						extract_depth,
						original_url: target_url,
						requestId: controls.requestId,
					},
					source_provider: this.name,
				};
				set_response_metadata(result, controls, this.name);
				return result;
			},
		);
	}
}
