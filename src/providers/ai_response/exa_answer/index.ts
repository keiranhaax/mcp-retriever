import * as v from 'valibot';
import { sanitize_query } from '../../../common/errors.js';
import { provider_json_request } from '../../../common/provider_request.js';
import { sanitize_exa_control_metadata } from '../../../common/provider_sanitization.js';
import { set_response_metadata } from '../../../common/response_metadata.js';
import {
	BaseSearchParams,
	SearchProvider,
	SearchResult,
} from '../../../common/types.js';
import { validate_api_key } from '../../../common/validation.js';
import { config } from '../../../config/env.js';

const exa_answer_response_schema = v.object({
	answer: v.string(),
	citations: v.optional(
		v.array(
			v.object({
				id: v.nullish(v.string()),
				title: v.nullish(v.string()),
				url: v.string(),
				publishedDate: v.nullish(v.string()),
				text: v.nullish(v.string()),
				image: v.nullish(v.string()),
				favicon: v.nullish(v.string()),
			}),
		),
	),
	requestId: v.optional(v.unknown()),
	costDollars: v.optional(v.unknown()),
});

export class ExaAnswerProvider implements SearchProvider {
	name = 'exa_answer';
	description =
		'Get direct AI-generated answers to questions using Exa Answer API';

	async search(params: BaseSearchParams): Promise<SearchResult[]> {
		const api_key = validate_api_key(
			config.ai_response.exa_answer.api_key,
			this.name,
		);

		return provider_json_request(
			this.name,
			{
				url: `${config.ai_response.exa_answer.base_url}/answer`,
				method: 'POST',
				headers: {
					'x-api-key': api_key,
					'Content-Type': 'application/json',
				},
				body: { query: sanitize_query(params.query) },
				timeout_ms: config.ai_response.exa_answer.timeout,
				schema: exa_answer_response_schema,
				operation: 'fetch AI response',
				// A paid answer is never retried automatically.
				max_retries: 0,
			},
			(data) => {
				const controls = sanitize_exa_control_metadata(data);
				const results: SearchResult[] = [
					{
						title: 'AI Answer',
						url: '',
						snippet: data.answer,
						score: 1.0,
						source_provider: this.name,
						metadata: {
							requestId: controls.requestId,
							type: 'ai_answer',
							citations_count: data.citations?.length || 0,
						},
					},
				];

				if (data.citations && data.citations.length > 0) {
					const limit = params.limit ?? data.citations.length;
					const citation_results = data.citations
						.slice(0, limit)
						.map((citation, index) => ({
							title: citation.title ?? citation.url,
							url: citation.url,
							snippet: citation.text || 'Source reference',
							score: 0.9 - index * 0.01,
							source_provider: this.name,
							metadata: {
								id: citation.id,
								publishedDate: citation.publishedDate,
								type: 'citation',
							},
						}));
					results.push(...citation_results);
				}

				set_response_metadata(results, controls, this.name);
				return results;
			},
		);
	}
}
