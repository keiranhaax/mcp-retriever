import {
	eligible_failure,
	fallback_fields,
	recover_read,
	supports_fallback,
} from './read_fallback.js';
import { config } from '../../config/env.js';
import {
	combine_request_signal,
	run_with_request_context,
} from '../../common/request_context.js';
import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import { presentation_schema } from '../../common/presentation.js';
import { input_error } from '../../common/errors.js';
import { validate_processing_urls } from '../../common/validation.js';
import {
	define_presented_tool,
	distinct_urls,
	read_only_annotations,
} from './define_tool.js';
import {
	default_modes,
	get_extract_provider,
	type WebExtractProvider,
} from './web_extract.js';
import {
	invalid_input,
	optional_boolean,
	optional_described,
	optional_integer,
} from './tool_inputs.js';

const url_schema = v.pipe(
	v.string(),
	v.minLength(1),
	v.maxLength(4096),
	v.description('Public HTTP(S) URL without credentials.'),
);

export const register_web_read = (
	server: McpServer<GenericSchema>,
) => {
	const available = (
		Object.keys(default_modes) as WebExtractProvider[]
	).filter((provider) =>
		get_extract_provider(provider, default_modes[provider]),
	);
	if (!available.length) return;
	define_presented_tool(
		server,
		{
			name: 'web_read',
			prepare: (input) => {
				if (input.fallback_provider) {
					if (
						!supports_fallback(input.provider) ||
						typeof input.url !== 'string' ||
						input.chunks_per_source !== undefined ||
						input.format !== undefined ||
						input.response_mode === 'legacy' ||
						(input.query !== undefined && !input.query.trim())
					)
						throw input_error(
							'Fallback requires a single basic Tavily or Firecrawl read in compact or full mode',
							'web_read',
						);
					validate_processing_urls(input.url, 'web_read');
				}
				return input.response_mode === undefined &&
					(input.output_budget_bytes !== undefined ||
						input.retain ||
						input.fallback_provider)
					? { ...input, response_mode: 'compact' as const }
					: input;
			},
			recover: async (input, error, started) => {
				if (
					!input.fallback_provider ||
					typeof input.url !== 'string' ||
					!eligible_failure(input.provider, error)
				)
					throw error;
				const timeout =
					input.provider === 'tavily'
						? config.processing.tavily_extract.timeout
						: config.processing.firecrawl_scrape.timeout;
				const remaining = Math.floor(
					timeout - (performance.now() - started),
				);
				if (remaining <= 0) throw error;
				const signal = combine_request_signal(
					AbortSignal.timeout(remaining),
				);
				const recovered = await run_with_request_context(signal, () =>
					recover_read('web_read', input.url as string, error),
				);
				return {
					result: recovered.result,
					// Exa usage and cache status already appear in the outer metadata.
					recovery: {
						primary_error: recovered.recovery.primary_error,
						primary_usage: recovered.recovery.primary_usage,
						age: recovered.recovery.age,
					},
					provider: 'exa',
					operation: 'contents',
					urls: input.url,
					query: input.query,
				};
			},
			description:
				'Read 1-20 known URLs. Try Exa or Tavily for text, Firecrawl for rendering. Context.dev highlights require a query.',
			annotations: read_only_annotations,
			category: 'processing',
			provider: (input) => input.provider,
			// A list costs per page: the estimate is kept per URL.
			units: (input) => distinct_urls(input.url),
			schema: v.strictObject({
				...presentation_schema.entries,
				...fallback_fields(available),
				retain: optional_boolean(
					'Save even an inline answer for result_read. Implies compact. Incompatible with legacy.',
				),
				output_budget_bytes: optional_integer(
					2048,
					80000,
					'Serialized MCP bytes. Implies compact if mode omitted. Explicit legacy rejects a budget.',
				),
				provider: v.picklist(available),
				query: v.optional(
					v.pipe(
						v.string(),
						v.minLength(1),
						v.maxLength(10000),
						v.description(
							'Required for provider=context. Compact/full rank locally. Tavily reranks for legacy or explicit chunks.',
						),
					),
				),
				chunks_per_source: optional_integer(
					1,
					5,
					'Tavily only; requires a non-empty query.',
				),
				format: optional_described(
					v.picklist(['markdown', 'text']),
					'Tavily only; defaults to markdown.',
				),
				url: v.union([
					url_schema,
					v.pipe(
						v.array(url_schema),
						v.minLength(1),
						v.maxLength(20),
					),
				]),
			}),
		},
		async ({
			provider,
			url,
			query,
			chunks_per_source,
			format,
			response_mode,
		}) => {
			if (
				provider !== 'tavily' &&
				(chunks_per_source !== undefined || format !== undefined)
			)
				throw invalid_input(
					'Tavily extraction controls require provider=tavily',
					'web_read',
					{ retryable: false },
				);
			if (
				(query !== undefined && !query.trim()) ||
				(chunks_per_source !== undefined && !query?.trim())
			)
				throw input_error(
					'A non-empty query is required when supplied or using chunks_per_source',
					'web_read',
				);
			if (provider === 'context' && !query?.trim())
				throw input_error(
					'A non-empty query is required for provider=context highlights',
					'web_read',
				);
			validate_processing_urls(url, 'web_read');
			const operation = default_modes[provider];
			const selected = get_extract_provider(provider, operation);
			if (!selected)
				throw input_error(
					'Selected read provider is not available',
					'web_read',
				);
			const result = await selected.process_content(
				url,
				'basic',
				provider === 'tavily'
					? {
							query:
								chunks_per_source ||
								!response_mode ||
								response_mode === 'legacy'
									? query
									: undefined,
							chunks_per_source,
							format,
						}
					: provider === 'context'
						? { query }
						: undefined,
			);
			return { result, operation, urls: url, query };
		},
	);
};

const register_site_tool = (
	server: McpServer<GenericSchema>,
	operation: 'crawl' | 'map',
) => {
	const selected = get_extract_provider('firecrawl', operation);
	if (!selected) return;
	define_presented_tool(
		server,
		{
			name: `web_${operation}`,
			description:
				operation === 'crawl'
					? 'Start an expensive Firecrawl crawl from one public URL and wait for page content. Basic: up to 20 pages; advanced: up to 50. Creates a paid job; do not repeat this tool call to retry an existing job.'
					: 'Discover URLs using Firecrawl without reading page content. One public starting URL; basic returns up to 50 links, advanced up to 200. Use web_read to read selected URLs.',
			annotations: {
				readOnlyHint: operation === 'map',
				destructiveHint: false,
				idempotentHint: operation === 'map',
				openWorldHint: true,
			},
			category: 'processing',
			provider: 'firecrawl',
			schema: v.strictObject({
				...presentation_schema.entries,
				url: url_schema,
				extract_depth: optional_described(
					v.picklist(['basic', 'advanced']),
					'Extraction depth; defaults to basic.',
				),
			}),
		},
		async ({ url, extract_depth }) => {
			validate_processing_urls(url, `web_${operation}`);
			const result = await selected.process_content(
				url,
				extract_depth,
			);
			return { result, operation, urls: url };
		},
	);
};

export const register_web_crawl = (
	server: McpServer<GenericSchema>,
) => register_site_tool(server, 'crawl');

export const register_web_map = (server: McpServer<GenericSchema>) =>
	register_site_tool(server, 'map');
