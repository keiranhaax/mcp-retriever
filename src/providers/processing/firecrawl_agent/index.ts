import * as v from 'valibot';
import {
	count_words,
	plain_input_error,
	terminal_error,
} from '../../../common/provider_request.js';
import {
	create_firecrawl_budget,
	make_firecrawl_request,
	poll_firecrawl_job,
	validate_firecrawl_response,
} from '../../../common/firecrawl_utils.js';
import {
	ErrorType,
	ProcessingResult,
	ProviderError,
} from '../../../common/types.js';
import { handle_provider_error } from '../../../common/errors.js';
import { validate_api_key } from '../../../common/validation.js';
import { config } from '../../../config/env.js';
import { http_json } from '../../../common/http.js';
import { parse_provider_response } from '../../../common/provider_response.js';
import { with_job_control_lane } from '../../../common/resource_limits.js';
import {
	get_job_failure,
	job_metadata,
	set_job_failure,
} from '../../../common/job_state.js';
import {
	set_response_job,
	set_response_metadata,
} from '../../../common/response_metadata.js';

const firecrawl_agent_start_schema = v.object({
	success: v.boolean(),
	id: v.optional(v.pipe(v.string(), v.uuid())),
	error: v.optional(v.string()),
});

const firecrawl_agent_status_schema = v.object({
	success: v.optional(v.boolean()),
	status: v.pipe(v.string(), v.maxLength(64)),
	data: v.optional(v.unknown()),
	model: v.optional(v.unknown()),
	creditsUsed: v.optional(v.unknown()),
	expiresAt: v.optional(v.unknown()),
	error: v.optional(v.string()),
	stopReason: v.optional(v.unknown()),
	partial: v.optional(v.unknown()),
	partialSchemaValid: v.optional(v.unknown()),
});
type AgentStatus = v.InferOutput<
	typeof firecrawl_agent_status_schema
>;

const CREDIT_STOP = 'credit_limit_reached';

/**
 * A run stopped by its credit limit fails and delivers what it had
 * gathered as `partial`; read it as the job's incomplete data.
 */
const with_partial_data = (status: AgentStatus): AgentStatus =>
	status.stopReason === CREDIT_STOP &&
	(status.data === undefined || status.data === null) &&
	status.partial !== undefined &&
	status.partial !== null
		? { ...status, data: status.partial }
		: status;

const DEFAULT_MAX_CREDITS = 100;
// A status or cancel read is one short request with a timer of its
// own; the 180 s job budget only bounds the whole wait.
const STATUS_TIMEOUT_MS = 30_000;
const DEFAULT_CREDIT_CEILING = 1000;

/**
 * Operator ceiling on a single job's max_credits, from
 * RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS (default 1000). A malformed
 * value throws so startup fails, like a malformed spending cap; the
 * message only echoes the operator's own setting.
 */
export const firecrawl_agent_credit_ceiling = (
	raw = process.env.RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS,
): number => {
	if (raw === undefined || raw.trim() === '')
		return DEFAULT_CREDIT_CEILING;
	const value = Number(raw.trim());
	if (
		!/^\d{1,15}$/.test(raw.trim()) ||
		!Number.isSafeInteger(value) ||
		value < 1
	)
		throw new Error(
			`Invalid RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS "${raw}": use a positive integer`,
		);
	return value;
};

/** What a start asks for when the caller sets no max_credits. */
export const firecrawl_agent_default_credits = (ceiling: number) =>
	Math.min(DEFAULT_MAX_CREDITS, ceiling);

/**
 * Refusal for a request above the operator ceiling; the text holds only
 * the operator's setting, so it is safe to show verbatim.
 */
export const credit_ceiling_error = (ceiling: number) =>
	new ProviderError(
		ErrorType.INVALID_INPUT,
		`max_credits must not exceed the operator ceiling of ${ceiling}`,
		'firecrawl_agent',
		{ retryable: false, public: true },
	);

const agent_job = (
	job_id: string,
	status: unknown,
	partial = false,
) => job_metadata('firecrawl_agent', job_id, status, partial);

