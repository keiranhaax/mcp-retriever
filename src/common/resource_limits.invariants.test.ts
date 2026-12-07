import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { public_error_metadata } from './errors.js';
import {
	get_local_fetch_snapshot,
	get_resource_snapshot,
	JOB_CONTROL_CONCURRENCY,
	LOCAL_FETCH_CONCURRENCY,
	LOCAL_FETCH_QUEUE_LIMIT,
	LOCAL_FETCH_RESERVATION_BYTES,
	PROVIDER_CONCURRENCY,
	PROVIDER_QUEUE_LIMIT,
	with_job_control_lane,
	with_local_fetch_slot,
	with_provider_slot,
} from './resource_limits.js';

const PROVIDER = 'invariants_fixture';
const load = (lane: 'shared' | 'control') =>
	get_resource_snapshot().providers[
		lane === 'shared' ? PROVIDER : PROVIDER + ':control'
	] ?? {
		active: 0,
		queued: 0,
		completed: 0,
		failed: 0,
		rejected: 0,
		total_duration_ms: 0,
	};

interface Task {
	lane: 'shared' | 'control';
	abort: boolean;
	fail: boolean;
}

describe('provider slots', () => {
	const task = fc.record({
		lane: fc.constantFrom<'shared' | 'control'>('shared', 'control'),
		abort: fc.boolean(),
		fail: fc.boolean(),
	});

	// TESTED under random interleavings (fc.scheduler) of 1 to 60 tasks
	// submitted at once on one provider, in the shared lane (4 slots,
	// 32 queued) and the job-control lane (2 slots, 32 queued), with
	// random aborts and failures. Invariants:
	//  1. never more than 4 (shared) or 2 (control) tasks run at once,
	//     never more than 32 wait, and the lanes do not borrow;
	//  2. exactly the tasks beyond slots + queue are refused, as
	//     queue_full, and the refusal is counted;
	//  3. the waiting tasks start in the order they arrived (an
	//     aborted waiter leaves without disturbing the order);
	//  4. every task either ran, was refused or was aborted while
	//     waiting, and the counters agree: completed + failed = ran;
	//  5. afterwards nothing is active or queued, whatever happened.
	it('bounds concurrency and queueing and always drains', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler(),
				fc.array(task, { minLength: 1, maxLength: 60 }),
				async (scheduler, tasks: Task[]) => {
					const before = {
						shared: load('shared'),
						control: load('control'),
					};
					const running = { shared: 0, control: 0 };
					const peak = { shared: 0, control: 0 };
					const started: Record<string, number[]> = {
						shared: [],
						control: [],
					};
					const ran = { shared: 0, control: 0 };
					const failed = { shared: 0, control: 0 };
					let aborted = 0;
					const refused = { shared: 0, control: 0 };
					const arrivals = { shared: 0, control: 0 };
					const promises = tasks.map((entry, index) => {
						const controller = new AbortController();
						const arrival = arrivals[entry.lane]++;
						const work = () =>
							with_provider_slot(
								PROVIDER,
								controller.signal,
								async () => {
									const lane = entry.lane;
									running[lane]++;
									peak[lane] = Math.max(peak[lane], running[lane]);
									started[lane].push(arrival);
									ran[lane]++;
									const snapshot = load(lane);
									expect(snapshot.queued).toBeLessThanOrEqual(
										PROVIDER_QUEUE_LIMIT,
									);
									await scheduler.schedule(Promise.resolve());
									running[lane]--;
									if (entry.fail) {
										failed[lane]++;
										throw new Error('fixture failure ' + index);
									}
									return index;
								},
							);
						const started_call =
							entry.lane === 'control'
								? with_job_control_lane(work)
								: work();
						if (entry.abort)
							void scheduler
								.schedule(Promise.resolve())
								.then(() => controller.abort());
						return started_call.then(
							() => undefined,
							(error: unknown) => {
								const kind = public_error_metadata(error).kind;
								if (kind === 'queue_full') refused[entry.lane]++;
								else if (kind === 'cancelled') aborted++;
								else if (
									!String((error as Error)?.message).startsWith(
										'fixture failure',
									)
								)
									throw error;
							},
						);
					});
					await scheduler.waitFor(Promise.all(promises));

					const capacity = {
						shared: PROVIDER_CONCURRENCY,
						control: JOB_CONTROL_CONCURRENCY,
					};
					for (const lane of ['shared', 'control'] as const) {
						const submitted = arrivals[lane];
						expect(peak[lane]).toBeLessThanOrEqual(capacity[lane]);
						// All tasks were submitted before any could finish.
						expect(refused[lane]).toBe(
							Math.max(
								0,
								submitted - capacity[lane] - PROVIDER_QUEUE_LIMIT,
							),
						);
						expect(started[lane]).toEqual(
							[...started[lane]].sort((a, b) => a - b),
						);
						const after = load(lane);
						expect(after.active).toBe(0);
						expect(after.queued).toBe(0);
						expect(after.rejected - before[lane].rejected).toBe(
							refused[lane],
						);
						expect(
							after.completed -
								before[lane].completed +
								(after.failed - before[lane].failed),
						).toBe(ran[lane]);
						expect(after.failed - before[lane].failed).toBe(
							failed[lane],
						);
					}
					expect(
						ran.shared +
							ran.control +
							refused.shared +
							refused.control +
							aborted,
					).toBe(tasks.length);
				},
			),
			{ numRuns: 100 },
		);
	});
});

