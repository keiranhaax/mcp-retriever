import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reset_http_cache } from '../../../common/http_cache.js';
import { config } from '../../../config/env.js';
import { FirecrawlSearchProvider } from './index.js';

/**
 * A search with zero hits passes the schema but must not be replayed
 * from the HTTP cache: the next identical search has to reach
 * Firecrawl again. Runs against the real cache.
 */

const fetch_mock = vi.fn();
const previous = { ...config.processing.firecrawl_search };
const good = {
	success: true,
	data: {
		web: [
			{
				url: 'https://site.test/hit',
				title: 'Hit',
				description: 'needle',
			},
		],
	},
};
const search = () =>
	new FirecrawlSearchProvider().process_content('needle');

beforeEach(() => {
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
	reset_http_cache();
	fetch_mock.mockReset();
	vi.stubGlobal('fetch', fetch_mock);
	config.processing.firecrawl_search.api_key = 'fc-test-key';
	config.processing.firecrawl_search.base_url =
		'https://api.firecrawl.dev/v2/search';
});

afterEach(() => {
	Object.assign(config.processing.firecrawl_search, previous);
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	reset_http_cache();
});

it.each([
	['no data', { success: true }],
	[
		'empty groups',
		{ success: true, data: { web: [], news: [], images: [] } },
	],
])('does not cache a search with %s', async (_label, empty) => {
	fetch_mock
		.mockResolvedValueOnce(Response.json(empty))
		.mockImplementation(async () => Response.json(good));
	await expect(search()).rejects.toMatchObject({
		details: { cause: 'no_results' },
	});
	const second = await search();
	expect(second.content).toContain('https://site.test/hit');
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('still replays a search that found results', async () => {
	fetch_mock.mockImplementation(async () => Response.json(good));
	await search();
	const replay = await search();
	expect(replay.content).toContain('https://site.test/hit');
	expect(fetch_mock).toHaveBeenCalledTimes(1);
});
