import * as v from 'valibot';
import {
	apply_search_operators,
	build_query_with_operators,
	type DomainFilter,
	filter_by_domains,
	parse_domain_filter,
	parse_search_operators,
} from '../../../common/search_operators.js';
import {
	BaseSearchParams,
	ErrorType,
	ProviderError,
	SearchProvider,
	SearchResult,
} from '../../../common/types.js';
import { validate_api_key } from '../../../common/validation.js';
import { config } from '../../../config/env.js';
import { brave_request } from './params.js';

// Brave documents `web` and `description` as nullable.
const brave_search_response_schema = v.object({
	web: v.nullish(
		v.object({
			results: v.array(
				v.object({
					title: v.optional(v.string()),
					url: v.optional(v.string()),
					description: v.nullish(v.string()),
					extra_snippets: v.optional(v.unknown()),
				}),
			),
		}),
	),
});

export class BraveSearchProvider implements SearchProvider {
	name = 'brave';
	description =
		'Privacy-focused search with operators: site:, -site:, filetype:/ext:, intitle:, inurl:, inbody:, inpage:, lang:, loc:, before:, after:, +term, -term, "exact". Best for technical content and privacy-sensitive queries.';

	async search(params: BaseSearchParams): Promise<SearchResult[]> {
		const api_key = validate_api_key(
			config.search.brave.api_key,
			this.name,
		);

		// Parse search operators from the query
		const parsed_query = parse_search_operators(params.query);
		const search_params = apply_search_operators(parsed_query);

		// Build query with all operators using shared utility
		let query = build_query_with_operators(
			search_params,
			params.include_domains,
			params.exclude_domains,
		);
		const limit = Math.min(params.limit ?? 5, 20);

		// Brave API limits: 400 chars / 50 words per query, max 20 results
		const fits = (text: string) =>
			text.length <= 400 && text.split(/\s+/).length <= 50;
		// When only the domain operators push the query over the limits,
		// send it without them and filter the results by host instead.
		const include = (params.include_domains ?? []).map(
			parse_domain_filter,
		);
		const exclude = (params.exclude_domains ?? []).map(
			parse_domain_filter,
		);
		const local =
			!fits(query) &&
			include.length + exclude.length > 0 &&
			[...include, ...exclude].every(Boolean);
		if (local) query = build_query_with_operators(search_params);
		if (!fits(query)) {
			throw new ProviderError(
				ErrorType.INVALID_INPUT,
				'Brave query exceeds API limits (400 characters / 50 words). Shorten the query.',
				this.name,
				{ retryable: false },
			);
		}

		const query_params = new URLSearchParams({
			q: query,
			// Ask for the most hits when some will be filtered out here.
			count: String(local ? 20 : limit),
			result_filter: 'web',
			text_decorations: 'false',
		});

		return brave_request(
			this.name,
			`/web/search?${query_params}`,
			{
				api_key,
				timeout_ms: config.search.brave.timeout,
				schema: brave_search_response_schema,
				operation: 'fetch search results',
			},
			(data) => {
				const results = (data.web?.results || [])
					.filter(
						(
							result,
						): result is typeof result & {
							url: string;
						} => Boolean(result.url?.trim()),
					)
					.map((result) => ({
						title: result.title ?? result.url,
						url: result.url,
						snippet:
							result.description?.trim() ||
							!Array.isArray(result.extra_snippets)
								? (result.description ?? '')
								: (result.extra_snippets.find(
										(item): item is string =>
											typeof item === 'string' && !!item.trim(),
									) ??
									result.description ??
									''),
						source_provider: this.name,
					}));
				return local
					? filter_by_domains(
							results,
							include as DomainFilter[],
							exclude as DomainFilter[],
						).slice(0, limit)
					: results;
			},
		);
	}
}
