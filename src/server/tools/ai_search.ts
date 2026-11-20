import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import {
	input_error,
	public_error_metadata,
} from '../../common/errors.js';
import { request_metadata } from '../../common/response_metadata.js';
import { get_job_failure } from '../../common/job_state.js';
import {
	get_request_signal,
	throw_if_aborted,
} from '../../common/request_context.js';
import {
	present_job_result,
	present_job_error,
} from '../../common/results.js';
import { SearchProvider } from '../../common/types.js';
import { is_api_key_valid } from '../../common/validation.js';
import { config } from '../../config/env.js';
import { mark_provider_error } from '../provider_health.js';
import { describe_ai_search } from './descriptions.js';
import { run_provider_call } from './provider_call.js';

// Concrete provider imports
import { ExaAnswerProvider } from '../../providers/ai_response/exa_answer/index.js';
import { ExaDeepResearchProvider } from '../../providers/ai_response/exa_deep_research/index.js';
import { LinkupProvider } from '../../providers/ai_response/linkup/index.js';
import { ContextAnswersProvider } from '../../providers/ai_response/context_answers/index.js';
import { BraveAnswersProvider } from '../../providers/ai_response/brave_answers/index.js';
import {
	TavilyResearchProvider,
	tavily_request_id_schema,
} from '../../providers/ai_response/tavily_research/index.js';

export type AISearchProviderName =
	| 'exa_answer'
	| 'exa_deep_research'
	| 'linkup'
	| 'context_answers'
	| 'brave_answers'
	| 'tavily_research';

const providers = new Map<string, SearchProvider>();

export const initialize_ai_search = (): boolean => {
	providers.clear();
	if (
		is_api_key_valid(
			config.ai_response.exa_answer.api_key,
			'exa_answer',
		)
	)
		providers.set('exa_answer', new ExaAnswerProvider());
	if (
		is_api_key_valid(
			config.ai_response.exa_deep_research.api_key,
			'exa_deep_research',
		)
	)
		providers.set('exa_deep_research', new ExaDeepResearchProvider());
	if (is_api_key_valid(config.ai_response.linkup.api_key, 'linkup'))
		providers.set('linkup', new LinkupProvider());
	if (
		is_api_key_valid(
			config.ai_response.context_answers.api_key,
			'context_answers',
		)
	)
		providers.set('context_answers', new ContextAnswersProvider());
	if (
		is_api_key_valid(
			config.ai_response.brave_answers.api_key,
			'brave_answers',
		)
	)
		providers.set('brave_answers', new BraveAnswersProvider());
	if (
		is_api_key_valid(
			config.ai_response.tavily_research.api_key,
			'tavily_research',
		)
	)
		providers.set('tavily_research', new TavilyResearchProvider());

	return providers.size > 0;
};

export const get_available_providers = () =>
	Array.from(providers.keys());

// Options one provider uses. Anywhere else they would be dropped and
// the paid call would answer something other than what was asked.
const SCOPED_OPTIONS = {
	output_schema: 'exa_deep_research',
	exa_deep_search_type: 'exa_deep_research',
	system_prompt: 'exa_deep_research',
	context_mode: 'context_answers',
	json_format: 'context_answers',
} as const satisfies Record<string, AISearchProviderName>;

// Validation messages name the field and the provider involved, using
// only field names and picklist values, so they are safe to show.
const validated_provider = (
	provider: string,
	action: 'research' | 'status',
	input: { query?: string; request_id?: string } & Partial<
		Record<keyof typeof SCOPED_OPTIONS, unknown>
	>,
): SearchProvider => {
	const refuse = (message: string) => {
		throw input_error(message, 'ai_search');
	};
	if (action === 'status') {
		if (provider !== 'tavily_research')
			refuse(
				`action=status is only for provider tavily_research, not ${provider}`,
			);
		if (input.query !== undefined)
			refuse(
				'query is not used with action=status for provider tavily_research; pass request_id only',
			);
		if (
			!v.safeParse(tavily_request_id_schema, input.request_id).success
		)
			refuse(
				'request_id is required with action=status for provider tavily_research',
			);
	} else {
		if (input.request_id !== undefined)
			refuse(
				`request_id is only used with action=status for provider tavily_research, not with research for ${provider}`,
			);
		if (
			typeof input.query !== 'string' ||
			!input.query.trim() ||
			input.query.length > 10000
		)
			refuse(
				`query is required for provider ${provider}: 1 to 10000 characters`,
			);
	}
	for (const [name, owner] of Object.entries(SCOPED_OPTIONS)) {
		if (input[name as keyof typeof SCOPED_OPTIONS] === undefined)
			continue;
		if (action === 'status')
			refuse(
				`${name} is not used with action=status for provider tavily_research`,
			);
		if (provider !== owner)
			refuse(
				`${name} is only used with provider ${owner}, not ${provider}`,
			);
	}
	const selected = providers.get(provider);
	if (!selected)
		refuse(
			`Provider "${provider}" is not available. Available: ${Array.from(providers.keys()).join(', ')}`,
		);
	return selected!;
};

