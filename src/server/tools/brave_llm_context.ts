import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import { is_api_key_valid } from '../../common/validation.js';
import { config } from '../../config/env.js';
import { BraveLlmContextProvider } from '../../providers/processing/brave_llm_context/index.js';
import { define_legacy_tool } from './define_tool.js';
import { tool_descriptions } from './descriptions.js';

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
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: true,
			},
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
				count: v.optional(
					v.pipe(
						v.number(),
						v.integer(),
						v.minValue(1),
						v.maxValue(50),
						v.description('Max search results to consider (1-50).'),
					),
				),
				maximum_number_of_urls: v.optional(
					v.pipe(
						v.number(),
						v.integer(),
						v.minValue(1),
						v.maxValue(50),
						v.description(
							'Max different URLs to include in context.',
						),
					),
				),
				maximum_number_of_tokens: v.optional(
					v.pipe(
						v.number(),
						v.integer(),
						v.minValue(1024),
						v.maxValue(32768),
						v.description(
							'Approx max tokens in context (max 32768).',
						),
					),
				),
				maximum_number_of_snippets: v.optional(
					v.pipe(
						v.number(),
						v.integer(),
						v.minValue(1),
						v.maxValue(256),
						v.description(
							'Max snippets/chunks in context (max 256).',
						),
					),
				),
				context_threshold_mode: v.optional(
					v.pipe(
						v.picklist(['disabled', 'strict', 'lenient', 'balanced']),
						v.description('Threshold for including content'),
					),
				),
				maximum_number_of_tokens_per_url: v.optional(
					v.pipe(
						v.number(),
						v.integer(),
						v.minValue(512),
						v.maxValue(8192),
						v.description('Approx max tokens per URL (max 8192).'),
					),
				),
				maximum_number_of_snippets_per_url: v.optional(
					v.pipe(
						v.number(),
						v.integer(),
						v.minValue(1),
						v.maxValue(100),
						v.description('Max snippets per URL (max 100).'),
					),
				),
				freshness: v.optional(
					v.pipe(
						v.string(),
						v.maxLength(64),
						v.description('Freshness filter'),
					),
				),
				country: v.optional(
					v.pipe(
						v.string(),
						v.maxLength(64),
						v.description('Country code'),
					),
				),
				search_lang: v.optional(
					v.pipe(
						v.string(),
						v.maxLength(64),
						v.description('Search language code'),
					),
				),
				enable_local: v.optional(
					v.pipe(
						v.boolean(),
						v.description('Enable Brave local recall explicitly.'),
					),
				),
				goggles: v.optional(
					v.pipe(
						v.union([v.string(), v.array(v.string())]),
						v.description(
							'Brave Goggles URL or inline definition for reranking.',
						),
					),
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
		async ({
			query,
			count,
			maximum_number_of_urls,
			maximum_number_of_tokens,
			maximum_number_of_snippets,
			context_threshold_mode,
			maximum_number_of_tokens_per_url,
			maximum_number_of_snippets_per_url,
			freshness,
			country,
			search_lang,
			enable_local,
			goggles,
			loc_lat,
			loc_long,
			loc_city,
			loc_state,
			loc_state_name,
			loc_country,
			loc_postal_code,
		}) =>
			provider!.get_context(query, {
				count,
				maximum_number_of_urls,
				maximum_number_of_tokens,
				maximum_number_of_snippets,
				context_threshold_mode,
				maximum_number_of_tokens_per_url,
				maximum_number_of_snippets_per_url,
				freshness,
				country,
				search_lang,
				enable_local,
				goggles,
				loc_lat,
				loc_long,
				loc_city,
				loc_state,
				loc_state_name,
				loc_country,
				loc_postal_code,
			}),
	);
};
