import { get_job_failure } from '../../common/job_state.js';
import { note_operation } from '../../common/invocation_metrics.js';
import { get_request_signal } from '../../common/request_context.js';
import {
	get_response_metadata,
	usage_is_partial,
	with_http_usage,
} from '../../common/response_metadata.js';
import {
	mark_provider_error,
	mark_provider_success,
	record_usage,
	type ProviderCallOutcome,
	type ProviderCategory,
} from '../provider_health.js';
import { assert_provider_not_cooling } from '../provider_cooldown.js';
import {
	note_spend_estimate,
	reserve_job_spend,
	reserve_spend,
	type SpendLease,
	type SpendUsage,
} from '../spend_caps.js';

/**
 * The per-call lifecycle of one provider-backed operation, in order:
 * spend-cap check and reservation, cooldown check, the call, then usage
 * recording, metrics and health marking, and the reservation release.
 * Usage is recorded the moment the provider returns, so rendering the
 * result afterwards can fail without losing the spend or blaming the
 * provider. Callers render and build their own envelopes.
 */

export interface ProviderCall<T> {
	category: ProviderCategory;
	/** Health, metrics, cooldown and spend key. */
	provider: string;
	/** Registered tool name; with the provider it keys the estimate. */
	tool: string;
	/**
	 * New paid work (the default). False for reads of an existing job:
	 * no cap, cooldown or reservation, while usage is still recorded.
	 */
	paid?: boolean;
	/** A known bound on the call's spend, reserved instead of a guess. */
	max_usage?: SpendUsage;
	/** Keep max_usage reserved in the ledger for the job this starts. */
	reserve_job?: boolean;
	/** Timing origin from performance.now(); defaults to the call. */
	started?: number;
	/** The object carrying response metadata; defaults to the result. */
	reported_by?: (result: T) => unknown;
	/**
	 * Units of work the call covers, such as distinct URLs; default 1.
	 * The cost estimate is kept per unit and scaled by this.
	 */
	units?: number;
	/** How the call is priced, such as its mode; part of the key. */
	cost_class?: string;
	/**
	 * Failures the caller caused itself, such as its own cut-off,
	 * deadline or request budget. They are released and rethrown
	 * without metrics or health, since the provider did not fail.
	 */
	local_failure?: (error: unknown) => boolean;
}

export interface ProviderCallReport<T> {
	result: T;
	/** Milliseconds from `started` until the provider returned. */
	elapsed_ms: number;
}

const terminal_states = new Set(['completed', 'failed', 'cancelled']);

// Provider-reported usage travels on the result or error object; read
// it before anything replaces that object. A cached replay carries no
// usage: that call was charged when the cache filled.
const reported_outcome = (
	value: unknown,
): Omit<ProviderCallOutcome, 'tool' | 'elapsed_ms'> => {
	const metadata =
		value && typeof value === 'object'
			? get_response_metadata(value)
			: undefined;
	const job = metadata?.job ?? get_job_failure(value)?.job;
	return {
		usage: metadata?.cached ? null : (metadata?.usage ?? null),
		cached: metadata?.cached === true,
		...(job
			? {
					job_id: job.id,
					job_terminal: terminal_states.has(job.state),
				}
			: {}),
	};
};

/**
 * Run one provider operation under the shared lifecycle. Every failure,
 * including a cap or cooldown refusal, is recorded and rethrown
 * unchanged; the reservation is released on every path.
 */
export const run_provider_call = async <T>(
	call: ProviderCall<T>,
	run: () => Promise<T>,
): Promise<ProviderCallReport<T>> => {
	const started = call.started ?? performance.now();
	const elapsed = () => Math.round(performance.now() - started);
	// One tool can call one provider in two categories (search and
	// read), or in modes that cost differently, and their costs must not
	// share an estimate.
	const kind = call.cost_class
		? `${call.provider}:${call.cost_class}`
		: call.provider;
	const key = `${call.category}:${call.tool}:${kind}`;
	const mark = { tool: call.tool };
	let lease: SpendLease | undefined;
	try {
		if (call.paid !== false) {
			lease = await reserve_spend(call.provider, {
				key,
				max_usage: call.max_usage,
				signal: get_request_signal(),
				units: call.units,
			});
			assert_provider_not_cooling(call.category, call.provider);
		}
	} catch (error) {
		note_operation('refused');
		lease?.release();
		if (!call.local_failure?.(error))
			mark_provider_error(call.category, call.provider, error, {
				...mark,
				elapsed_ms: elapsed(),
			});
		throw error;
	}

	const hold_job = (outcome: ReturnType<typeof reported_outcome>) => {
		if (call.reserve_job && call.max_usage && outcome.job_id)
			reserve_job_spend(
				call.provider,
				outcome.job_id,
				call.max_usage,
			);
	};

	let result: T;
	// What the finished call reported; undefined after a failure, which
	// teaches the estimate nothing.
	let observed: SpendUsage | null | undefined;
	try {
		const receipt = note_operation('started')?.track(
			call.provider,
			run,
			call.max_usage,
		);
		try {
			result = await with_http_usage(
				call.provider,
				receipt?.run ?? run,
				call.reported_by,
			);
		} catch (error) {
			const outcome = reported_outcome(error);
			receipt?.finish(
				outcome.usage,
				typeof error === 'object' &&
					error !== null &&
					usage_is_partial(error),
			);
			// A failure after the provider accepted a job leaves it running.
			hold_job(outcome);
			if (call.local_failure?.(error))
				record_usage(call.provider, outcome);
			else
				mark_provider_error(call.category, call.provider, error, {
					...mark,
					elapsed_ms: elapsed(),
					...outcome,
				});
			throw error;
		}
		const elapsed_ms = elapsed();
		const reported = call.reported_by
			? call.reported_by(result)
			: result;
		const outcome = reported_outcome(reported);
		// A result built from replayed, failed or unpriced parts spent
		// what it reports, but that covers only some of its units: it is
		// recorded, and like a full replay it teaches the estimate
		// nothing.
		const partial =
			typeof reported === 'object' &&
			reported !== null &&
			usage_is_partial(reported);
		receipt?.finish(outcome.usage, partial);
		hold_job(outcome);
		mark_provider_success(call.category, call.provider, {
			...mark,
			elapsed_ms,
			...outcome,
		});
		// A job still running has not reported what it costs; teaching
		// its kind an estimate of 0 would end the probe early.
		if (
			!outcome.cached &&
			!partial &&
			(!outcome.job_id || outcome.job_terminal)
		)
			observed = outcome.usage;
		if (
			!lease &&
			!partial &&
			outcome.job_id &&
			outcome.job_terminal &&
			outcome.usage
		)
			// A finished job's read reports what a start of this kind
			// costs; a running job's figure is only partial.
			note_spend_estimate(key, outcome.usage);
		return { result, elapsed_ms };
	} finally {
		lease?.release(observed);
	}
};