export const register_ai_search = (
	server: McpServer<GenericSchema>,
) => {
	if (providers.size === 0) return;

	const provider_names = Array.from(
		providers.keys(),
	) as AISearchProviderName[];

	server.tool(
		{
			name: 'ai_search',
			description: describe_ai_search(provider_names),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: true,
			},
			schema: v.object({
				query: v.optional(
					v.pipe(
						v.string(),
						v.minLength(1),
						v.maxLength(10000),
						v.description(
							'Question or search query; required except for Tavily action=status',
						),
					),
				),
				action: v.optional(
					v.pipe(
						v.picklist(['research', 'status']),
						v.description(
							'Default research. status is only for tavily_research and performs a read-only GET.',
						),
					),
					'research',
				),
				request_id: v.optional(
					v.pipe(
						tavily_request_id_schema,
						v.description(
							'Existing Tavily task ID, required only for action=status',
						),
					),
				),
				provider: v.pipe(
					v.picklist(provider_names),
					v.description('AI search provider to use'),
				),
				limit: v.optional(
					v.pipe(
						v.number(),
						v.integer(),
						v.minValue(1),
						v.maxValue(50),
						v.description(
							'Maximum sources. Default: every source the provider returns; exa_deep_research asks for 10. tavily_research and brave_answers count the answer as one result.',
						),
					),
				),
				output_schema: v.optional(
					v.pipe(
						v.record(v.string(), v.any()),
						v.description(
							'JSON schema for structured output. Only used when provider is exa_deep_research.',
						),
					),
				),
				exa_deep_search_type: v.optional(
					v.pipe(
						v.picklist(['deep', 'deep-reasoning']),
						v.description(
							'Exa deep search mode; deep-reasoning is legacy per Exa. Only used when provider is exa_deep_research.',
						),
					),
				),
				context_mode: v.optional(
					v.pipe(
						v.picklist(['fast', 'ultra']),
						v.description(
							'Context.dev Answers mode: fast (default, 10 credits) or ultra (100 credits, deeper research). Only used when provider is context_answers.',
						),
					),
				),
				json_format: v.optional(
					v.pipe(
						v.record(v.string(), v.any()),
						v.description(
							'Example JSON object shaping the answer. Only used when provider is context_answers.',
						),
					),
				),
				system_prompt: v.optional(
					v.pipe(
						v.string(),
						v.maxLength(10000),
						v.description(
							'Exa system prompt. Only used when provider is exa_deep_research.',
						),
					),
				),
			}),
		},
		async ({
			query,
			provider,
			action = 'research',
			request_id,
			limit,
			output_schema,
			exa_deep_search_type,
			context_mode,
			json_format,
			system_prompt,
		}) => {
			const started = performance.now();
			const fail = (error: unknown) => {
				const metadata = {
					...request_metadata(
						error,
						provider,
						action,
						performance.now() - started,
					),
					error: public_error_metadata(error),
				};
				const error_response = present_job_error(
					error,
					'ai_search',
					metadata,
				);
				return {
					_meta: {
						retriever: {
							...metadata,
							local_completeness: error_response.local_completeness,
						},
					},
					content: [
						{
							type: 'text' as const,
							text: error_response.text,
						},
					],
					isError: true,
				};
			};
			// Caller cancellation propagates instead of becoming a tool
			// response, unless the failure carries recoverable job state.
			const propagate_abort = (error: unknown) => {
				if (!get_job_failure(error))
					throw_if_aborted(get_request_signal());
			};
			let selected: SearchProvider;
			try {
				throw_if_aborted(get_request_signal());
				selected = validated_provider(provider, action, {
					query,
					request_id,
					output_schema,
					exa_deep_search_type,
					system_prompt,
					context_mode,
					json_format,
				});
			} catch (error) {
				propagate_abort(error);
				mark_provider_error('ai_response', provider, error, {
					tool: 'ai_search',
					elapsed_ms: Math.round(performance.now() - started),
				});
				return fail(error);
			}
			let call;
			try {
				// Reading an existing job costs nothing; only new work is
				// capped.
				call = await run_provider_call(
					{
						category: 'ai_response',
						provider,
						tool: 'ai_search',
						started,
						paid: action !== 'status',
					},
					() =>
						action === 'status'
							? (selected as TavilyResearchProvider).status({
									request_id: request_id!,
									limit,
								})
							: selected.search({
									query,
									limit,
									output_schema,
									search_type: exa_deep_search_type,
									system_prompt,
									context_mode,
									json_format,
								} as any),
				);
			} catch (error) {
				propagate_abort(error);
				return fail(error);
			}
			// The call and its usage are recorded; what follows is local.
			try {
				if (provider !== 'tavily_research')
					throw_if_aborted(get_request_signal());
				const metadata = request_metadata(
					call.result,
					provider,
					action,
					call.elapsed_ms,
				);
				const presented = present_job_result(
					call.result,
					provider,
					'ai_search',
					metadata,
				);
				return {
					_meta: {
						retriever: {
							...metadata,
							local_completeness: presented.local_completeness,
						},
					},
					content: [
						{
							type: 'text' as const,
							text: presented.text,
						},
					],
				};
			} catch (error) {
				propagate_abort(error);
				return fail(error);
			}
		},
	);
};
