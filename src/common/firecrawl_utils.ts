import * as v from 'valibot';
import {
	terminal_error,
	plain_input_error,
} from './provider_request.js';
import { http_json } from './http.js';
import {
	commit_cached_response,
	was_served_from_cache,
} from './http_cache.js';
import { parse_provider_response } from './provider_response.js';
import {
	mark_response_cached,
	set_response_metadata,
} from './response_metadata.js';
import {
	delay,
	is_non_retryable_provider_error,
	is_retryable_error,
} from './retry.js';
import { with_job_control_lane } from './resource_limits.js';
import { ErrorType, ProviderError } from './types.js';
import { validate_processing_urls } from './validation.js';
import {
	combine_request_signal,
	get_request_signal,
	run_with_request_context,
	throw_if_aborted,
	with_abort_signal,
} from './request_context.js';

// The target server's status is independent of Firecrawl API health.
export const failed_target_status = (
	document: unknown,
): number | undefined => {
	const status = (
		document as { metadata?: { statusCode?: unknown } } | null
	)?.metadata?.statusCode;
	return typeof status === 'number' &&
		Number.isInteger(status) &&
		status >= 400 &&
		status < 600
		? status
		: undefined;
};

export const firecrawl_format_types = [
	'markdown',
	'summary',
	'html',
	'rawHtml',
	'links',
	'screenshot',
	'json',
	'question',
	'highlights',
] as const;
export const firecrawl_format_schema = v.union([
	v.picklist(firecrawl_format_types),
	v.looseObject({ type: v.picklist(firecrawl_format_types) }),
]);

export const validate_firecrawl_formats = (
	formats: unknown,
	provider: string,
) => {
	if (
		formats !== undefined &&
		!v.safeParse(
			v.pipe(
				v.array(firecrawl_format_schema),
				v.minLength(1),
				v.maxLength(10),
			),
			formats,
		).success
	) {
		throw new ProviderError(
			ErrorType.INVALID_INPUT,
			'Unsupported Firecrawl formats',
			provider,
			{ retryable: false },
		);
	}
};

/** The one starting URL of a mode that works on a single target. */
export const single_firecrawl_url = (
	url: string | string[],
	provider: string,
): string => {
	const urls = validate_processing_urls(url, provider);
	if (urls.length !== 1) {
		throw plain_input_error(
			'This mode requires exactly one URL',
			provider,
		);
	}
	return urls[0];
};

/**
 * A live, freshness-bounded or private fetch is never answered from
 * the local cache. Any `maxAge` bounds how old the page may be, which
 * a local entry cannot prove (its age adds to Firecrawl's own), and
 * `zeroDataRetention` or `storeInCache: false` ask that it not be
 * kept.
 */
export const allows_local_cache = (
	...option_sets: Array<object | undefined>
): boolean =>
	!option_sets.some((options) => {
		const controls = options as
			| {
					maxAge?: unknown;
					zeroDataRetention?: unknown;
					storeInCache?: unknown;
			  }
			| undefined;
		return (
			controls?.maxAge !== undefined ||
			controls?.zeroDataRetention === true ||
			controls?.storeInCache === false
		);
	});

/**
 * The credits a Firecrawl body reports, at its top level or under its
 * `metadata`. The field is never required: anything but a finite,
 * nonnegative number reads as unreported.
 */
export const firecrawl_credits = (
	body: unknown,
): number | undefined => {
	if (!body || typeof body !== 'object') return undefined;
	const { creditsUsed, metadata } = body as {
		creditsUsed?: unknown;
		metadata?: unknown;
	};
	const nested =
		metadata && typeof metadata === 'object'
			? (metadata as { creditsUsed?: unknown }).creditsUsed
			: undefined;
	return [creditsUsed, nested].find(
		(value): value is number =>
			typeof value === 'number' &&
			Number.isFinite(value) &&
			value >= 0,
	);
};

/** Puts reported credits on a result or error for the spend ledger. */
export const record_firecrawl_credits = (
	target: unknown,
	provider_name: string,
	credits: number | undefined,
): void => {
	if (credits !== undefined && target && typeof target === 'object')
		set_response_metadata(
			target,
			{ creditsUsed: credits },
			provider_name,
		);
};

