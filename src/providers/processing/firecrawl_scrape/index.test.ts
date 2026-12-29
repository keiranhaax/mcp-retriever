import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../../../config/env.js';
import { FirecrawlScrapeProvider } from './index.js';

const fetch_mock = vi.fn();
const previous_api_key = config.processing.firecrawl_scrape.api_key;
const previous_base_url = config.processing.firecrawl_scrape.base_url;

describe('FirecrawlScrapeProvider', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.processing.firecrawl_scrape.api_key = 'fc-test-key';
		config.processing.firecrawl_scrape.base_url =
			'https://api.firecrawl.dev/v2/scrape';
	});

	afterEach(() => {
		config.processing.firecrawl_scrape.api_key = previous_api_key;
		config.processing.firecrawl_scrape.base_url = previous_base_url;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('sanitizes document controls before returning any representation', async () => {
		const url = 'https://example.com/docs?token=syntax&q=a%2Bb#math';
		const markdown =
			'# token\n\n~~~js\nconst api_key = "example";\n~~~\n$E=mc^2$ [1]';
		const extracted = {
			token: 'source-token',
			api_key: 'documented-example',
			nested: { headers: { authorization: 'source-example' } },
		};
		const controls = {
			headers: { authorization: 'CONTROL_CANARY' },
			config: { nested: { api_key: 'CONTROL_CANARY' } },
			rawError: { message: 'CONTROL_CANARY' },
		};
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					success: true,
					data: {
						markdown,
						json: extracted,
						llm_extraction: extracted,
						links: [url],
						screenshot: 'https://example.com/image.png?width=800',
						metadata: {
							title: 'API token reference',
							sourceURL: url,
							statusCode: 200,
							scrapeId: 'scrape-1',
							creditsUsed: 1,
							...controls,
						},
						warning: 'Authorization: Bearer CONTROL_CANARY',
						...controls,
						documents: [{ config: controls }],
					},
				}),
			),
		);
		const result =
			await new FirecrawlScrapeProvider().process_content(url);
		expect(JSON.stringify(result)).not.toContain('CONTROL_CANARY');
		expect(result.content).toBe(markdown);
		expect(result.raw_contents).toEqual([{ url, content: markdown }]);
		// The promoted markdown lives in content/raw_contents only.
		expect(result.metadata.documents).toEqual([
			{
				url,
				content_format: 'markdown',
				json: extracted,
				llm_extraction: extracted,
				links: [url],
				screenshot: 'https://example.com/image.png?width=800',
				metadata: {
					title: 'API token reference',
					sourceURL: url,
					statusCode: 200,
					scrapeId: 'scrape-1',
					creditsUsed: 1,
				},
				warning: 'Provider reported a scrape warning',
			},
		]);
	});

	it.each(['200', -1, 200.5, 1e100, { token: 'CONTROL_CANARY' }])(
		'discards malformed numeric scrape controls: %j',
		async (value) => {
			fetch_mock.mockResolvedValue(
				new Response(
					JSON.stringify({
						success: true,
						data: {
							markdown: 'Actual source',
							metadata: {
								statusCode: value,
								creditsUsed: value,
								scrapeId: 'x'.repeat(129),
							},
							warning: { error: { config: 'CONTROL_CANARY' } },
						},
					}),
				),
			);
			const result =
				await new FirecrawlScrapeProvider().process_content(
					'https://example.com',
				);
			expect(result.content).toBe('Actual source');
			expect(result.metadata.documents).toEqual([
				{
					url: 'https://example.com',
					content_format: 'markdown',
					metadata: {},
					warning: 'Provider reported a scrape warning',
				},
			]);
		},
	);

	it.each(['answer', 'highlights'])(
		'preserves nullable %s without fabricating page content',
		async (field) => {
			fetch_mock.mockResolvedValue(
				new Response(
					JSON.stringify({ success: true, data: { [field]: null } }),
				),
			);
			const result =
				await new FirecrawlScrapeProvider().process_content(
					'https://example.com',
					'basic',
					field === 'answer'
						? { question: 'Why?' }
						: { highlights_query: 'pricing' },
				);
			expect(result.content).toBe('');
			expect(result.metadata.documents).toEqual([
				{ url: 'https://example.com', [field]: null },
			]);
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);

	it('keeps the default markdown scrape body', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					success: true,
					data: {
						markdown: 'Default markdown',
						metadata: { title: 'Example' },
					},
				}),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				},
			),
		);

		const provider = new FirecrawlScrapeProvider();
		const result = await provider.process_content(
			'https://example.com',
		);

		const body = JSON.parse(fetch_mock.mock.calls[0][1].body);
		expect(body).toEqual({
			url: 'https://example.com',
			formats: ['markdown'],
			onlyMainContent: true,
		});
		expect(result.content).toBe('Default markdown');
		expect(result.metadata).toMatchObject({
			title: 'Example',
			urls_processed: 1,
			successful_extractions: 1,
		});
	});

	it('sends lockdown and cache controls when requested', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					success: true,
					data: { markdown: 'Cached markdown' },
				}),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				},
			),
		);

		const provider = new FirecrawlScrapeProvider();
		await provider.process_content(
			'https://example.com',
			'advanced',
			{
				lockdown: true,
				maxAge: 1000,
				minAge: 1,
				storeInCache: false,
				removeBase64Images: true,
			},
		);

		const body = JSON.parse(fetch_mock.mock.calls[0][1].body);
		expect(body).toMatchObject({
			lockdown: true,
			maxAge: 1000,
			minAge: 1,
			storeInCache: false,
			removeBase64Images: true,
		});
		expect(body.waitFor).toBeUndefined();
	});

	it('maps question and highlights options into Firecrawl format objects', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({ success: true, data: { answer: 'Answer' } }),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				},
			),
		);

		const provider = new FirecrawlScrapeProvider();
		await provider.process_content('https://example.com', 'basic', {
			question: 'What does this page say?',
		});
		expect(
			JSON.parse(fetch_mock.mock.calls[0][1].body).formats,
		).toEqual([
			{ type: 'question', question: 'What does this page say?' },
		]);

		fetch_mock.mockClear();
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					success: true,
					data: { highlights: 'Key sentence' },
				}),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				},
			),
		);
		await provider.process_content('https://example.com', 'basic', {
			highlights_query: 'pricing',
		});
		expect(
			JSON.parse(fetch_mock.mock.calls[0][1].body).formats,
		).toEqual([{ type: 'highlights', query: 'pricing' }]);
	});

	it('parses a document scrape returned as markdown with document metadata', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					success: true,
					data: {
						markdown: '# Annual report\n\nDocument body.',
						metadata: {
							title: 'Annual report',
							sourceURL: 'https://example.com/report.pdf',
							statusCode: 200,
							contentType: 'application/pdf',
						},
					},
				}),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				},
			),
		);

		const result =
			await new FirecrawlScrapeProvider().process_content(
				'https://example.com/report.pdf',
			);

		expect(result.content).toBe('# Annual report\n\nDocument body.');
		expect(result.metadata).toMatchObject({
			title: 'Annual report',
			urls_processed: 1,
			successful_extractions: 1,
		});
		expect(result.raw_contents).toEqual([
			{
				url: 'https://example.com/report.pdf',
				content: '# Annual report\n\nDocument body.',
			},
		]);
	});

	it('rejects conflicting scrape options before calling Firecrawl', async () => {
		const provider = new FirecrawlScrapeProvider();
		await expect(
			provider.process_content('https://example.com', 'basic', {
				question: 'Question?',
				highlights_query: 'query',
			}),
		).rejects.toThrow(
			'question and highlights_query cannot both be set',
		);
		await expect(
			provider.process_content('https://example.com', 'basic', {
				zeroDataRetention: true,
				storeInCache: true,
			}),
		).rejects.toThrow(
			'storeInCache cannot be true when zeroDataRetention is enabled',
		);
		await expect(
			provider.process_content('https://example.com', 'basic', {
				zeroDataRetention: true,
				onlyCleanContent: true,
			}),
		).rejects.toThrow(
			'onlyCleanContent is not supported with zeroDataRetention',
		);
		expect(fetch_mock).not.toHaveBeenCalled();
	});

	it.each([
		{ formats: [{ type: 'json' }], data: { json: null } },
		{ formats: [{ type: 'json' }], data: { json: false } },
		{ formats: [{ type: 'json' }], data: { json: 0 } },
		{
			formats: ['screenshot'],
			data: { screenshot: 'https://images.test/page.png' },
		},
		{
			formats: ['markdown', 'screenshot', { type: 'json' }],
			data: {
				markdown: '# Page',
				screenshot: 'https://images.test/page.png',
				json: { items: [null, { active: false }] },
			},
		},
	])(
		'preserves every requested representation: $formats',
		async ({ formats, data }) => {
			fetch_mock.mockImplementation(
				async () =>
					new Response(JSON.stringify({ success: true, data })),
			);
			const result =
				await new FirecrawlScrapeProvider().process_content(
					'https://example.test',
					'basic',
					{ formats },
				);
			// A string representation promoted into `content` is not
			// stored a second time; structured json and screenshots stay.
			const { markdown, ...retained } = data as {
				markdown?: string;
			};
			expect(result.metadata.documents).toEqual([
				{
					url: 'https://example.test',
					...retained,
					...(markdown ? { content_format: 'markdown' } : {}),
				},
			]);
			expect(result.content.length).toBeGreaterThan(0);
			if (markdown) expect(result.content).toBe(markdown);
		},
	);

	it('rejects unsupported formats instead of charging for discarded data', async () => {
		await expect(
			new FirecrawlScrapeProvider().process_content(
				'https://example.test',
				'basic',
				{ formats: ['unsupported-format'] },
			),
		).rejects.toMatchObject({ type: 'INVALID_INPUT' });
		expect(fetch_mock).not.toHaveBeenCalled();
	});

	it('rejects formats combined with shortcut questions rather than replacing formats', async () => {
		await expect(
			new FirecrawlScrapeProvider().process_content(
				'https://example.test',
				'basic',
				{ formats: ['screenshot'], question: 'Why?' },
			),
		).rejects.toMatchObject({ type: 'INVALID_INPUT' });
		expect(fetch_mock).not.toHaveBeenCalled();
	});

	it('stops the queue after a fatal response and keeps the pages in flight', async () => {
		vi.useFakeTimers();
		try {
			fetch_mock.mockImplementationOnce(
				async () =>
					new Response(JSON.stringify({ success: 'malformed' })),
			);
			fetch_mock.mockImplementation(
				() =>
					new Promise((resolve) =>
						setTimeout(
							() =>
								resolve(
									new Response(
										JSON.stringify({
											success: true,
											data: { markdown: 'late' },
										}),
									),
								),
							50,
						),
					),
			);
			const pending = new FirecrawlScrapeProvider().process_content(
				Array.from(
					{ length: 20 },
					(_, i) => `https://example.test/${i}`,
				),
			);
			await vi.advanceTimersByTimeAsync(1000);
			const result = await pending;
			// The three scrapes already sent finish; nothing new is sent.
			expect(fetch_mock).toHaveBeenCalledTimes(4);
			expect(
				result.raw_contents?.map((item) => item.content),
			).toEqual(['late', 'late', 'late']);
			expect(result.metadata.failed).toEqual(
				[0, ...Array.from({ length: 16 }, (_, i) => i + 4)].map(
					(i) => ({
						url: `https://example.test/${i}`,
						kind: 'stopped',
					}),
				),
			);
			expect(
				fetch_mock.mock.calls.some(
					([, options]) => options.signal.aborted,
				),
			).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('stops queued paid requests on 429 and retains Retry-After', async () => {
		vi.useFakeTimers();
		try {
			const reset_time = new Date(Date.now() + 60000);
			fetch_mock.mockImplementation(
				async () =>
					new Response('{}', {
						status: 429,
						headers: { 'Retry-After': '60' },
					}),
			);
			const pending = new FirecrawlScrapeProvider()
				.process_content(
					Array.from(
						{ length: 20 },
						(_, i) => `https://example.test/${i}`,
					),
				)
				.catch((error: unknown) => error);
			await vi.advanceTimersByTimeAsync(1);
			expect(fetch_mock).toHaveBeenCalledTimes(4);
			expect(await pending).toMatchObject({
				type: 'RATE_LIMIT',
				details: { status: 429, reset_time },
			});
			await vi.advanceTimersByTimeAsync(60000);
			// No paid request is queued after the 429; the four already
			// sent were answered, not abandoned.
			expect(fetch_mock).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it('stops the queue on HTTP 401', async () => {
		fetch_mock.mockImplementation(
			async () => new Response('{}', { status: 401 }),
		);
		await expect(
			new FirecrawlScrapeProvider().process_content(
				Array.from(
					{ length: 20 },
					(_, i) => `https://example.test/${i}`,
				),
			),
		).rejects.toMatchObject({ details: { status: 401 } });
		expect(fetch_mock).toHaveBeenCalledTimes(4);
	});

	it.each([403, 404])(
		'treats HTTP %s as a per-URL failure and finishes the queue',
		async (status) => {
			// A page-level refusal, not an access problem of the key.
			fetch_mock.mockImplementation(
				async () =>
					new Response(
						JSON.stringify({
							error: 'This website is no longer supported',
						}),
						{ status },
					),
			);
			await expect(
				new FirecrawlScrapeProvider().process_content(
					Array.from(
						{ length: 20 },
						(_, i) => `https://example.test/${i}`,
					),
				),
			).rejects.toMatchObject({
				details: { cause: 'no_content', retryable: false },
			});
			expect(fetch_mock).toHaveBeenCalledTimes(20);
		},
	);

	it('never logs URLs or upstream messages on scrape failure', async () => {
		const log = vi
			.spyOn(console, 'error')
			.mockImplementation(() => {});
		fetch_mock.mockImplementation(
			async () =>
				new Response(
					JSON.stringify({ success: false, error: 'private-echo' }),
				),
		);
		await expect(
			new FirecrawlScrapeProvider().process_content(
				'https://example.test/?token=private-url',
			),
		).rejects.toBeInstanceOf(Error);
		expect(JSON.stringify(log.mock.calls)).not.toContain('private-');
	});

	it('does not automatically repeat a paid scrape after provider failure', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		fetch_mock.mockResolvedValue(
			new Response('temporary failure', { status: 503 }),
		);

		// A single URL keeps its typed upstream error, status included.
		await expect(
			new FirecrawlScrapeProvider().process_content(
				'https://example.com',
			),
		).rejects.toMatchObject({
			type: 'PROVIDER_ERROR',
			details: { status: 503 },
		});
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	});

	it.each([403, 404, 410, 429, 500])(
		'does not replay a target %i inside a successful scrape',
		async (statusCode) => {
			vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1000000');
			const url = 'https://example.test/' + statusCode;
			const read = () =>
				new FirecrawlScrapeProvider().process_content(url);
			try {
				fetch_mock
					.mockResolvedValueOnce(
						Response.json({
							success: true,
							data: { markdown: 'error', metadata: { statusCode } },
						}),
					)
					.mockResolvedValueOnce(
						Response.json({
							success: true,
							data: {
								markdown: 'recovered',
								metadata: { statusCode: 200 },
							},
						}),
					);
				await read();
				expect((await read()).content).toContain('recovered');
				await read();
				expect(fetch_mock).toHaveBeenCalledTimes(2);
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);
	it('skips blank markdown and preserves the target status of an empty failure', async () => {
		const url = 'https://example.test/docs';
		const read = () =>
			new FirecrawlScrapeProvider().process_content(url);
		fetch_mock
			.mockResolvedValueOnce(
				Response.json({
					success: true,
					data: { markdown: '  ', html: '<p>body</p>' },
				}),
			)
			.mockResolvedValueOnce(
				Response.json({
					success: true,
					data: { markdown: '  ', metadata: { statusCode: 429 } },
				}),
			);
		expect((await read()).content).toContain('<p>body</p>');
		await expect(read()).rejects.toMatchObject({
			details: { cause: 'no_content', target_status: 429 },
		});
	});
});
