import * as v from 'valibot';
import { sanitize_query } from '../../../common/errors.js';
import { provider_json_request } from '../../../common/provider_request.js';
import {
	BaseSearchParams,
	SearchProvider,
	SearchResult,
} from '../../../common/types.js';
import { validate_api_key } from '../../../common/validation.js';
import { config } from '../../../config/env.js';

interface LinkupSearchRequest {
	q: string;
	depth: 'fast' | 'standard' | 'deep';
	outputType: 'sourcedAnswer';
	includeDomains?: string[];
	excludeDomains?: string[];
	maxResults?: number;
}

const linkup_sourced_answer_response_schema = v.object({
	answer: v.string(),
	sources: v.array(
		v.object({
			favicon: v.optional(v.string()),
			name: v.optional(v.string()),
			snippet: v.optional(v.string()),
			url: v.string(),
		}),
	),
});

export class LinkupProvider implements SearchProvider {
	name = 'linkup';
	description =
		'AI-powered deep search with sourced answers via Linkup. Uses agentic search with standard depth for balanced speed and accuracy.';

	async search(params: BaseSearchParams): Promise<SearchResult[]> {
		const api_key = validate_api_key(
			config.ai_response.linkup.api_key,
			this.name,
		);

		const request_body: LinkupSearchRequest = {
			q: sanitize_query(params.query),
			depth: 'standard',
			outputType: 'sourcedAnswer',
		};

		if (params.include_domains && params.include_domains.length > 0) {
			request_body.includeDomains = params.include_domains;
		}
		if (params.exclude_domains && params.exclude_domains.length > 0) {
			request_body.excludeDomains = params.exclude_domains;
		}
		if (params.limit) {
			request_body.maxResults = params.limit;
		}

		return provider_json_request(
			this.name,
			{
				url: `${config.ai_response.linkup.base_url}/search`,
				method: 'POST',
				headers: {
					Authorization: `Bearer ${api_key}`,
					'Content-Type': 'application/json',
				},
				body: request_body,
				timeout_ms: config.ai_response.linkup.timeout,
				schema: linkup_sourced_answer_response_schema,
				operation: 'fetch AI response',
				// A paid answer is never retried automatically.
				max_retries: 0,
			},
			(data) => {
				const results: SearchResult[] = [
					{
						title: 'Linkup AI Answer',
						url: '',
						snippet: data.answer,
						score: 1.0,
						source_provider: this.name,
						metadata: {
							type: 'ai_answer',
							depth: 'standard',
							sources_count: data.sources?.length || 0,
						},
					},
				];

				if (data.sources && data.sources.length > 0) {
					const source_results = data.sources.map(
						(source, index) => ({
							title: source.name ?? source.url,
							url: source.url,
							snippet: source.snippet || 'Source reference',
							score: 0.9 - index * 0.01,
							source_provider: this.name,
							metadata: {
								type: 'source',
								favicon: source.favicon,
							},
						}),
					);
					results.push(...source_results);
				}

				return results;
			},
		);
	}
}
