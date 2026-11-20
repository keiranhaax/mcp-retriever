import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import { presentation_schema } from '../../common/presentation.js';
import {
	ErrorType,
	ProviderError,
	SearchProvider,
	type SearchResult,
} from '../../common/types.js';
import { input_error } from '../../common/errors.js';
import { copy_response_metadata } from '../../common/response_metadata.js';
import {
	domain_plan,
	filter_by_domains,
} from '../../common/search_operators.js';
import { is_api_key_valid } from '../../common/validation.js';
import { define_presented_tool } from './define_tool.js';
import { tool_descriptions } from './descriptions.js';

// Concrete provider imports
import { config } from '../../config/env.js';
import { BraveSearchProvider } from '../../providers/search/brave/index.js';
import { ContextSearchProvider } from '../../providers/search/context/index.js';
import {
	EXA_REQUEST_LEVEL_KEYS,
	ExaSearchProvider,
} from '../../providers/search/exa/index.js';
import {
	TavilySearchProvider,
	tavily_search_controls_schema,
} from '../../providers/search/tavily/index.js';
import {
	SearxngSearchProvider,
	searxng_base_url,
} from '../../providers/search/searxng/index.js';
import { YouSearchProvider } from '../../providers/search/you/index.js';

export type WebSearchProviderName =
	| 'tavily'
	| 'brave'
	| 'exa'
	| 'you'
	| 'context'
	| 'searxng';

const providers = new Map<string, SearchProvider>();

// Providers that do not read search operators: top-level site: and
// -site: are lifted into their domain lists. Brave, Tavily and SearXNG
// read them from the query themselves.
const LIFTS_SITE_OPERATORS = new Set(['exa', 'context', 'you']);

const plan_domains = (
	provider: string,
	query: string,
	include_domains?: string[],
	exclude_domains?: string[],
) => {
	const lift = LIFTS_SITE_OPERATORS.has(provider);
	try {
		return domain_plan(query, include_domains, exclude_domains, {
			lift,
		});
	} catch (error) {
		// Reading operators refuses an impossible date, which these
		// providers never read: such a query is sent as before.
		if (
			lift &&
			error instanceof ProviderError &&
			error.type === ErrorType.INVALID_INPUT
		)
			return domain_plan(query, include_domains, exclude_domains, {
				lift: false,
			});
		throw error;
	}
};

/**
 * The locally filtered list, with the request-level data the provider
 * put on its first result kept: moved to the first result left, or,
 * when none is left but the call paid for a synthesized answer, on
 * the first result itself, marked as outside the domain filter.
 */
const keep_request_level = (
	found: SearchResult[],
	kept: SearchResult[],
): SearchResult[] => {
	const [first] = found;
	if (kept === found || !first?.metadata || kept[0] === first)
		return kept;
	const request_level = Object.fromEntries(
		EXA_REQUEST_LEVEL_KEYS.filter(
			(key) => first.metadata?.[key] !== undefined,
		).map((key) => [key, first.metadata![key]]),
	);
	if (Object.keys(request_level).length === 0) return kept;
	if (kept.length === 0)
		return request_level.output === undefined
			? kept
			: [
					{
						...first,
						metadata: {
							...first.metadata,
							outside_domain_filter: true,
						},
					},
				];
	const [head, ...rest] = kept;
	return [
		{ ...head, metadata: { ...head.metadata, ...request_level } },
		...rest,
	];
};

export const initialize_web_search = (): boolean => {
	providers.clear();
	if (is_api_key_valid(config.search.tavily.api_key, 'tavily'))
		providers.set('tavily', new TavilySearchProvider());
	if (is_api_key_valid(config.search.brave.api_key, 'brave'))
		providers.set('brave', new BraveSearchProvider());
	if (is_api_key_valid(config.search.exa.api_key, 'exa'))
		providers.set('exa', new ExaSearchProvider());
	if (is_api_key_valid(config.search.you.api_key, 'you'))
		providers.set('you', new YouSearchProvider());
	if (is_api_key_valid(config.search.context_dev.api_key, 'context'))
		providers.set('context', new ContextSearchProvider());
	// Keyless and off by default: only an operator-set URL enables it.
	if (searxng_base_url())
		providers.set('searxng', new SearxngSearchProvider());

	return providers.size > 0;
};

export const get_search_provider = (name: string) =>
	providers.get(name);

export const get_available_providers = () =>
	Array.from(providers.keys());

