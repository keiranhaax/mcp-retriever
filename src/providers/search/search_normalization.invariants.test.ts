import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	ProviderError,
	type SearchProvider,
} from '../../common/types.js';
import { config } from '../../config/env.js';
import { BraveSearchProvider } from './brave/index.js';
import { ContextSearchProvider } from './context/index.js';
import { ExaSearchProvider } from './exa/index.js';
import { SearxngSearchProvider } from './searxng/index.js';
import { TavilySearchProvider } from './tavily/index.js';
import { YouSearchProvider } from './you/index.js';

// Invariants of search-response normalisation: whatever a provider
// sends back, the caller receives well-formed results or a typed
// error, bounded by the limit that was asked for. Each property runs
// a fixed number of cases from a fixed seed; set INVARIANT_SEED and
// INVARIANT_SCALE to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);

const hit = (i: number) => ({
	url: `https://site${i}.example.test/p?q=${i}`,
	title: `Title ${i}`,
	text: `snippet ${i}`,
});
interface Fixture {
	provider: SearchProvider;
	/** A valid response body with n results. */
	body: (n: number) => unknown;
}
const fixtures: Record<string, Fixture> = {
	tavily: {
		provider: new TavilySearchProvider(),
		body: (n) => ({
			usage: { credits: 1 },
			results: Array.from({ length: n }, (_, i) => ({
				title: hit(i).title,
				url: hit(i).url,
				content: hit(i).text,
				score: 0.9 - i / 100,
			})),
		}),
	},
	brave: {
		provider: new BraveSearchProvider(),
		body: (n) => ({
			web: {
				results: Array.from({ length: n }, (_, i) => ({
					title: hit(i).title,
					url: hit(i).url,
					description: hit(i).text,
				})),
			},
		}),
	},
	exa: {
		provider: new ExaSearchProvider(),
		body: (n) => ({
			requestId: 'exa-1',
			costDollars: { total: 0.005 },
			results: Array.from({ length: n }, (_, i) => ({
				id: `doc:${i}`,
				title: hit(i).title,
				url: hit(i).url,
				text: hit(i).text,
			})),
		}),
	},
	you: {
		provider: new YouSearchProvider(),
		body: (n) => ({
			results: {
				web: Array.from({ length: n }, (_, i) => ({
					title: hit(i).title,
					url: hit(i).url,
					description: hit(i).text,
					snippets: [hit(i).text],
				})),
			},
		}),
	},
	context: {
		provider: new ContextSearchProvider(),
		body: (n) => ({
			results: Array.from({ length: n }, (_, i) => ({
				url: hit(i).url,
				title: hit(i).title,
				description: hit(i).text,
				relevance: 'high',
				highlights: { code: 'SUCCESS', highlights: [hit(i).text] },
			})),
		}),
	},
	searxng: {
		provider: new SearxngSearchProvider(),
		body: (n) => ({
			results: Array.from({ length: n }, (_, i) => ({
				url: hit(i).url,
				title: hit(i).title,
				content: hit(i).text,
				engines: ['e'],
				score: 1,
			})),
		}),
	},
};
const names = Object.keys(fixtures);

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
const searxng_url = config.search.searxng.base_url;
beforeEach(() => {
	for (const item of settings) item.api_key = 'fixture-key';
	config.search.searxng.base_url = 'https://searx.example.test';
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	config.search.searxng.base_url = searxng_url;
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const search = async (
	name: string,
	body: unknown,
	limit: number | undefined,
) => {
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => Response.json(body)),
	);
	try {
		return {
			results: await fixtures[name].provider.search({
				query: 'needle',
				...(limit === undefined ? {} : { limit }),
			}),
		};
	} catch (error) {
		return { error };
	}
};

// ---- Response mutation: replace or delete one node of a valid body.
const replacements = [
	null,
	undefined,
	0,
	-1,
	1.5,
	1e308,
	'',
	'x',
	'not a url',
	'https://x.test/',
	[],
	{},
	true,
	'a'.repeat(3000),
	String.fromCharCode(0),
	[null],
	[{}],
	{ results: [] },
];
const paths = (
	value: unknown,
	prefix: Array<string | number> = [],
): Array<Array<string | number>> =>
	value && typeof value === 'object'
		? [
				prefix,
				...Object.entries(value).flatMap(([key, child]) =>
					paths(child, [
						...prefix,
						Array.isArray(value) ? Number(key) : key,
					]),
				),
			]
		: [prefix];
const mutate = (
	value: unknown,
	path: Array<string | number>,
	replacement: unknown,
): unknown => {
	if (path.length === 0) return replacement;
	const copy: any = Array.isArray(value)
		? [...value]
		: { ...(value as object) };
	const [head, ...rest] = path;
	if (rest.length === 0 && replacement === undefined)
		delete copy[head];
	else copy[head] = mutate(copy[head], rest, replacement);
	return copy;
};

