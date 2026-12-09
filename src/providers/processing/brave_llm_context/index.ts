import * as v from 'valibot';
import {
	count_words,
	plain_input_error,
	provider_json_request,
	terminal_error,
} from '../../../common/provider_request.js';
import { ProcessingResult } from '../../../common/types.js';
import { input_error } from '../../../common/errors.js';
import { validate_api_key } from '../../../common/validation.js';
import { config } from '../../../config/env.js';

const context_result_schema = v.object({
	url: v.pipe(v.string(), v.trim(), v.minLength(1)),
	title: v.optional(v.string()),
	name: v.optional(v.string()),
	snippets: v.array(v.string()),
});
const context_response_schema = v.object({
	grounding: v.object({
		generic: v.optional(v.array(context_result_schema)),
		poi: v.nullish(context_result_schema),
		map: v.optional(v.array(context_result_schema)),
	}),
	sources: v.optional(
		v.record(
			v.string(),
			v.object({
				title: v.optional(v.string()),
				hostname: v.optional(v.string()),
				age: v.optional(v.array(v.string())),
			}),
		),
	),
});

export interface BraveLlmContextOptions {
	count?: number;
	maximum_number_of_urls?: number;
	maximum_number_of_tokens?: number;
	maximum_number_of_snippets?: number;
	context_threshold_mode?:
		| 'disabled'
		| 'strict'
		| 'lenient'
		| 'balanced';
	maximum_number_of_tokens_per_url?: number;
	maximum_number_of_snippets_per_url?: number;
	freshness?: string;
	country?: string;
	search_lang?: string;
	enable_local?: boolean;
	goggles?: string | string[];
	loc_lat?: number;
	loc_long?: number;
	loc_city?: string;
	loc_state?: string;
	loc_state_name?: string;
	loc_country?: string;
	loc_postal_code?: string;
}

const LOCATION_TEXT_FIELDS = [
	['loc_city', 'X-Loc-City'],
	['loc_state', 'X-Loc-State'],
	['loc_state_name', 'X-Loc-State-Name'],
	['loc_country', 'X-Loc-Country'],
	['loc_postal_code', 'X-Loc-Postal-Code'],
] as const;
const MAX_LOCATION_TEXT = 128;
// HTTP header values: printable ASCII only, so a control character or a
// non-Latin-1 name fails here instead of inside fetch.
const location_text_pattern = /^[\x20-\x7e]*$/;

const validate_location = (
	options: BraveLlmContextOptions | undefined,
) => {
	for (const [field] of LOCATION_TEXT_FIELDS) {
		const value = options?.[field];
		if (
			value !== undefined &&
			(typeof value !== 'string' ||
				value.length > MAX_LOCATION_TEXT ||
				!location_text_pattern.test(value))
		)
			throw input_error(
				`${field} must be printable ASCII text of at most ${MAX_LOCATION_TEXT} characters`,
				'brave_llm_context',
			);
	}
	for (const [field, limit] of [
		['loc_lat', 90],
		['loc_long', 180],
	] as const) {
		const value = options?.[field];
		if (
			value !== undefined &&
			(!Number.isFinite(value) || Math.abs(value) > limit)
		) {
			throw plain_input_error(
				`${field} must be between -${limit} and ${limit}`,
				'brave_llm_context',
			);
		}
	}
};

const build_location_headers = (
	options: BraveLlmContextOptions | undefined,
) => {
	const headers: Record<string, string> = {};
	if (!options) return headers;
	if (options.loc_lat !== undefined)
		headers['X-Loc-Lat'] = String(options.loc_lat);
	if (options.loc_long !== undefined)
		headers['X-Loc-Long'] = String(options.loc_long);
	for (const [field, header] of LOCATION_TEXT_FIELDS) {
		if (options[field]) headers[header] = options[field];
	}
	return headers;
};

const BOUNDED_FIELDS = [
	['count', 1, 50],
	['maximum_number_of_urls', 1, 50],
	['maximum_number_of_tokens', 1024, 32768],
	['maximum_number_of_snippets', 1, 256],
	['maximum_number_of_tokens_per_url', 512, 8192],
	['maximum_number_of_snippets_per_url', 1, 100],
] as const;

