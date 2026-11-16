import * as v from 'valibot';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { make_firecrawl_request } from './firecrawl_utils.js';
import { reset_http_cache } from './http_cache.js';
import { get_response_metadata } from './response_metadata.js';

const fetch_mock = vi.fn();
const schema = v.object({
	success: v.optional(v.boolean()),
	error: v.optional(v.string()),
	data: v.optional(v.object({ markdown: v.string() })),
});
const scrape = (cacheable = true) =>
	make_firecrawl_request(
		'firecrawl_scrape',
		'https://api.firecrawl.dev/v2/scrape',
		'fixture-key',
		{ url: 'https://example.com/a' },
		5000,
		schema,
		undefined,
		{ cacheable },
	);
const good = { success: true, data: { markdown: 'PAGE' } };

describe('make_firecrawl_request with the HTTP cache', () => {
	beforeEach(() => {
		vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
		reset_http_cache();
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		reset_http_cache();
	});

	it('flags a replayed body as cached and a fresh one as not', async () => {
		fetch_mock.mockImplementation(async () => Response.json(good));
		const fresh = await scrape();
		expect(get_response_metadata(fresh)).toBeUndefined();
		const replay = await scrape();
		expect(fetch_mock).toHaveBeenCalledTimes(1);
		expect(replay).toEqual(good);
		expect(get_response_metadata(replay)?.cached).toBe(true);
	});

	it.each([
		['success: false', { success: false, error: 'scrape failed' }],
		['an error field', { success: true, error: 'partial failure' }],
	])('does not cache a body with %s', async (_label, bad) => {
		fetch_mock
			.mockResolvedValueOnce(Response.json(bad))
			.mockImplementation(async () => Response.json(good));
		await expect(scrape()).resolves.toEqual(bad);
		const second = await scrape();
		expect(second).toEqual(good);
		expect(fetch_mock).toHaveBeenCalledTimes(2);
		expect(get_response_metadata(second)).toBeUndefined();
	});

	it('does not cache a body that fails the schema', async () => {
		fetch_mock
			.mockResolvedValueOnce(
				Response.json({ success: true, data: { markdown: 7 } }),
			)
			.mockImplementation(async () => Response.json(good));
		await expect(scrape()).rejects.toMatchObject({
			message: 'Malformed firecrawl_scrape response',
		});
		await expect(scrape()).resolves.toEqual(good);
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	});

	describe('cache_if', () => {
		const blank = { success: true, data: { markdown: '  ' } };
		const scrape_if = (
			cache_if: (data: v.InferOutput<typeof schema>) => boolean,
		) =>
			make_firecrawl_request(
				'firecrawl_scrape',
				'https://api.firecrawl.dev/v2/scrape',
				'fixture-key',
				{ url: 'https://example.com/a' },
				5000,
				schema,
				undefined,
				{ cacheable: true, cache_if },
			);
		const has_markdown = (data: v.InferOutput<typeof schema>) =>
			Boolean(data.data?.markdown.trim());

		it('does not cache a body the predicate rejects', async () => {
			fetch_mock
				.mockResolvedValueOnce(Response.json(blank))
				.mockImplementation(async () => Response.json(good));
			await expect(scrape_if(has_markdown)).resolves.toEqual(blank);
			const second = await scrape_if(has_markdown);
			expect(second).toEqual(good);
			expect(fetch_mock).toHaveBeenCalledTimes(2);
			expect(get_response_metadata(second)).toBeUndefined();
		});

		it('caches a body the predicate accepts and flags its replay', async () => {
			fetch_mock.mockImplementation(async () => Response.json(good));
			const predicate = vi.fn(has_markdown);
			await scrape_if(predicate);
			expect(predicate).toHaveBeenCalledWith(good);
			const replay = await scrape_if(predicate);
			expect(fetch_mock).toHaveBeenCalledTimes(1);
			expect(get_response_metadata(replay)?.cached).toBe(true);
		});

		it('cannot admit a body Firecrawl reports failed', async () => {
			fetch_mock
				.mockResolvedValueOnce(
					Response.json({ success: false, error: 'scrape failed' }),
				)
				.mockImplementation(async () => Response.json(good));
			await scrape_if(() => true);
			await expect(scrape_if(() => true)).resolves.toEqual(good);
			expect(fetch_mock).toHaveBeenCalledTimes(2);
		});
	});

	it('never caches a request that did not opt in', async () => {
		fetch_mock.mockImplementation(async () => Response.json(good));
		await scrape(false);
		const second = await scrape(false);
		expect(fetch_mock).toHaveBeenCalledTimes(2);
		expect(get_response_metadata(second)).toBeUndefined();
	});
});
