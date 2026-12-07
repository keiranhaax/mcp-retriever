import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PublicErrorKind } from '../common/errors.js';
import {
	get_provider_metrics_snapshot,
	record_provider_outcome,
	reset_provider_metrics,
	type ProviderOutcome,
} from './provider_metrics.js';

// Property tests for the call counters behind the provider status
// resource (4eb4245, fa05cd4, 2684dc0): every call is counted once,
// refusals made before any request leave the latency figures alone,
// the mean is over the calls that were timed, a replay or a malformed
// figure adds no spend, and a job's running total is counted once.

beforeEach(() => reset_provider_metrics());
afterEach(() => reset_provider_metrics());

const LOCAL: PublicErrorKind[] = [
	'spend_cap',
	'provider_cooldown',
	'bad_input',
	'queue_full',
	'cancelled',
];
const REMOTE: PublicErrorKind[] = [
	'authentication',
	'entitlement',
	'rate_limit',
	'timeout',
	'endpoint_mismatch',
	'storage_failure',
	'request_budget',
	'no_content',
	'no_results',
	'upstream_failure',
];
const KINDS = [...LOCAL, ...REMOTE];

const elapsed = fc.oneof(
	{
		weight: 6,
		arbitrary: fc.double({ min: 0, max: 60_000, noNaN: true }),
	},
	{
		weight: 1,
		arbitrary: fc.constantFrom(
			undefined,
			-1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			0.4,
			0.5,
			1.5,
			2.5,
		),
	},
);
const outcome = fc.record(
	{
		category: fc.constantFrom(
			'search',
			'ai_response',
			'processing',
		) as fc.Arbitrary<ProviderOutcome['category']>,
		provider: fc.constantFrom('tavily', 'brave', 'exa'),
		tool: fc.constantFrom('web_search', 'ai_search', undefined),
		ok: fc.boolean(),
		elapsed_ms: elapsed,
		kind: fc.option(fc.constantFrom(...KINDS), { nil: undefined }),
		cached: fc.option(fc.boolean(), { nil: undefined }),
	},
	{ requiredKeys: ['category', 'provider', 'ok'] },
);

const timed = (item: ProviderOutcome) =>
	typeof item.elapsed_ms === 'number' &&
	Number.isFinite(item.elapsed_ms) &&
	item.elapsed_ms >= 0 &&
	(item.ok || !LOCAL.includes(item.kind ?? 'upstream_failure'));

const record_all = (items: ProviderOutcome[]) =>
	items.forEach((item) => record_provider_outcome(item));
const provider_snapshot = (item: ProviderOutcome) =>
	get_provider_metrics_snapshot().providers[
		item.category + ':' + item.provider
	];

