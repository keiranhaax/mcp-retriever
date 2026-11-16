import { describe, expect, it } from 'vitest';
import { fuse_results, RRF_K } from './rank_fusion.js';
import type { SearchResult } from './types.js';

const hit = (
	provider: string,
	url: string,
	extra: Partial<SearchResult> = {},
): SearchResult => ({
	title: `${provider} ${url}`,
	url,
	snippet: `${provider} snippet`,
	source_provider: provider,
	...extra,
});
const rrf = (...ranks: number[]) =>
	Number(
		ranks
			.reduce((sum, rank) => sum + 1 / (RRF_K + rank), 0)
			.toFixed(6),
	);

describe('reciprocal rank fusion', () => {
	it('sums 1/(k+rank) across providers after canonicalising URLs', () => {
		const fused = fuse_results(
			[
				{
					provider: 'a',
					results: [
						hit('a', 'https://x.test/one'),
						hit('a', 'https://x.test/two?utm_source=a'),
						hit('a', 'https://x.test/three'),
					],
				},
				{
					provider: 'b',
					results: [
						hit('b', 'https://X.test/two/#frag'),
						hit('b', 'https://x.test/four'),
						hit('b', 'https://x.test/one'),
					],
				},
			],
			{ limit: 10 },
		);
		expect(fused).toMatchObject({
			candidates: 4,
			duplicates_removed: 0,
			unaddressed: 0,
		});
		expect(
			fused.results.map(
				({ canonical_url, score, source_providers, ranks }) => ({
					canonical_url,
					score,
					source_providers,
					ranks,
				}),
			),
		).toEqual([
			{
				canonical_url: 'https://x.test/two',
				score: rrf(2, 1),
				source_providers: ['a', 'b'],
				ranks: { a: 2, b: 1 },
			},
			{
				canonical_url: 'https://x.test/one',
				score: rrf(1, 3),
				source_providers: ['a', 'b'],
				ranks: { a: 1, b: 3 },
			},
			{
				canonical_url: 'https://x.test/four',
				score: rrf(2),
				source_providers: ['b'],
				ranks: { b: 2 },
			},
			{
				canonical_url: 'https://x.test/three',
				score: rrf(3),
				source_providers: ['a'],
				ranks: { a: 3 },
			},
		]);
		// The first provider in caller order supplies the presentation.
		expect(fused.results[0]).toMatchObject({
			title: 'a https://x.test/two?utm_source=a',
			url: 'https://x.test/two?utm_source=a',
			snippet: 'a snippet',
			source_provider: 'a',
		});
		expect(fused.results[2].source_provider).toBe('b');
	});

	it('drops repeats within one provider, skips unaddressable results and applies the limit', () => {
		const fused = fuse_results(
			[
				{
					provider: 'a',
					results: [
						hit('a', 'https://x.test/one'),
						hit('a', 'https://x.test/one/'),
						hit('a', '', { title: 'Untitled', snippet: 'no url' }),
						hit('a', 'https://x.test/two'),
					],
				},
				{
					provider: 'b',
					results: [
						hit('b', 'not a url'),
						hit('b', 'https://x.test/three'),
					],
				},
			],
			{ limit: 2 },
		);
		expect(fused).toMatchObject({
			candidates: 3,
			duplicates_removed: 1,
			unaddressed: 2,
		});
		// `one` and `three` tie at rank 1; the first seen wins, and the
		// limit leaves `two` out.
		expect(fused.results.map((item) => item.canonical_url)).toEqual([
			'https://x.test/one',
			'https://x.test/three',
		]);
		// A skipped result does not consume a rank.
		expect(fused.results[1].ranks).toEqual({ b: 1 });
		expect(
			fuse_results(
				[
					{
						provider: 'a',
						results: [
							hit('a', ''),
							hit('a', 'https://x.test/one'),
							hit('a', 'https://x.test/two'),
						],
					},
				],
				{ limit: 10 },
			).results.map((item) => item.ranks),
		).toEqual([{ a: 1 }, { a: 2 }]);
	});

	it('breaks score ties by provider count, then best rank, then first seen', () => {
		const fused = fuse_results(
			[
				{
					provider: 'a',
					results: [
						hit('a', 'https://x.test/p'),
						hit('a', 'https://x.test/q'),
					],
				},
				{
					provider: 'b',
					results: [
						hit('b', 'https://x.test/r'),
						hit('b', 'https://x.test/s'),
					],
				},
			],
			{ limit: 10, k: 0 },
		);
		expect(fused.results.map((item) => item.canonical_url)).toEqual([
			'https://x.test/p',
			'https://x.test/r',
			'https://x.test/q',
			'https://x.test/s',
		]);
		expect(fused.results[0].score).toBe(1);
	});

	it('fills an empty title or snippet from a later provider and keeps the first metadata', () => {
		const fused = fuse_results(
			[
				{
					provider: 'a',
					results: [
						hit('a', 'https://x.test/one', {
							title: '',
							snippet: ' ',
							metadata: { from: 'a' },
						}),
					],
				},
				{
					provider: 'b',
					results: [
						hit('b', 'https://x.test/one', {
							metadata: { from: 'b' },
						}),
					],
				},
			],
			{ limit: 1 },
		);
		expect(fused.results[0]).toMatchObject({
			title: 'b https://x.test/one',
			snippet: 'b snippet',
			metadata: { from: 'a' },
			source_provider: 'a',
		});
	});

	it('merges spellings of one page and reports its canonical address', () => {
		const fused = fuse_results(
			[
				{
					provider: 'a',
					results: [
						hit('a', 'https://e.test/s?q=a%20b&utm_source=x'),
					],
				},
				{
					provider: 'b',
					results: [hit('b', 'http://www.e.test/s/?q=a%20b')],
				},
				{
					provider: 'c',
					results: [hit('c', 'https://E.test/s?q=a%20b#top')],
				},
			],
			{ limit: 5 },
		);
		expect(fused.candidates).toBe(1);
		expect(fused.results).toHaveLength(1);
		expect(fused.results[0]).toMatchObject({
			url: 'https://e.test/s?q=a%20b&utm_source=x',
			canonical_url: 'https://e.test/s?q=a%20b',
			source_providers: ['a', 'b', 'c'],
			ranks: { a: 1, b: 1, c: 1 },
			score: rrf(1, 1, 1),
		});
	});

	it('does not let a repeat inside one list advance that list', () => {
		const fused = fuse_results(
			[
				{
					provider: 'a',
					results: [
						hit('a', 'https://e.test/1'),
						hit('a', 'https://e.test/1#section'),
						hit('a', 'http://www.e.test/1/'),
						hit('a', 'https://e.test/2'),
					],
				},
			],
			{ limit: 10 },
		);
		expect(fused.duplicates_removed).toBe(2);
		expect(
			fused.results.map(({ url, ranks, score }) => ({
				url,
				ranks,
				score,
			})),
		).toEqual([
			{ url: 'https://e.test/1', ranks: { a: 1 }, score: rrf(1) },
			{ url: 'https://e.test/2', ranks: { a: 2 }, score: rrf(2) },
		]);
	});

	it('replaces placeholder titles and snippets with the first real text in provider order', () => {
		const url = 'https://e.test/a';
		const fused = fuse_results(
			[
				{
					provider: 'exa',
					results: [
						hit('exa', url, {
							title: 'Untitled result',
							snippet: 'No content available',
						}),
						hit('exa', 'https://e.test/b', {
							title: 'https://e.test/b',
							snippet: '',
						}),
						hit('exa', 'https://e.test/c', {
							title: 'Exa C',
							snippet: 'exa c text',
						}),
					],
				},
				{
					provider: 'context',
					results: [
						hit('context', 'https://e.test/b/', {
							title: 'http://www.e.test/b',
							snippet: 'No content available',
						}),
					],
				},
				{
					provider: 'brave',
					results: [
						hit('brave', `${url}?utm_source=br`, {
							title: 'Brave A',
							snippet: 'Brave A snippet',
						}),
						hit('brave', 'https://e.test/b', {
							title: 'Brave B',
							snippet: 'Brave B snippet',
						}),
						hit('brave', 'https://e.test/c', {
							title: 'Brave C',
							snippet: 'brave c text',
						}),
					],
				},
			],
			{ limit: 5 },
		);
		const by_url = Object.fromEntries(
			fused.results.map((item) => [item.canonical_url, item]),
		);
		expect(by_url[url]).toMatchObject({
			title: 'Brave A',
			snippet: 'Brave A snippet',
			url,
			source_provider: 'exa',
		});
		expect(by_url['https://e.test/b']).toMatchObject({
			title: 'Brave B',
			snippet: 'Brave B snippet',
		});
		// Real text from the first provider is kept.
		expect(by_url['https://e.test/c']).toMatchObject({
			title: 'Exa C',
			snippet: 'exa c text',
		});
	});

	it('keeps a placeholder only when no provider has real text', () => {
		const fused = fuse_results(
			[
				{
					provider: 'a',
					results: [
						hit('a', 'https://e.test/a', {
							title: 'https://e.test/a',
							snippet: '',
						}),
					],
				},
				{
					provider: 'b',
					results: [
						hit('b', 'https://e.test/a', {
							title: 'Untitled result',
							snippet: 'No content available',
						}),
					],
				},
			],
			{ limit: 1 },
		);
		expect(fused.results[0]).toMatchObject({
			title: 'https://e.test/a',
			snippet: '',
		});
	});

	it('scores equal rank sets identically so the tie-breakers decide', () => {
		const filler = (prefix: string, count: number) =>
			Array.from(
				{ length: count },
				(_, index) => `https://e.test/${prefix}${index}`,
			);
		const list = (provider: string, urls: string[]) => ({
			provider,
			results: urls.map((url) => hit(provider, url)),
		});
		const X = 'https://e.test/x';
		const Y = 'https://e.test/y';
		// X ranks (1, 7, 2) and Y (2, 1, 7): the same set, whose float
		// sums differ in the last bit when added in list order.
		const fused = fuse_results(
			[
				list('p1', [X, Y]),
				list('p2', [Y, ...filler('b', 5), X]),
				list('p3', [filler('c', 1)[0], X, ...filler('d', 4), Y]),
			],
			{ limit: 20 },
		);
		const x = fused.results.find((item) => item.url === X)!;
		const y = fused.results.find((item) => item.url === Y)!;
		expect(x.ranks).toEqual({ p1: 1, p2: 7, p3: 2 });
		expect(y.ranks).toEqual({ p1: 2, p2: 1, p3: 7 });
		expect(x.score).toBe(y.score);
		// Same providers and best rank, so the first seen comes first.
		expect(
			fused.results
				.map((item) => item.url)
				.filter((url) => url === X || url === Y),
		).toEqual([X, Y]);
	});
});
