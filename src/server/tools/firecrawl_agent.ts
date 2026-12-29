import { observed_tool } from './observed_tool.js';
import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import { is_api_key_valid } from '../../common/validation.js';
import { config } from '../../config/env.js';
import {
	credit_ceiling_error,
	firecrawl_agent_credit_ceiling,
	firecrawl_agent_default_credits,
	FirecrawlAgentProvider,
} from '../../providers/processing/firecrawl_agent/index.js';
import { mark_provider_error } from '../provider_health.js';
import { tool_descriptions } from './descriptions.js';
import { job_tool_failure, job_tool_result } from './job_tool.js';
import { run_provider_call } from './provider_call.js';
import {
	invalid_input,
	optional_boolean,
	optional_described,
	optional_integer,
} from './tool_inputs.js';

let provider: FirecrawlAgentProvider | null = null;

export const initialize_firecrawl_agent = (): boolean => {
	// Read even without a key so a malformed ceiling fails startup.
	firecrawl_agent_credit_ceiling();
	if (
		is_api_key_valid(
			config.processing.firecrawl_agent.api_key,
			'firecrawl_agent',
		)
	) {
		provider = new FirecrawlAgentProvider();
		return true;
	}
	provider = null;
	return false;
};

export const get_available = () =>
	provider ? ['firecrawl_agent'] : [];

export const register_firecrawl_agent = (
	server: McpServer<GenericSchema>,
) => {
	if (!provider) return;
	const ceiling = firecrawl_agent_credit_ceiling();

	observed_tool(
		server,
		{
			name: 'firecrawl_agent',
			title: 'firecrawl_agent',
			description: tool_descriptions.firecrawl_agent,
			// A start launches a billable autonomous job and cancel stops
			// one; neither is a read.
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: true,
			},
			schema: v.object({
				action: v.optional(
					v.picklist(['start', 'status', 'cancel']),
					'start',
				),
				job_id: v.optional(
					v.pipe(
						v.string(),
						v.uuid(),
						v.description(
							'Existing job ID for status/cancel; never starts a new job.',
						),
					),
				),
				prompt: v.optional(
					v.pipe(
						v.string(),
						v.minLength(1),
						v.maxLength(10000),
						v.description(
							'Natural-language prompt for a new paid job. Start returns immediately; use status with job_id to retrieve results.',
						),
					),
				),
				wait_for_completion: optional_boolean(
					'Opt into a bounded wait on start. Default false; status never creates a new job.',
				),
				model: optional_described(
					v.picklist(['spark-2', 'spark-1-mini', 'spark-1-pro']),
					'Firecrawl agent model',
				),
				max_credits: optional_integer(
					1,
					ceiling,
					'Maximum credits to spend; positive integer. Defaults to 100, or the operator ceiling if lower; not the provider default.',
				),
			}),
		},
		async ({
			action = 'start',
			job_id,
			prompt,
			model,
			max_credits,
			wait_for_completion,
		}) => {
			const started = performance.now();
			const fail = (error: unknown) =>
				job_tool_failure(
					error,
					'firecrawl_agent',
					'firecrawl_agent',
					action,
					started,
				);
			const credits =
				max_credits ?? firecrawl_agent_default_credits(ceiling);
			try {
				const valid =
					action === 'start'
						? Boolean(prompt?.trim()) && job_id === undefined
						: (action === 'status' || action === 'cancel') &&
							Boolean(job_id) &&
							prompt === undefined &&
							model === undefined &&
							max_credits === undefined &&
							wait_for_completion === undefined;
				if (!valid)
					throw invalid_input(
						'start requires prompt only; status/cancel require job_id only',
						'firecrawl_agent',
					);
				if (credits > ceiling) throw credit_ceiling_error(ceiling);
			} catch (error) {
				mark_provider_error('processing', 'firecrawl_agent', error, {
					tool: 'firecrawl_agent',
					elapsed_ms: Math.round(performance.now() - started),
				});
				return fail(error);
			}
			let call;
			try {
				// Managing an existing job costs nothing; only a start is
				// capped, and it holds its max_credits until it reports.
				call = await run_provider_call(
					{
						category: 'processing',
						provider: 'firecrawl_agent',
						tool: 'firecrawl_agent',
						started,
						...(action === 'start'
							? { max_usage: { credits }, reserve_job: true }
							: { paid: false }),
					},
					() =>
						action === 'status' || action === 'cancel'
							? provider!.manage_job(action, job_id!)
							: provider!.run_agent(prompt!, {
									model,
									max_credits: credits,
									wait_for_completion: wait_for_completion ?? false,
								}),
				);
			} catch (error) {
				return fail(error);
			}
			// The call is recorded; rendering is local from here on.
			try {
				return job_tool_result(
					call,
					'firecrawl_agent',
					'firecrawl_agent',
					action,
				);
			} catch (error) {
				return fail(error);
			}
		},
	);
};
