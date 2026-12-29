import { observed_tool } from './observed_tool.js';
import { has_credit_cap } from '../spend_caps.js';
import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import { input_error } from '../../common/errors.js';
import { get_job_failure } from '../../common/job_state.js';
import {
	get_request_signal,
	throw_if_aborted,
} from '../../common/request_context.js';
import { SearchProvider } from '../../common/types.js';
import { is_api_key_valid } from '../../common/validation.js';
import { config } from '../../config/env.js';
import { mark_provider_error } from '../provider_health.js';
import { describe_ai_search } from './descriptions.js';
import { job_tool_failure, job_tool_result } from './job_tool.js';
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
import {
	optional_described,
	optional_integer,
	optional_text,
} from './tool_inputs.js';

export type AISearchProviderName =
	| 'exa_answer'
	| 'exa_deep_research'
	| 'linkup'
	| 'context_answers'
	| 'brave_answers'
	| 'tavily_research';

const providers = new Map<string, SearchProvider>();

// Registration order; each provider is enabled by its own key.
const candidates: Record<AISearchProviderName, () => SearchProvider> =
	{
		exa_answer: () => new ExaAnswerProvider(),
		exa_deep_research: () => new ExaDeepResearchProvider(),
		linkup: () => new LinkupProvider(),
		context_answers: () => new ContextAnswersProvider(),
		brave_answers: () => new BraveAnswersProvider(),
		tavily_research: () => new TavilyResearchProvider(),
	};

export const initialize_ai_search = (): boolean => {
	providers.clear();
	for (const [name, create] of Object.entries(candidates)) {
		const { api_key } =
			config.ai_response[name as AISearchProviderName];
		if (is_api_key_valid(api_key, name))
			providers.set(name, create());
	}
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

	observed_tool(
		server,
		{
			name: 'ai_search',
			title: 'ai_search',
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
				limit: optional_integer(
					1,
					50,
					'Maximum sources. Default: every source the provider returns; exa_deep_research asks for 10. tavily_research and brave_answers count the answer as one result.',
				),
				output_schema: optional_described(
					v.record(v.string(), v.any()),
					'JSON schema for structured output. Only used when provider is exa_deep_research.',
				),
				exa_deep_search_type: optional_described(
					v.picklist(['deep', 'deep-reasoning']),
					'Exa deep search mode; deep-reasoning is legacy per Exa. Only used when provider is exa_deep_research.',
				),
				context_mode: optional_described(
					v.picklist(['fast', 'ultra']),
					'Context.dev Answers mode: fast (default, 10 credits) or ultra (100 credits, deeper research). Only used when provider is context_answers.',
				),
				json_format: optional_described(
					v.record(v.string(), v.any()),
					'Example JSON object shaping the answer. Only used when provider is context_answers.',
				),
				system_prompt: optional_text(
					10000,
					'Exa system prompt. Only used when provider is exa_deep_research.',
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
			const fail = (error: unknown) =>
				job_tool_failure(
					error,
					'ai_search',
					provider,
					action,
					started,
				);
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
						// Auto can select Pro. Hold its maximum until the job reports terminal usage.
						...(provider === 'tavily_research' &&
						action !== 'status' &&
						has_credit_cap(provider)
							? { max_usage: { credits: 250 }, reserve_job: true }
							: {}),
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
				return job_tool_result(call, 'ai_search', provider, action);
			} catch (error) {
				propagate_abort(error);
				return fail(error);
			}
		},
	);
};