describe('local fetch slots', () => {
	// TESTED under random interleavings of 1 to 30 tasks submitted at
	// once, with random failures and aborts, against the fixed limits
	// of 1 running and 8 waiting. Invariants:
	//  1. at most one task runs, and the reserved bytes are exactly the
	//     reservation while it runs and zero when nothing runs;
	//  2. exactly the tasks beyond 1 + 8 are refused;
	//  3. waiting tasks start in arrival order;
	//  4. after everything has settled nothing is active, queued or
	//     reserved, including after a failure or an abort.
	it('reserves while running and releases on every path', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler(),
				fc.array(fc.tuple(fc.boolean(), fc.boolean()), {
					minLength: 1,
					maxLength: 30,
				}),
				async (scheduler, tasks) => {
					let running = 0;
					let peak = 0;
					const started: number[] = [];
					let refused = 0;
					const promises = tasks.map(([fail, abort], index) => {
						const controller = new AbortController();
						const call = with_local_fetch_slot(
							controller.signal,
							async () => {
								running++;
								peak = Math.max(peak, running);
								started.push(index);
								const snapshot = get_local_fetch_snapshot();
								expect(snapshot.active).toBe(1);
								expect(snapshot.reserved_bytes).toBe(
									LOCAL_FETCH_RESERVATION_BYTES,
								);
								await scheduler.schedule(Promise.resolve());
								running--;
								if (fail) throw new Error('fixture failure');
								return index;
							},
						);
						if (abort)
							void scheduler
								.schedule(Promise.resolve())
								.then(() => controller.abort());
						return call.then(
							() => undefined,
							(error: unknown) => {
								if (
									public_error_metadata(error).kind === 'queue_full'
								)
									refused++;
							},
						);
					});
					await scheduler.waitFor(Promise.all(promises));
					expect(peak).toBeLessThanOrEqual(LOCAL_FETCH_CONCURRENCY);
					expect(refused).toBe(
						Math.max(
							0,
							tasks.length -
								LOCAL_FETCH_CONCURRENCY -
								LOCAL_FETCH_QUEUE_LIMIT,
						),
					);
					expect(started).toEqual([...started].sort((a, b) => a - b));
					expect(get_local_fetch_snapshot()).toEqual({
						active: 0,
						queued: 0,
						reserved_bytes: 0,
					});
				},
			),
			{ numRuns: 100 },
		);
	});
});

describe('provider keys', () => {
	// Each test gets a module instance of its own, so that the table of
	// provider keys it fills cannot leak into another test.
	const fresh = async () => {
		vi.resetModules();
		const [limits, errors] = await Promise.all([
			import('./resource_limits.js'),
			import('./errors.js'),
		]);
		return {
			limits,
			kind: (error: unknown) =>
				errors.public_error_metadata(error).kind,
		};
	};

	// TESTED by enumeration of the first 80 distinct provider keys: the
	// server keeps state for at most 64 keys at a time, so a stream of
	// distinct keys cannot grow memory without bound. Keys beyond the
	// cap are refused as "queue_full" and leave no state behind, while
	// every key already known keeps working.
	it('refuses new provider keys beyond 64 and keeps serving known ones', async () => {
		const { limits, kind } = await fresh();
		const known = () =>
			Object.keys(limits.get_resource_snapshot().providers).length;
		const admitted: string[] = [];
		let refused = 0;
		for (let index = 0; index < 80; index++) {
			const key = 'invariants_key_' + index;
			const before = known();
			try {
				await limits.with_provider_slot(
					key,
					undefined,
					async () => index,
				);
				admitted.push(key);
				expect(known()).toBe(before + 1);
			} catch (error) {
				expect(kind(error)).toBe('queue_full');
				refused++;
				expect(known()).toBe(before);
			}
		}
		expect(admitted).toHaveLength(64);
		expect(refused).toBe(16);
		await expect(
			limits.with_provider_slot(
				admitted[0],
				undefined,
				async () => 'again',
			),
		).resolves.toBe('again');
		await expect(
			limits.with_provider_slot(
				'invariants_key_79',
				undefined,
				async () => 'late',
			),
		).rejects.toBeDefined();
	});

	// REFUTED (latent, not reachable with the shipped providers). The
	// local fetch limiter takes its slot from the same table as the
	// provider slots, under the key "local_fetch", and the 64-key cap
	// applies to it too. Counterexample: once 64 other keys exist (they
	// are never removed), the first local fetch is refused for good
	// with "Server request queue for local_fetch is full". Impact: none
	// today: the 27 shipped provider names collapse to 9 keys, 18 with
	// their job-control lanes, so the table holds about 19 entries. It
	// would bite if provider keys ever came from input.
	it.fails('KNOWN BUG: local fetch is refused once 64 provider keys exist', async () => {
		const { limits } = await fresh();
		for (let index = 0; index < 64; index++)
			await limits.with_provider_slot(
				'invariants_key_' + index,
				undefined,
				async () => index,
			);
		await expect(
			limits.with_local_fetch_slot(undefined, async () => 'fetched'),
		).resolves.toBe('fetched');
	});
});
