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
import { ExaAnswerProvider } from './index.js';

// c05d136 made the cosmetic Exa Answer fields optional with safe
// defaults and 8e625ab made them nullish; 70d3f50 stopped retrying a
// paid answer.

const fetch_mock = vi.fn();
const previous_api_key = config.ai_response.exa_answer.api_key;

const text = fc.string({ unit: 'binary', maxLength: 30 });
const maybe = <T>(arbitrary: fc.Arbitrary<T>) =>
	fc.oneof(arbitrary, fc.constant(null), fc.constant(undefined));
const json = fc.jsonValue();

describe('Exa answer response tolerance (c05d136, 8e625ab, 70d3f50)', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.ai_response.exa_answer.api_key = 'exa-test-key';
	});
	afterEach(() => {
		config.ai_response.exa_answer.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('answers whichever citation fields are null or missing, and honours the limit', async () => {
		await fc.assert(
			fc.asyncProperty(
				text,
				fc.option(
					fc.array(
						fc.record(
							{
								id: maybe(text),
								title: maybe(text),
								publishedDate: maybe(text),
								text: maybe(text),
								image: maybe(text),
								favicon: maybe(text),
							},
							{ requiredKeys: [] },
						),
						{ maxLength: 6 },
					),
					{ nil: undefined },
				),
				fc.option(fc.integer({ min: 1, max: 8 }), { nil: undefined }),
				fc.record(
					{ requestId: json, costDollars: json },
					{ requiredKeys: [] },
				),
				async (answer, citations, limit, top) => {
					const cited = citations?.map((citation, index) => ({
						...citation,
						url: `https://example.test/${index}`,
					}));
					fetch_mock.mockResolvedValue(
						new Response(
							JSON.stringify({ ...top, answer, citations: cited }),
						),
					);
					const results = await new ExaAnswerProvider().search({
						query: 'question',
						limit,
					});
					expect(results[0]).toMatchObject({
						url: '',
						snippet: answer,
						metadata: { type: 'ai_answer' },
					});
					const expected = Math.min(
						cited?.length ?? 0,
						limit ?? Infinity,
					);
					expect(results).toHaveLength(1 + expected);
					results.slice(1).forEach((entry, index) => {
						expect(entry.url).toBe(`https://example.test/${index}`);
						expect(entry.title).toBe(
							cited![index].title ?? entry.url,
						);
					});
				},
			),
			{ numRuns: 100 },
		);
	});

	it('a paid answer that fails with a retryable status is never repeated', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(408, 429, 500, 502, 503, 504),
				async (status) => {
					fetch_mock.mockReset();
					fetch_mock.mockImplementation(
						async () => new Response('{"error":"busy"}', { status }),
					);
					await expect(
						new ExaAnswerProvider().search({ query: 'question' }),
					).rejects.toBeDefined();
					expect(fetch_mock).toHaveBeenCalledTimes(1);
				},
			),
			{ numRuns: 12 },
		);
	});
});
