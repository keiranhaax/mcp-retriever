import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import type { PublicErrorKind } from '../common/errors.js';
import {
	get_provider_metrics_snapshot,
	record_provider_outcome,
	reset_provider_metrics,
	type ProviderOutcome,
} from './provider_metrics.js';

beforeEach(() => {
	vi.stubEnv('RETRIEVER_CALL_LOG', '');
	reset_provider_metrics();
});

afterEach(() => {
	reset_provider_metrics();
	vi.unstubAllEnvs();
});

const KINDS: PublicErrorKind[] = [
	'authentication',
	'entitlement',
	'rate_limit',
	'timeout',
	'cancelled',
	'endpoint_mismatch',
	'bad_input',
	'storage_failure',
	'request_budget',
	'queue_full',
	'spend_cap',
	'provider_cooldown',
	'no_content',
	'no_results',
	'upstream_failure',
];
// Refused before any provider request: their timings are not latency.
const LOCAL_REFUSALS = new Set<PublicErrorKind | undefined>([
	'spend_cap',
	'provider_cooldown',
	'bad_input',
	'queue_full',
	'cancelled',
]);

const measurement = (value: unknown): value is number =>
	typeof value === 'number' && Number.isFinite(value) && value >= 0;

const figure = fc.oneof(
	fc.integer({ min: 0, max: 50 }),
	fc.constantFrom(Number.NaN, -1, Number.POSITIVE_INFINITY),
	fc.constant(undefined),
);
const outcome = fc.record({
	category: fc.constantFrom('search', 'processing'),
	provider: fc.constantFrom('tavily', 'firecrawl'),
	tool: fc.constantFrom(undefined, 'tool_a', 'tool_b'),
	ok: fc.boolean(),
	elapsed_ms: fc.oneof(
		fc.double({ min: 0, max: 5000, noNaN: true }),
		fc.constantFrom(undefined, -1, Number.NaN),
	),
	kind: fc.option(fc.constantFrom(...KINDS), { nil: undefined }),
	usage: fc.option(fc.record({ credits: figure, usd: figure }), {
		nil: undefined,
	}),
	cached: fc.boolean(),
	job_id: fc.constantFrom(undefined, 'job_1', 'job_2', 'job_3'),
}) as fc.Arbitrary<ProviderOutcome>;