export const firecrawl_poll_status_schema = v.picklist([
	'scraping',
	'processing',
	'completed',
	'failed',
	'cancelled',
	'error',
]);

const firecrawl_polling_response_schema = v.object({
	success: v.optional(v.boolean()),
	status: firecrawl_poll_status_schema,
	error: v.nullish(v.string()),
});

interface FirecrawlPollingResponse {
	success?: boolean;
	status: string;
	error?: string | null;
}

export const make_firecrawl_request = async <
	const TSchema extends v.BaseSchema<
		unknown,
		unknown,
		v.BaseIssue<unknown>
	>,
>(
	provider_name: string,
	base_url: string,
	api_key: string,
	body: Record<string, unknown>,
	timeout: number,
	schema: TSchema,
	signal?: AbortSignal,
	options: {
		/** Only idempotent lookups (scrape, map, search) opt in. */
		cacheable?: boolean;
		/**
		 * Whether a validated body may be replayed, for example false
		 * for an empty scrape. Narrows the default rule (no
		 * `success: false`, no `error`); it can never widen it.
		 */
		cache_if?: (data: v.InferOutput<TSchema>) => boolean;
	} = {},
): Promise<v.InferOutput<TSchema>> => {
	// The per-call timer always applies; a caller signal only adds the
	// overall job budget or client cancellation on top of it.
	const budget = create_firecrawl_budget(timeout);
	const request_signal = signal
		? AbortSignal.any([signal, budget.signal])
		: budget.signal;
	try {
		const data = await with_abort_signal(
			() =>
				http_json(provider_name, base_url, {
					method: 'POST',
					// Never forward credentials or prompts to redirect targets,
					// including when a private endpoint override is configured.
					redirect: 'error',
					headers: {
						Authorization: `Bearer ${api_key}`,
						'Content-Type': 'application/json',
					},
					body: JSON.stringify(body),
					signal: request_signal,
					cacheable: options.cacheable === true,
				}),
			request_signal,
		);

		const parsed = parse_provider_response(
			provider_name,
			schema,
			data,
		);
		const replayed = was_served_from_cache(data);
		// Firecrawl reports failures inside a 200; only a body that
		// passed the schema and reports no failure may be replayed.
		const failed =
			data !== null &&
			typeof data === 'object' &&
			((data as { success?: unknown }).success === false ||
				Boolean((data as { error?: unknown }).error));
		if (!replayed && !failed && (options.cache_if?.(parsed) ?? true))
			commit_cached_response(data);
		if (replayed && parsed !== null && typeof parsed === 'object')
			mark_response_cached(parsed);
		return parsed;
	} finally {
		budget.dispose();
	}
};

/**
 * Poll exhaustion keeps the job id so a caller can resume or cancel
 * instead of starting a duplicate paid job. `budget_expired` marks the
 * overall deadline case, which stays classified as a timeout publicly.
 */
export const firecrawl_job_timeout_error = (
	provider_name: string,
	job_id?: string,
	options: { budget_expired?: boolean } = {},
) =>
	terminal_error(
		options.budget_expired
			? 'Operation timed out'
			: 'Job timed out - try again later or with a smaller scope',
		provider_name,
		{
			cause: options.budget_expired ? 'timeout' : 'poll_exhausted',
			...(job_id !== undefined ? { job_id } : {}),
		},
	);

/**
 * Best-effort remote cancellation after a local timeout or client cancel.
 * Runs outside the (possibly aborted) request context, with its own short
 * deadline and in the job control lane that paid requests cannot fill, so
 * an abandoned paid job stops billing. Failures are swallowed: the
 * caller's original outcome is what the client should see.
 */
