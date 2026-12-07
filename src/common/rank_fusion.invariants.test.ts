import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonical_key } from './canonical_url.js';
import {
	fuse_results,
	RRF_K,
	type RankedList,
} from './rank_fusion.js';
import type { SearchResult } from './types.js';

// Invariants of reciprocal rank fusion. Each property runs a fixed
// number of cases from a fixed seed; set INVARIANT_SEED and
// INVARIANT_SCALE to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);
const config = { numRuns: 500 * scale, seed };

// Eight pages, each spelled several ways that must collapse, plus
// entries that carry no usable address at all.
const pages = [0, 1, 2, 3, 4, 5, 6, 7];
const spellings = (page: number) => [
	`https://site${page}.test/a`,
	`http://www.site${page}.test/a/`,
	`https://SITE${page}.test/a?utm_source=x`,
	`https://site${page}.test:443/a#frag`,
];
const unaddressed = [
	'',
	'not a url',
	'ftp://files.test/a',
	'javascript:alert(1)',
];
const url = fc.oneof(
	{
		weight: 6,
		arbitrary: fc
			.constantFrom(...pages)
			.chain((page) => fc.constantFrom(...spellings(page))),
	},
	{ weight: 1, arbitrary: fc.constantFrom(...unaddressed) },
);
const placeholders = [
	'',
	'  ',
	'No content available',
	'no description available.',
	'Untitled',
	'Untitled Result',
];
// A title that is only the page's own address is a placeholder too.
const text = fc.oneof(
	fc.constantFrom(...placeholders),
	fc.constantFrom(...pages.flatMap(spellings)),
	fc.stringMatching(/^[a-z]{1,8}$/),
);
const result = (provider: string): fc.Arbitrary<SearchResult> =>
	fc.record(
		{
			title: text,
			url,
			snippet: text,
			source_provider: fc.constant(provider),
			metadata: fc.record({ n: fc.nat() }),
		},
		{ requiredKeys: ['title', 'url', 'snippet', 'source_provider'] },
	);
const names = ['a', 'b', 'c'];
// 1 to 3 distinct providers in a random caller order, each with a list.
const lists: fc.Arbitrary<RankedList[]> = fc
	.shuffledSubarray(names, { minLength: 1, maxLength: 3 })
	.chain((order) =>
		fc.tuple(
			...order.map((provider) =>
				fc
					.array(result(provider), { maxLength: 14 })
					.map((results) => ({ provider, results })),
			),
		),
	);
const everything = { limit: Number.MAX_SAFE_INTEGER };
const key_of = (item: { url: string }) => canonical_key(item.url)!;
const round6 = (value: number) => Number(value.toFixed(6));
const placeholder_texts = new Set(
	placeholders.map((value) => value.trim().toLowerCase()),
);
const is_placeholder = (value: string, key: string) =>
	placeholder_texts.has(value.trim().toLowerCase()) ||
	canonical_key(value) === key;

