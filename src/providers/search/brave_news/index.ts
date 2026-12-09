import * as v from 'valibot';
import { SearchResult } from '../../../common/types.js';
import { validate_api_key } from '../../../common/validation.js';
import { config } from '../../../config/env.js';
import {
	brave_request,
	brave_result_fields,
	set_query_params,
	validate_brave_filters,
	validate_integer_range,
} from '../brave/params.js';

const brave_news_response_schema = v.object({
	results: v.array(
		v.object({
			...brave_result_fields,
			extra_snippets: v.optional(v.array(v.string())),
		}),
	),
});

export interface BraveNewsSearchOptions {
	query: string;
	count?: number;
	offset?: number;
	country?: string;
	search_lang?: string;
	safesearch?: 'off' | 'moderate' | 'strict';
	freshness?: string;
	extra_snippets?: boolean;
}

export class BraveNewsSearchProvider {
	name = 'brave_news_search';
	description =
		'Real-time news search from thousands of sources worldwide. Returns articles with titles, descriptions, publication dates, and thumbnails. Supports freshness filtering (pd=24h, pw=7d, pm=31d, py=365d), pagination (offset 0-9), and up to 50 results per request.';

	async search(
		options: BraveNewsSearchOptions,
	): Promise<SearchResult[]> {
		validate_integer_range('count', options.count, 1, 50, this.name);
		validate_integer_range('offset', options.offset, 0, 9, this.name);
		validate_brave_filters(options, this.name);
		const api_key = validate_api_key(
			config.search.brave_news.api_key,
			this.name,
		);

		const params = new URLSearchParams({
			q: options.query.trim(),
		});
		set_query_params(params, options, [
			'count',
			'offset',
			'country',
			'search_lang',
			'safesearch',
			'freshness',
			'extra_snippets',
		]);

		return brave_request(
			this.name,
			`/news/search?${params}`,
			{
				api_key,
				timeout_ms: config.search.brave_news.timeout,
				schema: brave_news_response_schema,
				operation: 'search news',
			},
			(response) =>
				response.results.map((result) => {
					const snippets_text = result.extra_snippets?.length
						? `\n\nAdditional excerpts:\n${result.extra_snippets.join('\n')}`
						: '';

					return {
						title: result.title || result.url,
						url: result.url,
						snippet: (result.description || '') + snippets_text,
						source_provider: this.name,
						metadata: {
							age: result.age,
							page_age: result.page_age,
							source_hostname: result.meta_url?.hostname,
							favicon: result.meta_url?.favicon,
							thumbnail: result.thumbnail?.src,
						},
					};
				}),
		);
	}
}