export const cancel_firecrawl_job = async (
	provider_name: string,
	job_url: string,
	api_key: string,
	timeout = 5000,
): Promise<boolean> => {
	try {
		await run_with_request_context(undefined, () =>
			with_job_control_lane(() =>
				http_json(provider_name, job_url, {
					method: 'DELETE',
					redirect: 'error',
					headers: { Authorization: `Bearer ${api_key}` },
					signal: AbortSignal.timeout(timeout),
				}),
			),
		);
		return true;
	} catch {
		return false;
	}
};

export function validate_firecrawl_response(
	response: { success?: boolean; error?: string | null },
	provider_name: string,
	error_prefix: string,
): asserts response is {
	success?: true;
	error?: undefined | null;
} {
	if (response.success === false || response.error) {
		throw new ProviderError(
			ErrorType.PROVIDER_ERROR,
			error_prefix,
			provider_name,
		);
	}
}

export const create_firecrawl_budget = (timeout: number) => {
	const controller = new AbortController();
	const timer = setTimeout(
		() =>
			controller.abort(
				new DOMException('Operation timed out', 'TimeoutError'),
			),
		timeout,
	);
	timer.unref?.();
	const caller_signal = get_request_signal();
	return {
		signal: caller_signal
			? AbortSignal.any([controller.signal, caller_signal])
			: controller.signal,
		/** Aborts only when this budget's own timer fires. */
		deadline: controller.signal,
		dispose: () => clearTimeout(timer),
	};
};

export interface PollingConfig {
	provider_name: string;
	status_url: string;
	api_key: string;
	/** Opaque provider job id, attached to exhaustion errors for recovery. */
	job_id?: string;
	max_attempts: number;
	poll_interval: number;
	/** Per-GET timeout; also the total budget if no signal is supplied. */
	timeout: number;
	/**
	 * When true, exhausting max_attempts returns the last successfully
	 * parsed non-terminal status result instead of throwing a timeout,
	 * so callers can surface a resumable job id. If no poll ever parsed
	 * (all transient failures), the timeout is still thrown.
	 */
	return_on_exhaustion?: boolean;
	/**
	 * Return any terminal status, including failed and cancelled ones,
	 * instead of throwing. The caller owns terminal-state interpretation
	 * and evidence recovery.
	 */
	return_terminal_status?: boolean;
	on_status?: (status: unknown) => void;
	/** Overall operation budget, separate from each GET timeout. */
	signal?: AbortSignal;
	/**
	 * Consecutive transient status failures tolerated before the wait
	 * ends: a 5xx, a network error, an unparsable or malformed body, or
	 * a GET that hit its own timeout. Rate limits are paced, not
	 * counted. Unset keeps the strict default, which polls through only
	 * retryable statuses and stops at a 500 or a malformed body.
	 */
	max_consecutive_failures?: number;
}

/**
 * Tag an error that ended a wait on an accepted job with its id, and
 * mark it non-retryable: repeating the call would start a second paid
 * job instead of resuming this one.
 */
const with_job_id = (error: unknown, job_id: string | undefined) => {
	if (job_id !== undefined && error instanceof ProviderError)
		error.details = { ...error.details, job_id, retryable: false };
	return error;
};

const is_transient_poll_failure = (
	error: unknown,
	tolerant: boolean,
): boolean => {
	if (
		error instanceof Error &&
		['AbortError', 'TimeoutError'].includes(error.name)
	)
		return false;
	if (!(error instanceof ProviderError)) return true;
	const details =
		error.details !== null && typeof error.details === 'object'
			? error.details
			: {};
	if (
		tolerant &&
		((typeof details.status === 'number' && details.status >= 500) ||
			details.cause === 'network' ||
			details.cause === 'invalid_json' ||
			typeof details.issue_count === 'number')
	)
		return true;
	return (
		!is_non_retryable_provider_error(error) &&
		is_retryable_error(error)
	);
};

export const poll_firecrawl_job = async <
	const TSchema extends v.BaseSchema<
		unknown,
		unknown,
		v.BaseIssue<unknown>
	>,
