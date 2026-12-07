import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { public_error_metadata } from '../../common/errors.js';
import { set_job_failure } from '../../common/job_state.js';
import {
	mark_response_cached,
	merge_response_metadata,
	set_response_job,
	set_response_metadata,
} from '../../common/response_metadata.js';
import { ErrorType, ProviderError } from '../../common/types.js';
import { note_provider_failure } from '../provider_cooldown.js';
import {
	get_provider_health_snapshot,
	reset_provider_health,
} from '../provider_health.js';
import { get_provider_metrics_snapshot } from '../provider_metrics.js';
import {
	get_spend_snapshot,
	record_spend,
	reserve_spend,
	reset_spend_ledger,
} from '../spend_caps.js';
import { run_provider_call } from './provider_call.js';

let directory: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-call-inv-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=10');
	vi.stubEnv('RETRIEVER_PROVIDER_COOLDOWN_MS', '60000');
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	reset_spend_ledger();
});

afterEach(() => {
	reset_provider_health();
	reset_spend_ledger();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const admissions = ['open', 'cap_refused', 'cooling'] as const;
const outcomes = [
	'ok',
	'ok_cached',
	'ok_partial',
	'fail',
	'fail_with_usage',
	'abort',
	'reported_by_throws',
] as const;

const recorded_credits = () => {
	const snapshot = get_spend_snapshot();
	return snapshot.enabled
		? (snapshot.accounts.firecrawl?.day.credits ?? 0)
		: 0;
};

describe('run_provider_call lifecycle', () => {
	// PROVED over the finite abstract domain of one call: 2 (new paid
	// work or a read of an existing job) x 3 (admission open, spend cap
	// reached, provider cooling) x 7 outcomes x 2 (failures flagged as
	// the caller's own or not) = 84 scenarios, each run on the real
	// implementation. Abstraction: the lifecycle depends on the call
	// only through these four choices; usage figures are fixed (2 of a
	// 3-credit bound, in a 10-credit daily cap) because the lifecycle
	// moves them but never branches on their size. Invariants on every
	// path:
	//  1. the work runs exactly when admitted (always for a job read);
	//  2. the reservation is released exactly once: afterwards the
	//     whole remaining cap can be reserved again;
	//  3. an error is rethrown as the same object, a result returned
	//     as the same object;
	//  4. metrics count the call once, as ok or as failed with its
	//     public kind, except a failure flagged as the caller's own,
	//     which leaves no metric and no health state;
	//  5. provider-reported usage reaches the ledger exactly when the
	//     call was recorded, once, and never for a cached replay.
	it.each(
		[true, false].flatMap((paid) =>
			admissions.flatMap((admission) =>
				outcomes.flatMap((outcome) =>
					[false, true].map((local) => ({
						paid,
						admission,
						outcome,
						local,
					})),
				),
			),
		),
	)(
		'paid=$paid admission=$admission outcome=$outcome local=$local',
		async ({ paid, admission, outcome, local }) => {
			if (admission === 'cap_refused')
				record_spend('firecrawl', { credits: 10 });
			if (admission === 'cooling')
				note_provider_failure(
					'processing',
					'firecrawl',
					new ProviderError(ErrorType.RATE_LIMIT, 'x', 'firecrawl', {
						status: 429,
					}),
				);
			const before = recorded_credits();
			const result = {};
			const failure = new ProviderError(
				ErrorType.PROVIDER_ERROR,
				'boom',
				'firecrawl',
				{ status: 500, retryable: false },
			);
			const aborted = new DOMException(
				'Operation cancelled',
				'AbortError',
			);
			const reported_failure = new ProviderError(
				ErrorType.PROVIDER_ERROR,
				'boom with usage',
				'firecrawl',
				{ status: 500, retryable: false },
			);
			set_response_metadata(
				reported_failure,
				{ creditsUsed: 2 },
				'firecrawl',
			);
			let ran = 0;
			const run = async () => {
				ran++;
				if (outcome === 'ok' || outcome === 'reported_by_throws') {
					set_response_metadata(
						result,
						{ creditsUsed: 2 },
						'firecrawl',
					);
					return result;
				}
				if (outcome === 'ok_cached') {
					set_response_metadata(
						result,
						{ creditsUsed: 2 },
						'firecrawl',
					);
					mark_response_cached(result);
					return result;
				}
				if (outcome === 'ok_partial') {
					const real = {};
					set_response_metadata(
						real,
						{ creditsUsed: 2 },
						'firecrawl',
					);
					merge_response_metadata(result, [real, {}]);
					return result;
				}
				if (outcome === 'fail') throw failure;
				if (outcome === 'fail_with_usage') throw reported_failure;
				throw aborted;
			};
			const settled = await run_provider_call(
				{
					category: 'processing',
					provider: 'firecrawl',
					tool: 'fixture_tool',
					paid,
					max_usage: paid ? { credits: 3 } : undefined,
					reported_by:
						outcome === 'reported_by_throws'
							? () => {
									throw new Error('reporting failed');
								}
							: undefined,
					local_failure: local ? () => true : undefined,
				},
				run,
			).then(
				(report) => ({ report }),
				(error: unknown) => ({ error }),
			);

			const admitted = !paid || admission === 'open';
			// 1. runs exactly when admitted.
			expect(ran).toBe(admitted ? 1 : 0);

			const metrics = get_provider_metrics_snapshot();
			const call = metrics.providers['processing:firecrawl'];
			const by_tool = metrics.tools.fixture_tool;
			const succeeded =
				admitted &&
				(outcome === 'ok' ||
					outcome === 'ok_cached' ||
					outcome === 'ok_partial');
			if (succeeded) {
				// 3. same result object, finite timing.
				expect('report' in settled).toBe(true);
				if ('report' in settled) {
					expect(settled.report.result).toBe(result);
					expect(Number.isFinite(settled.report.elapsed_ms)).toBe(
						true,
					);
					expect(settled.report.elapsed_ms).toBeGreaterThanOrEqual(0);
				}
				// 4. one ok call.
				expect(call).toMatchObject({ calls: 1, ok: 1, failed: 0 });
				expect(by_tool).toMatchObject({ calls: 1, ok: 1, failed: 0 });
				expect(call.cache_hits).toBe(outcome === 'ok_cached' ? 1 : 0);
				// 5. usage once; a replay carries none.
				expect(recorded_credits() - before).toBe(
					outcome === 'ok_cached' ? 0 : 2,
				);
			} else {
				expect('error' in settled).toBe(true);
				const error = 'error' in settled ? settled.error : undefined;
				if (!admitted) {
					expect(public_error_metadata(error).kind).toBe(
						admission === 'cap_refused'
							? 'spend_cap'
							: 'provider_cooldown',
					);
				} else if (outcome === 'fail') expect(error).toBe(failure);
				else if (outcome === 'fail_with_usage')
					expect(error).toBe(reported_failure);
				else if (outcome === 'abort') expect(error).toBe(aborted);
				else
					expect(error).toMatchObject({
						message: 'reporting failed',
					});
				// 4. a failed call is one failed call, unless it is the caller's.
				// reported_by throws after the work ran: neither marker ran.
				const marked = !admitted || outcome !== 'reported_by_throws';
				const counted = marked && !local ? 1 : 0;
				expect(call?.calls ?? 0).toBe(counted);
				expect(call?.failed ?? 0).toBe(counted);
				expect(by_tool?.calls ?? 0).toBe(counted);
				expect(call?.ok ?? 0).toBe(0);
				const state =
					get_provider_health_snapshot().processing.firecrawl;
				if (local) expect(state?.last_error).toBeUndefined();
				// 5. usage on a failed call is recorded with the failure only.
				expect(recorded_credits() - before).toBe(
					admitted && outcome === 'fail_with_usage' && !local ? 2 : 0,
				);
			}

			// 2. nothing stays reserved: the rest of the cap is available.
			const left = 10 - recorded_credits();
			if (left > 0) {
				const lease = await reserve_spend('firecrawl', {
					max_usage: { credits: left },
				});
				lease.release();
			}
		},
	);
});

describe('run_provider_call job holds', () => {
	const held_credits = () => {
		const snapshot = get_spend_snapshot();
		return snapshot.enabled
			? (snapshot.accounts.firecrawl?.day.reserved_credits ?? 0)
			: 0;
	};
	const job = (state: 'running' | 'completed') => ({
		id: 'job-1',
		state,
		partial: false,
		resumable: state === 'running',
	});
	const bound = { credits: 3 };

	// PROVED over the finite domain of one call that may start a job: 2
	// (the caller asks to hold the job's spend or not) x 2 (the caller
	// knows a bound on the spend or not) x 3 (the provider reports no
	// job, a running one, a finished one) x 2 (the call returns or
	// throws) = 24 scenarios on the real implementation (a job rides on the
	// result, or on the error when the call throws). The rule: the job's bound stays held in the ledger exactly when the
	// caller asked for it, a bound is known and the provider reported a
	// job, on the success path and on the failure path alike (a failure
	// after the provider accepted a job leaves the job running). In
	// every case the same result or the same error comes back and the
	// call's own reservation is gone.
	it.each(
		[false, true].flatMap((reserve_job) =>
			[false, true].flatMap((has_bound) =>
				(['none', 'running', 'completed'] as const).flatMap((state) =>
					['returns', 'throws'].map((path) => ({
						reserve_job,
						has_bound,
						state,
						path,
					})),
				),
			),
		),
	)(
		'reserve_job=$reserve_job bound=$has_bound job=$state path=$path',
		async ({ reserve_job, has_bound, state, path }) => {
			const result = {};
			const failure = new ProviderError(
				ErrorType.PROVIDER_ERROR,
				'boom',
				'firecrawl',
				{
					status: 500,
					retryable: false,
				},
			);
			if (state !== 'none') {
				if (path === 'returns') set_response_job(result, job(state));
				else set_job_failure(failure, job(state));
			}
			const call = {
				category: 'processing' as const,
				provider: 'firecrawl',
				tool: 'fixture',
				reserve_job,
				...(has_bound ? { max_usage: bound } : {}),
			};
			const settled = await run_provider_call(call, async () => {
				if (path === 'throws') throw failure;
				return result;
			}).then(
				(report) => ({ value: report.result }),
				(error: unknown) => ({ error }),
			);
			if (path === 'returns')
				expect(settled).toEqual({ value: result });
			else
				expect('error' in settled && settled.error === failure).toBe(
					true,
				);
			const expected =
				reserve_job && has_bound && state !== 'none' ? 3 : 0;
			expect(held_credits()).toBe(expected);
		},
	);
});
