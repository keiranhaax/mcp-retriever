import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../../../config/env.js';
import { run_with_request_context } from '../../../common/request_context.js';
import { get_response_metadata } from '../../../common/response_metadata.js';
import { FirecrawlCrawlProvider } from './index.js';

const fetch_mock = vi.fn();
const previous_api_key = config.processing.firecrawl_crawl.api_key;
const previous_base_url = config.processing.firecrawl_crawl.base_url;
const previous_timeout = config.processing.firecrawl_crawl.timeout;

const json_response = (body: unknown) =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: { 'Content-Type': 'application/json' },
	});
const json_response_status = (body: unknown, status: number) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});
const methods = () =>
	fetch_mock.mock.calls.map(([, options]) => options.method);
const settle = <T>(promise: Promise<T>) =>
	promise.then(
		(result) => ({ result }),
		(error: any) => ({ error }),
	);

describe('FirecrawlCrawlProvider', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		vi.useFakeTimers();
		config.processing.firecrawl_crawl.api_key = 'fc-test-key';
		config.processing.firecrawl_crawl.base_url =
			'https://api.firecrawl.dev/v2/crawl';
	});

	afterEach(() => {
		config.processing.firecrawl_crawl.api_key = previous_api_key;
		config.processing.firecrawl_crawl.base_url = previous_base_url;
		config.processing.firecrawl_crawl.timeout = previous_timeout;
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('accepts null optional fields in the start and status bodies', async () => {
		fetch_mock
			.mockResolvedValueOnce(
				json_response({
					success: true,
					id: 'crawl-null',
					url: null,
					error: null,
				}),
			)
			.mockResolvedValueOnce(
				json_response({
					status: 'completed',
					error: null,
					next: null,
					data: [
						{
							url: null,
							markdown: '# Page',
							error: null,
							metadata: { sourceURL: 'https://example.com/page' },
						},
					],
				}),
			);
		const promise = new FirecrawlCrawlProvider()
			.process_content('https://example.com')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(5000);
		expect(await promise).toMatchObject({
			raw_contents: [
				{ url: 'https://example.com/page', content: '# Page' },
			],
		});
	});

	it('uses maxDiscoveryDepth and parses current status page shapes', async () => {
		fetch_mock
			.mockResolvedValueOnce(
				json_response({
					success: true,
					id: 'crawl-1',
					url: 'https://api.firecrawl.dev/v2/crawl/crawl-1',
				}),
			)
			.mockResolvedValueOnce(
				json_response({
					status: 'completed',
					total: 2,
					completed: 2,
					data: [
						{
							markdown: '# First page',
							metadata: {
								title: 'First page',
								sourceURL: 'https://example.com/first',
							},
						},
						{
							html: null,
							rawHtml: null,
							metadata: {
								url: 'https://example.com/failed',
								error: 'blocked',
							},
						},
					],
				}),
			);

		const promise = new FirecrawlCrawlProvider().process_content(
			'https://example.com',
			'advanced',
		);
		await vi.advanceTimersByTimeAsync(5000);
		const result = await promise;

		const start_body = JSON.parse(fetch_mock.mock.calls[0][1].body);
		expect(start_body).toMatchObject({
			maxDiscoveryDepth: 3,
			limit: 50,
		});
		expect(start_body).not.toHaveProperty('maxDepth');
		expect(result.raw_contents).toEqual([
			{
				url: 'https://example.com/first',
				content: '# First page',
			},
		]);
		expect(result.metadata.failed_urls).toEqual([
			'https://example.com/failed',
		]);
	});

	it('reports failed pages without a URL as unknown instead of the crawl root', async () => {
		fetch_mock
			.mockResolvedValueOnce(
				json_response({ success: true, id: 'crawl-2' }),
			)
			.mockResolvedValueOnce(
				json_response({
					status: 'completed',
					data: [
						{
							markdown: '# First page',
							metadata: {
								sourceURL: 'https://example.com/first',
							},
						},
						{ error: 'blocked' },
					],
				}),
			);

		const promise = new FirecrawlCrawlProvider().process_content(
			'https://example.com',
		);
		await vi.advanceTimersByTimeAsync(5000);
		const result = await promise;

		expect(result.metadata.failed_urls).toEqual(['(unknown url)']);
	});

	const crawl = async (...pages: unknown[]) => {
		fetch_mock.mockResolvedValueOnce(
			json_response({ success: true, id: 'crawl-status' }),
		);
		for (const body of pages)
			fetch_mock.mockResolvedValueOnce(json_response(body));
		const pending = settle(
			new FirecrawlCrawlProvider().process_content(
				'https://example.com',
			),
		);
		await vi.advanceTimersByTimeAsync(5000);
		return pending as Promise<{ result?: any; error?: any }>;
	};
	const page = (name: string, metadata: Record<string, unknown>) => ({
		markdown: `Body of ${name}`,
		metadata: {
			title: name,
			sourceURL: `https://example.com/${name}`,
			creditsUsed: 1,
			...metadata,
		},
	});

	it.each([
		[403, undefined],
		[404, undefined],
		[404, 'Not Found'],
		[429, undefined],
		[500, 'Internal Server Error'],
	])(
		'keeps a page that answered %i (error %j) apart from the usable ones',
		async (statusCode, error) => {
			const { result } = await crawl({
				status: 'completed',
				total: 2,
				completed: 2,
				data: [
					page('missing', { statusCode, error }),
					page('live', { statusCode: 200 }),
				],
			});
			expect(result.raw_contents).toEqual([
				{ url: 'https://example.com/live', content: 'Body of live' },
			]);
			expect(result.content).not.toContain('Body of missing');
			expect(result.metadata).toMatchObject({
				title: 'live',
				successful_extractions: 1,
				returned_pages: 2,
				failed_urls: ['https://example.com/missing'],
				error_documents: [
					{
						url: 'https://example.com/missing',
						status: statusCode,
						content: 'Body of missing',
					},
				],
			});
			expect(get_response_metadata(result)?.usage).toEqual({
				credits: 2,
			});
		},
	);

	it.each([200, 304, '404', null, 404.5, 999])(
		'does not read status %j as a failed page',
		async (statusCode) => {
			const { result } = await crawl({
				status: 'completed',
				data: [page('live', { statusCode })],
			});
			expect(result.metadata.successful_extractions).toBe(1);
			expect(result.metadata.failed_urls).toBeUndefined();
			expect(result.metadata).not.toHaveProperty('error_documents');
		},
	);

	it('checks the status of pages on a continuation too', async () => {
		const { result } = await crawl(
			{
				status: 'completed',
				data: [page('live', { statusCode: 200 })],
				next: 'https://api.firecrawl.dev/v2/crawl/crawl-status?skip=1',
			},
			{
				status: 'completed',
				data: [page('missing', { statusCode: 404 })],
			},
		);
		expect(result.metadata.failed_urls).toEqual([
			'https://example.com/missing',
		]);
		expect(result.metadata.successful_extractions).toBe(1);
	});

	it('fails with its credits when no page answered', async () => {
		const { error } = await crawl({
			status: 'completed',
			creditsUsed: 1,
			data: [page('missing', { statusCode: 404 })],
		});
		expect(error).toMatchObject({
			message: 'All crawled pages failed to extract content',
			details: { cause: 'no_content', job_id: 'crawl-status' },
		});
		expect(get_response_metadata(error)?.usage).toEqual({
			credits: 1,
		});
	});

	it('follows completed crawl pagination while retaining provider totals', async () => {
		fetch_mock.mockImplementationOnce(async () =>
			json_response({ success: true, id: 'paged' }),
		);
		fetch_mock.mockImplementationOnce(async () =>
			json_response({
				status: 'completed',
				total: 2,
				completed: 2,
				data: [
					{
						markdown: 'first',
						metadata: { sourceURL: 'https://example.test/1' },
					},
				],
				next: 'https://api.firecrawl.dev/v2/crawl/paged?skip=1',
			}),
		);
		fetch_mock.mockImplementationOnce(async () =>
			json_response({
				status: 'completed',
				total: 2,
				completed: 2,
				data: [
					{
						markdown: 'second',
						metadata: { sourceURL: 'https://example.test/2' },
					},
				],
				next: null,
			}),
		);
		const promise = new FirecrawlCrawlProvider().process_content(
			'https://example.test',
		);
		await vi.advanceTimersByTimeAsync(5000);
		const result = await promise;
		expect(result.raw_contents?.map((page) => page.content)).toEqual([
			'first',
			'second',
		]);
		expect(result.metadata).toMatchObject({
			total: 2,
			completed: 2,
			returned_pages: 2,
			truncated: false,
			next: null,
		});
		expect(fetch_mock.mock.calls[2][0]).toBe(
			'https://api.firecrawl.dev/v2/crawl/paged?skip=1',
		);
		expect(fetch_mock.mock.calls[2][1].redirect).toBe('manual');
	});

	it.each([
		'https://outside.test/v2/crawl/paged',
		'https://api.firecrawl.dev/v2/agent/paged',
		'https://user:password@api.firecrawl.dev/v2/crawl/paged',
	])(
		'rejects an unsafe continuation %s before sending credentials',
		async (next) => {
			fetch_mock.mockImplementationOnce(async () =>
				json_response({ success: true, id: 'paged' }),
			);
			fetch_mock.mockImplementationOnce(async () =>
				json_response({
					status: 'completed',
					data: [{ markdown: 'first' }],
					next,
				}),
			);
			const promise = new FirecrawlCrawlProvider()
				.process_content('https://example.test')
				.catch((error) => error);
			await vi.advanceTimersByTimeAsync(5000);
			expect(await promise).toMatchObject({
				type: 'PROVIDER_ERROR',
				details: { retryable: false, job_id: 'paged' },
			});
			expect(fetch_mock).toHaveBeenCalledTimes(2);
		},
	);

	it.each(['failed', 'error', 'cancelled', 'processing', 'scraping'])(
		'returns the pages so far on a %s continuation, never as complete',
		async (status) => {
			const next = 'https://api.firecrawl.dev/v2/crawl/paged?skip=1';
			fetch_mock
				.mockResolvedValueOnce(
					json_response({ success: true, id: 'paged' }),
				)
				.mockResolvedValueOnce(
					json_response({
						status: 'completed',
						total: 2,
						completed: 2,
						data: [{ markdown: 'first' }],
						next,
					}),
				)
				.mockResolvedValueOnce(json_response({ status }));
			const promise = new FirecrawlCrawlProvider().process_content(
				'https://example.test',
			);
			await vi.advanceTimersByTimeAsync(5000);
			const result = await promise;
			expect(
				result.raw_contents?.map((page) => page.content),
			).toEqual(['first']);
			expect(result.metadata).toMatchObject({
				truncated: true,
				truncation_reason: 'continuation_failed',
				next,
				job_id: 'paged',
				returned_pages: 1,
			});
			expect(fetch_mock).toHaveBeenCalledTimes(3);
		},
	);

	it('returns the completed pages when a continuation request fails', async () => {
		const next =
			'https://api.firecrawl.dev/v2/crawl/crawl-pg?skip=10';
		fetch_mock.mockImplementationOnce(async () =>
			json_response({ success: true, id: 'crawl-pg' }),
		);
		fetch_mock.mockImplementationOnce(async () =>
			json_response({
				status: 'completed',
				total: 40,
				completed: 40,
				data: [
					{
						markdown: '# page 1',
						metadata: { sourceURL: 'https://example.com/1' },
					},
				],
				next,
			}),
		);
		fetch_mock.mockImplementation(async () =>
			json_response_status({ success: false }, 500),
		);
		const promise = new FirecrawlCrawlProvider().process_content(
			'https://example.com',
		);
		await vi.advanceTimersByTimeAsync(6000);
		const result = await promise;
		expect(result.raw_contents).toEqual([
			{ url: 'https://example.com/1', content: '# page 1' },
		]);
		expect(result.metadata).toMatchObject({
			truncated: true,
			truncation_reason: 'continuation_failed',
			next,
			job_id: 'crawl-pg',
			total: 40,
			completed: 40,
		});
		// A completed job is not cancelled.
		expect(
			fetch_mock.mock.calls.map(([, options]) => options.method),
		).toEqual(['POST', 'GET', 'GET']);
	});

	it('gives continuation pages their own timeout instead of the polling budget', async () => {
		config.processing.firecrawl_crawl.timeout = 10_000;
		fetch_mock.mockImplementationOnce(async () =>
			json_response({ success: true, id: 'paged' }),
		);
		fetch_mock.mockImplementationOnce(async () =>
			json_response({
				status: 'completed',
				data: [{ markdown: 'first' }],
				next: 'https://api.firecrawl.dev/v2/crawl/paged?skip=1',
			}),
		);
		fetch_mock.mockImplementationOnce(
			() =>
				new Promise((resolve) =>
					setTimeout(
						() =>
							resolve(
								json_response({
									status: 'completed',
									data: [{ markdown: 'second' }],
									next: null,
								}),
							),
						8000,
					),
				),
		);
		const promise = new FirecrawlCrawlProvider().process_content(
			'https://example.test',
		);
		// The continuation answers at 13 s, after the 10 s budget.
		await vi.advanceTimersByTimeAsync(13_000);
		const result = await promise;
		expect(result.raw_contents?.map((page) => page.content)).toEqual([
			'first',
			'second',
		]);
		expect(result.metadata).toMatchObject({ truncated: false });
	});

	it('times out a hanging continuation page and keeps the pages so far', async () => {
		fetch_mock.mockImplementationOnce(async () =>
			json_response({ success: true, id: 'paged' }),
		);
		fetch_mock.mockImplementationOnce(async () =>
			json_response({
				status: 'completed',
				data: [{ markdown: 'first' }],
				next: 'https://api.firecrawl.dev/v2/crawl/paged?skip=1',
			}),
		);
		fetch_mock.mockImplementation(
			(_url, options) =>
				new Promise((_resolve, reject) =>
					options.signal.addEventListener('abort', () =>
						reject(options.signal.reason),
					),
				),
		);
		const promise = new FirecrawlCrawlProvider().process_content(
			'https://example.test',
		);
		await vi.advanceTimersByTimeAsync(5000 + 30_000);
		const result = await promise;
		expect(result.metadata).toMatchObject({
			truncated: true,
			truncation_reason: 'continuation_failed',
		});
	});

	it('bounds pagination with an honest continuation instead of claiming completion', async () => {
		fetch_mock.mockImplementationOnce(async () =>
			json_response({ success: true, id: 'paged' }),
		);
		let page = 0;
		fetch_mock.mockImplementation(async () =>
			json_response({
				status: 'completed',
				total: 100,
				completed: 100,
				data: [{ markdown: `page ${++page}` }],
				next: `https://api.firecrawl.dev/v2/crawl/paged?skip=${page}`,
			}),
		);
		const promise = new FirecrawlCrawlProvider().process_content(
			'https://example.test',
		);
		await vi.advanceTimersByTimeAsync(5000);
		const result = await promise;
		expect(result.metadata).toMatchObject({
			total: 100,
			completed: 100,
			returned_pages: 10,
			truncated: true,
			next: 'https://api.firecrawl.dev/v2/crawl/paged?skip=10',
			truncation_reason: 'page_limit',
		});
		expect(fetch_mock).toHaveBeenCalledTimes(11);
	});

	it('times out when the crawl never completes', async () => {
		fetch_mock.mockImplementationOnce(async () =>
			json_response({ success: true, id: 'crawl-3' }),
		);
		fetch_mock.mockImplementation(async () =>
			json_response({ status: 'scraping' }),
		);

		const promise = new FirecrawlCrawlProvider().process_content(
			'https://example.com',
		);
		const rejection = expect(promise).rejects.toMatchObject({
			provider: 'firecrawl_crawl',
			message:
				'Job timed out - try again later or with a smaller scope',
			// The job id survives so a caller can resume or cancel instead
			// of starting a duplicate paid crawl.
			details: {
				job_id: 'crawl-3',
				cause: 'poll_exhausted',
				retryable: false,
			},
		});

		await vi.advanceTimersByTimeAsync(20 * 5000);
		await rejection;
		// One start request, 20 poll attempts, then a remote cancel.
		expect(fetch_mock).toHaveBeenCalledTimes(22);
		const [cancel_url, cancel_options] = fetch_mock.mock.calls[21];
		expect(cancel_url).toBe(
			'https://api.firecrawl.dev/v2/crawl/crawl-3',
		);
		expect(cancel_options.method).toBe('DELETE');
	});

	it('returns pages received so far and cancels the job when polling is exhausted', async () => {
		fetch_mock.mockImplementationOnce(async () =>
			json_response({ success: true, id: 'crawl-4' }),
		);
		fetch_mock.mockImplementation(async (_url, options) =>
			options.method === 'DELETE'
				? json_response({ success: true, status: 'cancelled' })
				: json_response({
						status: 'scraping',
						total: 40,
						completed: 1,
						data: [
							{
								markdown: '# Partial page',
								metadata: { sourceURL: 'https://example.com/a' },
							},
						],
						next: 'https://api.firecrawl.dev/v2/crawl/crawl-4?skip=1',
					}),
		);

		const promise = new FirecrawlCrawlProvider().process_content(
			'https://example.com',
		);
		await vi.advanceTimersByTimeAsync(20 * 5000);
		const result = await promise;

		expect(result.raw_contents).toEqual([
			{ url: 'https://example.com/a', content: '# Partial page' },
		]);
		expect(result.metadata).toMatchObject({
			job_id: 'crawl-4',
			partial: true,
			job_status: 'scraping',
			remote_cancelled: true,
			truncated: true,
			truncation_reason: 'poll_exhausted',
			// Continuation links are meaningless for an unfinished job.
			next: null,
		});
		const methods = fetch_mock.mock.calls.map(
			([, options]) => options.method,
		);
		expect(methods.filter((method) => method === 'DELETE')).toEqual([
			'DELETE',
		]);
		expect(methods.at(-1)).toBe('DELETE');
	});

	describe('when status polling fails', () => {
		const start = (id: string) =>
			fetch_mock.mockImplementationOnce(async () =>
				json_response({ success: true, id }),
			);

		it('keeps polling through a transient status failure', async () => {
			start('crawl-flaky');
			fetch_mock
				.mockResolvedValueOnce(json_response_status({}, 500))
				.mockResolvedValueOnce(json_response({ status: { x: 1 } }))
				.mockResolvedValueOnce(
					json_response({
						status: 'completed',
						data: [{ markdown: 'done' }],
					}),
				);
			const pending = settle(
				new FirecrawlCrawlProvider().process_content(
					'https://example.com',
				),
			);
			await vi.advanceTimersByTimeAsync(15_000);
			expect(await pending).toMatchObject({
				result: { raw_contents: [{ content: 'done' }] },
			});
			expect(methods()).toEqual(['POST', 'GET', 'GET', 'GET']);
		});

		it('ends after three failed polls, cancels the job and keeps its id', async () => {
			start('crawl-500');
			fetch_mock.mockImplementation(async (_url, options) =>
				options.method === 'DELETE'
					? json_response({ success: true })
					: json_response_status(
							{ success: false, error: 'internal' },
							500,
						),
			);
			const pending = settle(
				new FirecrawlCrawlProvider().process_content(
					'https://example.com',
				),
			);
			await vi.advanceTimersByTimeAsync(16_000);
			expect(await pending).toMatchObject({
				error: {
					provider: 'firecrawl_crawl',
					details: {
						status: 500,
						job_id: 'crawl-500',
						retryable: false,
					},
				},
			});
			expect(methods()).toEqual([
				'POST',
				'GET',
				'GET',
				'GET',
				'DELETE',
			]);
			expect(fetch_mock.mock.calls.at(-1)?.[0]).toBe(
				'https://api.firecrawl.dev/v2/crawl/crawl-500',
			);
		});

		it('cancels the job and keeps its id when a status poll is refused', async () => {
			start('crawl-404');
			fetch_mock.mockImplementation(async (_url, options) =>
				options.method === 'DELETE'
					? json_response({ success: true })
					: json_response_status({}, 404),
			);
			const pending = settle(
				new FirecrawlCrawlProvider().process_content(
					'https://example.com',
				),
			);
			await vi.advanceTimersByTimeAsync(6000);
			expect(await pending).toMatchObject({
				error: { details: { status: 404, job_id: 'crawl-404' } },
			});
			expect(methods()).toEqual(['POST', 'GET', 'DELETE']);
		});

		it('does not let a failed cancel mask the original error', async () => {
			start('crawl-500');
			fetch_mock.mockImplementation(async (_url, options) =>
				options.method === 'DELETE'
					? json_response_status({}, 503)
					: json_response_status({}, 500),
			);
			const pending = settle(
				new FirecrawlCrawlProvider().process_content(
					'https://example.com',
				),
			);
			await vi.advanceTimersByTimeAsync(16_000);
			expect(await pending).toMatchObject({
				error: { details: { status: 500, job_id: 'crawl-500' } },
			});
			expect(methods().at(-1)).toBe('DELETE');
		});

		it('returns pages received before the status polls failed', async () => {
			start('crawl-mid');
			fetch_mock
				.mockResolvedValueOnce(
					json_response({
						status: 'scraping',
						total: 10,
						completed: 1,
						data: [
							{
								markdown: '# early page',
								metadata: { sourceURL: 'https://example.com/a' },
							},
						],
					}),
				)
				.mockImplementation(async (_url, options) =>
					options.method === 'DELETE'
						? json_response({ success: true })
						: json_response_status({}, 502),
				);
			const pending = settle(
				new FirecrawlCrawlProvider().process_content(
					'https://example.com',
				),
			);
			await vi.advanceTimersByTimeAsync(21_000);
			const { result } = (await pending) as { result: any };
			expect(result.raw_contents).toEqual([
				{ url: 'https://example.com/a', content: '# early page' },
			]);
			expect(result.metadata).toMatchObject({
				job_id: 'crawl-mid',
				partial: true,
				truncated: true,
				truncation_reason: 'poll_failed',
				remote_cancelled: true,
				next: null,
			});
			expect(methods().at(-1)).toBe('DELETE');
		});

		it('keeps the job id when the budget expires before any status', async () => {
			config.processing.firecrawl_crawl.timeout = 20_000;
			start('crawl-slow');
			fetch_mock.mockImplementation((_url, options) =>
				options.method === 'DELETE'
					? Promise.resolve(json_response({ success: true }))
					: new Promise((_resolve, reject) =>
							options.signal.addEventListener('abort', () =>
								reject(options.signal.reason),
							),
						),
			);
			const pending = settle(
				new FirecrawlCrawlProvider().process_content(
					'https://example.com',
				),
			);
			await vi.advanceTimersByTimeAsync(20_000);
			expect(await pending).toMatchObject({
				error: {
					message: 'Operation timed out',
					details: {
						cause: 'timeout',
						job_id: 'crawl-slow',
						retryable: false,
					},
				},
			});
			expect(methods().at(-1)).toBe('DELETE');
		});
	});

	describe('when the job ends unsuccessfully', () => {
		it.each([
			{ status: 'failed', reason: 'job_failed' },
			{ status: 'error', reason: 'job_failed' },
			{ status: 'cancelled', reason: 'job_cancelled' },
		])(
			'returns the pages a $status job still carries',
			async ({ status, reason }) => {
				fetch_mock
					.mockResolvedValueOnce(
						json_response({ success: true, id: 'crawl-end' }),
					)
					.mockResolvedValueOnce(
						json_response({
							status,
							total: 5,
							completed: 2,
							data: [
								{
									markdown: '# kept',
									metadata: { sourceURL: 'https://example.com/k' },
								},
							],
							next: 'https://api.firecrawl.dev/v2/crawl/crawl-end?skip=1',
						}),
					);
				const pending = settle(
					new FirecrawlCrawlProvider().process_content(
						'https://example.com',
					),
				);
				await vi.advanceTimersByTimeAsync(5000);
				const { result } = (await pending) as { result: any };
				expect(result.raw_contents).toEqual([
					{ url: 'https://example.com/k', content: '# kept' },
				]);
				expect(result.metadata).toMatchObject({
					job_id: 'crawl-end',
					partial: true,
					job_status: status,
					truncated: true,
					truncation_reason: reason,
					remote_cancelled: false,
					next: null,
				});
				// A terminal job needs no cancel.
				expect(methods()).toEqual(['POST', 'GET']);
			},
		);

		it.each(['failed', 'cancelled'])(
			'reports a %s job without pages with its id',
			async (status) => {
				fetch_mock
					.mockResolvedValueOnce(
						json_response({ success: true, id: 'crawl-end' }),
					)
					.mockResolvedValueOnce(json_response({ status }));
				const pending = settle(
					new FirecrawlCrawlProvider().process_content(
						'https://example.com',
					),
				);
				await vi.advanceTimersByTimeAsync(5000);
				expect(await pending).toMatchObject({
					error: {
						type: 'PROVIDER_ERROR',
						message: `Job failed: ${status}`,
						details: { job_id: 'crawl-end', retryable: false },
					},
				});
				expect(methods()).toEqual(['POST', 'GET']);
			},
		);
	});

	it.each([
		{ label: 'no pages', data: [] },
		{ label: 'only failed pages', data: [{ error: 'blocked' }] },
	])(
		'marks a completed crawl with $label as no_content',
		async ({ data }) => {
			fetch_mock
				.mockResolvedValueOnce(
					json_response({ success: true, id: 'crawl-empty' }),
				)
				.mockResolvedValueOnce(
					json_response({ status: 'completed', data }),
				);
			const pending = settle(
				new FirecrawlCrawlProvider().process_content(
					'https://example.com',
				),
			);
			await vi.advanceTimersByTimeAsync(5000);
			expect(await pending).toMatchObject({
				error: {
					type: 'PROVIDER_ERROR',
					details: { cause: 'no_content', retryable: false },
				},
			});
		},
	);

	it('cancels the remote job when the client aborts mid-crawl', async () => {
		fetch_mock.mockImplementationOnce(async () =>
			json_response({ success: true, id: 'crawl-5' }),
		);
		fetch_mock.mockImplementation(async () =>
			json_response({ status: 'scraping' }),
		);
		const client = new AbortController();
		const promise = run_with_request_context(client.signal, () =>
			new FirecrawlCrawlProvider().process_content(
				'https://example.com',
			),
		).catch((error: unknown) => error);

		await vi.advanceTimersByTimeAsync(5000);
		client.abort();
		const error = await promise;

		expect(error).toMatchObject({ name: 'AbortError' });
		// The caller sees the abort immediately; the remote cancel is
		// best-effort and completes just after, so flush pending work.
		await vi.advanceTimersByTimeAsync(10);
		const cancel = fetch_mock.mock.calls.find(
			([, options]) => options.method === 'DELETE',
		);
		expect(cancel?.[0]).toBe(
			'https://api.firecrawl.dev/v2/crawl/crawl-5',
		);
		// The cancel runs outside the aborted request context.
		expect(cancel?.[1].signal.aborted).toBe(false);
	});
});
