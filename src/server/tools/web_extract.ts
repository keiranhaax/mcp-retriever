import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import { with_archive_fallback } from '../../common/archive_fallback.js';
import { input_error } from '../../common/errors.js';
import { firecrawl_format_schema } from '../../common/firecrawl_utils.js';
import { presentation_schema } from '../../common/presentation.js';
import { ProcessingProvider } from '../../common/types.js';
import {
	is_api_key_valid,
	validate_processing_urls,
} from '../../common/validation.js';
import { config } from '../../config/env.js';
import {
	define_presented_tool,
	distinct_urls,
} from './define_tool.js';
import { tool_descriptions } from './descriptions.js';

// Concrete provider imports
import { ContextHighlightsProvider } from '../../providers/processing/context_highlights/index.js';
import { ExaContentsProvider } from '../../providers/processing/exa_contents/index.js';
import { ExaSimilarProvider } from '../../providers/processing/exa_similar/index.js';
import { FirecrawlActionsProvider } from '../../providers/processing/firecrawl_actions/index.js';
import { FirecrawlCrawlProvider } from '../../providers/processing/firecrawl_crawl/index.js';
import { FirecrawlExtractProvider } from '../../providers/processing/firecrawl_extract/index.js';
import { FirecrawlMapProvider } from '../../providers/processing/firecrawl_map/index.js';
import { FirecrawlScrapeProvider } from '../../providers/processing/firecrawl_scrape/index.js';
import {
	TavilyExtractProvider,
	tavily_extract_format_schema,
} from '../../providers/processing/tavily_extract/index.js';
import { FirecrawlSearchProvider } from '../../providers/processing/firecrawl_search/index.js';
import {
	invalid_input,
	optional_boolean,
	optional_described,
	optional_domain_list,
	optional_integer,
	optional_text,
} from './tool_inputs.js';

export type WebExtractProvider =
	| 'tavily'
	| 'firecrawl'
	| 'exa'
	| 'context';

export type WebExtractMode =
	| 'extract'
	| 'summarize'
	| 'scrape'
	| 'crawl'
	| 'map'
	| 'actions'
	| 'search'
	| 'contents'
	| 'similar'
	| 'highlights'
	| 'markdown';

// Provider key combines provider + mode
type ProviderKey = string;

const providers = new Map<ProviderKey, ProcessingProvider>();

const make_key = (provider: string, mode: string): ProviderKey =>
	`${provider}:${mode}`;

// What each provider serves: the key whose presence enables it and a
// factory per mode. Providers register in this order.
const provider_catalog: Record<
	WebExtractProvider,
	{
		label: string;
		api_key: () => string | undefined;
		modes: Partial<Record<WebExtractMode, () => ProcessingProvider>>;
	}
> = {
	tavily: {
		label: 'tavily_extract',
		api_key: () => config.processing.tavily_extract.api_key,
		modes: { extract: () => new TavilyExtractProvider() },
	},
	firecrawl: {
		label: 'firecrawl',
		api_key: () => config.processing.firecrawl_scrape.api_key,
		modes: {
			scrape: () => new FirecrawlScrapeProvider(),
			summarize: () => new FirecrawlScrapeProvider(),
			crawl: () => new FirecrawlCrawlProvider(),
			map: () => new FirecrawlMapProvider(),
			extract: () => new FirecrawlExtractProvider(),
			actions: () => new FirecrawlActionsProvider(),
			search: () => new FirecrawlSearchProvider(),
		},
	},
	exa: {
		label: 'exa',
		api_key: () => config.processing.exa_contents.api_key,
		modes: {
			contents: () => new ExaContentsProvider(),
			similar: () => new ExaSimilarProvider(),
		},
	},
	context: {
		label: 'context',
		api_key: () => config.processing.context_highlights.api_key,
		modes: {
			highlights: () => new ContextHighlightsProvider('highlights'),
			markdown: () => new ContextHighlightsProvider('markdown'),
		},
	},
};

export const initialize_web_extract = (): boolean => {
	providers.clear();
	for (const [provider, { label, api_key, modes }] of Object.entries(
		provider_catalog,
	)) {
		if (!is_api_key_valid(api_key(), label)) continue;
		for (const [mode, create] of Object.entries(modes))
			providers.set(make_key(provider, mode), create());
	}
	return providers.size > 0;
};