describe('provider metrics counters', () => {
	// TESTED over random sequences of up to 400 outcomes (more than
	// the 256-sample reservoir), 2 categories x 2 providers x 2 tools,
	// malformed timings and usage, and at most 3 job ids. Invariants
	// that hold whatever was recorded:
	//  1. calls = ok + failed, and the failures add up by kind;
	//  2. cache hits and reported calls never exceed calls;
	//  3. the latency reservoir holds at most 256 samples and
	//     p50 <= p95 <= max, mean <= max;
	//  4. usage only ever grows, and never by a negative or non-finite
	//     amount;
	//  5. every call lands in exactly one provider counter and, when it
	//     named a tool, exactly one tool counter.
	it('keeps its counters consistent whatever is recorded', () => {
		fc.assert(
			fc.property(
				fc.array(outcome, { maxLength: 400 }),
				(outcomes) => {
					reset_provider_metrics();
					let previous = { credits: 0, usd: 0 };
					for (const entry of outcomes) {
						record_provider_outcome(entry);
						const total = Object.values(
							get_provider_metrics_snapshot().providers,
						).reduce(
							(sum, item) => ({
								credits: sum.credits + item.usage.credits,
								usd: sum.usd + item.usage.usd,
							}),
							{ credits: 0, usd: 0 },
						);
						expect(total.credits).toBeGreaterThanOrEqual(
							previous.credits,
						);
						expect(total.usd).toBeGreaterThanOrEqual(previous.usd);
						expect(Number.isFinite(total.credits)).toBe(true);
						expect(Number.isFinite(total.usd)).toBe(true);
						previous = total;
					}
					const snapshot = get_provider_metrics_snapshot();
					const check = (
						counter: (typeof snapshot.providers)[string],
					) => {
						expect(counter.calls).toBe(counter.ok + counter.failed);
						expect(
							Object.values(counter.errors_by_kind).reduce(
								(sum, count) => sum + (count ?? 0),
								0,
							),
						).toBe(counter.failed);
						expect(counter.cache_hits).toBeLessThanOrEqual(
							counter.calls,
						);
						expect(counter.usage.reported_calls).toBeLessThanOrEqual(
							counter.calls,
						);
						const { samples, mean, p50, p95, max } =
							counter.latency_ms;
						expect(samples).toBeLessThanOrEqual(256);
						if (samples === 0) {
							expect([mean, p50, p95, max]).toEqual([
								null,
								null,
								null,
								null,
							]);
						} else {
							expect(p50!).toBeLessThanOrEqual(p95!);
							expect(p95!).toBeLessThanOrEqual(max!);
							expect(mean!).toBeLessThanOrEqual(max!);
						}
					};
					for (const counter of Object.values(snapshot.providers))
						check(counter);
					for (const counter of Object.values(snapshot.tools))
						check(counter);
					const sum = (
						counters: (typeof snapshot.providers)[string][],
					) =>
						counters.reduce((total, item) => total + item.calls, 0);
					expect(sum(Object.values(snapshot.providers))).toBe(
						outcomes.length,
					);
					expect(sum(Object.values(snapshot.tools))).toBe(
						outcomes.filter((entry) => entry.tool).length,
					);
				},
			),
			{ numRuns: 60 },
		);
	});

	// TESTED against the documented rules, for the first provider
	// counter: a cached replay and malformed figures add nothing; a
	// job's cumulative figures add only the increment above the highest
	// seen for that job; latency counts only timed calls that reached
	// the provider; the mean covers every timed call while the
	// percentiles cover the last 256.
	it('adds usage once per job increment and times only real calls', () => {
		fc.assert(
			fc.property(
				fc.array(outcome, { maxLength: 300 }),
				(outcomes) => {
					reset_provider_metrics();
					const entries = outcomes.map((entry) => ({
						...entry,
						category: 'search' as const,
						provider: 'tavily',
					}));
					for (const entry of entries) record_provider_outcome(entry);
					const counter =
						get_provider_metrics_snapshot().providers[
							'search:tavily'
						];
					let credits = 0;
					let usd = 0;
					let reported = 0;
					const marks = new Map<
						string,
						{ credits: number; usd: number }
					>();
					for (const entry of entries) {
						if (!entry.usage || entry.cached) continue;
						const c = measurement(entry.usage.credits)
							? entry.usage.credits
							: undefined;
						const u = measurement(entry.usage.usd)
							? entry.usage.usd
							: undefined;
						if (c === undefined && u === undefined) continue;
						if (!entry.job_id) {
							credits += c ?? 0;
							usd += u ?? 0;
							reported++;
							continue;
						}
						const mark = marks.get(entry.job_id);
						const added_c = Math.max(
							0,
							(c ?? 0) - (mark?.credits ?? 0),
						);
						const added_u = Math.max(0, (u ?? 0) - (mark?.usd ?? 0));
						credits += added_c;
						usd += added_u;
						if (!mark || added_c > 0 || added_u > 0) reported++;
						marks.set(entry.job_id, {
							credits: Math.max(mark?.credits ?? 0, c ?? 0),
							usd: Math.max(mark?.usd ?? 0, u ?? 0),
						});
					}
					expect(
						counter?.usage ?? {
							credits: 0,
							usd: 0,
							reported_calls: 0,
						},
					).toEqual({
						credits,
						usd,
						reported_calls: reported,
					});
					const timed = entries
						.filter(
							(entry) =>
								measurement(entry.elapsed_ms) &&
								(entry.ok || !LOCAL_REFUSALS.has(entry.kind)),
						)
						.map((entry) => Math.round(entry.elapsed_ms!));
					const latency = counter?.latency_ms;
					const window = timed.slice(-256).sort((a, b) => a - b);
					expect(latency?.samples ?? 0).toBe(window.length);
					if (timed.length > 0) {
						expect(latency!.mean).toBe(
							Math.round(
								timed.reduce((sum, value) => sum + value, 0) /
									timed.length,
							),
						);
						expect(latency!.max).toBe(Math.max(...timed));
						const rank = (fraction: number) =>
							window[
								Math.min(
									window.length - 1,
									Math.max(
										0,
										Math.ceil(window.length * fraction) - 1,
									),
								)
							];
						expect(latency!.p50).toBe(rank(0.5));
						expect(latency!.p95).toBe(rank(0.95));
					}
				},
			),
			{ numRuns: 60 },
		);
	});
});

describe('memory bounds', () => {
	const outcome = (
		overrides: Partial<ProviderOutcome>,
	): ProviderOutcome => ({
		category: 'processing',
		provider: 'bounds',
		tool: 'fixture',
		ok: true,
		...overrides,
	});
	const snapshot = () =>
		get_provider_metrics_snapshot().providers['processing:bounds'];

	// TESTED at the edge by enumeration of the counts 1, 255, 256, 257
	// and 300: the latency window holds the latest 256 timings, so it
	// grows to exactly 256 and stays there, while the call count and the
	// worst latency still cover every call.
	it('keeps the latest 256 latency timings', () => {
		let calls = 0;
		for (const target of [1, 255, 256, 257, 300]) {
			while (calls < target)
				record_provider_outcome(outcome({ elapsed_ms: ++calls }));
			expect(snapshot().latency_ms.samples, String(target)).toBe(
				Math.min(target, 256),
			);
			expect(snapshot().calls).toBe(target);
			expect(snapshot().latency_ms.max).toBe(target);
		}
	});

	// TESTED at the edge: a job's highest reported usage is remembered
	// for the latest 256 jobs, so a job seen again within that window
	// adds only its increase (nothing, for the same figure), and one
	// pushed out of it is counted afresh. With 256 jobs the first is
	// still remembered; with 257 it is not.
	it('remembers the last 256 jobs and counts a forgotten one again', () => {
		const credits = () => snapshot().usage.credits;
		for (let index = 0; index < 256; index++)
			record_provider_outcome(
				outcome({ job_id: 'job-' + index, usage: { credits: 1 } }),
			);
		expect(credits()).toBe(256);
		record_provider_outcome(
			outcome({ job_id: 'job-0', usage: { credits: 1 } }),
		);
		expect(credits()).toBe(256);
		reset_provider_metrics();
		for (let index = 0; index < 257; index++)
			record_provider_outcome(
				outcome({ job_id: 'job-' + index, usage: { credits: 1 } }),
			);
		expect(credits()).toBe(257);
		record_provider_outcome(
			outcome({ job_id: 'job-0', usage: { credits: 1 } }),
		);
		expect(credits()).toBe(258);
	});
});
