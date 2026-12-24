import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import { is_api_key_valid } from '../../common/validation.js';
import { config } from '../../config/env.js';
import { BraveNewsSearchProvider } from '../../providers/search/brave_news/index.js';
import {
	define_legacy_tool,
	read_only_annotations,
} from './define_tool.js';
import { tool_descriptions } from './descriptions.js';
import {
	optional_boolean,
	optional_described,
	optional_integer,
} from './tool_inputs.js';

let provider: BraveNewsSearchProvider | null = null;

export const initialize_brave_news = (): boolean => {
	if (
		is_api_key_valid(config.search.brave_news.api_key, 'brave_news')
	) {
		provider = new BraveNewsSearchProvider();
		return true;
	}
	provider = null;
	return false;
};

export const get_available = () => (provider ? ['brave_news'] : []);

export const register_brave_news_search = (
	server: McpServer<GenericSchema>,
) => {
	if (!provider) return;

	define_legacy_tool(
		server,
		{
			name: 'brave_news_search',
			description: tool_descriptions.brave_news_search,
			annotations: read_only_annotations,
			category: 'search',
			provider: 'brave_news',
			schema: v.object({
				query: v.pipe(v.string(), v.description('News search query')),
				count: optional_integer(1, 50, 'Number of results (1-50)'),
				offset: optional_integer(0, 9, 'Page offset for pagination'),
				country: optional_described(
					v.string(),
					'2-letter country code',
				),
				search_lang: optional_described(
					v.string(),
					'Search language code',
				),
				safesearch: optional_described(
					v.picklist(['off', 'moderate', 'strict']),
					'SafeSearch level',
				),
				freshness: optional_described(v.string(), 'Freshness filter'),
				extra_snippets: optional_boolean(
					'Include additional excerpts per result',
				),
			}),
		},
		async (input) => provider!.search(input),
	);
};
