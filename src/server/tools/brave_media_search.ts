import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import { is_api_key_valid } from '../../common/validation.js';
import { config } from '../../config/env.js';
import { BraveMediaSearchProvider } from '../../providers/search/brave_media/index.js';
import {
	define_legacy_tool,
	read_only_annotations,
} from './define_tool.js';
import { tool_descriptions } from './descriptions.js';
import {
	optional_described,
	optional_integer,
	optional_text,
} from './tool_inputs.js';

let provider: BraveMediaSearchProvider | null = null;

export const initialize_brave_media = (): boolean => {
	if (
		is_api_key_valid(config.search.brave_media.api_key, 'brave_media')
	) {
		provider = new BraveMediaSearchProvider();
		return true;
	}
	provider = null;
	return false;
};

export const get_available = () => (provider ? ['brave_media'] : []);

export const register_brave_media_search = (
	server: McpServer<GenericSchema>,
) => {
	if (!provider) return;

	define_legacy_tool(
		server,
		{
			name: 'brave_media_search',
			description: tool_descriptions.brave_media_search,
			annotations: read_only_annotations,
			category: 'search',
			provider: 'brave_media',
			schema: v.object({
				query: v.pipe(
					v.string(),
					// Brave takes at most 400 characters once trimmed.
					v.maxLength(1000),
					v.description('Media search query'),
				),
				type: v.pipe(
					v.picklist(['images', 'videos']),
					v.description('Media type'),
				),
				count: optional_integer(
					1,
					200,
					'Number of results (images 1-200, default 20; videos 1-50)',
				),
				offset: optional_integer(0, 9, 'Page offset for pagination'),
				country: optional_text(3, '2-letter country code'),
				search_lang: optional_text(16, 'Search language code'),
				// Images take off or strict; the handler checks per type.
				safesearch: optional_described(
					v.picklist(['off', 'moderate', 'strict']),
					'SafeSearch level',
				),
				freshness: optional_text(22, 'Freshness filter'),
			}),
		},
		async (input) => provider!.search(input),
	);
};
