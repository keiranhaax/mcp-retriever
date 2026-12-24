import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../../../config/env.js';
import { TavilyExtractProvider } from './index.js';

// Upstream #283 also failed web_extract on a null favicon, and c05d136
// accepted response_time in either form; 4eb4245 made an empty
// extraction non-retryable.

const fetch_mock = vi.fn();
const previous_api_key = config.processing.tavily_extract.api_key;

const json = fc.jsonValue();
const extras = fc.dictionary(
	fc.string({ maxLength: 12 }).filter((key) => key !== '__proto__'),
	json,
	{ maxKeys: 4 },
);
const text = fc.string({ unit: 'binary', maxLength: 30 });

describe('Tavily extract response tolerance (#283, c05d136, 4eb4245)', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.processing.tavily_extract.api_key = 'tavily-test-key';
	});
	afterEach(() => {
		config.processing.tavily_extract.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('extracts every readable result whatever the descriptive fields hold', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.tuple(
						fc.record({ url: fc.webUrl(), raw_content: text }),
						fc.record({ favicon: json }, { requiredKeys: [] }),
						extras,
					),
					{ minLength: 1, maxLength: 4 },
				),
				fc.record(
					{ response_time: json, request_id: json, usage: json },
					{ requiredKeys: [] },
				),
				extras,
				async (items, top, more) => {
					const results = items.map(([base, cosmetic, rest]) => ({
						...rest,
						...cosmetic,
						...base,
					}));
					fetch_mock.mockResolvedValue(
						new Response(
							JSON.stringify({
								...more,
								...top,
								results,
								failed_results: [],
							}),
						),
					);
					const request = new TavilyExtractProvider().process_content(
						items.map(([base]) => base.url),
					);
					const readable = items.filter(([base]) =>
						base.raw_content.trim(),
					);
					if (!readable.length) {
						await expect(request).rejects.toMatchObject({
							details: { cause: 'no_content', retryable: false },
						});
						return;
					}
					const result = await request;
					const blank = items
						.filter(([base]) => !base.raw_content.trim())
						.map(([base]) => base.url);
					expect(result.metadata.failed_urls ?? []).toEqual(blank);
					expect(result.raw_contents).toEqual(
						readable.map(([base]) => ({
							url: base.url,
							content: base.raw_content,
						})),
					);
					expect(result.metadata.successful_extractions).toBe(
						readable.length,
					);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('an extraction with no content is one deterministic non-retryable failure, however many URLs failed', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						url: fc.webUrl(),
						error: fc.constantFrom(
							'Failed to fetch',
							'404 not found',
							'HTTP 410 gone',
							'timeout',
						),
					}),
					{ maxLength: 4 },
				),
				async (failed_results) => {
					fetch_mock.mockReset();
					fetch_mock.mockImplementation(
						async () =>
							new Response(
								JSON.stringify({ results: [], failed_results }),
							),
					);
					await expect(
						new TavilyExtractProvider().process_content(
							'https://example.test/a',
						),
					).rejects.toMatchObject({
						details: { retryable: false, cause: 'no_content' },
					});
					// The second paid call would return the same nothing.
					expect(fetch_mock).toHaveBeenCalledTimes(1);
				},
			),
			{ numRuns: 30 },
		);
	});
});
