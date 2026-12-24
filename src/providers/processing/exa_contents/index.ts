import * as v from 'valibot';
import { is_gone_status } from '../../../common/archive_fallback.js';
import {
	count_words,
	plain_input_error,
	provider_json_request,
	terminal_error,
} from '../../../common/provider_request.js';
import {
	sanitize_exa_control_metadata,
	sanitize_exa_statuses,
} from '../../../common/provider_sanitization.js';
import { set_response_metadata } from '../../../common/response_metadata.js';
import {
	ProcessingProvider,
	ProcessingResult,
} from '../../../common/types.js';
import {
	validate_api_key,
	validate_processing_urls,
} from '../../../common/validation.js';
import { config } from '../../../config/env.js';

interface ExaContentsRequest {
	// Exa now prefers 'urls'. 'ids' is deprecated but still supported.
	urls?: string[];
	ids?: string[];
	text?: boolean;
	highlights?: boolean;
	summary?: Record<string, never>;
}

const exa_contents_response_schema = v.object({
	results: v.array(
		v.object({
			id: v.optional(v.string()),
			title: v.nullish(v.string()),
			url: v.string(),
			text: v.nullish(v.string()),
			highlights: v.nullish(v.array(v.string())),
			summary: v.nullish(v.string()),
			publishedDate: v.nullish(v.string()),
			author: v.nullish(v.string()),
		}),
	),
	statuses: v.optional(
		v.array(
			v.object({
				id: v.string(),
				status: v.picklist(['success', 'error']),
				source: v.optional(v.unknown()),
				error: v.optional(v.unknown()),
			}),
		),
	),
	requestId: v.optional(v.unknown()),
	costDollars: v.optional(v.unknown()),
});

export class ExaContentsProvider implements ProcessingProvider {
	name = 'exa_contents';
	description = 'Extract full content from Exa search result IDs';

	async process_content(
		idsOrUrls: string | string[],
		extract_depth: 'basic' | 'advanced' = 'basic',
		options?: { max_retries?: 0 },
	): Promise<ProcessingResult> {
		const api_key = validate_api_key(
			config.processing.exa_contents.api_key,
			this.name,
		);

		const items = Array.isArray(idsOrUrls) ? idsOrUrls : [idsOrUrls];

		if (items.length === 0) {
			throw plain_input_error(
				'At least one ID must be provided',
				this.name,
			);
		}

		// Exa accepts either all public URLs or all result IDs, not a mix.
		// A result ID is opaque: anything that parses as a URL or has a
		// host or path shape (a dot, slash, backslash, colon port, or
		// localhost) must pass URL validation instead of skipping it.
		const looksLikeUrl = (value: string) => {
			try {
				new URL(value);
				return true;
			} catch {
				return (
					/[./\\:]/.test(value) || value.toLowerCase() === 'localhost'
				);
			}
		};
		const url_like = items.filter(looksLikeUrl);
		if (url_like.length > 0)
			validate_processing_urls(url_like, this.name);
		if (url_like.length > 0 && url_like.length !== items.length) {
			throw plain_input_error(
				'Do not mix Exa result IDs and URLs in one contents request',
				this.name,
			);
		}
		const allAreUrls = url_like.length === items.length;

		const request_body: ExaContentsRequest = {
			...(allAreUrls ? { urls: items } : { ids: items }),
			text: true,
			highlights: extract_depth === 'advanced',
			...(extract_depth === 'advanced' ? { summary: {} } : {}),
		};

		return provider_json_request(
			this.name,
			{
				url: `${config.processing.exa_contents.base_url}/contents`,
				method: 'POST',
				headers: {
					'x-api-key': api_key,
					Authorization: `Bearer ${api_key}`,
					'Content-Type': 'application/json',
				},
				body: request_body,
				timeout_ms: config.processing.exa_contents.timeout,
				schema: exa_contents_response_schema,
				operation: 'extract contents',
				...(options?.max_retries === 0 ? { max_retries: 0 } : {}),
				// A batch with failed URLs is returned but not replayed.
				cache_if: (result) => !result.metadata.failed_urls,
			},
			(data) => {
				const controls = sanitize_exa_control_metadata(data);
				const statuses = sanitize_exa_statuses(data.statuses);

				// Combine all content
				let combined_content = '';
				const raw_contents: NonNullable<
					ProcessingResult['raw_contents']
				> = [];
				let total_word_count = 0;
				const failed_urls = new Set(
					(statuses ?? [])
						.filter((item) => item.status === 'error')
						.map((item) => item.id),
				);
				// Exa names the page itself gone with an HTTP 404/410 or a
				// not-found tag; the opt-in archive fallback acts on these.
				const gone_urls = (statuses ?? [])
					.filter(
						(item) =>
							item.status === 'error' &&
							(is_gone_status(item.error?.httpStatusCode) ||
								/not_found|gone/i.test(item.error?.tag ?? '')),
					)
					.map((item) => item.id);

				for (const result of data.results) {
					if (
						failed_urls.has(result.id ?? result.url) ||
						failed_urls.has(result.url)
					)
						continue;
					const highlights = (result.highlights ?? []).filter(
						(text) => text.trim(),
					);
					const joined_highlights = highlights.join('\n\n');
					const content =
						[result.text, result.summary, joined_highlights].find(
							(text) => text?.trim(),
						) ?? '';
					if (!content) {
						failed_urls.add(result.id ?? result.url);
						continue;
					}
					const word_count = count_words(content);
					total_word_count += word_count;

					// Add to combined content
					combined_content += `## ${result.title ?? result.url}\n\n`;
					if (result.author) {
						combined_content += `**Author:** ${result.author}\n`;
					}
					if (result.publishedDate) {
						combined_content += `**Published:** ${result.publishedDate}\n`;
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
						combined_content += `**Full Content:**\n${result.text}\n\n`;
					} else {
						combined_content += `${content}\n\n`;
					}

					combined_content += '---\n\n';

					// Add to raw contents
					raw_contents.push({
						url: result.url,
						content: content,
						...(result.summary?.trim() && result.summary !== content
							? { summary: result.summary }
							: {}),
						...(highlights.length && joined_highlights !== content
							? { highlights }
							: {}),
					});
				}

				if (raw_contents.length === 0) {
					const empty = terminal_error(
						'No content returned from Exa contents',
						this.name,
						{
							cause: 'no_content',
							...(gone_urls.length ? { gone_urls } : {}),
						},
					);
					set_response_metadata(empty, controls, this.name);
					throw empty;
				}

				const result: ProcessingResult = {
					content: combined_content,
					raw_contents,
					metadata: {
						title: `Content from ${raw_contents.length} Exa results`,
						word_count: total_word_count,
						urls_processed: items.length,
						successful_extractions: raw_contents.length,
						failed_urls: failed_urls.size
							? [...failed_urls]
							: undefined,
						...(gone_urls.length ? { gone_urls } : {}),
						statuses,
						extract_depth,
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
