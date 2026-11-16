// Environment variable configuration for the MCP Retriever server

import { normalize_base_url } from './base_url.js';

// Search provider API keys
export const TAVILY_API_KEY = process.env.TAVILY_API_KEY;
export const BRAVE_API_KEY = process.env.BRAVE_API_KEY;
export const BRAVE_ANSWERS_API_KEY =
	process.env.BRAVE_ANSWERS_API_KEY;
export const GITHUB_API_KEY = process.env.GITHUB_API_KEY;
export const EXA_API_KEY = process.env.EXA_API_KEY;
export const YOU_API_KEY = process.env.YOU_API_KEY;
export const LINKUP_API_KEY = process.env.LINKUP_API_KEY;
export const CONTEXT_DEV_API_KEY = process.env.CONTEXT_DEV_API_KEY;
// A self-hosted SearXNG instance; no key, the operator's URL enables it.
export const SEARXNG_URL = process.env.SEARXNG_URL;

// Content processing API keys
export const FIRECRAWL_API_KEY = process.env.FIRECRAWL_API_KEY;
export const FIRECRAWL_BASE_URL = process.env.FIRECRAWL_BASE_URL;
export const FIRECRAWL_AGENT_URL = process.env.FIRECRAWL_AGENT_URL;

/**
 * An operator URL normalized once (see `normalize_base_url`). An
 * invalid one yields a reason instead, never the value itself.
 */
const checked_url = (
	name: string,
	raw: string | undefined,
	disabled: string,
): { url?: string; problem?: string } => {
	if (raw === undefined || raw.trim() === '') return {};
	try {
		return { url: normalize_base_url(raw) };
	} catch (error) {
		return {
			problem: `${name} ${(error as Error).message}; ${disabled}`,
		};
	}
};

const firecrawl_base = checked_url(
	'FIRECRAWL_BASE_URL',
	FIRECRAWL_BASE_URL,
	'Firecrawl is disabled',
);
const firecrawl_agent_url = checked_url(
	'FIRECRAWL_AGENT_URL',
	FIRECRAWL_AGENT_URL,
	'the Firecrawl agent is disabled',
);
// An invalid base URL disables Firecrawl rather than sending what may
// be a self-hosted key to the public API.
const FIRECRAWL_KEY = firecrawl_base.problem
	? undefined
	: FIRECRAWL_API_KEY;
const firecrawl_endpoint = (path: string) =>
	`${firecrawl_base.url ?? 'https://api.firecrawl.dev'}${path}`;

