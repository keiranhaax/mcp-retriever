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
import { TavilySearchProvider } from './index.js';

// Property tests for the Tavily response bugs: upstream #283 (a null
// favicon failed web_search), #140 (response_time arrived as a number
// where a string was required) and c05d136 (response_time in either
// form). The general rule: fields that are only descriptive, and any
// field the adapter does not read, may hold any JSON value, or be
// missing, without failing a response whose results are valid.

const fetch_mock = vi.fn();
const previous_api_key = config.search.tavily.api_key;

const json = fc.jsonValue();
const extras = fc.dictionary(
	fc.string({ maxLength: 12 }).filter((key) => key !== '__proto__'),
	json,
	{ maxKeys: 4 },
);
const text = fc.string({ unit: 'binary', maxLength: 30 });
const entry = fc.record({
	title: text,
	url: fc.webUrl(),
	content: text,
	score: fc
		.double({ noNaN: true, noDefaultInfinity: true })
		// JSON has no negative zero.
		.map((value) => value + 0),
});

describe('Tavily search response tolerance (#283, #140, c05d136)', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.search.tavily.api_key = 'tavily-test-key';
	});
	afterEach(() => {
		config.search.tavily.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('returns every valid result whatever the descriptive fields (favicon, response_time, request_id, usage, ...) hold', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.tuple(
						entry,
						fc.record(
							{
								favicon: json,
								raw_content: json,
								images: json,
								published_date: json,
							},
							{ requiredKeys: [] },
						),
						extras,
					),
					{ maxLength: 5 },
				),
				fc.record(
					{
						response_time: json,
						request_id: json,
						usage: json,
						answer: json,
						images: json,
						follow_up_questions: json,
					},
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
							JSON.stringify({ ...more, ...top, results }),
						),
					);
					const found = await new TavilySearchProvider().search({
						query: 'evidence',
						limit: 5,
					});
					expect(
						found.map(({ title, url, snippet, score }) => ({
							title,
							url,
							snippet,
							score,
						})),
					).toEqual(
						items.map(([base]) => ({
							title: base.title,
							url: base.url,
							snippet: base.content,
							score: base.score,
						})),
					);
					expect(
						found.every(
							(result) => result.source_provider === 'tavily',
						),
					).toBe(true);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('a response with no results key at all is an empty list, not an error', async () => {
		await fc.assert(
			fc.asyncProperty(extras, async (rest) => {
				fetch_mock.mockResolvedValue(
					new Response(
						JSON.stringify({ ...rest, results: undefined }),
					),
				);
				await expect(
					new TavilySearchProvider().search({ query: 'evidence' }),
				).resolves.toEqual([]);
			}),
			{ numRuns: 40 },
		);
	});
});
