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
import { ExaContentsProvider } from './index.js';

// Upstream #265: Exa contents extraction failed when author was null
// (the schema allowed a string or nothing). 8e625ab made the
// descriptive fields nullish; 65977a9 made an all-failed request an
// error instead of an empty success.

const fetch_mock = vi.fn();
const previous_api_key = config.processing.exa_contents.api_key;

const text = fc.string({ unit: 'binary', maxLength: 30 });
const real_text = fc
	.string({ minLength: 1, maxLength: 30 })
	.filter((value) => value.trim().length > 0);
const maybe = <T>(arbitrary: fc.Arbitrary<T>) =>
	fc.oneof(arbitrary, fc.constant(null), fc.constant(undefined));
const json = fc.jsonValue();

describe('Exa contents response tolerance (#265, 8e625ab, 65977a9)', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.processing.exa_contents.api_key = 'exa-test-key';
	});
	afterEach(() => {
		config.processing.exa_contents.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('extracts a page whichever of author, title, date, summary and highlights is null or missing', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record(
						{
							id: fc.option(text, { nil: undefined }),
							title: maybe(text),
							author: maybe(text),
							publishedDate: maybe(text),
							highlights: maybe(fc.array(text, { maxLength: 3 })),
							summary: maybe(text),
						},
						{ requiredKeys: [] },
					),
					{ minLength: 1, maxLength: 4 },
				),
				fc.array(real_text, { minLength: 4, maxLength: 4 }),
				fc.record(
					{ requestId: json, costDollars: json },
					{ requiredKeys: [] },
				),
				async (rows, bodies, top) => {
					const results = rows.map((row, index) => ({
						...row,
						url: `https://example.test/${index}`,
						text: bodies[index],
					}));
					fetch_mock.mockResolvedValue(
						new Response(JSON.stringify({ ...top, results })),
					);
					const result =
						await new ExaContentsProvider().process_content(
							results.map((entry) => entry.url),
						);
					expect(result.raw_contents).toMatchObject(
						results.map((entry, index) => ({
							url: entry.url,
							content: bodies[index],
						})),
					);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('counts a page as extracted only when it has some text, summary or highlight, and an all-empty request is a non-retryable error', async () => {
		const empty = fc.constantFrom(null, undefined, '', '  ', '\n\t');
		const piece = fc.oneof(empty, real_text);
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						text: piece,
						summary: piece,
						highlights: fc.oneof(
							fc.constant(null),
							fc.constant(undefined),
							fc.array(
								fc.oneof(
									fc.constant(''),
									fc.constant(' '),
									real_text,
								),
								{ maxLength: 2 },
							),
						),
					}),
					{ minLength: 1, maxLength: 5 },
				),
				async (pages) => {
					fetch_mock.mockReset();
					const results = pages.map((page, index) => ({
						...page,
						id: `id-${index}`,
						url: `https://example.test/${index}`,
					}));
					fetch_mock.mockImplementation(
						async () => new Response(JSON.stringify({ results })),
					);
					const has_content = pages.map(
						(page) =>
							Boolean(page.text?.trim()) ||
							Boolean(page.summary?.trim()) ||
							Boolean(page.highlights?.some((entry) => entry.trim())),
					);
					const expected = has_content.filter(Boolean).length;
					const outcome = await new ExaContentsProvider()
						.process_content(results.map((entry) => entry.url))
						.then(
							(value) => ({ value }),
							(error: unknown) => ({ error }),
						);
					if (expected === 0) {
						expect(outcome).toMatchObject({
							error: {
								details: { retryable: false, cause: 'no_content' },
							},
						});
						expect(fetch_mock).toHaveBeenCalledTimes(1);
					} else {
						const { value } = outcome as {
							value: Awaited<
								ReturnType<ExaContentsProvider['process_content']>
							>;
						};
						expect(value.raw_contents).toHaveLength(expected);
						expect(value.metadata.successful_extractions).toBe(
							expected,
						);
						expect(value.metadata.failed_urls?.length ?? 0).toBe(
							pages.length - expected,
						);
					}
				},
			),
			{ numRuns: 100 },
		);
	});
});