export const get_extract_provider = (
	provider: string,
	mode: string,
) => providers.get(make_key(provider, mode));

export const get_available_providers = () => {
	const available = new Set<string>();
	for (const key of providers.keys()) {
		available.add(key.split(':')[0]);
	}
	return Array.from(available);
};

// The mode a provider runs when none is given. The key order is the
// order web_read lists its providers in.
export const default_modes: Record<
	WebExtractProvider,
	WebExtractMode
> = {
	tavily: 'extract',
	exa: 'contents',
	firecrawl: 'scrape',
	context: 'highlights',
};

const resolve_mode = (input: {
	provider: string;
	mode?: WebExtractMode;
}): WebExtractMode =>
	input.mode || default_modes[input.provider as WebExtractProvider];

// A Firecrawl search bills per hit, up to its limit; the defaults are
// the ones the search provider sends.
const search_hits = (input: {
	extract_depth?: 'basic' | 'advanced';
	firecrawl_search_options?: { limit?: number };
}) =>
	input.firecrawl_search_options?.limit ??
	(input.extract_depth === 'advanced' ? 10 : 5);

// Provider:mode pairs that read the given pages, so a Wayback snapshot
// of a gone page can be read the same way.
const archive_fallback_modes = new Set([
	'tavily:extract',
	'firecrawl:scrape',
	'firecrawl:summarize',
	'exa:contents',
]);

const firecrawl_options_schema = v.object({
	formats: v.optional(
		v.pipe(
			v.array(firecrawl_format_schema),
			v.maxLength(10),
			v.description(
				'Firecrawl scrape response formats. Defaults to markdown.',
			),
		),
	),
	question: optional_text(
		10000,
		'Ask a focused extraction question during scrape.',
	),
	highlights_query: optional_text(
		10000,
		'Return relevant page highlights for this query.',
	),
	lockdown: optional_boolean(
		'Use Firecrawl lockdown/cache-only behavior when supported.',
	),
	maxAge: optional_integer(
		0,
		Number.MAX_SAFE_INTEGER,
		'Maximum cache age in milliseconds.',
	),
	minAge: optional_integer(
		0,
		Number.MAX_SAFE_INTEGER,
		'Minimum cache age in milliseconds.',
	),
	storeInCache: optional_boolean(
		'Allow Firecrawl to store the scrape result in cache.',
	),
	zeroDataRetention: optional_boolean(
		'Request zero data retention where supported.',
	),
	redactPII: optional_boolean(
		'Redact personally identifiable information.',
	),
	onlyMainContent: optional_boolean(
		'Prefer main article or page content.',
	),
	onlyCleanContent: optional_boolean(
		'Return cleaned page content when supported.',
	),
	removeBase64Images: optional_boolean(
		'Remove base64 images to avoid huge payloads.',
	),
});

const firecrawl_search_options_schema = v.object({
	limit: optional_integer(
		1,
		100,
		'Maximum Firecrawl search results.',
	),
	sources: v.optional(
		v.pipe(
			v.array(v.picklist(['web', 'images', 'news'])),
			v.maxLength(3),
			v.description('Firecrawl search verticals. Defaults to web.'),
		),
	),
	categories: v.optional(
		v.pipe(
			v.array(v.picklist(['developer', 'gov', 'research', 'pdf'])),
			v.maxLength(4),
			v.description(
				'Firecrawl search categories for narrowed retrieval. developer: issues, merged PRs, READMEs, and documentation sites. gov: US government legal and regulatory sources.',
			),
		),
	),
	includeDomains: optional_domain_list('Only search these domains.'),
	excludeDomains: optional_domain_list(
		'Exclude these domains from results.',
	),
	tbs: optional_text(200, 'Firecrawl time filter string.'),
	location: optional_text(500, 'Search location hint.'),
	country: optional_text(2, 'Search country code.'),
	ignoreInvalidURLs: optional_boolean(
		'Skip invalid URLs in search results.',
	),
	scrapeOptions: optional_described(
		v.object({
			formats: v.optional(
				v.pipe(
					v.array(firecrawl_format_schema),
					v.maxLength(10),
					v.description(
						'Formats to scrape for each Firecrawl search hit.',
					),
				),
			),
			onlyMainContent: v.optional(
				v.pipe(
					v.boolean(),
					v.description('Scrape only main content for each hit.'),
				),
			),
			redactPII: v.optional(
				v.pipe(
					v.boolean(),
					v.description('Redact PII in scraped search-hit content.'),
				),
			),
		}),
		'Optional scrape settings applied to Firecrawl search results. Basic depth returns snippets without scraping; advanced depth or explicit formats scrape each hit (one base scrape credit per result plus billable options).',
	),
});