export const register_web_search = (
	server: McpServer<GenericSchema>,
) => {
	if (providers.size === 0) return;

	const provider_names = Array.from(
		providers.keys(),
	) as WebSearchProviderName[];

	define_presented_tool(
		server,
		{
			name: 'web_search',
			description: tool_descriptions.web_search,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: true,
			},
			category: 'search',
			provider: (input) => input.provider,
			// An Exa deep search costs far more than a fast one, so each
			// search type keeps its own spend estimate.
			cost_class: (input) =>
				input.provider === 'exa'
					? (input.search_type ?? 'auto')
					: undefined,
			schema: v.object({
				...presentation_schema.entries,
				...tavily_search_controls_schema.entries,
				query: v.pipe(
					v.string(),
					v.minLength(1),
					v.maxLength(5000),
					v.description('Search query'),
				),
				provider: v.pipe(
					v.picklist(provider_names),
					v.description('Search provider to use'),
				),
				limit: v.optional(
					v.pipe(
						v.number(),
						v.integer(),
						v.minValue(1),
						v.maxValue(100),
						v.description(
							'Maximum results. Tavily max 20 (more is rejected); Brave and You return at most 20, SearXNG at most 50; Exa and Context.dev max 100. Defaults are provider-specific.',
						),
					),
				),
				include_domains: v.optional(
					v.pipe(
						v.array(v.pipe(v.string(), v.maxLength(253))),
						v.maxLength(50),
						v.description('Only return results from these domains'),
					),
				),
				exclude_domains: v.optional(
					v.pipe(
						v.array(v.pipe(v.string(), v.maxLength(253))),
						v.maxLength(50),
						v.description('Exclude results from these domains'),
					),
				),
				search_type: v.optional(
					v.pipe(
						v.picklist([
							'instant',
							'fast',
							'auto',
							'lite',
							'deep-lite',
							'deep',
							'deep-reasoning',
						]),
						v.description(
							'Exa search type. Default auto. lite is cheapest and cache-only with a restricted parameter set; instant, fast and deep-reasoning are legacy. Only used when provider is exa.',
						),
					),
				),
				category: v.optional(
					v.pipe(
						v.picklist([
							'company',
							'people',
							'publication',
							'news',
							'personal site',
							'financial report',
						]),
						v.description(
							'Exa category filter. Only used when provider is exa.',
						),
					),
				),
				user_location: v.optional(
					v.pipe(
						v.string(),
						v.description(
							'Two-letter Exa user location country code, such as US.',
						),
					),
				),
				contents: v.optional(
					v.pipe(
						v.record(v.string(), v.any()),
						v.description(
							'Exa contents options. Only used when provider is exa.',
						),
					),
				),
				output_schema: v.optional(
					v.pipe(
						v.record(v.string(), v.any()),
						v.description(
							'Exa JSON output schema for synthesized output.',
						),
					),
				),
				system_prompt: v.optional(
					v.pipe(
						v.string(),
						v.maxLength(10000),
						v.description(
							'Exa system prompt for synthesized output.',
						),
					),
				),
				additional_queries: v.optional(
					v.pipe(
						v.array(v.pipe(v.string(), v.maxLength(2000))),
						v.maxLength(10),
						v.description(
							'Additional top-level Exa search queries for multi-query retrieval.',
						),
					),
				),
			}),
		},
		async ({
			query,
			provider,
			limit,
			include_domains,
			exclude_domains,
			search_type,
			category,
			user_location,
			contents,
			output_schema,
			system_prompt,
			additional_queries,
			search_depth,
			topic,
			time_range,
		}) => {
			if (
				provider !== 'tavily' &&
				[search_depth, topic, time_range].some(
					(value) => value !== undefined,
				)
			) {
				throw new ProviderError(
					ErrorType.INVALID_INPUT,
					'Tavily search controls require provider=tavily',
					'web_search',
					{ retryable: false },
				);
			}
			// Refuse controls the chosen provider cannot use rather than
			// dropping them silently.
			if (
				provider !== 'exa' &&
				[
					search_type,
					category,
					user_location,
					contents,
					output_schema,
					system_prompt,
					additional_queries,
				].some((value) => value !== undefined)
			) {
				throw input_error(
					'Exa search controls require provider=exa',
					'web_search',
				);
			}
			if (
				provider === 'tavily' &&
				limit !== undefined &&
				limit > 20
			) {
				throw new ProviderError(
					ErrorType.INVALID_INPUT,
					'Tavily supports at most 20 results',
					'tavily',
					{ retryable: false },
				);
			}
			const selected = providers.get(provider);
			if (!selected) {
				throw input_error(
					`Provider "${provider}" is not available. Available: ${Array.from(providers.keys()).join(', ')}`,
					'web_search',
				);
			}

			const plan = plan_domains(
				provider,
				query,
				include_domains,
				exclude_domains,
			);
			const found = await selected.search({
				query: plan.query,
				limit,
				include_domains: plan.include_domains.length
					? plan.include_domains
					: undefined,
				exclude_domains: plan.exclude_domains.length
					? plan.exclude_domains
					: undefined,
				search_type,
				category,
				user_location,
				contents,
				output_schema,
				system_prompt,
				additional_queries,
				...(provider === 'tavily'
					? { search_depth, topic, time_range }
					: {}),
			});
			const results = keep_request_level(
				found,
				filter_by_domains(found, plan.include, plan.exclude),
			);
			// Usage and request ids travel with the list the caller gets.
			if (results !== found) copy_response_metadata(found, results);
			return { result: results, operation: 'search', query };
		},
	);
};
