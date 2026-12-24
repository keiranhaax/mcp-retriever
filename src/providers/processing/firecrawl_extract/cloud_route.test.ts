import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { reset_http_cache } from '../../../common/http_cache.js';
import { get_response_metadata } from '../../../common/response_metadata.js';
import { config } from '../../../config/env.js';
import { FirecrawlExtractProvider } from './index.js';

// Firecrawl Cloud answers POST and GET /v2/extract with 410 since 17
// December 2026. Its replacement is one scrape with a JSON format; a
// backend of the operator's own keeps the extract job.

const fetch_mock = vi.fn();
const previous = { ...config.processing.firecrawl_extract };
const PAGE = 'https://extract.test/page';

const reply = (data: unknown, extra: Record<string, unknown> = {}) =>
	fetch_mock.mockImplementation(async () =>
		Response.json({ success: true, data, ...extra }),
	);
const extract = (
	depth?: 'basic' | 'advanced',
	options?: Record<string, unknown>,
) =>
	new FirecrawlExtractProvider().process_content(
		PAGE,
		depth,
		options,
	);
const failure = () =>
	extract().then(
		() => {
			throw new Error('expected a failure');
		},
		(error: any) => error,
	);
const sent = (call = 0) =>
	JSON.parse(fetch_mock.mock.calls[call][1].body);

describe('FirecrawlExtractProvider on Firecrawl Cloud', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		Object.assign(config.processing.firecrawl_extract, {
			api_key: 'fc-test-key',
			base_url: 'https://api.firecrawl.dev/v2/extract',
		});
	});

	afterEach(() => {
		Object.assign(config.processing.firecrawl_extract, previous);
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('extracts with one JSON scrape and records its credits', async () => {
		const json = { title: 'Extracted title', tags: ['a', 'b'] };
		reply({
			json,
			metadata: { statusCode: 200, sourceURL: PAGE, creditsUsed: 5 },
		});
		const result = await extract('basic', {
			query: 'List every tag',
		});

		expect(fetch_mock).toHaveBeenCalledTimes(1);
		expect(fetch_mock.mock.calls[0][0]).toBe(
			'https://api.firecrawl.dev/v2/scrape',
		);
		expect(sent()).toEqual({
			url: PAGE,
			formats: [{ type: 'json', prompt: 'List every tag' }],
			onlyMainContent: true,
		});
		expect(result).toMatchObject({
			raw_contents: [{ url: PAGE }],
			metadata: {
				structured_data: json,
				title: 'Extracted title',
				successful_extractions: 1,
			},
			source_provider: 'firecrawl_extract',
		});
		expect(result.content).toContain(JSON.stringify(json, null, 2));
		expect(get_response_metadata(result)?.usage).toEqual({
			credits: 5,
		});
	});

	it('keeps the fixed prompt of each depth', async () => {
		reply({ json: { a: 1 } });
		await extract('basic');
		await extract('advanced');
		expect(sent(0).formats[0].prompt).toMatch(
			/^Extract the main content, title, and author/,
		);
		expect(sent(1).formats[0].prompt).toMatch(
			/^Extract all relevant information from this page/,
		);
	});

	it.each([[false], [0], [''], [[]], [{}]])(
		'keeps falsy and empty JSON %j',
		async (json) => {
			reply({ json });
			expect((await extract()).metadata.structured_data).toEqual(
				json,
			);
		},
	);

	// Firecrawl sends null, or nothing, for a format it did not produce.
	it.each([
		['null JSON', { json: null }],
		['no JSON', {}],
	])(
		'reports %s as no_content and keeps its credits',
		async (_, data) => {
			reply({
				...data,
				metadata: { statusCode: 200, creditsUsed: 5 },
			});
			const error = await failure();
			expect(error).toMatchObject({
				message: 'No data extracted from URL',
				details: { cause: 'no_content', retryable: false },
			});
			expect(error.details).not.toHaveProperty('job_id');
			expect(get_response_metadata(error)?.usage).toEqual({
				credits: 5,
			});
		},
	);

	it.each([403, 404, 410, 429, 500])(
		'does not present JSON read from an HTTP %i page as evidence',
		async (statusCode) => {
			reply({
				json: { title: 'Invented from an error page' },
				metadata: { statusCode, creditsUsed: 5 },
			});
			const error = await failure();
			expect(error).toMatchObject({
				message: `The page answered HTTP ${statusCode}; nothing was extracted`,
				details: { cause: 'no_content', retryable: false },
			});
			// A `status` detail is the provider's own and could start a
			// cooldown; the target's status is not that.
			expect(error.details).not.toHaveProperty('status');
			expect(get_response_metadata(error)?.usage).toEqual({
				credits: 5,
			});
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);

	it('never repeats or replays a paid extraction', async () => {
		vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
		reset_http_cache();
		try {
			reply({ json: { a: 1 } });
			await extract();
			await extract();
			expect(fetch_mock).toHaveBeenCalledTimes(2);
			fetch_mock.mockReset();
			fetch_mock.mockImplementation(
				async () => new Response('{}', { status: 503 }),
			);
			expect((await failure()).details.status).toBe(503);
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		} finally {
			reset_http_cache();
		}
	});

	it('ends at its own timeout without naming a job', async () => {
		vi.useFakeTimers();
		fetch_mock.mockImplementation(() => new Promise(() => {}));
		const pending = failure();
		await vi.advanceTimersByTimeAsync(
			config.processing.firecrawl_extract.timeout,
		);
		const error = await pending;
		expect(error).toMatchObject({
			message: 'Operation timed out',
			details: { cause: 'timeout', retryable: false },
		});
		expect(error.details).not.toHaveProperty('job_id');
	});

	it.each([
		'https://fc.internal.example/v2/extract',
		'https://api.firecrawl.dev.example/v2/extract',
		'https://api.firecrawl.dev/proxy/v2/extract',
	])(
		'keeps the extract job of another backend: %s',
		async (base_url) => {
			vi.useFakeTimers();
			config.processing.firecrawl_extract.base_url = base_url;
			fetch_mock
				.mockResolvedValueOnce(
					Response.json({ success: true, id: 'extract-1' }),
				)
				.mockResolvedValueOnce(
					Response.json({ status: 'completed', data: null }),
				);
			const pending = extract();
			await vi.advanceTimersByTimeAsync(3000);
			// A job's null is its answer, unlike a scrape's missing format.
			expect((await pending).metadata.structured_data).toBeNull();
			expect(fetch_mock.mock.calls.map(([url]) => url)).toEqual([
				base_url,
				`${base_url}/extract-1`,
			]);
		},
	);
});
