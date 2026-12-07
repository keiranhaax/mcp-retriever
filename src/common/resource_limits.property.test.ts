import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { provider_family } from './provider_family.js';
import {
	JOB_CONTROL_CONCURRENCY,
	PROVIDER_CONCURRENCY,
	PROVIDER_QUEUE_LIMIT,
	get_resource_snapshot,
	with_job_control_lane,
	with_provider_slot,
} from './resource_limits.js';

// Property tests for the provider slots of 2684dc0 (providers that share
// a credential share one pool) and 70d3f50 (status reads and cancels of
// accepted jobs have a pool of their own, so paid work cannot starve
// them). Scheduling order is chosen by fc.scheduler.

const families = ['firecrawl', 'brave', 'tavily', 'exa', 'context'];
const names = fc.constantFrom(
	...families,
	...families.map((family) => family + '_extra'),
	'linkup',
	'github',
);
// The rule written out, not read from the code under test.
const family_of = (name: string) =>
	families.find(
		(family) => name === family || name.startsWith(family + '_'),
	) ?? name;
const tick = () => new Promise<void>((done) => setImmediate(done));
const settle_all = async (
	pending: () => number,
	scheduler?: { count(): number; waitOne(): Promise<void> },
) => {
	while (pending() > 0) {
		if (scheduler && scheduler.count() > 0) await scheduler.waitOne();
		else await tick();
	}
};
const idle = () =>
	Object.values(get_resource_snapshot().providers).every(
		(load) => load.active === 0 && load.queued === 0,
	);

describe('provider_family (2684dc0)', () => {
	it('groups a provider with its family by prefix and leaves any other name alone', () => {
		fc.assert(
			fc.property(
				names,
				fc.stringMatching(/^[a-z][a-z0-9_]{0,8}$/),
				(name, suffix) => {
					expect(provider_family(name)).toBe(family_of(name));
					for (const family of families)
						expect(provider_family(family + '_' + suffix)).toBe(
							family,
						);
					// A name that only starts with the same letters is not the family.
					expect(provider_family('xbrave_' + suffix)).toBe(
						'xbrave_' + suffix,
					);
					expect(provider_family('bravery')).toBe('bravery');
				},
			),
			{ numRuns: 100 },
		);
	});
});