// Body members in the order Brave has always received them; the
// order also feeds the HTTP cache key, which hashes the body text.
const BODY_FIELDS = [
	'count',
	'maximum_number_of_urls',
	'maximum_number_of_tokens',
	'maximum_number_of_snippets',
	'context_threshold_mode',
	'maximum_number_of_tokens_per_url',
	'maximum_number_of_snippets_per_url',
	'freshness',
	'country',
	'search_lang',
	'enable_local',
	'goggles',
] as const;

// Text options are sent only when non-empty, the others when set.
const TEXT_FIELDS: ReadonlySet<string> = new Set([
	'context_threshold_mode',
	'freshness',
	'country',
	'search_lang',
	'goggles',
]);

const bounded_integer = (value: number, min: number, max: number) => {
	if (!Number.isInteger(value) || value < min || value > max) {
		throw input_error(
			`Value must be an integer between ${min} and ${max}`,
			'brave_llm_context',
		);
	}
	return value;
};

export class BraveLlmContextProvider {
	name = 'brave_llm_context';
	description =
		"Pre-extracted web content optimized for AI agents, LLM grounding, and RAG pipelines. Returns relevance-ranked content chunks from Brave's 30B+ page index. Powers 22M+ answers/day on Brave Search. Best for providing high-quality context to your own LLM.";

	async get_context(
		query: string,
		options?: BraveLlmContextOptions,
	): Promise<ProcessingResult> {
		if (!query || query.trim().length === 0) {
			throw plain_input_error(
				'Query is required for LLM context',
				this.name,
			);
		}

		validate_location(options);
		for (const [key, min, max] of BOUNDED_FIELDS) {
			if (options?.[key] !== undefined)
				bounded_integer(options[key], min, max);
		}

		const api_key = validate_api_key(
			config.processing.brave_llm_context.api_key,
			this.name,
		);

		const request_body: Record<string, unknown> = {
			q: query.trim(),
		};
		for (const key of BODY_FIELDS) {
			const value = options?.[key];
			const set = TEXT_FIELDS.has(key)
				? Boolean(value)
				: value !== undefined;
			if (set) request_body[key] = value;
		}

		const location_headers = build_location_headers(options);

		return provider_json_request(
			this.name,
			{
				url: config.processing.brave_llm_context.base_url,
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Accept: 'application/json',
					'X-Subscription-Token': api_key,
					...location_headers,
				},
				body: request_body,
				timeout_ms: config.processing.brave_llm_context.timeout,
				schema: context_response_schema,
				operation: 'fetch LLM context',
			},
			(response) => {
				const results = [
					...(response.grounding.generic ?? []),
					...(response.grounding.poi ? [response.grounding.poi] : []),
					...(response.grounding.map ?? []),
				].filter((result) =>
					result.snippets.some((snippet) => snippet.trim()),
				);
				const sources = response.sources ?? {};

				if (results.length === 0) {
					throw terminal_error(
						'No context returned for query',
						this.name,
						{ cause: 'no_results' },
					);
				}

				const raw_contents: Array<{ url: string; content: string }> =
					[];

				for (const result of results) {
					const source = sources[result.url];
					const title =
						result.title ||
						result.name ||
						source?.title ||
						result.url;
					const header = `## ${title}\nSource: ${result.url}\n`;
					const body = result.snippets.join('\n\n');
					raw_contents.push({
						url: result.url,
						content: header + body,
					});
				}

				const combined_content = raw_contents
					.map((r) => r.content)
					.join('\n\n');

				const word_count = count_words(combined_content);

				return {
					content: combined_content,
					raw_contents,
					metadata: {
						word_count,
						urls_processed: results.length,
						successful_extractions: results.reduce(
							(sum, r) => sum + r.snippets.length,
							0,
						),
					},
					source_provider: this.name,
				};
			},
		);
	}
}
