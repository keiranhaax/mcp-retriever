import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../../../config/env.js';
import { BraveMediaSearchProvider } from './index.js';
const previous_key = config.search.brave_media.api_key;
const fetch_mock = vi.fn();
beforeEach(() => {
	config.search.brave_media.api_key = 'brave-test-key';
	fetch_mock.mockReset();
	vi.stubGlobal('fetch', fetch_mock);
});
afterEach(() => {
	config.search.brave_media.api_key = previous_key;
	vi.unstubAllGlobals();
});
describe('Brave media response contract', () => {
	it.each(['images', 'videos'] as const)(
		'%s validates response bodies',
		async (type) => {
			for (const body of [
				{},
				{ error: 'upstream failure' },
				{ results: {} },
				{ results: [{}] },
				{ results: [{ title: 'Broken', url: '  ' }] },
			]) {
				fetch_mock.mockReset();
				fetch_mock.mockImplementation(
					async () => new Response(JSON.stringify(body)),
				);
				await expect(
					new BraveMediaSearchProvider().search({
						query: 'query',
						type,
					}),
				).rejects.toMatchObject({
					type: 'PROVIDER_ERROR',
					details: { retryable: false },
				});
				expect(fetch_mock).toHaveBeenCalledTimes(1);
			}
		},
	);
	it.each(['images', 'videos'] as const)(
		'%s accepts explicit zero results and maps real hits',
		async (type) => {
			fetch_mock.mockResolvedValueOnce(
				new Response(JSON.stringify({ results: [] })),
			);
			await expect(
				new BraveMediaSearchProvider().search({
					query: 'query',
					type,
				}),
			).resolves.toEqual([]);
			fetch_mock.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						results: [
							{
								title: 'Result',
								url: 'https://example.com',
								description: 'Description',
								extra_snippets: ['Excerpt'],
								properties: { url: 'https://example.com/image.png' },
							},
						],
					}),
				),
			);
			const result = await new BraveMediaSearchProvider().search({
				query: 'query',
				type,
			});
			expect(result[0]).toMatchObject({
				title: 'Result',
				url: 'https://example.com',
				source_provider: 'brave_media_search',
			});
		},
	);
});

describe('Brave media parameters', () => {
	const empty = () =>
		fetch_mock.mockImplementation(
			async () => new Response(JSON.stringify({ results: [] })),
		);

	it.each([
		[{ type: 'images', offset: 3 }, 'offset'],
		[{ type: 'images', freshness: 'pd' }, 'freshness'],
		[{ type: 'images', safesearch: 'moderate' }, 'safesearch'],
		[{ type: 'videos', safesearch: 'garbage' }, 'safesearch'],
		[{ type: 'videos', freshness: 'yesterday' }, 'freshness'],
		[
			{ type: 'videos', freshness: '2024-02-30to2024-03-01' },
			'freshness',
		],
		[
			{ type: 'videos', freshness: '2024-03-02to2024-03-01' },
			'freshness',
		],
		[{ type: 'images', country: 'United States' }, 'country'],
		[{ type: 'videos', country: 'u' }, 'country'],
	] as const)(
		'refuses %o before networking',
		async (options, field) => {
			empty();
			await expect(
				new BraveMediaSearchProvider().search({
					query: 'cats',
					...options,
				}),
			).rejects.toMatchObject({
				type: 'INVALID_INPUT',
				message: expect.stringContaining(field),
				details: { retryable: false, public: true },
			});
			expect(fetch_mock).not.toHaveBeenCalled();
		},
	);

	it('sends the values Brave accepts unchanged', async () => {
		empty();
		await new BraveMediaSearchProvider().search({
			query: 'cats',
			type: 'images',
			safesearch: 'off',
			country: 'de',
		});
		await new BraveMediaSearchProvider().search({
			query: 'cats',
			type: 'videos',
			offset: 2,
			safesearch: 'moderate',
			freshness: '2024-01-01to2024-02-29',
			country: 'ALL',
		});
		const [images, videos] = fetch_mock.mock.calls.map(
			([target]) => new URL(String(target)).searchParams,
		);
		expect(images.get('safesearch')).toBe('off');
		expect(images.get('country')).toBe('de');
		expect(videos.get('offset')).toBe('2');
		expect(videos.get('safesearch')).toBe('moderate');
		expect(videos.get('freshness')).toBe('2024-01-01to2024-02-29');
		expect(videos.get('country')).toBe('ALL');
	});
});

describe('Brave image results', () => {
	const image_hit = {
		title: 't',
		url: 'https://e.com/p',
		source: 'e.com',
		confidence: 'high',
		properties: { url: 'https://e.com/i.jpg', width: 10, height: 10 },
		thumbnail: {
			src: 'https://imgs.search.brave.com/' + 'a'.repeat(150),
		},
		meta_url: { hostname: 'e.com' },
	};

	it('asks for 20 images when count is omitted', async () => {
		fetch_mock.mockImplementation(
			async () => new Response(JSON.stringify({ results: [] })),
		);
		await new BraveMediaSearchProvider().search({
			query: 'cats',
			type: 'images',
		});
		const url = new URL(fetch_mock.mock.calls[0][0]);
		expect(url.searchParams.get('count')).toBe('20');
		fetch_mock.mockClear();
		await new BraveMediaSearchProvider().search({
			query: 'cats',
			type: 'images',
			count: 150,
		});
		expect(
			new URL(fetch_mock.mock.calls[0][0]).searchParams.get('count'),
		).toBe('150');
	});

	it('keeps image and thumbnail URLs in metadata only', async () => {
		fetch_mock.mockResolvedValue(
			new Response(JSON.stringify({ results: [image_hit] })),
		);
		const [result] = await new BraveMediaSearchProvider().search({
			query: 'cats',
			type: 'images',
		});
		expect(result.snippet).toBe(
			'Source: e.com\nDimensions: 10x10\nRelevance: high',
		);
		expect(result.metadata).toMatchObject({
			image_url: image_hit.properties.url,
			thumbnail_url: image_hit.thumbnail.src,
		});
	});
});
