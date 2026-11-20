import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { public_error_metadata } from '../../../common/errors.js';
import { ErrorType } from '../../../common/types.js';
import { config } from '../../../config/env.js';
import { FirecrawlExtractProvider } from './index.js';

const fetch_mock = vi.fn();
const previous_api_key = config.processing.firecrawl_extract.api_key;
const previous_base_url =
	config.processing.firecrawl_extract.base_url;

const json_response = (body: unknown) =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: { 'Content-Type': 'application/json' },
	});

describe('FirecrawlExtractProvider', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		vi.useFakeTimers();
		config.processing.firecrawl_extract.api_key = 'fc-test-key';
		config.processing.firecrawl_extract.base_url =
			'https://api.firecrawl.dev/v1/extract';
	});

	afterEach(() => {
		config.processing.firecrawl_extract.api_key = previous_api_key;
		config.processing.firecrawl_extract.base_url = previous_base_url;
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('accepts structured extraction records without status success', async () => {
		fetch_mock
			.mockResolvedValueOnce(
				json_response({ success: true, id: 'extract-1' }),
			)
			.mockResolvedValueOnce(
				json_response({
					id: 'extract-1',
					status: 'completed',
					data: {
						title: 'Extracted title',
						tags: ['a', 'b'],
						author: { name: 'Author' },
					},
				}),
			);

		const promise = new FirecrawlExtractProvider().process_content(
			'https://extract.test',
		);
		await vi.advanceTimersByTimeAsync(3000);
		const result = await promise;

		expect(result).toMatchObject({
			content: expect.stringContaining('Extracted title'),
			metadata: { title: 'Extracted title' },
			source_provider: 'firecrawl_extract',
		});
		expect(result.metadata.structured_data).toEqual({
			title: 'Extracted title',
			tags: ['a', 'b'],
			author: { name: 'Author' },
		});
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	});

	describe('extraction prompt', () => {
		const prompt_sent = async (
			extract_depth: 'basic' | 'advanced',
			options?: Record<string, unknown>,
		) => {
			fetch_mock
				.mockResolvedValueOnce(
					json_response({ success: true, id: 'extract-prompt' }),
				)
				.mockResolvedValueOnce(
					json_response({ status: 'completed', data: { a: 1 } }),
				);
			const promise = new FirecrawlExtractProvider().process_content(
				'https://extract.test',
				extract_depth,
				options,
			);
			await vi.advanceTimersByTimeAsync(3000);
			await promise;
			return JSON.parse(fetch_mock.mock.calls[0][1].body).prompt;
		};

		it.each(['basic', 'advanced'] as const)(
			'uses the caller instruction at %s depth',
			async (extract_depth) => {
				expect(
					await prompt_sent(extract_depth, {
						query: 'List every price on the page',
					}),
				).toBe('List every price on the page');
			},
		);

		it.each([
			['no options', undefined],
			['no query', {}],
			['an empty query', { query: '' }],
			['a blank query', { query: '   ' }],
			['a non-string query', { query: 42 }],
		])('keeps the fixed prompts with %s', async (_label, options) => {
			expect(await prompt_sent('basic', options)).toBe(
				'Extract the main content, title, and author from this page. Summarize the key information.',
			);
			fetch_mock.mockReset();
			expect(await prompt_sent('advanced', options)).toMatch(
				/^Extract all relevant information from this page/,
			);
		});
	});

	it.each([
		null,
		false,
		0,
		'text',
		[null, false, 42, { nested: { ok: true } }],
		{
			title: 'A',
			price: 42,
			available: true,
			items: [null],
			nested: { deep: { value: 1 } },
		},
	])('preserves arbitrary JSON output: %j', async (data) => {
		fetch_mock.mockImplementationOnce(async () =>
			json_response({ success: true, id: 'json-job' }),
		);
		fetch_mock.mockImplementationOnce(async () =>
			json_response({ status: 'completed', data }),
		);
		const result = new FirecrawlExtractProvider()
			.process_content('https://example.test')
			.catch((error) => error);
		await vi.advanceTimersByTimeAsync(3000);
		const output = await result;
		expect(output.metadata?.structured_data).toEqual(data);
		expect(output.content).toContain(JSON.stringify(data, null, 2));
	});

	it.each([
		'../agent/other',
		'job?redirect=/agent/other#fragment',
		'%2e%2e%2fagent%2fother',
		'.',
		'..',
		'',
	])('rejects unsafe status job ID %j before polling', async (id) => {
		fetch_mock
			.mockResolvedValueOnce(json_response({ success: true, id }))
			.mockResolvedValueOnce(
				json_response({
					status: 'completed',
					data: { ok: true },
				}),
			);
		const promise = new FirecrawlExtractProvider()
			.process_content('https://extract.test')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(3000);
		expect(await promise).toMatchObject({
			type: ErrorType.PROVIDER_ERROR,
			details: { retryable: false },
		});
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	});

	it('rejects a status that stays malformed, keeping the job id', async () => {
		const sentinel = 'extract-payload-secret-must-not-leak';
		fetch_mock
			.mockResolvedValueOnce(
				json_response({ success: true, id: 'extract-1' }),
			)
			.mockImplementation(async () =>
				json_response({
					status: { private: sentinel },
				}),
			);

		const promise = new FirecrawlExtractProvider()
			.process_content('https://extract.test')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(9000);
		const thrown = await promise;

		expect(thrown).toMatchObject({
			type: ErrorType.PROVIDER_ERROR,
			provider: 'firecrawl_extract',
			message: 'Malformed firecrawl_extract response',
			details: { retryable: false, job_id: 'extract-1' },
		});
		expect(JSON.stringify(thrown)).not.toContain(sentinel);
		// One start, then three status reads before giving up.
		expect(fetch_mock).toHaveBeenCalledTimes(4);
	});

	it('keeps polling through a transient status failure', async () => {
		fetch_mock
			.mockResolvedValueOnce(
				json_response({ success: true, id: 'extract-1' }),
			)
			.mockResolvedValueOnce(new Response('{}', { status: 500 }))
			.mockResolvedValueOnce(
				json_response({ status: 'completed', data: { ok: 1 } }),
			);
		const promise = new FirecrawlExtractProvider().process_content(
			'https://extract.test',
		);
		await vi.advanceTimersByTimeAsync(6000);
		expect((await promise).metadata.structured_data).toEqual({
			ok: 1,
		});
	});

	it('ends after three failed polls and keeps the job id', async () => {
		fetch_mock
			.mockResolvedValueOnce(
				json_response({ success: true, id: 'extract-2' }),
			)
			.mockImplementation(
				async () => new Response('{}', { status: 500 }),
			);
		const promise = new FirecrawlExtractProvider()
			.process_content('https://extract.test')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(9000);
		expect(await promise).toMatchObject({
			type: ErrorType.PROVIDER_ERROR,
			details: { status: 500, job_id: 'extract-2', retryable: false },
		});
		expect(fetch_mock).toHaveBeenCalledTimes(4);
	});

	it('reports a failed job with its id', async () => {
		fetch_mock
			.mockResolvedValueOnce(
				json_response({ success: true, id: 'extract-3' }),
			)
			.mockResolvedValueOnce(json_response({ status: 'failed' }));
		const promise = new FirecrawlExtractProvider()
			.process_content('https://extract.test')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(3000);
		expect(await promise).toMatchObject({
			message: 'Job failed: failed',
			details: { job_id: 'extract-3' },
		});
	});

	it('polls for the whole budget and says the job may still finish', async () => {
		const job_id = '12345678-1234-4123-8123-123456789abc';
		fetch_mock
			.mockResolvedValueOnce(
				json_response({ success: true, id: job_id }),
			)
			.mockImplementation(async () =>
				json_response({ status: 'processing' }),
			);
		let settled = false;
		const promise = new FirecrawlExtractProvider()
			.process_content('https://extract.test')
			.catch((error: unknown) => error)
			.finally(() => {
				settled = true;
			});
		await vi.advanceTimersByTimeAsync(50_000);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(10_000);
		const thrown = await promise;
		expect(thrown).toMatchObject({
			type: ErrorType.PROVIDER_ERROR,
			message:
				'Extraction did not finish in time; the job may still finish at the provider but cannot be resumed through this tool',
			details: {
				cause: 'timeout',
				retryable: false,
				public: true,
				job_id,
			},
		});
		expect(public_error_metadata(thrown)).toMatchObject({
			kind: 'timeout',
			job_id,
		});
		expect(fetch_mock.mock.calls.length).toBeGreaterThanOrEqual(20);
	});

	it('marks a completed extraction without data as no_content', async () => {
		fetch_mock
			.mockResolvedValueOnce(
				json_response({ success: true, id: 'extract-4' }),
			)
			.mockResolvedValueOnce(json_response({ status: 'completed' }));
		const promise = new FirecrawlExtractProvider()
			.process_content('https://extract.test')
			.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(3000);
		expect(await promise).toMatchObject({
			type: ErrorType.PROVIDER_ERROR,
			details: { cause: 'no_content', retryable: false },
		});
	});
});