const agent_url = () =>
	config.processing.firecrawl_agent.override_url ||
	config.processing.firecrawl_agent.base_url;

export class FirecrawlAgentProvider {
	name = 'firecrawl_agent';
	description =
		'Autonomous web data gathering agent powered by Firecrawl. Give it a natural language prompt and it autonomously searches, navigates, and extracts data from the web. No URLs required. Best for complex research tasks that require navigating multiple pages.';
	private async start_job(
		api_key: string,
		request_body: Record<string, unknown>,
		signal: AbortSignal,
	) {
		const start_url = agent_url();
		const raw_start = await make_firecrawl_request(
			this.name,
			start_url,
			api_key,
			request_body,
			config.processing.firecrawl_agent.timeout,
			v.unknown(),
			signal,
		);
		const identity = v.safeParse(
			v.object({
				success: v.literal(true),
				id: v.pipe(v.string(), v.uuid()),
			}),
			raw_start,
		);
		let start_response;
		try {
			start_response = parse_provider_response(
				this.name,
				firecrawl_agent_start_schema,
				raw_start,
			);
		} catch (error) {
			if (identity.success && error instanceof ProviderError) {
				const job_id = identity.output.id;
				error.details = { ...error.details, job_id };
				const job = agent_job(job_id, 'unknown');
				set_response_job(error, job);
				set_job_failure(error, job);
			}
			throw error;
		}
		// Fixed text only: the provider's own error can echo the prompt
		// or the request.
		if (!start_response.success || !start_response.id) {
			throw terminal_error(
				'Failed to start agent: no job ID returned',
				this.name,
			);
		}
		return { start_url, job_id: start_response.id };
	}

	private job_result(
		job_id: string,
		raw_status: AgentStatus,
	): ProcessingResult {
		const status = with_partial_data(raw_status);
		const job = agent_job(
			job_id,
			status.status,
			status.status !== 'completed' &&
				status.data !== undefined &&
				status.data !== null,
		);
		if (status.success === false) {
			job.state = 'failed';
			job.resumable = false;
			job.partial = status.data !== undefined && status.data !== null;
			delete job.cancellation;
		}
		const known = job.state !== 'unknown';
		const data = known ? status.data : undefined;
		const metadata = {
			job_id,
			status: job.provider_status ?? 'unknown',
			model:
				typeof status.model === 'string' &&
				/^[a-zA-Z0-9_-]{1,64}$/.test(status.model)
					? status.model
					: undefined,
			structured_data: data,
			credits_used:
				typeof status.creditsUsed === 'number' &&
				Number.isFinite(status.creditsUsed) &&
				status.creditsUsed >= 0
					? status.creditsUsed
					: undefined,
			expires_at:
				typeof status.expiresAt === 'string' &&
				status.expiresAt.length <= 64 &&
				Number.isFinite(Date.parse(status.expiresAt))
					? status.expiresAt
					: undefined,
			...(status.stopReason === CREDIT_STOP
				? { stop_reason: CREDIT_STOP }
				: {}),
			...(typeof status.partialSchemaValid === 'boolean'
				? { partial_schema_valid: status.partialSchemaValid }
				: {}),
			title: `Firecrawl agent job ${job_id}`,
		};
		const content =
			status.status === 'completed' || job.partial
				? typeof data === 'string'
					? data
					: JSON.stringify(data, null, 2)
				: JSON.stringify(
						{
							...metadata,
							message:
								status.status === 'cancelled'
									? 'Firecrawl agent job was cancelled.'
									: 'Firecrawl agent job is still processing. Call firecrawl_agent with action="status" and this job_id; do not start a new job.',
						},
						null,
						2,
					);
		const result: ProcessingResult = {
			content: content ?? '',
			metadata: {
				...metadata,
				word_count: count_words(content ?? ''),
			},
			source_provider: this.name,
		};
		set_response_metadata(result, status, this.name);
		if (content === undefined) {
			job.state = 'unknown';
			job.resumable = true;
		}
		if (!known || content === undefined) job.partial = false;
		set_response_job(result, job);
		if (job.state === 'failed' || job.state === 'unknown') {
			const error = terminal_error(
				'Agent job did not complete successfully',
				this.name,
				{ job_id, status: job.provider_status },
			);
			set_response_metadata(error, status, this.name);
			set_response_job(error, job);
			throw set_job_failure(
				error,
				job,
				job.partial ? result : undefined,
			);
		}
		return result;
	}

