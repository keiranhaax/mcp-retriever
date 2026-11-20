import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { run_with_request_context } from '../../../common/request_context.js';
import { config } from '../../../config/env.js';
import { FirecrawlScrapeProvider } from './index.js';

const fetch_mock = vi.fn();
const previous = { ...config.processing.firecrawl_scrape };

const ok = (markdown: string) =>
	new Response(
		JSON.stringify({ success: true, data: { markdown } }),
		{ status: 200 },
	);
const page = (url: string) => `page ${url}`;
const body_url = (init: RequestInit) =>
	JSON.parse(init.body as string).url as string;
const urls = (...paths: string[]) =>
	paths.map((path) => `https://example.test/${path}`);
// Resolves after `ms`, or rejects with the signal's reason on abort.
const after = (
	ms: number,
	init: RequestInit,
	response: () => Response,
) =>
	new Promise<Response>((resolve, reject) => {
		const timer = setTimeout(() => resolve(response()), ms);
		init.signal?.addEventListener('abort', () => {
			clearTimeout(timer);
			reject(init.signal?.reason);
		});
	});
const hang = (init: RequestInit) =>
	new Promise<Response>((_resolve, reject) => {
		init.signal?.addEventListener('abort', () =>
			reject(init.signal?.reason),
		);
	});
const settle = <T>(promise: Promise<T>) =>
	promise.then(
		(result) => ({ result }),
		(error: any) => ({ error }),
	);

