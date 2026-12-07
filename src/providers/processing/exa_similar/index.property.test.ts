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
import { ExaSimilarProvider } from './index.js';

// Upstream #265 (the same null author breaks mode: similar), 8e625ab
// (nullish fields) and 70d3f50 (no similar pages is a no_results error
// that retrying cannot change).

const fetch_mock = vi.fn();
const previous_api_key = config.processing.exa_similar.api_key;

const text = fc.string({ unit: 'binary', maxLength: 30 });
const maybe = <T>(arbitrary: fc.Arbitrary<T>) =>
	fc.oneof(arbitrary, fc.constant(null), fc.constant(undefined));
const json = fc.jsonValue();

describe('Exa find-similar response tolerance (#265, 8e625ab, 70d3f50)', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.processing.exa_similar.api_key = 'exa-test-key';
	});
	afterEach(() => {
		config.processing.exa_similar.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('returns every similar page whichever descriptive fields are null or missing', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record(
						{
							title: maybe(text),
							text: maybe(text),
							author: maybe(text),
							publishedDate: maybe(text),
							highlights: maybe(fc.array(text, { maxLength: 3 })),
							summary: maybe(text),
							score: maybe(
								fc
									.double({ noNaN: true, noDefaultInfinity: true })
									// JSON has no negative zero.
									.map((value) => value + 0),
							),
						},
						{ requiredKeys: [] },
					),
					{ minLength: 1, maxLength: 5 },
				),
				fc.record(
					{ requestId: json, costDollars: json },
					{ requiredKeys: [] },
				),
				async (rows, top) => {
					const results = rows.map((row, index) => ({
						...row,
						id: `id-${index}`,
						url: `https://example.test/${index}`,
					}));
					fetch_mock.mockResolvedValue(
						new Response(JSON.stringify({ ...top, results })),
					);
					const result =
						await new ExaSimilarProvider().process_content(
							'https://example.test/seed',
						);
					expect(
						result.raw_contents?.map((entry) => entry.url),
					).toEqual(results.map((entry) => entry.url));
					expect(result.metadata.successful_extractions).toBe(
						rows.length,
					);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('finding nothing is one non-retryable no_results error whatever else the response carries', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record(
					{ requestId: json, costDollars: json },
					{ requiredKeys: [] },
				),
				async (top) => {
					fetch_mock.mockReset();
					fetch_mock.mockImplementation(
						async () =>
							new Response(JSON.stringify({ ...top, results: [] })),
					);
					await expect(
						new ExaSimilarProvider().process_content(
							'https://example.test/seed',
						),
					).rejects.toMatchObject({
						details: { retryable: false, cause: 'no_results' },
					});
					expect(fetch_mock).toHaveBeenCalledTimes(1);
				},
			),
			{ numRuns: 30 },
		);
	});
});
