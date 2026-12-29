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
import { ExaSearchProvider } from './index.js';

// Property tests for 8e625ab ("accept nullish fields and object
// costDollars in answer/contents/similar/search schemas, fixes
// malformed-response failures") and upstream #265 (a null author failed
// a whole extraction): the response-level and per-result descriptive
// fields may be null, missing or any JSON without failing the call.

const fetch_mock = vi.fn();
const previous_api_key = config.search.exa.api_key;

const text = fc.string({ unit: 'binary', maxLength: 30 });
const maybe = <T>(arbitrary: fc.Arbitrary<T>) =>
	fc.oneof(arbitrary, fc.constant(null), fc.constant(undefined));
const json = fc.jsonValue();
const row = fc.record(
	{
		id: maybe(text),
		title: maybe(text),
		url: maybe(fc.webUrl()),
		publishedDate: maybe(text),
		author: maybe(text),
		text: maybe(text),
		score: maybe(
			fc
				.double({ noNaN: true, noDefaultInfinity: true })
				// JSON has no negative zero.
				.map((value) => value + 0),
		),
		highlights: maybe(fc.array(text, { maxLength: 3 })),
		summary: maybe(text),
	},
	{ requiredKeys: [] },
);

describe('Exa search response tolerance (8e625ab, #265)', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.search.exa.api_key = 'exa-test-key';
	});
	afterEach(() => {
		config.search.exa.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('maps every row with an address, whichever descriptive fields are null or missing, and ignores any JSON in the response-level fields', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(row, { maxLength: 6 }),
				fc.record(
					{
						requestId: json,
						autopromptString: json,
						resolvedSearchType: json,
						searchType: json,
						output: json,
						costDollars: json,
						warnings: json,
						notices: json,
					},
					{ requiredKeys: [] },
				),
				async (rows, top) => {
					fetch_mock.mockResolvedValue(
						new Response(JSON.stringify({ ...top, results: rows })),
					);
					const found = await new ExaSearchProvider().search({
						query: 'evidence',
					});
					const usable = rows.filter((source) => source.url);
					expect(found).toHaveLength(usable.length);
					usable.forEach((source, index) => {
						expect(found[index].url).toBe(source.url);
						expect(found[index].title).toBe(
							source.title || source.url,
						);
						expect(typeof found[index].snippet).toBe('string');
						expect(found[index].source_provider).toBe('exa');
					});
				},
			),
			{ numRuns: 120 },
		);
	});

	it('a response with no results key is an empty list', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record(
					{ costDollars: json, requestId: json },
					{ requiredKeys: [] },
				),
				async (top) => {
					fetch_mock.mockResolvedValue(
						new Response(JSON.stringify(top)),
					);
					await expect(
						new ExaSearchProvider().search({ query: 'evidence' }),
					).resolves.toEqual([]);
				},
			),
			{ numRuns: 30 },
		);
	});
});
