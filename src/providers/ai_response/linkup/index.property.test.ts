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
import { LinkupProvider } from './index.js';

// c05d136 made the cosmetic Linkup source fields optional with safe
// defaults, and 70d3f50 stopped retrying a paid answer. Upstream #283
// named the Linkup favicon as one of the fields that rejects null.

const fetch_mock = vi.fn();
const previous_api_key = config.ai_response.linkup.api_key;

const text = fc.string({ unit: 'binary', maxLength: 30 });

describe('Linkup response tolerance (c05d136, 70d3f50)', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.ai_response.linkup.api_key = 'linkup-test-key';
	});
	afterEach(() => {
		config.ai_response.linkup.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('answers whichever of favicon, name and snippet a source omits', async () => {
		await fc.assert(
			fc.asyncProperty(
				text,
				fc.array(
					fc.record(
						{
							favicon: text,
							name: text,
							snippet: text,
						},
						{ requiredKeys: [] },
					),
					{ maxLength: 6 },
				),
				async (answer, sources) => {
					const listed = sources.map((source, index) => ({
						...source,
						url: `https://example.test/${index}`,
					}));
					fetch_mock.mockResolvedValue(
						new Response(JSON.stringify({ answer, sources: listed })),
					);
					const results = await new LinkupProvider().search({
						query: 'question',
					});
					expect(results).toHaveLength(1 + listed.length);
					expect(results[0].snippet).toBe(answer);
					results.slice(1).forEach((entry, index) => {
						expect(entry.url).toBe(listed[index].url);
						expect(entry.title).toBe(
							listed[index].name ?? listed[index].url,
						);
						expect(entry.snippet).toBe(
							listed[index].snippet || 'Source reference',
						);
					});
				},
			),
			{ numRuns: 80 },
		);
	});

	it.each(['favicon', 'name', 'snippet'])(
		'keeps a paid answer when a source has null %s',
		async (field) => {
			const url = 'https://example.test/1';
			fetch_mock.mockResolvedValue(
				Response.json({
					answer: 'a',
					sources: [{ url, [field]: null }],
				}),
			);
			const results = await new LinkupProvider().search({
				query: 'question',
			});
			expect(results).toHaveLength(2);
			expect(results[0].snippet).toBe('a');
			expect(results[1]).toMatchObject({
				url,
				title: url,
				snippet: 'Source reference',
			});
			expect(results[1].metadata?.favicon).toBeUndefined();
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);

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
						new LinkupProvider().search({ query: 'question' }),
					).rejects.toBeDefined();
					expect(fetch_mock).toHaveBeenCalledTimes(1);
				},
			),
			{ numRuns: 12 },
		);
	});
});
