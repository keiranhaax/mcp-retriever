import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../config/env.js';
import { context_dev_get, context_dev_post } from './context_dev.js';
import { create_error_response } from './errors.js';
import { reset_http_cache } from './http_cache.js';
import { get_response_metadata } from './response_metadata.js';
import { ErrorType } from './types.js';

const fetch_mock = vi.fn();
const previous_key = config.search.context_dev.api_key;

beforeEach(() => {
	config.search.context_dev.api_key = 'fixture-key';
	fetch_mock.mockReset();
	vi.stubGlobal('fetch', fetch_mock);
});

afterEach(() => {
	config.search.context_dev.api_key = previous_key;
	vi.unstubAllGlobals();
});

describe('Context.dev response validation', () => {
	it('rejects Context bodies beyond its bounded response budget', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({ data: 'x'.repeat(8 * 1024 * 1024) }),
			),
		);
		await expect(context_dev_get('/fixture')).rejects.toMatchObject({
			type: ErrorType.PROVIDER_ERROR,
		});
	});
	it.each(['null', '"unexpected string"', '42'])(
		'rejects JSON scalars without a usable response contract',
		async (body) => {
			fetch_mock.mockResolvedValue(new Response(body));
			await expect(context_dev_get('/fixture')).rejects.toMatchObject(
				{ type: ErrorType.PROVIDER_ERROR },
			);
		},
	);
	it.each(['GET', 'POST'])(
		'rejects non-JSON %s responses',
		async (method) => {
			fetch_mock.mockResolvedValue(
				new Response('<html>gateway failure</html>'),
			);
			const pending =
				method === 'GET'
					? context_dev_get('/fixture')
					: context_dev_post('/fixture', {});
			await expect(pending).rejects.toMatchObject({
				type: ErrorType.PROVIDER_ERROR,
				provider: 'context_dev',
			});
		},
	);
	it.each([
		['null', 'Context.dev returned an invalid response shape'],
		[
			'{"success":false,"error":"PRIVATE upstream text"}',
			'Context.dev reported an application failure',
		],
		[
			'{"status":"failed","message":"PRIVATE upstream text"}',
			'Context.dev reported an application failure',
		],
	])('shows the fixed failure text for %s', async (body, message) => {
		fetch_mock.mockResolvedValue(new Response(body));
		const error = await context_dev_get('/fixture').catch(
			(failure: unknown) => failure,
		);
		expect(create_error_response(error).error).toBe(
			`context_dev error [PROVIDER_ERROR]: ${message}`,
		);
	});
});

describe('Context.dev lookup cache', () => {
	beforeEach(() => {
		vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
		reset_http_cache();
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		reset_http_cache();
	});
	const brand = { status: 'ok', brand: { domain: 'example.com' } };

	it('replays an identical GET lookup and marks the replay', async () => {
		fetch_mock.mockImplementation(async () => Response.json(brand));
		const params = { domain: 'example.com', timeoutMS: 60000 };
		const first = await context_dev_get('/brand/retrieve', params);
		expect(get_response_metadata(first as object)).toBeUndefined();
		const second = await context_dev_get('/brand/retrieve', params);
		expect(second).toEqual(brand);
		expect(get_response_metadata(second as object)).toEqual({
			cached: true,
		});
		expect(fetch_mock).toHaveBeenCalledTimes(1);
		// A different lookup is its own request.
		await context_dev_get('/brand/retrieve', {
			domain: 'example.org',
		});
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	});

	it('does not replay a body the response check rejected', async () => {
		fetch_mock
			.mockResolvedValueOnce(Response.json({ success: false }))
			.mockImplementation(async () => Response.json(brand));
		await expect(
			context_dev_get('/brand/retrieve', { domain: 'example.com' }),
		).rejects.toMatchObject({ type: ErrorType.PROVIDER_ERROR });
		await expect(
			context_dev_get('/brand/retrieve', { domain: 'example.com' }),
		).resolves.toEqual(brand);
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	});

	it.each([0, 60000])(
		'reads again when maxAgeMs %i asks for fresher content than the cache keeps',
		async (maxAgeMs) => {
			fetch_mock.mockImplementation(async () => Response.json(brand));
			const params = { url: 'https://example.com/', maxAgeMs };
			await context_dev_get('/web/scrape/markdown', params);
			await context_dev_get('/web/scrape/markdown', params);
			expect(fetch_mock).toHaveBeenCalledTimes(2);
		},
	);

	it('replays a lookup whose maxAgeMs covers the reported age plus the cache lifetime', async () => {
		fetch_mock.mockImplementation(async () =>
			Response.json({ ...brand, cache_metadata: { age_ms: 10 } }),
		);
		const params = {
			url: 'https://example.com/',
			maxAgeMs: 86400000,
		};
		await context_dev_get('/web/scrape/markdown', params);
		await context_dev_get('/web/scrape/markdown', params);
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	});

	it('never caches POST calls', async () => {
		fetch_mock.mockImplementation(async () => Response.json(brand));
		await context_dev_post('/web/search', { query: 'q' });
		await context_dev_post('/web/search', { query: 'q' });
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	});
});
it.each([299000, undefined])(
	'bypasses cached brand data with insufficient freshness (age %s)',
	async (age_ms) => {
		vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '100000');
		vi.stubEnv('RETRIEVER_HTTP_CACHE_TTL_MS', '300000');
		try {
			fetch_mock.mockImplementation(async () =>
				Response.json({
					brand: { domain: 'example.com' },
					cache_metadata: { age_ms },
				}),
			);
			for (let i = 0; i < 2; i++)
				await context_dev_get('/brand/retrieve', {
					domain: 'example.com',
					maxAgeMs: 300000,
				});
			expect(fetch_mock).toHaveBeenCalledTimes(2);
		} finally {
			vi.unstubAllEnvs();
			reset_http_cache();
		}
	},
);