export const register_web_extract = (
	server: McpServer<GenericSchema>,
) => {
	if (providers.size === 0) return;

	const available = get_available_providers() as WebExtractProvider[];

	define_presented_tool(
		server,
		{
			name: 'web_extract',
			description: tool_descriptions.web_extract,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: true,
			},
			category: 'processing',
			provider: (input) => input.provider,
			// Modes cost differently, and advanced extraction more than
			// basic (an advanced Firecrawl search scrapes every hit), so
			// each mode and depth keeps its own estimate.
			cost_class: (input) => {
				const mode = resolve_mode(input);
				return input.extract_depth === 'advanced'
					? `${mode}:advanced`
					: mode;
			},
			// A list costs per page and a search per hit it may scrape:
			// the estimate is kept per URL or per hit.
			units: (input) =>
				resolve_mode(input) === 'search'
					? search_hits(input)
					: distinct_urls(input.url),
			schema: v.object({
				...presentation_schema.entries,
				chunks_per_source: optional_integer(
					1,
					5,
					'Tavily extract only. Maximum 1-5 returned chunks per source; requires a non-empty query. This limits provider content, not local presentation.',
				),
				format: v.optional(
					v.pipe(
						tavily_extract_format_schema,
						v.description(
							'Tavily extract only. markdown or text; omitted preserves the provider default markdown.',
						),
					),
				),
				url: optional_described(
					v.union([
						v.pipe(v.string(), v.maxLength(4096)),
						v.pipe(
							v.array(v.pipe(v.string(), v.maxLength(4096))),
							v.maxLength(20),
						),
					]),
					'URL, Exa result ID, or array of up to 20 values. Required for all modes except Firecrawl search.',
				),
				query: v.optional(
					v.pipe(
						v.string(),
						v.minLength(1),
						v.maxLength(10000),
						v.description(
							'Search query (required when mode=search with Firecrawl). Also used by Tavily extract for chunk reranking, and required by Context.dev highlights as the relevance query.',
						),
					),
				),
				provider: v.pipe(
					v.picklist(available),
					v.description(
						'Provider to use: Firecrawl for scrape/summarize/crawl/map/extract/actions/search, Exa for contents/similar, Tavily for extraction, Context for highlights/markdown.',
					),
				),
				mode: optional_described(
					v.picklist([
						'extract',
						'summarize',
						'scrape',
						'crawl',
						'map',
						'actions',
						'search',
						'contents',
						'similar',
						'highlights',
						'markdown',
					]),
					'Provider mode. firecrawl supports scrape/summarize/crawl/map/extract/actions/search; exa supports contents/similar; tavily supports extract; context supports highlights (needs query) and markdown. Defaults to provider default.',
				),
				extract_depth: optional_described(
					v.picklist(['basic', 'advanced']),
					'Extraction depth (default: basic)',
				),
				screenshot: optional_boolean(
					'Firecrawl actions only. Also return a page screenshot after the interactions; costs extra credits and adds a large payload. Default false.',
				),
				archive_fallback: optional_boolean(
					'Tavily extract, Firecrawl scrape/summarize and Exa contents only. When the provider reports a page gone (HTTP 404/410 or equivalent), look up the closest Wayback Machine snapshot on archive.org and read it with the same provider; recovered pages are listed under metadata.archived with the snapshot timestamp. Default false.',
				),
				firecrawl_options: v.optional(
					v.pipe(
						firecrawl_options_schema,
						v.description(
							'Firecrawl scrape-only options: question, highlights_query, lockdown, cache, zero-data-retention, PII redaction, and content-cleaning flags.',
						),
					),
				),
				firecrawl_search_options: v.optional(
					v.pipe(
						firecrawl_search_options_schema,
						v.description(
							'Firecrawl search-only options: sources, categories, domain filters, geo/time filters, and per-result scrape settings.',
						),
					),
				),
			}),
		},
		async ({
			url,
			query,
			provider,
			mode,
			extract_depth,
			screenshot,
			archive_fallback,
			firecrawl_options,
			firecrawl_search_options,
			chunks_per_source,
			format,
		}) => {
			if (
				provider !== 'tavily' &&
				(chunks_per_source !== undefined || format !== undefined)
			) {
				throw invalid_input(
					'Tavily extraction controls require provider=tavily',
					'web_extract',
					{ retryable: false },
				);
			}
			const resolved_mode = resolve_mode({ provider, mode });

			// Validate mode for provider
			const allowed = Object.keys(
				provider_catalog[provider as WebExtractProvider].modes,
			);
			if (!allowed.includes(resolved_mode)) {
				throw input_error(
					`Mode "${resolved_mode}" is not valid for provider "${provider}". Valid modes: ${allowed.join(', ')}`,
					'web_extract',
				);
			}

			// For firecrawl search mode, use query instead of url
			const input =
				resolved_mode === 'search' ? query || '' : url || '';

			if (!input || (typeof input === 'string' && !input.trim())) {
				throw invalid_input(
					resolved_mode === 'search'
						? 'Query is required for search mode'
						: 'URL is required',
					'web_extract',
				);
			}

			const single_target =
				(provider === 'firecrawl' &&
					['map', 'crawl', 'extract', 'actions'].includes(
						resolved_mode,
					)) ||
				(provider === 'exa' && resolved_mode === 'similar');
			if (
				single_target &&
				Array.isArray(input) &&
				input.length !== 1
			) {
				throw invalid_input(
					'This mode requires exactly one URL',
					'web_extract',
				);
			}

			const key = make_key(provider, resolved_mode);
			const selected = providers.get(key);

			if (!selected) {
				throw input_error(
					`Provider "${provider}" with mode "${resolved_mode}" is not available. Check your API keys.`,
					'web_extract',
				);
			}

			if (
				firecrawl_options &&
				(provider !== 'firecrawl' || resolved_mode !== 'scrape')
			) {
				throw invalid_input(
					'firecrawl_options can only be used with provider=firecrawl and mode=scrape',
					'web_extract',
				);
			}

			if (
				firecrawl_search_options &&
				(provider !== 'firecrawl' || resolved_mode !== 'search')
			) {
				throw invalid_input(
					'firecrawl_search_options can only be used with provider=firecrawl and mode=search',
					'web_extract',
				);
			}

			if (
				screenshot !== undefined &&
				(provider !== 'firecrawl' || resolved_mode !== 'actions')
			) {
				throw input_error(
					'screenshot can only be used with provider=firecrawl and mode=actions',
					'web_extract',
				);
			}

			const options_by_key: Record<
				string,
				Record<string, unknown> | undefined
			> = {
				'firecrawl:scrape': firecrawl_options,
				'firecrawl:summarize': { formats: ['summary'] },
				'firecrawl:search': firecrawl_search_options,
				'firecrawl:actions': screenshot
					? { screenshot: true }
					: undefined,
				'firecrawl:extract': query ? { query } : undefined,
				'context:highlights': { query },
				'context:markdown': { query },
				'tavily:extract': {
					query,
					...(chunks_per_source !== undefined
						? { chunks_per_source }
						: {}),
					...(format !== undefined ? { format } : {}),
				},
			};
			const provider_options = options_by_key[key];

			if (
				archive_fallback !== undefined &&
				!archive_fallback_modes.has(key)
			) {
				throw input_error(
					'archive_fallback is only supported for tavily extract, firecrawl scrape or summarize, and exa contents',
					'web_extract',
				);
			}

			const result = archive_fallback
				? await with_archive_fallback(
						validate_processing_urls(input, 'web_extract'),
						(targets) =>
							selected.process_content(
								targets,
								extract_depth,
								provider_options,
							),
					)
				: await selected.process_content(
						input,
						extract_depth,
						provider_options,
					);
			return {
				result,
				operation: resolved_mode,
				query,
				urls: url,
			};
		},
	);
};