	async manage_job(
		action: 'status' | 'cancel',
		job_id: string,
	): Promise<ProcessingResult> {
		if (!v.safeParse(v.pipe(v.string(), v.uuid()), job_id).success) {
			throw plain_input_error(
				'A valid job_id is required',
				this.name,
			);
		}
		const api_key = validate_api_key(
			config.processing.firecrawl_agent.api_key,
			this.name,
		);
		const budget = create_firecrawl_budget(STATUS_TIMEOUT_MS);
		try {
			const raw = await with_job_control_lane(() =>
				http_json(
					this.name,
					`${agent_url().replace(/\/$/, '')}/${job_id}`,
					{
						method: action === 'status' ? 'GET' : 'DELETE',
						redirect: 'error',
						headers: { Authorization: `Bearer ${api_key}` },
						signal: budget.signal,
					},
				),
			);
			if (action === 'cancel') {
				const cancelled = parse_provider_response(
					this.name,
					v.object({
						success: v.boolean(),
						error: v.optional(v.string()),
					}),
					raw,
				);
				validate_firecrawl_response(
					cancelled,
					this.name,
					'Agent cancellation failed',
				);
				// Accepting the request does not end the job: only a status
				// read tells how it ended and what it cost.
				const content = JSON.stringify(
					{
						job_id,
						status: 'unknown',
						message:
							'Cancellation requested, not yet confirmed. Call firecrawl_agent with action="status" and this job_id for the final state and credits; a cancelled job can end as failed.',
					},
					null,
					2,
				);
				const result: ProcessingResult = {
					content,
					metadata: {
						job_id,
						status: 'unknown',
						word_count: count_words(content),
					},
					source_provider: this.name,
				};
				set_response_job(result, {
					...agent_job(job_id, undefined),
					cancellation: 'unconfirmed',
				});
				return result;
			}
			return this.job_result(
				job_id,
				parse_provider_response(
					this.name,
					firecrawl_agent_status_schema,
					raw,
				),
			);
		} catch (error) {
			try {
				handle_provider_error(error, this.name, 'manage agent job');
			} catch (wrapped) {
				if (
					!(wrapped instanceof ProviderError) ||
					get_job_failure(wrapped)
				)
					throw wrapped;
				wrapped.details = { ...wrapped.details, job_id };
				const job = agent_job(job_id, 'unknown');
				if (action === 'cancel') job.cancellation = 'unconfirmed';
				set_response_job(wrapped, job);
				throw set_job_failure(wrapped, job);
			}
		} finally {
			budget.dispose();
		}
	}