>(
	config: PollingConfig,
	schema: TSchema,
): Promise<v.InferOutput<TSchema> & FirecrawlPollingResponse> => {
	let last_pending:
		| (v.InferOutput<TSchema> & FirecrawlPollingResponse)
		| undefined;

	const budget = config.signal
		? undefined
		: create_firecrawl_budget(config.timeout);
	const signal = combine_request_signal(
		config.signal ?? budget!.signal,
	)!;
	let next_poll_delay = config.poll_interval;
	const tolerant = config.max_consecutive_failures !== undefined;
	let consecutive_failures = 0;
	try {
		for (
			let attempts = 0;
			attempts < config.max_attempts;
			attempts++
		) {
			await delay(next_poll_delay, signal);
			next_poll_delay = config.poll_interval;

			let status_result: v.InferOutput<TSchema> &
				FirecrawlPollingResponse;
			const attempt = create_firecrawl_budget(config.timeout);
			const attempt_signal = AbortSignal.any([
				signal,
				attempt.signal,
			]);
			try {
				// A status read never queues behind paid requests.
				const raw_status_result = await with_abort_signal(
					() =>
						with_job_control_lane(() =>
							http_json(config.provider_name, config.status_url, {
								method: 'GET',
								redirect: 'error',
								headers: {
									Authorization: `Bearer ${config.api_key}`,
									'Content-Type': 'application/json',
								},
								signal: attempt_signal,
							}),
						),
					attempt_signal,
				);
				const polling_output = parse_provider_response(
					config.provider_name,
					config.return_terminal_status
						? v.object({
								...firecrawl_polling_response_schema.entries,
								status: v.pipe(v.string(), v.maxLength(64)),
							})
						: firecrawl_polling_response_schema,
					raw_status_result,
				);
				const caller_output = parse_provider_response(
					config.provider_name,
					schema,
					raw_status_result,
				);
				// Spreading the validated polling output guarantees `status`
				// is present even when the caller schema omits it.
				status_result = Object.assign(
					{},
					caller_output,
					polling_output,
				);
			} catch (error) {
				throw_if_aborted(signal);
				// Only this GET's own timer permits a retry of a timeout.
				const own_timeout = attempt.signal.aborted;
				if (
					!own_timeout &&
					!is_transient_poll_failure(error, tolerant)
				) {
					throw error;
				}
				const rate_limited =
					error instanceof ProviderError &&
					error.type === ErrorType.RATE_LIMIT;
				if (
					!rate_limited &&
					tolerant &&
					++consecutive_failures >= config.max_consecutive_failures!
				) {
					throw error instanceof ProviderError
						? error
						: firecrawl_job_timeout_error(
								config.provider_name,
								config.job_id,
							);
				}
				const reset =
					error instanceof ProviderError
						? error.details?.reset_time
						: undefined;
				if (
					reset instanceof Date &&
					Number.isFinite(reset.getTime())
				) {
					next_poll_delay = Math.max(
						config.poll_interval,
						reset.getTime() - Date.now(),
					);
				}
				continue;
			} finally {
				attempt.dispose();
			}

			consecutive_failures = 0;
			config.on_status?.(status_result);
			if (
				config.return_terminal_status &&
				(status_result.success === false ||
					!['scraping', 'processing', 'queued'].includes(
						status_result.status,
					))
			)
				return status_result;
			if (
				status_result.success === false ||
				['error', 'failed', 'cancelled'].includes(
					status_result.status,
				)
			) {
				throw new ProviderError(
					ErrorType.PROVIDER_ERROR,
					`Job failed: ${status_result.status}`,
					config.provider_name,
				);
			}

			if (status_result.status === 'completed') {
				return status_result;
			}

			last_pending = status_result;
		}

		if (config.return_on_exhaustion && last_pending) {
			return last_pending;
		}

		throw firecrawl_job_timeout_error(
			config.provider_name,
			config.job_id,
		);
	} catch (error) {
		// A caller timeout is cancellation, not provider wait exhaustion.
		throw_if_aborted(get_request_signal());
		if (
			config.return_on_exhaustion &&
			signal.aborted &&
			last_pending &&
			error instanceof Error &&
			error.name === 'TimeoutError'
		)
			return last_pending;
		throw with_job_id(error, config.job_id);
	} finally {
		budget?.dispose();
	}
};