describe('FirecrawlScrapeProvider batches', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		config.processing.firecrawl_scrape.api_key = 'fc-test-key';
		config.processing.firecrawl_scrape.base_url =
			'https://api.firecrawl.dev/v2/scrape';
	});
	afterEach(() => {
		Object.assign(config.processing.firecrawl_scrape, previous);
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it.each([
		{ status: 400, kind: 'bad_request' },
		{ status: 403, kind: 'blocked' },
		{ status: 404, kind: 'not_found' },
		{ status: 410, kind: 'not_found' },
		{ status: 408, kind: 'timeout' },
		{ status: 500, kind: 'upstream_error' },
		{ status: 502, kind: 'upstream_error' },
		{ status: 503, kind: 'upstream_error' },
	])(
		'keeps the other pages when one URL answers HTTP $status',
		async ({ status, kind }) => {
			fetch_mock.mockImplementation(async (_url, init) => {
				const url = body_url(init);
				if (url.endsWith('/bad'))
					return new Response(
						JSON.stringify({
							success: false,
							error: 'private-provider-echo',
						}),
						{ status },
					);
				return ok(page(url));
			});
			const [a, bad, c] = urls('a', 'bad', 'c');
			const result =
				await new FirecrawlScrapeProvider().process_content([
					a,
					bad,
					c,
				]);
			expect(result.raw_contents).toEqual([
				{ url: a, content: page(a) },
				{ url: c, content: page(c) },
			]);
			expect(result.metadata).toMatchObject({
				failed_urls: [bad],
				failed: [{ url: bad, kind }],
				urls_processed: 3,
				successful_extractions: 2,
			});
			expect(JSON.stringify(result)).not.toContain('private-');
			expect(fetch_mock).toHaveBeenCalledTimes(3);
		},
	);

	it.each([
		{
			label: 'a network error',
			kind: 'network',
			respond: async () => {
				throw new TypeError('fetch failed');
			},
		},
		{
			label: 'an empty document',
			kind: 'no_content',
			respond: async () => Response.json({ success: true, data: {} }),
		},
		{
			label: 'no document at all',
			kind: 'no_content',
			respond: async () => Response.json({ success: true }),
		},
		{
			label: 'an unsuccessful HTTP 200 envelope',
			kind: 'upstream_error',
			respond: async () =>
				Response.json({ success: false, error: 'private-echo' }),
		},
	])(
		'keeps the other pages when one URL fails with $label',
		async ({ kind, respond }) => {
			fetch_mock.mockImplementation(async (_url, init) => {
				const url = body_url(init);
				return url.endsWith('/bad') ? respond() : ok(page(url));
			});
			const [a, bad] = urls('a', 'bad');
			const result =
				await new FirecrawlScrapeProvider().process_content([a, bad]);
			expect(result.raw_contents).toEqual([
				{ url: a, content: page(a) },
			]);
			expect(result.metadata.failed).toEqual([{ url: bad, kind }]);
			expect(JSON.stringify(result)).not.toContain('private-');
		},
	);

	it.each([401, 402])(
		'stops the whole batch on systemic HTTP %s',
		async (status) => {
			fetch_mock.mockImplementation(
				async () => new Response('{}', { status }),
			);
			await expect(
				new FirecrawlScrapeProvider().process_content(
					Array.from(
						{ length: 20 },
						(_, i) => `https://example.test/${i}`,
					),
				),
			).rejects.toMatchObject({ details: { status } });
			expect(fetch_mock).toHaveBeenCalledTimes(4);
		},
	);

	it('stops the batch when the request budget runs out and keeps the pages read', async () => {
		fetch_mock.mockImplementation(async (_url, init) =>
			ok(page(body_url(init))),
		);
		const outcome = await settle(
			run_with_request_context(
				undefined,
				() =>
					new FirecrawlScrapeProvider().process_content(
						urls('a', 'b', 'c', 'd', 'e', 'f'),
					),
				{ http_budget: { limit: 2, used: 0 } },
			),
		);
		expect(outcome).toMatchObject({
			result: {
				raw_contents: urls('a', 'b').map((url) => ({
					url,
					content: page(url),
				})),
				metadata: {
					failed: urls('c', 'd', 'e', 'f').map((url) => ({
						url,
						kind: 'stopped',
					})),
					warnings: [
						'Scrape batch stopped early by a local limit: 4 of 6 URLs were not read. Retry the URLs listed in metadata.failed with kind rate_limited or stopped.',
					],
				},
			},
		});
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	});

	it('still throws the stop when no page was read', async () => {
		fetch_mock.mockImplementation(async (_url, init) =>
			ok(page(body_url(init))),
		);
		const outcome = await settle(
			run_with_request_context(
				undefined,
				() =>
					new FirecrawlScrapeProvider().process_content(
						urls('a', 'b', 'c'),
					),
				{ http_budget: { limit: 0, used: 0 } },
			),
		);
		expect(outcome).toMatchObject({
			error: { details: { cause: 'request_budget' } },
		});
		expect(fetch_mock).not.toHaveBeenCalled();
	});

	it('throws the upstream status when every URL fails with a 5xx', async () => {
		fetch_mock.mockImplementation(async (_url, init) =>
			body_url(init).endsWith('/a')
				? new Response('{}', { status: 500 })
				: new Response('{}', { status: 503 }),
		);
		const outcome = await settle(
			new FirecrawlScrapeProvider().process_content(urls('a', 'b')),
		);
		expect(outcome).toMatchObject({
			error: {
				type: 'PROVIDER_ERROR',
				details: { status: expect.any(Number) },
			},
		});
		expect([500, 503]).toContain(
			(outcome as { error: any }).error.details.status,
		);
	});

	it.each([
		{ label: 'not-found pages', statuses: [404, 404], body: '{}' },
		{ label: 'mixed failures', statuses: [500, 404], body: '{}' },
		{
			label: 'blocked pages',
			statuses: [403, 403],
			// A site refusal, not an access problem of the key.
			body: JSON.stringify({
				error: 'This website is no longer supported',
			}),
		},
	])(
		'reports no_content when every URL fails with $label',
		async ({ statuses, body }) => {
			const targets = urls('a', 'b');
			fetch_mock.mockImplementation(
				async (_url, init) =>
					new Response(body, {
						status: statuses[targets.indexOf(body_url(init))],
					}),
			);
			await expect(
				new FirecrawlScrapeProvider().process_content(targets),
			).rejects.toMatchObject({
				type: 'PROVIDER_ERROR',
				details: { cause: 'no_content', retryable: false },
			});
			expect(fetch_mock).toHaveBeenCalledTimes(2);
		},
	);

	it('rethrows the entitlement error when the key may read no URL', async () => {
		fetch_mock.mockImplementation(
			async () => new Response('{}', { status: 403 }),
		);
		await expect(
			new FirecrawlScrapeProvider().process_content(urls('a', 'b')),
		).rejects.toMatchObject({
			type: 'ENTITLEMENT_REQUIRED',
			details: { status: 403 },
		});
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ status: 403, type: 'ENTITLEMENT_REQUIRED' },
		{ status: 404, type: 'API_ERROR' },
		{ status: 500, type: 'PROVIDER_ERROR' },
		{ status: 503, type: 'PROVIDER_ERROR' },
	])(
		'surfaces the typed error of a single URL on HTTP $status',
		async ({ status, type }) => {
			fetch_mock.mockResolvedValue(new Response('{}', { status }));
			await expect(
				new FirecrawlScrapeProvider().process_content(
					'https://example.test/one',
				),
			).rejects.toMatchObject({ type, details: { status } });
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);

	it('gives a large batch a deadline that scales with the work', async () => {
		vi.useFakeTimers();
		fetch_mock.mockImplementation((_url, init) =>
			after(25_000, init, () => ok('slow page')),
		);
		const targets = Array.from(
			{ length: 12 },
			(_, i) => `https://example.test/${i}`,
		);
		const pending = settle(
			new FirecrawlScrapeProvider().process_content(targets),
		);
		// Three waves of four 25 s scrapes outlast the 60 s request timeout.
		await vi.advanceTimersByTimeAsync(75_000);
		const outcome = await pending;
		expect(outcome).toMatchObject({
			result: { metadata: { successful_extractions: 12 } },
		});
		expect(fetch_mock).toHaveBeenCalledTimes(12);
	});

	it('returns the finished pages when the five-minute batch cap expires', async () => {
		vi.useFakeTimers();
		config.processing.firecrawl_scrape.timeout = 200_000;
		const targets = Array.from(
			{ length: 9 },
			(_, i) => `https://example.test/${i}`,
		);
		fetch_mock.mockImplementation((_url, init) =>
			targets.indexOf(body_url(init)) < 4
				? after(190_000, init, () => ok(page(body_url(init))))
				: hang(init),
		);
		const pending = settle(
			new FirecrawlScrapeProvider().process_content(targets),
		);
		await vi.advanceTimersByTimeAsync(299_999);
		expect(fetch_mock).toHaveBeenCalledTimes(8);
		await vi.advanceTimersByTimeAsync(1);
		const { result } = (await pending) as { result: any };
		expect(result.raw_contents).toEqual(
			targets.slice(0, 4).map((url) => ({ url, content: page(url) })),
		);
		// Four scrapes were cut off in flight; the ninth never started.
		expect(result.metadata.failed).toEqual(
			targets.slice(4).map((url) => ({ url, kind: 'timeout' })),
		);
		expect(result.metadata.failed_urls).toEqual(targets.slice(4));
		expect(fetch_mock).toHaveBeenCalledTimes(8);
		expect(
			fetch_mock.mock.calls
				.slice(4)
				.every(([, init]) => init.signal.aborted),
		).toBe(true);
	});

	it('throws the timeout when the batch cap expires before any page', async () => {
		vi.useFakeTimers();
		config.processing.firecrawl_scrape.timeout = 200_000;
		fetch_mock.mockImplementation((_url, init) => hang(init));
		const pending = settle(
			new FirecrawlScrapeProvider().process_content(
				Array.from(
					{ length: 8 },
					(_, i) => `https://example.test/${i}`,
				),
			),
		);
		await vi.advanceTimersByTimeAsync(300_000);
		expect(await pending).toMatchObject({
			error: {
				message: 'Operation timed out',
				details: { cause: 'timeout', retryable: false },
			},
		});
		expect(fetch_mock).toHaveBeenCalledTimes(8);
	});

	it('still propagates client cancellation instead of a partial result', async () => {
		vi.useFakeTimers();
		fetch_mock.mockImplementation((_url, init) =>
			body_url(init).endsWith('/a')
				? Promise.resolve(ok('fast'))
				: hang(init),
		);
		const client = new AbortController();
		const pending = settle(
			run_with_request_context(client.signal, () =>
				new FirecrawlScrapeProvider().process_content(
					urls('a', 'b', 'c'),
				),
			),
		);
		await vi.advanceTimersByTimeAsync(10);
		client.abort();
		expect(await pending).toMatchObject({
			error: { name: 'AbortError' },
		});
	});

	it('scrapes a duplicate URL once and maps it to every position', async () => {
		fetch_mock.mockImplementation(async (_url, init) => {
			const url = body_url(init);
			return url.endsWith('/bad')
				? new Response('{}', { status: 404 })
				: ok(page(url));
		});
		const [a, b, bad] = urls('a', 'b', 'bad');
		const result =
			await new FirecrawlScrapeProvider().process_content([
				a,
				bad,
				a,
				b,
				bad,
			]);
		expect(fetch_mock).toHaveBeenCalledTimes(3);
		expect(result.raw_contents).toEqual([
			{ url: a, content: page(a) },
			{ url: a, content: page(a) },
			{ url: b, content: page(b) },
		]);
		expect(result.metadata).toMatchObject({
			urls_processed: 5,
			successful_extractions: 3,
			failed_urls: [bad, bad],
			failed: [
				{ url: bad, kind: 'not_found' },
				{ url: bad, kind: 'not_found' },
			],
		});
	});

	it('treats one URL given twice as a single URL', async () => {
		fetch_mock.mockResolvedValue(new Response('{}', { status: 404 }));
		const [a] = urls('a');
		await expect(
			new FirecrawlScrapeProvider().process_content([a, a]),
		).rejects.toMatchObject({ details: { status: 404 } });
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ label: 'an empty document', data: {} },
		{ label: 'no document', data: undefined },
	])(
		'marks a single URL with $label as no_content',
		async ({ data }) => {
			fetch_mock.mockResolvedValue(
				Response.json({ success: true, data }),
			);
			await expect(
				new FirecrawlScrapeProvider().process_content(
					'https://example.test/one',
				),
			).rejects.toMatchObject({
				type: 'PROVIDER_ERROR',
				details: { cause: 'no_content', retryable: false },
			});
		},
	);
	it('reads every page of a batch when optional fields are null', async () => {
		const targets = urls('p0', 'p1', 'p2', 'p3', 'p4', 'p5');
		fetch_mock.mockImplementation(async (_url, init) => {
			const url = body_url(init);
			return Response.json({
				success: true,
				error: null,
				data: {
					markdown: page(url),
					...(url === targets[1]
						? {
								summary: null,
								html: null,
								rawHtml: null,
								screenshot: null,
								links: null,
							}
						: {}),
				},
			});
		});
		const result =
			await new FirecrawlScrapeProvider().process_content(targets);
		expect(result.raw_contents?.map((item) => item.url)).toEqual(
			targets,
		);
		expect(result.metadata).not.toHaveProperty('failed');
		expect(result.metadata).not.toHaveProperty('warnings');
		expect(fetch_mock).toHaveBeenCalledTimes(6);
	});

	it('names a response that failed validation as the reason a batch stopped', async () => {
		const [a, bad, c] = urls('a', 'bad', 'c');
		fetch_mock.mockImplementation(async (_url, init) =>
			body_url(init) === bad
				? Response.json({ success: true, data: { markdown: 7 } })
				: ok(page(body_url(init))),
		);
		const result =
			await new FirecrawlScrapeProvider().process_content([
				a,
				bad,
				c,
			]);
		expect(result.metadata.warnings).toEqual([
			expect.stringMatching(
				/^Scrape batch stopped early because a provider response failed validation: /,
			),
		]);
		expect(JSON.stringify(result.metadata.warnings)).not.toContain(
			'refused',
		);
	});
});