describe('fuse_results invariants', () => {
	// TESTED: every input result is accounted for exactly once.
	it('conserves results: unaddressed + duplicates + memberships = input', () => {
		fc.assert(
			fc.property(lists, (input) => {
				const out = fuse_results(input, everything);
				const total = input.reduce(
					(n, list) => n + list.results.length,
					0,
				);
				const memberships = out.results.reduce(
					(n, entry) => n + entry.source_providers.length,
					0,
				);
				expect(
					out.unaddressed + out.duplicates_removed + memberships,
				).toBe(total);
				expect(out.results).toHaveLength(out.candidates);
				expect(new Set(out.results.map(key_of)).size).toBe(
					out.candidates,
				);
			}),
			config,
		);
	});

	// TESTED: a provider's ranks are exactly 1..m, whatever repeats and
	// unaddressable entries its list holds.
	it('gives each provider dense 1-based ranks over its distinct addressable URLs', () => {
		fc.assert(
			fc.property(lists, (input) => {
				const out = fuse_results(input, everything);
				for (const { provider, results } of input) {
					const distinct = new Set(
						results
							.map((item) => canonical_key(item.url))
							.filter(Boolean),
					);
					const ranks = out.results
						.filter((entry) => provider in entry.ranks)
						.map((entry) => entry.ranks[provider])
						.sort((x, y) => x - y);
					expect(ranks).toEqual(
						Array.from({ length: distinct.size }, (_, i) => i + 1),
					);
				}
			}),
			config,
		);
	});

	// TESTED: rank follows list position among the addressable first
	// occurrences, so a better position never gets a worse rank.
	it('ranks follow first-occurrence order within a list', () => {
		fc.assert(
			fc.property(lists, (input) => {
				const out = fuse_results(input, everything);
				const by_key = new Map(
					out.results.map((e) => [key_of(e), e]),
				);
				for (const { provider, results } of input) {
					const seen: string[] = [];
					for (const item of results) {
						const key = canonical_key(item.url);
						if (key && !seen.includes(key)) seen.push(key);
					}
					seen.forEach((key, index) =>
						expect(by_key.get(key)!.ranks[provider]).toBe(index + 1),
					);
				}
			}),
			config,
		);
	});

	// TESTED: the score is the rounded sum of 1/(k+rank) over the ranks.
	it('scores each result as the rounded sum of 1/(k + rank)', () => {
		fc.assert(
			fc.property(lists, (input) => {
				const out = fuse_results(input, everything);
				for (const entry of out.results) {
					const ranks = Object.values(entry.ranks).sort(
						(x, y) => x - y,
					);
					const expected = round6(
						ranks.reduce((sum, rank) => sum + 1 / (RRF_K + rank), 0),
					);
					expect(entry.score).toBe(expected);
					expect(entry.score).toBeGreaterThan(0);
				}
			}),
			config,
		);
	});

	// TESTED: the documented tie-break chain gives a total order.
	it('orders by score, then provider count, then best rank, then first appearance', () => {
		fc.assert(
			fc.property(lists, (input) => {
				const out = fuse_results(input, everything).results;
				// First appearance: the order keys are first met when the
				// lists are read in the caller's order.
				const appearance: string[] = [];
				for (const { results } of input)
					for (const item of results) {
						const key = canonical_key(item.url);
						if (key && !appearance.includes(key))
							appearance.push(key);
					}
				for (let i = 1; i < out.length; i++) {
					const before = out[i - 1];
					const after = out[i];
					// Rounding can only merge scores, never reorder them.
					expect(before.score).toBeGreaterThanOrEqual(after.score);
					if (before.score !== after.score) continue;
					if (
						before.source_providers.length !==
						after.source_providers.length
					) {
						expect(before.source_providers.length).toBeGreaterThan(
							after.source_providers.length,
						);
						continue;
					}
					const best = (e: typeof before) =>
						Math.min(...Object.values(e.ranks));
					if (best(before) !== best(after)) {
						expect(best(before)).toBeLessThan(best(after));
						continue;
					}
					expect(appearance.indexOf(key_of(before))).toBeLessThan(
						appearance.indexOf(key_of(after)),
					);
				}
			}),
			config,
		);
	});

	// TESTED: the limit only cuts the tail of the same ordering.
	it('applies the limit as a prefix of the unlimited ordering', () => {
		fc.assert(
			fc.property(
				lists,
				fc.integer({ min: 0, max: 20 }),
				(input, limit) => {
					const all = fuse_results(input, everything);
					const cut = fuse_results(input, { limit });
					expect(cut.results).toEqual(all.results.slice(0, limit));
					expect(cut.results.length).toBeLessThanOrEqual(limit);
					expect(cut.candidates).toBe(all.candidates);
					expect(cut.duplicates_removed).toBe(all.duplicates_removed);
					expect(cut.unaddressed).toBe(all.unaddressed);
				},
			),
			config,
		);
	});

	// TESTED: provider order decides ownership of the merged result,
	// and nothing else about its score or membership.
	it('lets the first provider own the URL, and is stable under provider reordering', () => {
		fc.assert(
			fc.property(lists, fc.nat(), (input, shift) => {
				const out = fuse_results(input, everything).results;
				const order = input.map((list) => list.provider);
				for (const entry of out) {
					expect(entry.source_provider).toBe(
						entry.source_providers[0],
					);
					const positions = entry.source_providers.map((p) =>
						order.indexOf(p),
					);
					expect([...positions].sort((x, y) => x - y)).toEqual(
						positions,
					);
					// The URL and metadata come from that provider's first hit.
					const owner = input.find(
						(l) => l.provider === entry.source_provider,
					)!;
					const first = owner.results.find(
						(r) => canonical_key(r.url) === key_of(entry),
					)!;
					expect(entry.url).toBe(first.url);
					expect(entry.metadata).toEqual(first.metadata);
				}
				const k = shift % input.length;
				const rotated = [...input.slice(k), ...input.slice(0, k)];
				const again = fuse_results(rotated, everything).results;
				const view = (list: typeof out) =>
					new Map(
						list.map((e) => [
							key_of(e),
							{
								score: e.score,
								providers: [...e.source_providers].sort(),
								ranks: e.ranks,
							},
						]),
					);
				expect(view(again)).toEqual(view(out));
			}),
			config,
		);
	});

	// TESTED: a real title or snippet from any provider beats a
	// placeholder, and among real ones the first provider wins.
	it('prefers the first real title and snippet over placeholders', () => {
		fc.assert(
			fc.property(lists, (input) => {
				const out = fuse_results(input, everything).results;
				for (const entry of out) {
					const key = key_of(entry);
					for (const field of ['title', 'snippet'] as const) {
						const firsts = entry.source_providers.map(
							(p) =>
								input
									.find((l) => l.provider === p)!
									.results.find((r) => canonical_key(r.url) === key)![
									field
								],
						);
						const real = firsts.find(
							(value) => !is_placeholder(value, key),
						);
						expect(entry[field]).toBe(real ?? firsts[0]);
					}
				}
			}),
			config,
		);
	});

	// TESTED: with one list the fused order is the list's own order of
	// first occurrences, since 1/(k+rank) is strictly decreasing.
	it('keeps a lone list in its own order', () => {
		fc.assert(
			fc.property(
				fc.array(result('a'), { maxLength: 20 }),
				(results) => {
					const out = fuse_results(
						[{ provider: 'a', results }],
						everything,
					);
					const expected: string[] = [];
					for (const item of results) {
						const key = canonical_key(item.url);
						if (key && !expected.includes(key)) expected.push(key);
					}
					expect(out.results.map(key_of)).toEqual(expected);
				},
			),
			config,
		);
	});
});