describe('with_provider_slot (2684dc0, 70d3f50)', () => {
	it('never runs more than the pool allows per credential family or per control lane, finishes every call and releases every slot, failed or not', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						provider: names,
						control: fc.boolean(),
						fail: fc.boolean(),
					}),
					{ minLength: 1, maxLength: 30, size: 'max' },
				),
				fc.scheduler(),
				async (jobs, scheduler) => {
					const running = new Map<string, number>();
					const peak = new Map<string, number>();
					let pending = jobs.length;
					const outcomes: unknown[] = [];
					jobs.forEach((job, index) => {
						const pool =
							family_of(job.provider) +
							(job.control ? ':control' : '');
						const body = async () => {
							const now = (running.get(pool) ?? 0) + 1;
							running.set(pool, now);
							peak.set(pool, Math.max(peak.get(pool) ?? 0, now));
							await scheduler.schedule(Promise.resolve(index));
							running.set(pool, (running.get(pool) ?? 1) - 1);
							if (job.fail) throw new Error('job failed');
							return 'ok';
						};
						const call = () =>
							with_provider_slot(job.provider, undefined, body);
						(job.control ? with_job_control_lane(call) : call()).then(
							(value) => {
								outcomes[index] = value;
								pending--;
							},
							(error: Error) => {
								outcomes[index] = error.message;
								pending--;
							},
						);
					});
					await settle_all(() => pending, scheduler);
					for (const [pool, most] of peak)
						expect(most).toBeLessThanOrEqual(
							pool.endsWith(':control')
								? JOB_CONTROL_CONCURRENCY
								: PROVIDER_CONCURRENCY,
						);
					expect(outcomes).toEqual(
						jobs.map((job) => (job.fail ? 'job failed' : 'ok')),
					);
					expect(idle()).toBe(true);
				},
			),
			{ numRuns: 60 },
		);
	});

	it('refuses exactly the calls beyond the active slots and the queue, as a non-retryable concurrency_limit, and still finishes the rest', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({
					min: 1,
					max: PROVIDER_CONCURRENCY + PROVIDER_QUEUE_LIMIT + 20,
				}),
				fc.constantFrom(...families),
				async (count, provider) => {
					let open: () => void = () => {};
					const gate = new Promise<void>((done) => (open = done));
					const outcomes = Array.from({ length: count }, () =>
						with_provider_slot(provider, undefined, () => gate).then(
							() => 'done',
							(error: any) => error,
						),
					);
					await tick();
					open();
					const settled = await Promise.all(outcomes);
					const capacity =
						PROVIDER_CONCURRENCY + PROVIDER_QUEUE_LIMIT;
					const refused = settled.filter((entry) => entry !== 'done');
					expect(refused).toHaveLength(Math.max(0, count - capacity));
					for (const error of refused)
						expect(error).toMatchObject({
							type: 'PROVIDER_ERROR',
							details: {
								cause: 'concurrency_limit',
								retryable: false,
							},
						});
					expect(idle()).toBe(true);
				},
			),
			{ numRuns: 40 },
		);
	});

	it('serves job control from its own pool even while paid calls fill the shared one', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(...families),
				fc.integer({
					min: PROVIDER_CONCURRENCY,
					max: PROVIDER_CONCURRENCY + 10,
				}),
				fc.integer({ min: 1, max: 6 }),
				async (family, paid, controls) => {
					let open: () => void = () => {};
					const gate = new Promise<void>((done) => (open = done));
					let paid_started = 0;
					let control_started = 0;
					const work = [
						...Array.from({ length: paid }, () =>
							with_provider_slot(family, undefined, async () => {
								paid_started++;
								await gate;
							}),
						),
						...Array.from({ length: controls }, () =>
							with_job_control_lane(() =>
								with_provider_slot(
									family + '_extra',
									undefined,
									async () => {
										control_started++;
										await gate;
									},
								),
							),
						),
					];
					await tick();
					expect(paid_started).toBe(PROVIDER_CONCURRENCY);
					expect(control_started).toBe(
						Math.min(controls, JOB_CONTROL_CONCURRENCY),
					);
					open();
					await Promise.all(work);
					expect(paid_started).toBe(paid);
					expect(control_started).toBe(controls);
					expect(idle()).toBe(true);
				},
			),
			{ numRuns: 40 },
		);
	});

	it('lets a queued call be cancelled at once without ever running it, and frees nothing it never held', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(...families),
				fc.array(fc.boolean(), {
					minLength: 1,
					maxLength: 20,
					size: 'max',
				}),
				async (family, cancels) => {
					let open: () => void = () => {};
					const gate = new Promise<void>((done) => (open = done));
					const holders = Array.from(
						{ length: PROVIDER_CONCURRENCY },
						() => with_provider_slot(family, undefined, () => gate),
					);
					const started: boolean[] = cancels.map(() => false);
					const settled: boolean[] = cancels.map(() => false);
					const controllers = cancels.map(
						() => new AbortController(),
					);
					const queued = cancels.map((_, index) =>
						with_provider_slot(
							family,
							controllers[index].signal,
							async () => {
								started[index] = true;
							},
						).then(
							() => {
								settled[index] = true;
								return 'done';
							},
							(error: Error) => {
								settled[index] = true;
								return error.name;
							},
						),
					);
					await tick();
					cancels.forEach((cancel, index) => {
						if (cancel) controllers[index].abort();
					});
					await tick();
					// A cancelled waiter is answered now, not when a slot frees.
					cancels.forEach((cancel, index) =>
						expect(settled[index]).toBe(cancel),
					);
					open();
					const results = await Promise.all(queued);
					await Promise.all(holders);
					results.forEach((result, index) => {
						expect(result).toBe(
							cancels[index] ? 'AbortError' : 'done',
						);
						expect(started[index]).toBe(!cancels[index]);
					});
					expect(idle()).toBe(true);
				},
			),
			{ numRuns: 40 },
		);
	});
});