describe('search response normalisation invariants', () => {
	const well_formed = (name: string, results: unknown) => {
		expect(Array.isArray(results)).toBe(true);
		for (const item of results as Array<Record<string, unknown>>) {
			expect(typeof item.title, name).toBe('string');
			expect(typeof item.url, name).toBe('string');
			expect(typeof item.snippet, name).toBe('string');
			expect(item.source_provider, name).toBe(
				name === 'context' ? 'context' : name,
			);
			if (item.score !== undefined)
				expect(Number.isFinite(item.score), name).toBe(true);
			if (item.metadata !== undefined)
				expect(
					item.metadata !== null && typeof item.metadata === 'object',
					name,
				).toBe(true);
		}
	};

	// TESTED: 30 mutated bodies per provider (6 providers). One node of
	// a valid body is deleted or replaced by an odd value; the outcome is
	// well-formed results or a ProviderError, never another error type.
	it.each(names)(
		'%s: any mutation of a valid body gives well-formed results or a typed error',
		async (name) => {
			await fc.assert(
				fc.asyncProperty(
					fc.integer({ min: 1, max: 3 }),
					fc.nat(),
					fc.constantFrom(...replacements),
					fc.option(fc.nat(), { nil: undefined }),
					async (n, pick, replacement, second) => {
						let body = fixtures[name].body(n);
						const all = paths(body);
						body = mutate(body, all[pick % all.length], replacement);
						if (second !== undefined) {
							const again = paths(body);
							body = mutate(
								body,
								again[second % again.length],
								replacement === null ? 'x' : null,
							);
						}
						const out = await search(name, body, 10);
						if ('error' in out) {
							expect(
								out.error,
								String(JSON.stringify(body)).slice(0, 200),
							).toBeInstanceOf(ProviderError);
							return;
						}
						well_formed(name, out.results);
					},
				),
				{ numRuns: 30 * scale, seed },
			);
		},
	);

	// TESTED: arbitrary JSON as a whole response body.
	it.each(names)(
		'%s: arbitrary JSON bodies give well-formed results or a typed error',
		async (name) => {
			await fc.assert(
				fc.asyncProperty(
					fc.jsonValue({ maxDepth: 4 }),
					async (body) => {
						const out = await search(name, body, 10);
						if ('error' in out)
							expect(out.error).toBeInstanceOf(ProviderError);
						else well_formed(name, out.results);
					},
				),
				{ numRuns: 20 * scale, seed },
			);
		},
	);

	// TESTED: 40 random (limit, hits) pairs, limit 1 to 20 against 0 to
	// 30 returned hits. These providers cut a surplus themselves.
	const caps_locally = ['you', 'searxng'];
	it.each(caps_locally)(
		'%s: never returns more results than the limit asked for',
		async (name) => {
			await fc.assert(
				fc.asyncProperty(
					fc.integer({ min: 1, max: 20 }),
					fc.integer({ min: 0, max: 30 }),
					async (limit, n) => {
						const out = await search(
							name,
							fixtures[name].body(n),
							limit,
						);
						if ('error' in out) throw out.error;
						well_formed(name, out.results);
						expect(out.results.length).toBe(Math.min(limit, n));
					},
				),
				{ numRuns: 40 * scale, seed },
			);
		},
	);

	// REFUTED for tavily, brave, exa and context: they send the limit
	// to the provider and return whatever comes back, and web_search
	// does not cut the list either. Input: limit 1 and a response with
	// 5 hits; expected 1 result, actual 5. you, searxng and Brave's
	// local-filter path cut a surplus themselves. Impact: low, because
	// it needs an upstream that ignores its own count parameter.
	for (const name of names.filter((n) => !caps_locally.includes(n)))
		it.fails(`KNOWN BUG: ${name} returns the surplus when the upstream ignores the limit`, async () => {
			const out = await search(name, fixtures[name].body(5), 1);
			if ('error' in out) throw out.error;
			expect(out.results.length).toBeLessThanOrEqual(1);
		});

	// A hit without an address cannot be read, cited or de-duplicated.
	// The first block holds for context and searxng, which drop it;
	// REFUTED for tavily, brave, exa and you, which pass it on.
	// Input: a response whose first hit has url ''; expected: that hit
	// is dropped (or the call fails with a ProviderError); actual: a
	// result with url ''. Impact: low, because search_and_read marks
	// it a bad-input source, but web_search hands it to the caller.
	const blank_url = async (name: string) => {
		for (const blank of ['', '   ']) {
			const body: any = fixtures[name].body(2);
			const list =
				body.web?.results ?? body.results?.web ?? body.results;
			list[0].url = blank;
			const out = await search(name, body, 10);
			if ('error' in out) {
				expect(out.error).toBeInstanceOf(ProviderError);
				continue;
			}
			for (const item of out.results)
				expect(
					item.url.trim().length,
					`${name} '${blank}'`,
				).toBeGreaterThan(0);
		}
	};
	const drops_blank = ['context', 'searxng'];
	it.each(drops_blank)(
		'%s: a hit with an empty address is dropped or refused',
		blank_url,
	);
	for (const name of names.filter((n) => !drops_blank.includes(n)))
		it.fails(`KNOWN BUG: ${name} returns a hit whose address is empty`, () =>
			blank_url(name));

	// TESTED: result order and URLs are the provider's, unchanged.
	it.each(names)(
		'%s: keeps the provider order and URLs of the hits it returns',
		async (name) => {
			await fc.assert(
				fc.asyncProperty(
					fc.integer({ min: 0, max: 8 }),
					async (n) => {
						const out = await search(
							name,
							fixtures[name].body(n),
							20,
						);
						if ('error' in out) throw out.error;
						expect(out.results.map((r) => r.url)).toEqual(
							Array.from({ length: n }, (_, i) => hit(i).url),
						);
					},
				),
				{ numRuns: 9 * scale, seed },
			);
		},
	);
});
