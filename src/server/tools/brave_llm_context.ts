import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import { is_api_key_valid } from '../../common/validation.js';
import { config } from '../../config/env.js';
import { BraveLlmContextProvider } from '../../providers/processing/brave_llm_context/index.js';
import {
	define_legacy_tool,
	read_only_annotations,
} from './define_tool.js';
import { tool_descriptions } from './descriptions.js';
import {
	optional_boolean,
	optional_described,
	optional_integer,
	optional_text,
} from './tool_inputs.js';

let provider: BraveLlmContextProvider | null = null;

const location_text = v.pipe(v.string(), v.maxLength(128));

export const initialize_brave_llm_context = (): boolean => {
	if (
		is_api_key_valid(
			config.processing.brave_llm_context.api_key,
			'brave_llm_context',
		)
	) {
		provider = new BraveLlmContextProvider();
		return true;
	}
	provider = null;
	return false;
};

export const get_available = () =>
	provider ? ['brave_llm_context'] : [];

export const register_brave_llm_context = (
	server: McpServer<GenericSchema>,
) => {
	if (!provider) return;

	define_legacy_tool(
		server,
		{
			name: 'brave_llm_context',
			description: tool_descriptions.brave_llm_context,
			annotations: read_only_annotations,
			category: 'processing',
			provider: 'brave_llm_context',
			schema: v.object({
				query: v.pipe(
					v.string(),
					// Brave takes at most 400 characters once trimmed.
					v.maxLength(1000),
					v.description(
						'Search query to get LLM-optimized context for.',
					),
				),
				// The ranges are the ones the provider enforces.
				count: optional_integer(
					1,
					50,
					'Max search results to consider (1-50).',
				),
				maximum_number_of_urls: optional_integer(
					1,
					50,
					'Max different URLs to include in context.',
				),
				maximum_number_of_tokens: optional_integer(
					1024,
					32768,
					'Approx max tokens in context (max 32768).',
				),
				maximum_number_of_snippets: optional_integer(
					1,
					256,
					'Max snippets/chunks in context (max 256).',
				),
				context_threshold_mode: optional_described(
					v.picklist(['disabled', 'strict', 'lenient', 'balanced']),
					'Threshold for including content',
				),
				maximum_number_of_tokens_per_url: optional_integer(
					512,
					8192,
					'Approx max tokens per URL (max 8192).',
				),
				maximum_number_of_snippets_per_url: optional_integer(
					1,
					100,
					'Max snippets per URL (max 100).',
				),
				freshness: optional_text(64, 'Freshness filter'),
				country: optional_text(64, 'Country code'),
				search_lang: optional_text(64, 'Search language code'),
				enable_local: optional_boolean(
					'Enable Brave local recall explicitly.',
				),
				goggles: optional_described(
					v.union([v.string(), v.array(v.string())]),
					'Brave Goggles URL or inline definition for reranking.',
				),
				loc_lat: v.optional(
					v.pipe(v.number(), v.minValue(-90), v.maxValue(90)),
				),
				loc_long: v.optional(
					v.pipe(v.number(), v.minValue(-180), v.maxValue(180)),
				),
				// Location headers hold at most 128 characters.
				loc_city: v.optional(location_text),
				loc_state: v.optional(location_text),
				loc_state_name: v.optional(location_text),
				loc_country: v.optional(location_text),
				loc_postal_code: v.optional(location_text),
			}),
		},
		async ({ query, ...options }) =>
			provider!.get_context(query, options),
	);
};
