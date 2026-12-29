import * as v from 'valibot';
import { sanitize_query } from '../../../common/errors.js';
import { provider_json_request } from '../../../common/provider_request.js';
import { set_response_metadata } from '../../../common/response_metadata.js';
import {
	apply_search_operators,
	type DomainFilter,
	filter_by_domains,
	parse_domain_filter,
	parse_search_operators,
	top_level_operators,
	without_operators,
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
import { tavily_country } from './countries.js';

export const tavily_search_controls_schema = v.object({
	search_depth: v.optional(
		v.pipe(
			v.picklist(['basic', 'advanced', 'fast', 'ultra-fast']),
			v.description(
				'Tavily only. Default basic; advanced uses more provider credits. No automatic depth selection.',
			),
		),
	),
	topic: v.optional(
		v.pipe(
			v.picklist(['general', 'news', 'finance']),
			v.description(
				'Tavily only. Default general; news/finance cannot use a mapped country operator.',
			),
		),
	),
	time_range: v.optional(
		v.pipe(
			v.picklist(['day', 'week', 'month', 'year']),
			v.description(
				'Tavily only. Relative recency; cannot combine with before:/after: date operators.',
			),
		),
	),
});

const tavily_search_response_schema = v.object({
	results: v.optional(
		v.array(
			v.object({
				title: v.string(),
				url: v.string(),
				content: v.string(),
				score: v.number(),
			}),
		),
	),
	// Optional diagnostics must not invalidate otherwise valid content.
	request_id: v.optional(v.unknown()),
	response_time: v.optional(v.unknown()),
	usage: v.optional(v.unknown()),
});

const normalize_tavily_date = (date: string) => {
	if (/^\d{4}$/.test(date)) return `${date}-01-01`;
	if (/^\d{4}-\d{2}$/.test(date)) return `${date}-01`;
	return date;
};

interface DomainLists {
	/** Hosts Tavily can enforce natively. */
	send: string[];
	/** Path filters Tavily cannot express; applied to the results. */
	local: DomainFilter[];
}

// Tavily takes bare domains only. A path is stripped for the request
// and enforced locally; an excluded path is enforced locally only,
// since excluding its whole host would drop unrelated pages.
const domain_lists = (
	values: string[],
	mode: 'include' | 'exclude',
): DomainLists => {
	const filters = values.map(parse_domain_filter);
	const send = new Set<string>();
	filters.forEach((filter, index) => {
		if (!filter) send.add(values[index]);
		else if (mode === 'include' || !filter.path)
			send.add(filter.host);
	});
	const parsed = filters.filter(
		(filter): filter is DomainFilter => filter !== undefined,
	);
	// An include list is one OR filter, so it is checked locally as a
	// whole, and only when every entry could be read.
	const local =
		mode === 'exclude'
			? parsed.filter((filter) => filter.path)
			: parsed.length === filters.length &&
				  parsed.some((filter) => filter.path)
				? parsed
				: [];
	return { send: [...send], local };
};

export class TavilySearchProvider implements SearchProvider {
	name = 'tavily';
	description =
		'Search the web using Tavily Search API. Best for factual queries requiring reliable sources and citations. Supports domain filtering through API parameters (include_domains/exclude_domains). Provides high-quality results for technical, scientific, and academic topics. Use when you need verified information with strong citation support.';

	async search(params: BaseSearchParams): Promise<SearchResult[]> {
		if (!v.safeParse(tavily_search_controls_schema, params).success) {
			throw new ProviderError(
				ErrorType.INVALID_INPUT,
				'Invalid Tavily search controls',
				this.name,
				{ retryable: false },
			);
		}
		const api_key = validate_api_key(
			config.search.tavily.api_key,
			this.name,
		);

		const parsed_query = parse_search_operators(params.query);
		const search_params = apply_search_operators(parsed_query);
		// Native API filters are global constraints. Lift only operators
		// that constrain the whole query, never out of OR, NOT or groups,
		// and never collapse repeated scalars.
		const can_map =
			!parsed_query.operators.some((op) => op.type === 'boolean') &&
			!/[()]/.test(params.query);
		const lifted = top_level_operators(parsed_query, [
			'site',
			'exclude_site',
			'before',
			'after',
			'location',
		]).filter((op) =>
			op.type === 'site' || op.type === 'exclude_site'
				? parse_domain_filter(op.value) !== undefined
				: parsed_query.operators.filter(
						(other) => other.type === op.type,
					).length === 1,
		);
		const lifted_value = (type: string) =>
			lifted.find((op) => op.type === type)?.value;
		const location = lifted_value('location');
		const country =
			location === undefined ? undefined : tavily_country(location);
		const ignored_operators =
			location !== undefined && country === undefined
				? ['location']
				: [];

		if (
			params.time_range !== undefined &&
			parsed_query.operators.some(
				(op) => op.type === 'before' || op.type === 'after',
			)
		) {
			throw new ProviderError(
				ErrorType.INVALID_INPUT,
				'Tavily time_range cannot be combined with before:/after: operators',
				this.name,
				{ retryable: false },
			);
		}
		if (
			params.topic !== undefined &&
			params.topic !== 'general' &&
			country !== undefined
		) {
			throw new ProviderError(
				ErrorType.INVALID_INPUT,
				'Tavily country operators require topic=general',
				this.name,
				{ retryable: false },
			);
		}

		// Merge operator-extracted domains with explicit params
		const include = domain_lists(
			[
				...(params.include_domains ?? []),
				...lifted
					.filter((op) => op.type === 'site')
					.map((op) => op.value),
			],
			'include',
		);
		const exclude = domain_lists(
			[
				...(params.exclude_domains ?? []),
				...lifted
					.filter((op) => op.type === 'exclude_site')
					.map((op) => op.value),
			],
			'exclude',
		);

		const request_body: Record<string, any> = {
			// A query of nothing but lifted operators is sent as written.
			query: sanitize_query(
				without_operators(params.query, lifted) || params.query,
			),
			max_results: Math.min(params.limit ?? 5, 20),
			include_domains: include.send,
			exclude_domains: exclude.send,
			search_depth: params.search_depth ?? 'basic',
			topic: params.topic ?? 'general',
			time_range: params.time_range,
			include_usage: true,
		};

		// Map date operators to Tavily's start_date/end_date
		const after = lifted_value('after');
		if (after) request_body.start_date = normalize_tavily_date(after);
		const before = lifted_value('before');
		if (before) request_body.end_date = normalize_tavily_date(before);

		// Map exact phrases to Tavily's exact_match
		if (
			can_map &&
			search_params.exact_phrases &&
			search_params.exact_phrases.length > 0
		) {
			request_body.exact_match = true;
		}

		// Tavily rejects anything but its documented country names.
		if (country) request_body.country = country;

		return provider_json_request(
			this.name,
			{
				url: `${config.search.tavily.base_url}/search`,
				method: 'POST',
				headers: {
					Authorization: `Bearer ${api_key}`,
					'Content-Type': 'application/json',
				},
				body: request_body,
				timeout_ms: config.search.tavily.timeout,
				schema: tavily_search_response_schema,
				operation: 'fetch search results',
			},
			(data) => {
				const results: SearchResult[] = filter_by_domains(
					(data.results ?? [])
						.filter((result) => result.url.trim())
						.map((result) => ({
							title: result.title,
							url: result.url,
							snippet: result.content,
							score: result.score,
							source_provider: this.name,
						})),
					include.local,
					exclude.local,
				);
				if (ignored_operators.length)
					for (const result of results)
						result.metadata = { ignored_operators };
				set_response_metadata(results, data);
				return results;
			},
		);
	}
}
