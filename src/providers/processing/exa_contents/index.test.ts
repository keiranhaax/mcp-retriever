import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../../../config/env.js';
import { reset_http_cache } from '../../../common/http_cache.js';
import { get_response_metadata } from '../../../common/response_metadata.js';
import { ExaContentsProvider } from './index.js';

const fetch_mock = vi.fn();
const previous_api_key = config.processing.exa_contents.api_key;

describe('ExaContentsProvider', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.processing.exa_contents.api_key = 'exa-test-key';
	});

	afterEach(() => {
		config.processing.exa_contents.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it.each([-1, 404.5, '404', 1e100])(
		'sanitizes status controls while keeping source IDs and content: %j',
		async (httpStatusCode) => {
			const url = 'https://example.com/docs?token=syntax&q=a%2Bb';
			const content =
				'~~~js\nconst api_key = "example";\n~~~ $x^2$ [1]';
			fetch_mock.mockResolvedValue(
				new Response(
					JSON.stringify({
						requestId: 'Bearer CONTROL_CANARY',
						results: [
							{ id: 'doc:1', url: url + '&page=1', text: content },
						],
						statuses: [
							{
								id: 'doc:1',
								status: 'success',
								source: 'cached',
								error: null,
							},
							{
								id: url,
								status: 'error',
								error: {
									tag: 'Bearer CONTROL_CANARY',
									httpStatusCode,
									headers: { authorization: 'CONTROL_CANARY' },
								},
								config: { api_key: 'CONTROL_CANARY' },
							},
						],
						costDollars: { total: { config: 'CONTROL_CANARY' } },
					}),
				),
			);
			const result = await new ExaContentsProvider().process_content([
				'doc-1',
				'doc-2',
			]);
			expect(JSON.stringify(result)).not.toContain('CONTROL_CANARY');
			expect(result.raw_contents).toEqual([
				{ url: url + '&page=1', content },
			]);
			expect(result.metadata.requestId).toBeUndefined();
			expect(get_response_metadata(result)).toBeUndefined();
			expect(result.metadata.statuses).toEqual([
				{
					id: 'doc:1',
					status: 'success',
					source: 'cached',
					error: null,
				},
				{ id: url, status: 'error', error: {} },
			]);
			expect(result.metadata.failed_urls).toEqual([url]);
		},
	);

	it('attaches safe response metadata to the root object', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					requestId: 'req-usage',
					costDollars: { total: 0.001 },
					results: [
						{
							id: 'doc-1',
							url: 'https://example.com',
							text: 'source',
						},
					],
				}),
			),
		);
		const result = await new ExaContentsProvider().process_content(
			'doc-1',
		);
		expect(get_response_metadata(result)).toEqual({
			request_id: 'req-usage',
			usage: { usd: 0.001 },
		});
		expect(
			get_response_metadata(result.raw_contents![0]),
		).toBeUndefined();
	});

	it.each([
		{
			results: [],
			statuses: [
				{
					id: 'doc-1',
					status: 'error',
					error: { tag: 'CRAWL_NOT_FOUND', httpStatusCode: 404 },
				},
			],
		},
		{
			results: [
				{
					id: 'doc-1',
					url: 'https://example.com',
					text: null,
					summary: null,
					highlights: [],
				},
			],
		},
	])(
		'rejects all-failed or contentless responses without retrying: %o',
		async (body) => {
			fetch_mock.mockImplementation(
				async () => new Response(JSON.stringify(body)),
			);
			await expect(
				new ExaContentsProvider().process_content('doc-1'),
			).rejects.toMatchObject({
				type: 'PROVIDER_ERROR',
				details: { retryable: false },
			});
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);

	it('keeps the reported cost of a request that delivered nothing', async () => {
		fetch_mock.mockResolvedValue(
			Response.json({
				requestId: 'req-empty',
				costDollars: { total: 0.002 },
				results: [
					{ id: 'doc-1', url: 'https://example.com', text: ' ' },
				],
			}),
		);
		const error = await new ExaContentsProvider()
			.process_content('doc-1')
			.catch((failure: unknown) => failure);
		expect(error).toMatchObject({ details: { cause: 'no_content' } });
		expect(get_response_metadata(error as object)).toEqual({
			request_id: 'req-empty',
			usage: { usd: 0.002 },
		});
	});

	it('asks for summaries in the documented form, at advanced depth only', async () => {
		fetch_mock.mockImplementation(async () =>
			Response.json({
				results: [{ url: 'https://example.com', text: 'Body' }],
			}),
		);
		const provider = new ExaContentsProvider();
		await provider.process_content('https://example.com');
		await provider.process_content('https://example.com', 'advanced');
		const [basic, advanced] = fetch_mock.mock.calls.map(([, init]) =>
			JSON.parse(init.body),
		);
		expect(basic).not.toHaveProperty('summary');
		expect(advanced).toMatchObject({ highlights: true, summary: {} });
	});

	it('keeps each page summary and highlights beside its text', async () => {
		fetch_mock.mockResolvedValue(
			Response.json({
				results: [
					{
						url: 'https://example.com/all',
						text: 'Body',
						summary: 'Summary',
						highlights: ['One', ' ', 'Two'],
					},
					{
						url: 'https://example.com/summary',
						summary: 'Summary only',
						highlights: ['Three'],
					},
					{
						url: 'https://example.com/highlights',
						highlights: ['Four', 'Five'],
					},
				],
			}),
		);
		const result = await new ExaContentsProvider().process_content(
			[
				'https://example.com/all',
				'https://example.com/summary',
				'https://example.com/highlights',
			],
			'advanced',
		);
		expect(result.raw_contents).toEqual([
			{
				url: 'https://example.com/all',
				content: 'Body',
				summary: 'Summary',
				highlights: ['One', 'Two'],
			},
			// What already is the content is not listed again.
			{
				url: 'https://example.com/summary',
				content: 'Summary only',
				highlights: ['Three'],
			},
			{
				url: 'https://example.com/highlights',
				content: 'Four\n\nFive',
			},
		]);
	});

	it('counts only real extractions and preserves per-ID failures', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					results: [
						{
							id: 'doc-1',
							url: 'https://example.com/1',
							highlights: ['Real highlight'],
						},
						{
							id: 'doc-2',
							url: 'https://example.com/2',
							text: 'Do not use failed content',
						},
					],
					statuses: [
						{
							id: 'doc-1',
							status: 'success',
							source: 'cached',
							error: null,
						},
						{
							id: 'doc-2',
							status: 'error',
							error: { tag: 'CRAWL_NOT_FOUND', httpStatusCode: null },
						},
					],
				}),
			),
		);
		const result = await new ExaContentsProvider().process_content([
			'doc-1',
			'doc-2',
		]);
		expect(result.raw_contents).toEqual([
			{ url: 'https://example.com/1', content: 'Real highlight' },
		]);
		expect(result.metadata).toMatchObject({
			urls_processed: 2,
			successful_extractions: 1,
			failed_urls: ['doc-2'],
			word_count: 2,
		});
		expect(result.content).not.toContain('No content available');
		expect(result.content).not.toContain('Do not use failed content');
	});

	it('applies the configured abort timeout to contents requests', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					requestId: 'req-1',
					results: [
						{
							id: 'doc-1',
							title: 'Doc',
							url: 'https://example.com',
							text: 'content',
						},
					],
				}),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				},
			),
		);

		await new ExaContentsProvider().process_content(
			'https://example.com',
		);
		expect(fetch_mock.mock.calls[0][1].signal).toBeInstanceOf(
			AbortSignal,
		);
	});

	it('accepts optional Exa response metadata being absent', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					results: [
						{
							id: 'doc-1',
							title: 'Doc',
							url: 'https://example.com',
							text: 'content',
						},
					],
				}),
				{ status: 200 },
			),
		);

		await expect(
			new ExaContentsProvider().process_content('exa-result-id'),
		).resolves.toMatchObject({
			source_provider: 'exa_contents',
			metadata: { requestId: undefined },
		});
	});

	it('rejects private URLs and mixed URL/ID requests before fetching', async () => {
		const provider = new ExaContentsProvider();
		await expect(
			provider.process_content('http://127.0.0.1/private'),
		).rejects.toMatchObject({
			message: expect.stringContaining('Invalid URL'),
		});
		await expect(
			provider.process_content([
				'https://example.com',
				'exa-result-id',
			]),
		).rejects.toMatchObject({
			message:
				'Do not mix Exa result IDs and URLs in one contents request',
		});
		expect(fetch_mock).not.toHaveBeenCalled();
	});

	it.each([
		['169.254.169.254/latest/meta-data/'],
		['localhost/admin'],
		['10.0.0.4:8000/mcp'],
		['localhost'],
		['LOCALHOST'],
		['example.com'],
		['intranet\\admin'],
		['exa-result-id', 'localhost/admin'],
	])(
		'rejects scheme-less host or path %j as an invalid URL',
		async (...items) => {
			const error = await new ExaContentsProvider()
				.process_content(items)
				.catch((failure: unknown) => failure);
			expect(error).toMatchObject({
				type: 'INVALID_INPUT',
				provider: 'exa_contents',
				message:
					'Invalid URL provided; use a public HTTP(S) URL without credentials',
			});
			expect(fetch_mock).not.toHaveBeenCalled();
		},
	);

	it('still sends opaque result IDs as ids', async () => {
		fetch_mock.mockResolvedValue(
			Response.json({
				results: [
					{ id: 'abc123', url: 'https://example.com/a', text: 'A' },
					{
						id: 'def_456-x',
						url: 'https://example.com/b',
						text: 'B',
					},
				],
			}),
		);
		await new ExaContentsProvider().process_content([
			'abc123',
			'def_456-x',
		]);
		expect(
			JSON.parse(fetch_mock.mock.calls[0][1].body),
		).toMatchObject({ ids: ['abc123', 'def_456-x'] });
	});

	it('rejects a malformed results envelope as a provider error', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					requestId: 'req-1',
					results: { unexpected: true },
				}),
				{ status: 200 },
			),
		);

		await expect(
			new ExaContentsProvider().process_content('exa-result-id'),
		).rejects.toMatchObject({
			type: 'PROVIDER_ERROR',
			provider: 'exa_contents',
			message: 'Malformed exa_contents response',
		});
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	});

	it('does not replay per-URL error statuses from the cache', async () => {
		vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
		reset_http_cache();
		try {
			fetch_mock
				.mockResolvedValueOnce(
					Response.json({
						results: [],
						statuses: [
							{
								id: 'https://example.com/a',
								status: 'error',
								error: { tag: 'CRAWL_TIMEOUT' },
							},
						],
					}),
				)
				.mockImplementation(async () =>
					Response.json({
						results: [
							{
								id: 'https://example.com/a',
								url: 'https://example.com/a',
								text: 'BODY',
							},
						],
					}),
				);
			const provider = new ExaContentsProvider();
			await expect(
				provider.process_content('https://example.com/a'),
			).rejects.toMatchObject({ details: { cause: 'no_content' } });
			const second = await provider.process_content(
				'https://example.com/a',
			);
			expect(second.raw_contents).toEqual([
				{ url: 'https://example.com/a', content: 'BODY' },
			]);
			expect(fetch_mock).toHaveBeenCalledTimes(2);
		} finally {
			vi.unstubAllEnvs();
			reset_http_cache();
		}
	});

	it('does not replay a batch with one error status from the cache', async () => {
		vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
		reset_http_cache();
		const a = 'https://example.com/a';
		const b = 'https://example.com/b';
		try {
			fetch_mock
				.mockResolvedValueOnce(
					Response.json({
						results: [{ id: a, url: a, text: 'A' }],
						statuses: [
							{ id: a, status: 'success' },
							{
								id: b,
								status: 'error',
								error: { tag: 'CRAWL_TIMEOUT' },
							},
						],
					}),
				)
				.mockImplementation(async () =>
					Response.json({
						results: [
							{ id: a, url: a, text: 'A' },
							{ id: b, url: b, text: 'B' },
						],
						statuses: [
							{ id: a, status: 'success' },
							{ id: b, status: 'success' },
						],
					}),
				);
			const provider = new ExaContentsProvider();
			const partial = await provider.process_content([a, b]);
			expect(partial.metadata.failed_urls).toEqual([b]);
			const complete = await provider.process_content([a, b]);
			expect(complete.metadata.failed_urls).toBeUndefined();
			expect(fetch_mock).toHaveBeenCalledTimes(2);
			// The complete batch is cached and replayed.
			await provider.process_content([a, b]);
			expect(fetch_mock).toHaveBeenCalledTimes(2);
		} finally {
			vi.unstubAllEnvs();
			reset_http_cache();
		}
	});

	it.each([
		[
			'every URL failed',
			{
				results: [],
				statuses: [
					{
						id: 'https://example.com/gone',
						status: 'error',
						error: { tag: 'NOT_FOUND', httpStatusCode: 404 },
					},
				],
			},
			{ gone_urls: ['https://example.com/gone'] },
		],
		[
			'every page was blank',
			{
				results: [
					{
						id: 'https://example.com/gone',
						url: 'https://example.com/gone',
						text: '  ',
					},
				],
			},
			{},
		],
	])(
		'reports an extraction where %s as no_content, once',
		async (_label, body, extra) => {
			fetch_mock.mockResolvedValue(Response.json(body));
			const error = await new ExaContentsProvider()
				.process_content('https://example.com/gone')
				.catch((failure: unknown) => failure);
			expect(error).toMatchObject({
				type: 'PROVIDER_ERROR',
				provider: 'exa_contents',
				message: 'No content returned from Exa contents',
			});
			expect((error as { details: unknown }).details).toEqual({
				retryable: false,
				cause: 'no_content',
				...extra,
			});
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);
});