	async run_agent(
		prompt: string,
		options?: {
			model?: 'spark-2' | 'spark-1-mini' | 'spark-1-pro';
			max_credits?: number;
			wait_for_completion?: boolean;
		},
	): Promise<ProcessingResult> {
		if (
			!prompt ||
			prompt.trim().length === 0 ||
			prompt.length > 10000
		) {
			throw plain_input_error(
				'Prompt must contain 1 to 10000 characters',
				this.name,
			);
		}

		const ceiling = firecrawl_agent_credit_ceiling();
		const max_credits =
			options?.max_credits ??
			firecrawl_agent_default_credits(ceiling);
		if (!Number.isSafeInteger(max_credits) || max_credits <= 0) {
			throw plain_input_error(
				'max_credits must be a positive safe integer',
				this.name,
			);
		}
		if (max_credits > ceiling) throw credit_ceiling_error(ceiling);

		const agent_request = async () => {
			const api_key = validate_api_key(
				config.processing.firecrawl_agent.api_key,
				this.name,
			);

			const budget = create_firecrawl_budget(
				config.processing.firecrawl_agent.timeout,
			);
			let accepted_job_id: string | undefined;
			let last_observed: AgentStatus | undefined;
			let last_evidence: unknown;
			try {
				const request_body: Record<string, any> = {
					prompt: prompt.trim(),
					model: options?.model ?? 'spark-2',
					maxCredits: max_credits,
				};

				const { job_id, start_url } = await this.start_job(
					api_key,
					request_body,
					budget.signal,
				);
				accepted_job_id = job_id;
				if (options?.wait_for_completion === false) {
					const result = this.job_result(job_id, {
						status: 'processing',
					});
					// The legacy body says processing; creation alone does not
					// establish a provider-observed queued/running state.
					set_response_job(result, agent_job(job_id, undefined));
					return result;
				}
				const status_url = `${start_url}/${job_id}`;

				const poll_result = await poll_firecrawl_job(
					{
						provider_name: this.name,
						status_url,
						api_key,
						job_id,
						max_attempts: 60,
						poll_interval: 3000,
						timeout: STATUS_TIMEOUT_MS,
						// Transient status failures are polled through, like
						// crawl and extract, instead of ending the wait.
						max_consecutive_failures: 3,
						signal: budget.signal,
						return_on_exhaustion: true,
						return_terminal_status: true,
						on_status: (raw) => {
							const next = with_partial_data(raw as AgentStatus);
							const known =
								agent_job(job_id, next.status).state !== 'unknown';
							if (
								known &&
								next.data !== undefined &&
								next.data !== null
							)
								last_evidence = next.data;
							last_observed =
								next.status !== 'completed' &&
								known &&
								next.data === undefined
									? { ...next, data: last_evidence }
									: next;
						},
					},
					firecrawl_agent_status_schema,
				);

				if (budget.signal.aborted) throw budget.signal.reason;
				return this.job_result(job_id, last_observed ?? poll_result);
			} catch (error) {
				if (accepted_job_id && budget.signal.aborted) {
					const wait_interrupted: 'timeout' | 'cancelled' =
						budget.signal.reason?.name === 'TimeoutError'
							? 'timeout'
							: 'cancelled';
					const partial = last_evidence !== undefined;
					const result: ProcessingResult = {
						content: partial
							? typeof last_evidence === 'string'
								? last_evidence
								: JSON.stringify(last_evidence)
							: JSON.stringify({
									job_id: accepted_job_id,
									status: 'unknown',
									wait_interrupted,
									message:
										'Local wait stopped; the remote job may still be running. Use firecrawl_agent action="status" or action="cancel" with this job_id, not a new start.',
								}),
						metadata: {
							job_id: accepted_job_id,
							status: 'unknown',
							wait_interrupted,
						},
						source_provider: this.name,
					};
					const job = {
						...agent_job(accepted_job_id, 'unknown', partial),
						wait_interrupted,
					};
					set_response_metadata(result, last_observed, this.name);
					set_response_job(result, job);
					return result;
				}
				try {
					handle_provider_error(
						error,
						this.name,
						'run autonomous agent',
					);
				} catch (failure) {
					if (accepted_job_id && failure instanceof ProviderError) {
						failure.details = {
							...failure.details,
							job_id: accepted_job_id,
							recovery:
								'Use firecrawl_agent action="status" or action="cancel" with this job_id; do not start a new job.',
						};
						const prior_failure = get_job_failure(failure);
						if (
							!prior_failure ||
							(!prior_failure.result && last_evidence !== undefined)
						) {
							const partial = last_evidence !== undefined;
							const job = prior_failure
								? { ...prior_failure.job, partial }
								: agent_job(accepted_job_id, 'unknown', partial);
							const result = partial
								? this.job_result(accepted_job_id, {
										...last_observed!,
										data: last_evidence,
										status: 'processing',
										success: true,
									})
								: undefined;
							set_response_metadata(
								failure,
								last_observed,
								this.name,
							);
							set_response_job(failure, job);
							set_job_failure(failure, job, result);
						}
					}
					throw failure;
				}
			} finally {
				budget.dispose();
			}
		};

		// The operation owns cancellation so an accepted ID survives it.
		// A generic retry/abort race would discard that recovery payload.
		return agent_request();
	}
}
