import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../../../config/env.js';
import { BraveSearchProvider } from './index.js';

const fetch_mock = vi.fn();
const previous_api_key = config.search.brave.api_key;

const json_response = (body: unknown) =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: { 'Content-Type': 'application/json' },
	});

describe('BraveSearchProvider', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.search.brave.api_key = 'brave-test-key';
	});

	afterEach(() => {
		config.search.brave.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it.each([
		['omits the web block', { type: 'search' }],
		['has a null web block', { type: 'search', web: null }],
	])(
		'returns no results when a valid response %s',
		async (_, body) => {
			fetch_mock.mockResolvedValue(json_response(body));

			await expect(
				new BraveSearchProvider().search({ query: 'no results' }),
			).resolves.toEqual([]);
		},
	);

	it('skips non-result rows and tolerates an omitted description', async () => {
		fetch_mock.mockResolvedValue(
			json_response({
				web: {
					results: [
						{
							title: 'Complete result',
							url: 'https://example.com/complete',
							description: 'Complete snippet',
						},
						{ type: 'search', subtype: 'infobox' },
						{
							title: 'No description',
							url: 'https://example.com/no-description',
						},
						{
							url: 'https://example.com/no-title',
							description: 'Untitled snippet',
						},
					],
				},
			}),
		);

		await expect(
			new BraveSearchProvider().search({ query: 'mixed rows' }),
		).resolves.toEqual([
			{
				title: 'Complete result',
				url: 'https://example.com/complete',
				snippet: 'Complete snippet',
				source_provider: 'brave',
			},
			{
				title: 'No description',
				url: 'https://example.com/no-description',
				snippet: '',
				source_provider: 'brave',
			},
			{
				title: 'https://example.com/no-title',
				url: 'https://example.com/no-title',
				snippet: 'Untitled snippet',
				source_provider: 'brave',
			},
		]);
	});

	it('rejects a malformed results envelope as a provider error', async () => {
		fetch_mock.mockResolvedValue(
			json_response({
				web: { results: { unexpected: true } },
			}),
		);

		await expect(
			new BraveSearchProvider().search({ query: 'malformed' }),
		).rejects.toMatchObject({
			type: 'PROVIDER_ERROR',
			provider: 'brave',
			message: 'Malformed brave response',
		});
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	});

	describe('domain filters near the query limits', () => {
		const sent = () =>
			new URL(String(fetch_mock.mock.calls[0][0])).searchParams;
		const domains = Array.from(
			{ length: 25 },
			(_, index) => `d${index}.example.com`,
		);
		const answer = (urls: string[]) =>
			fetch_mock.mockResolvedValue(
				json_response({
					web: {
						results: urls.map((url, index) => ({
							title: `Result ${index}`,
							url,
							description: 'snippet',
						})),
					},
				}),
			);

		it('keeps short domain lists in the query', async () => {
			answer([]);
			await new BraveSearchProvider().search({
				query: 'needle',
				include_domains: ['a.com', 'b.com'],
				exclude_domains: ['c.com'],
			});
			expect(sent().get('q')).toBe(
				'needle site:a.com OR site:b.com -site:c.com',
			);
			expect(sent().get('count')).toBe('5');
		});

		it('filters by host locally when the domains would exceed the limits', async () => {
			answer([
				'https://d3.example.com/a',
				'https://elsewhere.test/b',
				'https://www.d24.example.com/c',
				'https://spam.test/d',
			]);
			const results = await new BraveSearchProvider().search({
				query: 'needle',
				limit: 2,
				include_domains: [...domains, 'spam.test'],
				exclude_domains: ['spam.test'],
			});
			expect(sent().get('q')).toBe('needle');
			// Ask for the most hits, since some will be filtered out.
			expect(sent().get('count')).toBe('20');
			expect(results.map(({ url }) => url)).toEqual([
				'https://d3.example.com/a',
				'https://www.d24.example.com/c',
			]);
		});

		it('still refuses a query that is too long on its own', async () => {
			await expect(
				new BraveSearchProvider().search({
					query: Array.from({ length: 51 }, () => 'word').join(' '),
					include_domains: ['a.com'],
				}),
			).rejects.toMatchObject({
				type: 'INVALID_INPUT',
				message:
					'Brave query exceeds API limits (400 characters / 50 words). Shorten the query.',
			});
			expect(fetch_mock).not.toHaveBeenCalled();
		});
	});

	it('fills only empty descriptions from the first usable extra snippet', async () => {
		const results = [null, '  ', 'keep', undefined].map(
			(description, i) => ({
				description,
				url: 'https://example.test/' + i,
				extra_snippets:
					i === 3 ? 'invalid' : [null, ' ', 'excerpt', 'later'],
			}),
		);
		fetch_mock.mockResolvedValue(json_response({ web: { results } }));
		const hits = await new BraveSearchProvider().search({
			query: 'test',
		});
		expect(hits.map((hit) => hit.snippet)).toEqual([
			'excerpt',
			'excerpt',
			'keep',
			'',
		]);
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	});
});
