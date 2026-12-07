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
import { BraveSearchProvider } from './index.js';

// Property tests for upstream #137 (a response with no web block, or
// rows missing fields, failed web_search), c05d136 (keep rows that lack
// only a title), 8e625ab (enforce Brave's API limits, ask for web
// results with undecorated text) and 2684dc0 (domain operators that
// push a query over the limits are applied to the results instead).

const fetch_mock = vi.fn();
const previous_api_key = config.search.brave.api_key;

const text = fc.string({ unit: 'binary', maxLength: 30 });
const json = fc.jsonValue();
const extras = fc.dictionary(
	fc.string({ maxLength: 12 }).filter((key) => key !== '__proto__'),
	json,
	{ maxKeys: 3 },
);
const requested = () => new URL(String(fetch_mock.mock.calls[0][0]));

describe('Brave search response tolerance (#137, c05d136)', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.search.brave.api_key = 'brave-test-key';
	});
	afterEach(() => {
		config.search.brave.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('a response with no web block or no usable rows is an empty list; a row keeps what it has', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.option(
					fc.array(
						fc.record(
							{
								title: fc.option(text, { nil: undefined }),
								url: fc.option(fc.webUrl(), { nil: undefined }),
								description: fc.option(text, { nil: undefined }),
								extras,
							},
							{ requiredKeys: [] },
						),
						{ maxLength: 8 },
					),
					{ nil: undefined },
				),
				extras,
				async (rows, top) => {
					const web =
						rows === undefined
							? undefined
							: {
									results: rows.map(({ extras: more, ...row }) => ({
										...more,
										...row,
									})),
								};
					fetch_mock.mockResolvedValue(
						new Response(JSON.stringify({ ...top, web })),
					);
					const found = await new BraveSearchProvider().search({
						query: 'evidence',
						limit: 20,
					});
					const usable = (rows ?? []).filter(
						(row) => typeof row.url === 'string',
					);
					expect(found).toEqual(
						usable.map((row) => ({
							title: row.title ?? row.url,
							url: row.url,
							snippet: row.description ?? '',
							source_provider: 'brave',
						})),
					);
				},
			),
			{ numRuns: 120 },
		);
	});

	// KNOWN BUG: the row schema is v.optional(v.string()), so an explicit
	// null in title, url or description fails the whole response, the
	// class of failure upstream #283 and #265 fixed for Tavily and Exa.
	// Minimal counterexample: {"web":{"results":[{"url":"https://a.test","description":null}]}}
	// No Brave response with a null has been observed; the failure is
	// `Malformed brave response`.
	it.fails('KNOWN BUG: a null title or description in a Brave row fails the whole response', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom('title', 'description'),
				fc.webUrl(),
				async (field, url) => {
					fetch_mock.mockResolvedValue(
						new Response(
							JSON.stringify({
								web: { results: [{ url, [field]: null }] },
							}),
						),
					);
					const found = await new BraveSearchProvider().search({
						query: 'evidence',
					});
					expect(found).toHaveLength(1);
				},
			),
			{ numRuns: 10 },
		);
	});
});

describe('Brave request limits (8e625ab, 2684dc0)', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.search.brave.api_key = 'brave-test-key';
		fetch_mock.mockImplementation(
			async () =>
				new Response(JSON.stringify({ web: { results: [] } })),
		);
	});
	afterEach(() => {
		config.search.brave.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('asks for at most 20 web results with undecorated text, whatever limit was requested', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.option(fc.integer({ min: 1, max: 1000 }), {
					nil: undefined,
				}),
				async (limit) => {
					fetch_mock.mockClear();
					await new BraveSearchProvider().search({
						query: 'evidence',
						limit,
					});
					const url = requested();
					expect(url.searchParams.get('count')).toBe(
						String(Math.min(limit ?? 5, 20)),
					);
					expect(url.searchParams.get('result_filter')).toBe('web');
					expect(url.searchParams.get('text_decorations')).toBe(
						'false',
					);
				},
			),
			{ numRuns: 60 },
		);
	});

	it('refuses a query over 400 characters or 50 words before any request, and sends one that fits', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 60 }),
				fc.integer({ min: 1, max: 14 }),
				async (count, length) => {
					fetch_mock.mockClear();
					const query = Array.from({ length: count }, () =>
						'a'.repeat(length),
					).join(' ');
					const fits = query.length <= 400 && count <= 50;
					const outcome = await new BraveSearchProvider()
						.search({ query })
						.then(
							() => 'sent',
							(error: unknown) => error,
						);
					if (fits) {
						expect(outcome).toBe('sent');
						expect(requested().searchParams.get('q')).toBe(query);
					} else {
						expect(outcome).toMatchObject({
							type: 'INVALID_INPUT',
							details: { retryable: false },
						});
						expect(fetch_mock).not.toHaveBeenCalled();
					}
				},
			),
			{ numRuns: 80 },
		);
	});

	it('when only the domain operators push a query over the limits it sends the bare query and filters the results by host', async () => {
		const host = fc.constantFrom('a.test', 'b.test', 'c.test');
		await fc.assert(
			fc.asyncProperty(
				fc.uniqueArray(host, { minLength: 1, maxLength: 3 }),
				fc.array(
					fc.constantFrom('a.test', 'b.test', 'c.test', 'd.test'),
					{
						maxLength: 12,
					},
				),
				fc.integer({ min: 1, max: 5 }),
				async (include, result_hosts, limit) => {
					fetch_mock.mockReset();
					// 50 words fit alone; any site: term pushes it over the limit.
					const query = Array.from(
						{ length: 50 },
						(_, i) => `w${i}`,
					).join(' ');
					const rows = result_hosts.map((name, index) => ({
						url: `https://${name}/page-${index}`,
					}));
					fetch_mock.mockImplementation(
						async () =>
							new Response(
								JSON.stringify({ web: { results: rows } }),
							),
					);
					const found = await new BraveSearchProvider().search({
						query,
						limit,
						include_domains: include,
					});
					const url = requested();
					expect(url.searchParams.get('q')).toBe(query);
					expect(url.searchParams.get('count')).toBe('20');
					const wanted = rows
						.filter((row) =>
							include.some(
								(name) => new URL(row.url).hostname === name,
							),
						)
						.slice(0, limit);
					expect(found.map((entry) => entry.url)).toEqual(
						wanted.map((row) => row.url),
					);
				},
			),
			{ numRuns: 60 },
		);
	});
});