// Provider configuration
export const config = {
	search: {
		tavily: {
			api_key: TAVILY_API_KEY,
			base_url: 'https://api.tavily.com',
			timeout: 30000, // 30 seconds
		},
		brave: {
			api_key: BRAVE_API_KEY,
			base_url: 'https://api.search.brave.com/res/v1',
			timeout: 10000, // 10 seconds
		},
		github: {
			api_key: GITHUB_API_KEY,
			base_url: 'https://api.github.com',
			timeout: 20000, // 20 seconds
		},
		exa: {
			api_key: EXA_API_KEY,
			base_url: 'https://api.exa.ai',
			timeout: 30000, // 30 seconds
		},
		you: {
			api_key: YOU_API_KEY,
			base_url: 'https://api.you.com',
			timeout: 10000, // 10 seconds
		},
		context_dev: {
			api_key: CONTEXT_DEV_API_KEY,
			base_url: 'https://api.context.dev/v1',
			timeout: 60000,
		},
		brave_media: {
			api_key: BRAVE_API_KEY,
			base_url: 'https://api.search.brave.com/res/v1',
			timeout: 15000,
		},
		brave_news: {
			api_key: BRAVE_API_KEY,
			base_url: 'https://api.search.brave.com/res/v1',
			timeout: 15000,
		},
		searxng: {
			// Registered only when base_url is set; there is no credential.
			api_key: undefined as string | undefined,
			base_url: SEARXNG_URL,
			timeout: 15000,
		},
	},
	ai_response: {
		exa_answer: {
			api_key: EXA_API_KEY,
			base_url: 'https://api.exa.ai',
			timeout: 30000, // 30 seconds
		},
		exa_deep_research: {
			api_key: EXA_API_KEY,
			base_url: 'https://api.exa.ai',
			timeout: 70000, // Exa deep-reasoning can take up to ~60 seconds
		},
		linkup: {
			api_key: LINKUP_API_KEY,
			base_url: 'https://api.linkup.so/v1',
			timeout: 30000, // 30 seconds
		},
		context_answers: {
			api_key: CONTEXT_DEV_API_KEY,
			base_url: 'https://api.context.dev/v1',
			timeout: 60000, // ultra research budget is up to ~50 seconds
		},
		brave_answers: {
			api_key: BRAVE_ANSWERS_API_KEY || BRAVE_API_KEY,
			base_url:
				'https://api.search.brave.com/res/v1/chat/completions',
			timeout: 30000,
		},
		tavily_research: {
			api_key: TAVILY_API_KEY,
			base_url: 'https://api.tavily.com',
			timeout: 120000, // 2 minutes for deep research
		},
	},
	processing: {
		tavily_extract: {
			api_key: TAVILY_API_KEY,
			base_url: 'https://api.tavily.com',
			timeout: 30000, // 30 seconds
		},
		firecrawl_scrape: {
			api_key: FIRECRAWL_KEY,
			base_url: firecrawl_endpoint('/v2/scrape'),
			timeout: 60000, // 60 seconds - web scraping can take longer
		},
		firecrawl_crawl: {
			api_key: FIRECRAWL_KEY,
			base_url: firecrawl_endpoint('/v2/crawl'),
			timeout: 120000, // 120 seconds - crawling can take even longer
		},
		firecrawl_map: {
			api_key: FIRECRAWL_KEY,
			base_url: firecrawl_endpoint('/v2/map'),
			timeout: 60000, // 60 seconds
		},
		firecrawl_extract: {
			api_key: FIRECRAWL_KEY,
			base_url: firecrawl_endpoint('/v2/extract'),
			timeout: 60000, // 60 seconds
		},
		firecrawl_actions: {
			api_key: FIRECRAWL_KEY,
			base_url: firecrawl_endpoint('/v2/scrape'),
			timeout: 90000, // 90 seconds - actions can take longer
		},
		exa_contents: {
			api_key: EXA_API_KEY,
			base_url: 'https://api.exa.ai',
			timeout: 30000, // 30 seconds
		},
		exa_similar: {
			api_key: EXA_API_KEY,
			base_url: 'https://api.exa.ai',
			timeout: 30000, // 30 seconds
		},
		brave_llm_context: {
			api_key: BRAVE_API_KEY,
			base_url: 'https://api.search.brave.com/res/v1/llm/context',
			timeout: 30000,
		},
		firecrawl_agent: {
			api_key: firecrawl_agent_url.problem
				? undefined
				: FIRECRAWL_KEY,
			override_url: firecrawl_agent_url.url,
			base_url: firecrawl_endpoint('/v2/agent'),
			timeout: 180000, // 3 minutes for agent tasks
		},
		firecrawl_search: {
			api_key: FIRECRAWL_KEY,
			base_url: firecrawl_endpoint('/v2/search'),
			timeout: 60000,
		},
		context_highlights: {
			api_key: CONTEXT_DEV_API_KEY,
			base_url: 'https://api.context.dev/v1',
			timeout: 60000,
		},
	},
};

/**
 * Every setting that enables a provider, with the value the server
 * uses: Firecrawl's key counts only with a usable base URL. The one
 * list validate_config reports from.
 */
export const PROVIDER_SETTINGS: ReadonlyArray<
	readonly [string, string | undefined]
> = [
	['TAVILY_API_KEY', TAVILY_API_KEY],
	['BRAVE_API_KEY', BRAVE_API_KEY],
	['BRAVE_ANSWERS_API_KEY', BRAVE_ANSWERS_API_KEY],
	['GITHUB_API_KEY', GITHUB_API_KEY],
	['EXA_API_KEY', EXA_API_KEY],
	['YOU_API_KEY', YOU_API_KEY],
	['LINKUP_API_KEY', LINKUP_API_KEY],
	['CONTEXT_DEV_API_KEY', CONTEXT_DEV_API_KEY],
	['FIRECRAWL_API_KEY', FIRECRAWL_KEY],
	['SEARXNG_URL', SEARXNG_URL?.trim() || undefined],
];

/** Logs which providers are configured, by setting name only. */
export const validate_config = () => {
	for (const problem of [
		firecrawl_base.problem,
		firecrawl_agent_url.problem,
	])
		if (problem) console.warn(problem);
	const available = PROVIDER_SETTINGS.filter(
		([, value]) => value,
	).map(([name]) => name);
	const missing = PROVIDER_SETTINGS.filter(([, value]) => !value).map(
		([name]) => name,
	);
	if (available.length > 0)
		console.error(
			`Found provider settings for: ${available.join(', ')}`,
		);
	else
		console.error(
			'Warning: No provider settings found. No providers will be available.',
		);
	if (missing.length > 0)
		console.warn(
			`Missing provider settings: ${missing.join(', ')}. Some providers will not be available.`,
		);
};
