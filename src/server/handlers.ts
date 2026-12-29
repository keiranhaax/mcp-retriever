import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import { available_providers } from './tools/index.js';
import { get_http_cache_snapshot } from '../common/http_cache.js';
import { get_invocation_snapshot } from '../common/invocation_metrics.js';
import { get_resource_snapshot } from '../common/resource_limits.js';
import {
	get_provider_health_snapshot,
	get_provider_health_summary,
} from './provider_health.js';
import { get_provider_metrics_snapshot } from './provider_metrics.js';
import { get_spend_snapshot } from './spend_caps.js';
import { usage_guide_markdown } from './usage_guide.generated.js';

type McpErrorClass = new (code: number, message: string) => Error;
let mcp_error: Promise<McpErrorClass> | undefined;

/**
 * An invalid-params (-32602) error for a resource read. tmcp answers
 * with an error's own code only for its McpError, which it does not
 * export; anything else reaches the client as -32603 "Internal error".
 * A server with no client refuses elicitation with an McpError, which
 * hands over the class without sending anything. The message must be
 * fixed text: it is shown to the client as is.
 */
const mcp_error_class = (): Promise<McpErrorClass> =>
	(mcp_error ??= new McpServer<GenericSchema>(
		{ name: 'mcp-error', version: '0' },
		{ adapter: undefined },
	)
		.elicitation('', v.object({}))
		.then(
			// Not expected; the read then fails as -32603 instead.
			() => {
				throw new Error('tmcp did not refuse elicitation');
			},
			(error: Error) => {
				if (error?.name !== 'McpError') throw error;
				return error.constructor as McpErrorClass;
			},
		));

const invalid_params = async (message: string) =>
	new (await mcp_error_class())(-32602, message);

export const setup_handlers = (
	server: McpServer<GenericSchema>,
	guide = usage_guide_markdown,
) => {
	// Provider Status Resource
	server.resource(
		{
			name: 'provider-status',
			description: 'Current status of all search providers',
			uri: 'retriever://providers/status',
		},
		async () => {
			const health_summary = get_provider_health_summary();
			return {
				contents: [
					{
						uri: 'retriever://providers/status',
						mimeType: 'application/json',
						text: JSON.stringify(
							{
								status:
									health_summary.degraded > 0
										? 'degraded'
										: 'operational',
								providers: {
									search: Array.from(available_providers.search),
									ai_response: Array.from(
										available_providers.ai_response,
									),
									processing: Array.from(
										available_providers.processing,
									),
								},
								provider_health: get_provider_health_snapshot(),
								health_summary,
								resource_usage: get_resource_snapshot(),
								metrics: get_provider_metrics_snapshot(),
								invocations: get_invocation_snapshot(),
								http_cache: get_http_cache_snapshot(),
								spend_caps: get_spend_snapshot(),
								available_count: {
									search: available_providers.search.size,
									ai_response: available_providers.ai_response.size,
									processing: available_providers.processing.size,
									total:
										available_providers.search.size +
										available_providers.ai_response.size +
										available_providers.processing.size,
								},
							},
							null,
							2,
						),
					},
				],
			};
		},
	);

	// Usage guide, the same text as skills/retriever-research/SKILL.md
	server.resource(
		{
			name: 'usage-guide',
			description:
				'How to choose tools and providers, page large results, and avoid repeating paid jobs',
			uri: 'skill://retriever-research/SKILL.md',
		},
		async () => ({
			contents: [
				{
					uri: 'skill://retriever-research/SKILL.md',
					mimeType: 'text/markdown',
					text: guide,
				},
			],
		}),
	);

	// Provider Info Resource Template
	server.template(
		{
			name: 'provider-info',
			description: 'Registration and runtime health for a provider',
			uri: 'retriever://search/{provider}/info',
		},
		async (uri) => {
			// Handle provider info template
			const providerMatch = uri.match(
				/^retriever:\/\/search\/([^/]+)\/info$/,
			);
			if (providerMatch) {
				const providerName = providerMatch[1];

				// tavily and exa, for example, serve several categories.
				const categories = (
					['search', 'ai_response', 'processing'] as const
				).filter((category) =>
					available_providers[category].has(providerName),
				);
				const [category] = categories;

				if (!category)
					throw await invalid_params('Provider not available');

				const health = get_provider_health_snapshot();
				return {
					contents: [
						{
							uri,
							mimeType: 'application/json',
							text: JSON.stringify(
								{
									name: providerName,
									status: 'registered',
									category,
									categories,
									runtime_health: health[category][providerName],
									runtime_health_by_category: Object.fromEntries(
										categories.map((name) => [
											name,
											health[name][providerName],
										]),
									),
								},
								null,
								2,
							),
						},
					],
				};
			}

			throw await invalid_params('Unknown resource');
		},
	);
};
