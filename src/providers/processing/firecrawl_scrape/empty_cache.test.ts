import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reset_http_cache } from '../../../common/http_cache.js';
import { config } from '../../../config/env.js';
import { FirecrawlScrapeProvider } from './index.js';

/**
 * A scrape body the provider treats as empty passes the schema but
 * must not be replayed from the HTTP cache: the next identical scrape
 * has to reach Firecrawl again. Runs against the real cache.
 */

const fetch_mock = vi.fn();
const previous = { ...config.processing.firecrawl_scrape };
const page = 'https://site.test/page';
const good = { success: true, data: { markdown: '# Page' } };
const scrape = () =>
	new FirecrawlScrapeProvider().process_content(page);

beforeEach(() => {
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
	reset_http_cache();
	fetch_mock.mockReset();
	vi.stubGlobal('fetch', fetch_mock);
	config.processing.firecrawl_scrape.api_key = 'fc-test-key';
	config.processing.firecrawl_scrape.base_url =
		'https://api.firecrawl.dev/v2/scrape';
});

afterEach(() => {
	Object.assign(config.processing.firecrawl_scrape, previous);
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	reset_http_cache();
});

it.each([
	['no document', { success: true }],
	['blank markdown', { success: true, data: { markdown: '' } }],
	['no content fields', { success: true, data: { metadata: {} } }],
])('does not cache a scrape with %s', async (_label, empty) => {
	fetch_mock
		.mockResolvedValueOnce(Response.json(empty))
		.mockImplementation(async () => Response.json(good));
	await expect(scrape()).rejects.toMatchObject({
		details: { cause: 'no_content' },
	});
	const second = await scrape();
	expect(second.content).toBe('# Page');
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('still replays a scrape that returned content', async () => {
	fetch_mock.mockImplementation(async () => Response.json(good));
	await scrape();
	const replay = await scrape();
	expect(replay.content).toBe('# Page');
	expect(fetch_mock).toHaveBeenCalledTimes(1);
});

it('still replays an explicit no-match answer', async () => {
	fetch_mock.mockImplementation(async () =>
		Response.json({ success: true, data: { answer: null } }),
	);
	await scrape();
	await scrape();
	expect(fetch_mock).toHaveBeenCalledTimes(1);
});