describe('provider metrics', () => {
	it('counts every call once, split into ok and failed by kind, per provider and per tool', () => {
		fc.assert(
			fc.property(fc.array(outcome, { maxLength: 40 }), (items) => {
				reset_provider_metrics();
				record_all(items);
				const snapshot = get_provider_metrics_snapshot();
				for (const group of ['providers', 'tools'] as const) {
					const keys = new Set(
						items
							.map((item) =>
								group === 'providers'
									? item.category + ':' + item.provider
									: item.tool,
							)
							.filter((key) => key !== undefined),
					);
					expect(new Set(Object.keys(snapshot[group]))).toEqual(keys);
					for (const key of keys) {
						const mine = items.filter(
							(item) =>
								(group === 'providers'
									? item.category + ':' + item.provider
									: item.tool) === key,
						);
						const got = snapshot[group][key as string];
						expect(got.calls).toBe(mine.length);
						expect(got.ok).toBe(
							mine.filter((item) => item.ok).length,
						);
						expect(got.failed).toBe(
							mine.filter((item) => !item.ok).length,
						);
						expect(got.ok + got.failed).toBe(got.calls);
						expect(got.cache_hits).toBe(
							mine.filter((item) => item.cached).length,
						);
						const expected: Record<string, number> = {};
						for (const item of mine.filter((entry) => !entry.ok)) {
							const kind = item.kind ?? 'upstream_failure';
							expected[kind] = (expected[kind] ?? 0) + 1;
						}
						expect(got.errors_by_kind).toEqual(expected);
						expect(
							Object.values(got.errors_by_kind).reduce(
								(sum, count) => sum + (count ?? 0),
								0,
							),
						).toBe(got.failed);
					}
				}
			}),
			{ numRuns: 200 },
		);
	});

	it('times only calls that reached a provider, and the mean is over those', () => {
		fc.assert(
			fc.property(
				fc.array(outcome, { minLength: 1, maxLength: 40 }),
				(items) => {
					reset_provider_metrics();
					record_all(items);
					const key_of = (item: ProviderOutcome) =>
						item.category + ':' + item.provider;
					for (const key of new Set(items.map(key_of))) {
						const mine = items.filter((item) => key_of(item) === key);
						const times = mine
							.filter(timed)
							.map((item) => Math.round(item.elapsed_ms!));
						const { latency_ms: latency } =
							get_provider_metrics_snapshot().providers[key];
						expect(latency.samples).toBe(times.length);
						if (!times.length) {
							expect(latency).toEqual({
								samples: 0,
								mean: null,
								p50: null,
								p95: null,
								max: null,
							});
							continue;
						}
						const sorted = [...times].sort((a, b) => a - b);
						expect(latency.mean).toBe(
							Math.round(
								times.reduce((sum, value) => sum + value, 0) /
									times.length,
							),
						);
						expect(latency.max).toBe(sorted[sorted.length - 1]);
						expect(latency.p50).toBe(
							sorted[Math.max(0, Math.ceil(sorted.length * 0.5) - 1)],
						);
						expect(latency.p95).toBe(
							sorted[
								Math.max(0, Math.ceil(sorted.length * 0.95) - 1)
							],
						);
						expect(latency.p50!).toBeLessThanOrEqual(latency.p95!);
						expect(latency.p95!).toBeLessThanOrEqual(latency.max!);
						expect(latency.mean!).toBeLessThanOrEqual(latency.max!);
					}
				},
			),
			{ numRuns: 200 },
		);
	});

	it('does not let refusals made before any request pull the latency down', () => {
		fc.assert(
			fc.property(
				fc.array(fc.integer({ min: 100, max: 5000 }), {
					minLength: 1,
					maxLength: 10,
				}),
				fc.array(fc.constantFrom(...LOCAL), {
					minLength: 1,
					maxLength: 30,
				}),
				(real, refusals) => {
					reset_provider_metrics();
					for (const ms of real)
						record_provider_outcome({
							category: 'search',
							provider: 'tavily',
							ok: true,
							elapsed_ms: ms,
						});
					const before = provider_snapshot({
						category: 'search',
						provider: 'tavily',
					} as ProviderOutcome).latency_ms;
					for (const kind of refusals)
						record_provider_outcome({
							category: 'search',
							provider: 'tavily',
							ok: false,
							kind,
							elapsed_ms: 0,
						});
					const snapshot = provider_snapshot({
						category: 'search',
						provider: 'tavily',
					} as ProviderOutcome);
					expect(snapshot.latency_ms).toEqual(before);
					expect(snapshot.failed).toBe(refusals.length);
					expect(snapshot.calls).toBe(real.length + refusals.length);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('keeps a bounded reservoir without losing the mean or the maximum', () => {
		fc.assert(
			fc.property(
				fc.array(fc.integer({ min: 0, max: 100_000 }), {
					minLength: 257,
					maxLength: 700,
				}),
				(times) => {
					reset_provider_metrics();
					for (const ms of times)
						record_provider_outcome({
							category: 'search',
							provider: 'brave',
							ok: true,
							elapsed_ms: ms,
						});
					const { latency_ms: latency, calls } = provider_snapshot({
						category: 'search',
						provider: 'brave',
					} as ProviderOutcome);
					expect(calls).toBe(times.length);
					expect(latency.samples).toBe(256);
					// The mean covers every timed call, not only the 256 kept.
					expect(latency.mean).toBe(
						Math.round(
							times.reduce((sum, value) => sum + value, 0) /
								times.length,
						),
					);
					expect(latency.max).toBe(Math.max(...times));
					const recent = times.slice(-256).sort((a, b) => a - b);
					expect(latency.p50).toBe(recent[Math.ceil(256 * 0.5) - 1]);
				},
			),
			{ numRuns: 40 },
		);
	});

	describe('usage', () => {
		const amount = fc.oneof(
			fc.integer({ min: 0, max: 50 }),
			fc.constantFrom(
				-1,
				Number.NaN,
				Number.POSITIVE_INFINITY,
				'x' as unknown as number,
				undefined,
			),
		);
		const usage = fc.option(
			fc.record(
				{ credits: amount, usd: amount },
				{ requiredKeys: [] },
			),
			{ nil: undefined },
		);
		const valid = (value: unknown): value is number =>
			typeof value === 'number' &&
			Number.isFinite(value) &&
			value >= 0;

		it('adds only well-formed, fresh figures, and never a replay', () => {
			fc.assert(
				fc.property(
					fc.array(
						fc.record({
							usage,
							cached: fc.boolean(),
							ok: fc.boolean(),
						}),
						{ maxLength: 30 },
					),
					(calls) => {
						reset_provider_metrics();
						let credits = 0;
						let usd = 0;
						let reported = 0;
						for (const call of calls) {
							record_provider_outcome({
								category: 'search',
								provider: 'tavily',
								tool: 'web_search',
								ok: call.ok,
								usage: call.usage,
							});
							if (call.cached)
								record_provider_outcome({
									category: 'search',
									provider: 'tavily',
									tool: 'web_search',
									ok: call.ok,
									usage: call.usage,
									cached: true,
								});
							const u = call.usage;
							if (u && (valid(u.credits) || valid(u.usd))) {
								credits += valid(u.credits) ? u.credits : 0;
								usd += valid(u.usd) ? u.usd : 0;
								reported++;
							}
						}
						const snapshot = get_provider_metrics_snapshot();
						for (const got of [
							snapshot.providers['search:tavily'],
							snapshot.tools.web_search,
						]) {
							if (!got) {
								expect(calls).toHaveLength(0);
								continue;
							}
							expect(got.usage).toEqual({
								credits,
								usd,
								reported_calls: reported,
							});
						}
					},
				),
				{ numRuns: 150 },
			);
		});

		it('counts a job whose running total repeats once, up to the highest total it reached', () => {
			fc.assert(
				fc.property(
					fc.array(
						fc.record({
							job: fc.constantFrom('a', 'b', 'c'),
							credits: fc.integer({ min: 0, max: 100 }),
						}),
						{ minLength: 1, maxLength: 30 },
					),
					(reads) => {
						reset_provider_metrics();
						for (const read of reads)
							record_provider_outcome({
								category: 'processing',
								provider: 'firecrawl_agent',
								tool: 'firecrawl_agent',
								ok: true,
								usage: { credits: read.credits },
								job_id: read.job,
							});
						const high = new Map<string, number>();
						for (const read of reads)
							high.set(
								read.job,
								Math.max(high.get(read.job) ?? 0, read.credits),
							);
						const total = [...high.values()].reduce(
							(sum, value) => sum + value,
							0,
						);
						const snapshot = get_provider_metrics_snapshot();
						expect(
							snapshot.providers['processing:firecrawl_agent'].usage
								.credits,
						).toBe(total);
						expect(snapshot.tools.firecrawl_agent.usage.credits).toBe(
							total,
						);
					},
				),
				{ numRuns: 150 },
			);
		});

		it('gives the provider and the tool the same increment', () => {
			fc.assert(
				fc.property(
					fc.array(
						fc.record({
							job: fc.option(fc.constantFrom('a', 'b'), {
								nil: undefined,
							}),
							credits: fc.integer({ min: 0, max: 20 }),
							cached: fc.boolean(),
						}),
						{ maxLength: 30 },
					),
					(reads) => {
						reset_provider_metrics();
						for (const read of reads)
							record_provider_outcome({
								category: 'processing',
								provider: 'firecrawl_scrape',
								tool: 'firecrawl_scrape',
								ok: true,
								usage: { credits: read.credits },
								job_id: read.job,
								cached: read.cached,
							});
						const snapshot = get_provider_metrics_snapshot();
						if (!reads.length) return;
						// The two counters stamp their own clock reading, which can
						// differ by a millisecond.
						const { last_call_at: _tool_time, ...by_tool } =
							snapshot.tools.firecrawl_scrape;
						const { last_call_at: _provider_time, ...by_provider } =
							snapshot.providers['processing:firecrawl_scrape'];
						expect(by_tool).toEqual(by_provider);
					},
				),
				{ numRuns: 100 },
			);
		});
	});

	it('resets everything', () => {
		fc.assert(
			fc.property(
				fc.array(outcome, { minLength: 1, maxLength: 10 }),
				(items) => {
					record_all(items);
					reset_provider_metrics();
					expect(get_provider_metrics_snapshot()).toEqual({
						providers: {},
						tools: {},
					});
				},
			),
			{ numRuns: 20 },
		);
	});
});
