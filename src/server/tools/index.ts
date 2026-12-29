import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import {
	register_provider,
	reset_provider_health,
} from '../provider_health.js';
import * as ai_search from './ai_search.js';
import * as brave_llm_context from './brave_llm_context.js';
import * as brave_media_search from './brave_media_search.js';
import * as brave_news_search from './brave_news_search.js';
import * as context_dev from './context_dev.js';
import * as firecrawl_agent from './firecrawl_agent.js';
import * as github_search from './github_search.js';
import * as web_extract from './web_extract.js';
import * as web_search from './web_search.js';
import { register_result_read } from './result_read.js';
import { register_research } from './research.js';
import { register_search_and_read } from './search_and_read.js';
import { register_web_search_fused } from './web_search_fused.js';
import {
	register_web_read,
	register_web_crawl,
	register_web_map,
} from './focused_web.js';
import {
	configured_tool_groups,
	tool_allowed,
	type ToolSelection,
} from '../capability_groups.js';

// Track available providers by category for the status resource
export const available_providers = {
	search: new Set<string>(),
	ai_response: new Set<string>(),
	processing: new Set<string>(),
};

// Each tool module initializes its providers from the configured keys
// and lists the ones that came up, in the order they register.
const provider_sources = [
	[
		'search',
		web_search.initialize_web_search,
		web_search.get_available_providers,
	],
	[
		'search',
		github_search.initialize_github_search,
		github_search.get_available,
	],
	[
		'ai_response',
		ai_search.initialize_ai_search,
		ai_search.get_available_providers,
	],
	[
		'processing',
		web_extract.initialize_web_extract,
		web_extract.get_available_providers,
	],
	[
		'processing',
		brave_llm_context.initialize_brave_llm_context,
		brave_llm_context.get_available,
	],
	[
		'search',
		brave_media_search.initialize_brave_media,
		brave_media_search.get_available,
	],
	[
		'search',
		brave_news_search.initialize_brave_news,
		brave_news_search.get_available,
	],
	[
		'processing',
		firecrawl_agent.initialize_firecrawl_agent,
		firecrawl_agent.get_available,
	],
	[
		'processing',
		context_dev.initialize_context_dev,
		context_dev.get_available,
	],
] as const;

const category_labels = {
	search: 'Search',
	ai_response: 'AI Response',
	processing: 'Processing',
} as const;

export const initialize_providers = () => {
	reset_provider_health();
	for (const names of Object.values(available_providers))
		names.clear();

	for (const [
		category,
		initialize,
		get_available,
	] of provider_sources) {
		if (!initialize()) continue;
		for (const name of get_available()) {
			available_providers[category].add(name);
			register_provider(category, name);
		}
	}

	// Log available providers
	console.error('Registered providers (API key present):');
	for (const [category, label] of Object.entries(category_labels)) {
		const names = Array.from(
			available_providers[category as keyof typeof category_labels],
		);
		console.error(
			names.length > 0
				? `- ${label}: ${names.join(', ')}`
				: `- ${label}: None available (missing API keys)`,
		);
	}
};

export const register_tools = (
	server: McpServer<GenericSchema>,
	groups: ToolSelection = configured_tool_groups(),
) => {
	const registrations = [
		['result_read', register_result_read],
		['research', register_research],
		['web_search', web_search.register_web_search],
		['web_search_fused', register_web_search_fused],
		['github_search', github_search.register_github_search],
		['ai_search', ai_search.register_ai_search],
		['web_extract', web_extract.register_web_extract],
		['search_and_read', register_search_and_read],
		['web_read', register_web_read],
		['web_crawl', register_web_crawl],
		['web_map', register_web_map],
		[
			'brave_llm_context',
			brave_llm_context.register_brave_llm_context,
		],
		[
			'brave_media_search',
			brave_media_search.register_brave_media_search,
		],
		[
			'brave_news_search',
			brave_news_search.register_brave_news_search,
		],
		['firecrawl_agent', firecrawl_agent.register_firecrawl_agent],
	] as const;
	for (const [name, register] of registrations) {
		if (tool_allowed(name, groups)) register(server);
	}
	context_dev.register_context_dev_tools(server, (name) =>
		tool_allowed(name, groups),
	);
};
