import fc from 'fast-check';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { canonical_key } from '../../common/canonical_url.js';
import { fuse_results } from '../../common/rank_fusion.js';
import { config } from '../../config/env.js';
import { create_server } from '../create_server.js';
import { reset_provider_cooldowns } from '../provider_cooldown.js';
import { reset_provider_health } from '../provider_health.js';
import { reset_spend_ledger } from '../spend_caps.js';

// Invariants of explicit multi-provider search through the real
// server: the fused answer is a function of the inputs and the
// caller's provider order, never of which provider answers first.
// Each property runs a fixed number of cases from a fixed seed; set
// INVARIANT_SEED and INVARIANT_SCALE to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
let server: ReturnType<typeof create_server>;
let directory: string;
let sequence = 0;

beforeEach(() => {
	directory = mkdtempSync(
		join(tmpdir(), 'retriever-fused-invariants-'),
	);
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	for (const item of settings) item.api_key = undefined;
	config.search.tavily.api_key = 'fused-fixture-key';
	config.search.exa.api_key = 'fused-fixture-key';
	config.search.brave.api_key = 'fused-fixture-key';
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	reset_provider_cooldowns();
	reset_spend_ledger();
	server = create_server({ name: 'fused-invariants', version: '1' });
});
afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const call = async (args: Record<string, unknown>) =>
	(await server.receive(
		{
			jsonrpc: '2.0',
			id: ++sequence,
			method: 'tools/call',
			params: { name: 'web_search_fused', arguments: args },
		},
		{} as any,
	)) as any;

const pool = [
	'https://a.example.test/one',
	'http://www.a.example.test/one/?utm_source=x',
	'https://b.example.test/two',
	'https://c.example.test/three',
	'https://d.example.test/four#frag',
	'https://d.example.test/four',
	'https://e.example.test/five',
];
const names = ['tavily', 'exa', 'brave'] as const;
const bodies: Record<
	(typeof names)[number],
	(urls: string[]) => unknown
> = {
	tavily: (urls) => ({
		usage: { credits: 1 },
		results: urls.map((url, i) => ({
			title: `Tavily ${i + 1}`,
			url,
			content: `tavily snippet ${i + 1}`,
			score: 1 - i / 10,
		})),
	}),
	exa: (urls) => ({
		requestId: 'exa-1',
		costDollars: { total: 0.005 },
		results: urls.map((url, i) => ({
			id: `doc:${i}`,
			title: `Exa ${i + 1}`,
			url,
			text: `exa snippet ${i + 1}`,
		})),
	}),
	brave: (urls) => ({
		web: {
			results: urls.map((url, i) => ({
				title: `Brave ${i + 1}`,
				url,
				description: `brave snippet ${i + 1}`,
			})),
		},
	}),
};
const host_of: Record<string, (typeof names)[number]> = {
	'api.tavily.com': 'tavily',
	'api.exa.ai': 'exa',
	'api.search.brave.com': 'brave',
};
const lists = fc.record({
	tavily: fc.array(fc.constantFrom(...pool), { maxLength: 8 }),
	exa: fc.array(fc.constantFrom(...pool), { maxLength: 8 }),
	brave: fc.array(fc.constantFrom(...pool), { maxLength: 8 }),
});
const chosen = fc.shuffledSubarray([...names], {
	minLength: 2,
	maxLength: 3,
});

const normalise = (data: any) => ({
	query: data.query,
	results: data.results,
	providers: data.providers.map(
		({ elapsed_ms: _elapsed, ...rest }: any) => rest,
	),
	metadata: { ...data.metadata, elapsed_ms: undefined },
});
const run = async (
	providers: string[],
	found: Record<string, string[]>,
	limit: number,
	scheduler?: {
		schedule: <T>(p: Promise<T>) => Promise<T>;
		waitFor: <T>(p: Promise<T>) => Promise<T>;
	},
) => {
	vi.stubGlobal(
		'fetch',
		vi.fn(async (target: string | URL) => {
			const name = host_of[new URL(String(target)).host];
			const response = Promise.resolve(
				Response.json(bodies[name](found[name])),
			);
			return scheduler ? scheduler.schedule(response) : response;
		}),
	);
	reset_provider_cooldowns();
	reset_spend_ledger();
	const pending = call({ query: 'needle', providers, limit });
	if (scheduler) await scheduler.waitFor(pending);
	const response = await pending;
	expect(
		response.result.isError,
		JSON.stringify(response.result.content),
	).toBeFalsy();
	return JSON.parse(response.result.content[0].text);
};

describe('web_search_fused invariants', () => {
	// TESTED: 30 random provider lists and orders x random completion
	// orders. The answer under a random release order of the three
	// fetches equals the answer when they finish in request order.
	it('does not depend on the order in which providers answer', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler(),
				lists,
				chosen,
				fc.integer({ min: 1, max: 12 }),
				async (scheduler, found, providers, limit) => {
					const baseline = await run(providers, found, limit);
					const shuffled = await run(
						providers,
						found,
						limit,
						scheduler,
					);
					expect(normalise(shuffled)).toEqual(normalise(baseline));
				},
			),
			{ numRuns: 30 * scale, seed },
		);
	});

	// TESTED: the tool's answer is the fusion of the providers' own
	// lists in the caller's order, cut to the limit, and its counters
	// and per-provider outcomes agree with it.
	it('reports the fusion of the answered lists in caller order, with consistent counters', async () => {
		await fc.assert(
			fc.asyncProperty(
				lists,
				chosen,
				fc.integer({ min: 1, max: 12 }),
				async (found, providers, limit) => {
					const out = await run(providers, found, limit);
					expect(out.providers.map((p: any) => p.name)).toEqual(
						providers,
					);
					expect(
						out.providers.every((p: any) => p.status === 'ok'),
					).toBe(true);
					expect(out.metadata).toMatchObject({
						fusion: 'rrf',
						k: 60,
						limit,
						requested: providers.length,
						answered: providers.length,
						complete: true,
					});
					// The providers' own lists are already in the shape fusion reads;
					// the providers each map hits to the same URLs.
					const expected = fuse_results(
						providers.map((provider) => ({
							provider,
							results: found[provider].map((url) => ({
								title: 't',
								url,
								snippet: 's',
								source_provider: provider,
							})),
						})),
						{ limit },
					);
					expect(
						out.results.map((r: any) => canonical_key(r.url)),
					).toEqual(
						expected.results.map((r) => canonical_key(r.url)),
					);
					expect(out.results.map((r: any) => r.score)).toEqual(
						expected.results.map((r) => r.score),
					);
					expect(
						out.results.map((r: any) => r.source_providers),
					).toEqual(expected.results.map((r) => r.source_providers));
					expect(out.metadata.candidates).toBe(expected.candidates);
					expect(out.metadata.duplicates_removed).toBe(
						expected.duplicates_removed,
					);
					expect(out.results.length).toBeLessThanOrEqual(limit);
					for (const provider of out.providers)
						expect(provider.results).toBe(
							found[provider.name as keyof typeof found].length,
						);
				},
			),
			{ numRuns: 30 * scale, seed },
		);
	});
});
