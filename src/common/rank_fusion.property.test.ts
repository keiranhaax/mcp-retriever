import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fuse_results, type RankedList } from './rank_fusion.js';
import type { SearchResult } from './types.js';

// Property tests for the rank-fusion bugs fixed by 2684dc0: a repeat
// inside one list took a rank, placeholders beat later real text, and
// float summation depended on provider order.

const provider_names = ['a', 'b', 'c', 'd'];
// A small pool, so repeats within and across lists are common.
const label = fc.constantFrom('aa', 'bb', 'cc', 'dd', 'ee');
const url = fc
	.tuple(
		fc.constantFrom('http', 'https'),
		fc.constantFrom('', 'www.'),
		label,
		fc.constantFrom('/', '/x', '/y/z', '/p?q=1'),
	)
	.map(
		([scheme, www, name, tail]) =>
			`${scheme}://${www}${name}.test${tail}`,
	);
const hit = (
	provider: string,
	link: string,
	text = 'real',
): SearchResult => ({
	title: `${provider} title ${text}`,
	url: link,
	snippet: `${provider} snippet ${text}`,
	source_provider: provider,
});
const lists = fc.array(
	fc.tuple(
		fc.constantFrom(...provider_names),
		fc.array(
			fc.oneof(
				url,
				fc.constantFrom('', 'not a url', 'ftp://x.test/'),
			),
			{ maxLength: 12 },
		),
	),
	{ maxLength: 4 },
);
const as_ranked = (
	entries: Array<[string, string[]]>,
): RankedList[] => {
	const seen = new Set<string>();
	return entries
		.filter(([provider]) => !seen.has(provider) && seen.add(provider))
		.map(([provider, urls]) => ({
			provider,
			results: urls.map((link) => hit(provider, link)),
		}));
};

describe('fuse_results (2684dc0)', () => {
	it('a repeat inside one list takes no rank: each provider ranks its distinct URLs 1..n with no gaps', () => {
		fc.assert(
			fc.property(lists, (entries) => {
				const input = as_ranked(entries);
				const outcome = fuse_results(input, { limit: 1000 });
				for (const { provider, results } of input) {
					const ranks = outcome.results
						.map((result) => result.ranks[provider])
						.filter((rank): rank is number => rank !== undefined)
						.sort((a, b) => a - b);
					expect(ranks).toEqual(ranks.map((_, index) => index + 1));
					// Distinct addressable results in this list.
					const solo = fuse_results([{ provider, results }], {
						limit: 1000,
					});
					expect(ranks.length).toBe(solo.results.length);
				}
			}),
		);
	});

	it('accounts for every input result exactly once', () => {
		fc.assert(
			fc.property(lists, (entries) => {
				const input = as_ranked(entries);
				const outcome = fuse_results(input, { limit: 1000 });
				const total = input.reduce(
					(sum, { results }) => sum + results.length,
					0,
				);
				const placed = outcome.results.reduce(
					(sum, result) => sum + result.source_providers.length,
					0,
				);
				expect(
					placed + outcome.duplicates_removed + outcome.unaddressed,
				).toBe(total);
				expect(outcome.candidates).toBe(outcome.results.length);
			}),
		);
	});

	it('a real title and snippet beat a placeholder from an earlier provider, and never lose to one', () => {
		const placeholder = fc
			.tuple(
				fc.constantFrom(
					'No content available',
					'no description available',
					'No description available.',
					'Untitled',
					'untitled result',
					'',
					'   ',
				),
				fc.constantFrom('', ' ', '\t'),
			)
			.map(([text, pad]) => `${pad}${text}${pad}`);
		const real = fc
			.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{2,20}$/)
			.filter(
				(text) =>
					text.trim().length > 2 && !/^untitled/i.test(text.trim()),
			);
		fc.assert(
			fc.property(
				url,
				placeholder,
				placeholder,
				real,
				real,
				fc.boolean(),
				(
					link,
					empty_title,
					empty_snippet,
					title,
					snippet,
					url_as_text,
				) => {
					const bare: SearchResult = {
						title: url_as_text ? link : empty_title,
						url: link,
						snippet: empty_snippet,
						source_provider: 'a',
					};
					const full: SearchResult = {
						title,
						url: link,
						snippet,
						source_provider: 'b',
					};
					for (const [first, second] of [
						[bare, full],
						[full, bare],
					]) {
						const outcome = fuse_results(
							[
								{ provider: first.source_provider, results: [first] },
								{
									provider: second.source_provider,
									results: [second],
								},
							],
							{ limit: 5 },
						);
						expect(outcome.results).toHaveLength(1);
						expect(outcome.results[0].title).toBe(title);
						expect(outcome.results[0].snippet).toBe(snippet);
					}
				},
			),
		);
	});

	it('scores depend only on the set of ranks, not on the order providers are listed', () => {
		fc.assert(
			fc.property(
				lists,
				fc.array(fc.nat(), { maxLength: 6 }),
				(entries, shuffle) => {
					const input = as_ranked(entries);
					const rotated = input
						.map((list, index) => ({
							list,
							key: shuffle[index] ?? index,
						}))
						.sort((x, y) => x.key - y.key)
						.map(({ list }) => list);
					const score_of = (ordered: RankedList[]) =>
						new Map(
							fuse_results(ordered, { limit: 1000 }).results.map(
								(result) => [
									result.canonical_url.replace(
										/^https?:\/\/(www\.)?/,
										'',
									),
									result.score,
								],
							),
						);
					const left = score_of(input);
					const right = score_of(rotated);
					expect([...right.keys()].sort()).toEqual(
						[...left.keys()].sort(),
					);
					for (const [key, score] of left)
						expect(right.get(key)).toBe(score);
				},
			),
		);
	});

	it('results with the same rank multiset tie exactly, so order falls to first appearance rather than float noise', () => {
		// Three providers; URL one and URL two hold the same three ranks in
		// a different arrangement. Summing in provider order can leave
		// them one ulp apart; summing in rank order cannot.
		const rank_sets = fc.uniqueArray(
			fc.integer({ min: 1, max: 40 }),
			{
				minLength: 3,
				maxLength: 3,
			},
		);
		// Derangements only: no provider ranks both URLs the same.
		const shifts = [
			[1, 2, 0],
			[2, 0, 1],
		];
		const one = 'https://one.test/';
		const two = 'https://two.test/';
		fc.assert(
			fc.property(rank_sets, fc.constantFrom(0, 1), (ranks, turn) => {
				const other = shifts[turn];
				const input: RankedList[] = ['a', 'b', 'c'].map(
					(provider, position) => {
						const slots = new Map<number, string>([
							[ranks[position], one],
							[ranks[other[position]], two],
						]);
						const results: SearchResult[] = [];
						for (
							let index = 1;
							index <= Math.max(...slots.keys());
							index++
						)
							results.push(
								hit(
									provider,
									slots.get(index) ??
										`https://filler-${provider}-${index}.test/`,
								),
							);
						return { provider, results };
					},
				);
				const outcome = fuse_results(input, { limit: 1000 });
				const found = outcome.results.filter(
					(result) => result.url === one || result.url === two,
				);
				expect(found).toHaveLength(2);
				expect(found[0].score).toBe(found[1].score);
				// Same provider count and best rank, so the URL met first in
				// the first list leads.
				const leader =
					input[0].results.findIndex((result) => result.url === one) <
					input[0].results.findIndex((result) => result.url === two)
						? one
						: two;
				expect(found[0].url).toBe(leader);
			}),
		);
	});
});
