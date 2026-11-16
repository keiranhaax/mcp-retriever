import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reset_http_cache } from '../../../common/http_cache.js';
import { config } from '../../../config/env.js';
import { FirecrawlMapProvider } from './index.js';

/**
 * A map with no links passes the schema but must not be replayed from
 * the HTTP cache: the next identical map has to reach Firecrawl again.
 * Runs against the real cache.
 */

const fetch_mock = vi.fn();
const previous = { ...config.processing.firecrawl_map };
const good = {
	success: true,
	links: [{ url: 'https://site.test/a', title: 'A' }],
};
const map = () =>
	new FirecrawlMapProvider().process_content('https://site.test');

beforeEach(() => {
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
	reset_http_cache();
	fetch_mock.mockReset();
	vi.stubGlobal('fetch', fetch_mock);
	config.processing.firecrawl_map.api_key = 'fc-test-key';
	config.processing.firecrawl_map.base_url =
		'https://api.firecrawl.dev/v2/map';
});

afterEach(() => {
	Object.assign(config.processing.firecrawl_map, previous);
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	reset_http_cache();
});

it.each([
	['no links field', { success: true }],
	['an empty link list', { success: true, links: [] }],
])('does not cache a map with %s', async (_label, empty) => {
	fetch_mock
		.mockResolvedValueOnce(Response.json(empty))
		.mockImplementation(async () => Response.json(good));
	await expect(map()).rejects.toMatchObject({
		details: { cause: 'no_results' },
	});
	const second = await map();
	expect(second.content).toContain('https://site.test/a');
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('still replays a map that found links', async () => {
	fetch_mock.mockImplementation(async () => Response.json(good));
	await map();
	const replay = await map();
	expect(replay.content).toContain('https://site.test/a');
	expect(fetch_mock).toHaveBeenCalledTimes(1);
});
