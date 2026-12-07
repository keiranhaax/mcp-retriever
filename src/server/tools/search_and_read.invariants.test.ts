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
import { is_valid_url } from '../../common/validation.js';
import { config } from '../../config/env.js';
import { create_server } from '../create_server.js';
import { reset_provider_cooldowns } from '../provider_cooldown.js';
import { reset_provider_health } from '../provider_health.js';
import { reset_spend_ledger } from '../spend_caps.js';

// Invariants of the search-then-read workflow through the real server
// with a scheduled fetch: the sources follow the ranked, de-duplicated
// hits, reads never exceed the request budget, and the outcome does
// not depend on the order in which reads finish. Each property runs a
// fixed number of cases from a fixed seed; set INVARIANT_SEED and
// INVARIANT_SCALE to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
let server: ReturnType<typeof create_server>;
let directory: string;
let sequence = 0;

beforeEach(() => {
	directory = mkdtempSync(
		join(tmpdir(), 'retriever-sar-invariants-'),
	);
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	for (const item of settings) item.api_key = undefined;
	config.search.tavily.api_key = 'workflow-fixture-key';
	config.processing.tavily_extract.api_key = 'workflow-fixture-key';
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	reset_provider_cooldowns();
	reset_spend_ledger();
	server = create_server({ name: 'sar-invariants', version: '1' });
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
			params: { name: 'search_and_read', arguments: args },
		},
		{} as any,
	)) as any;

// Pages (several spellings of the first two), an unreadable address,
// and pages whose read the provider will refuse.
const pool = [
	'https://a.example.test/one',
	'http://www.a.example.test/one/?utm_source=x',
	'https://b.example.test/two',
	'https://c.example.test/three?x=1',
	'https://d.example.test/four',
	'http://localhost/secret',
	'https://e.example.test/five',
	'https://f.example.test/six',
];
const refused_reads = new Set([
	'https://c.example.test/three?x=1',
	'https://f.example.test/six',
]);
const hits = fc.array(fc.constantFrom(...pool), {
	minLength: 0,
	maxLength: 10,
});
const limits = fc
	.record({
		max_sources: fc.integer({ min: 1, max: 5 }),
		extra: fc.integer({ min: 0, max: 15 }),
		max_requests: fc.integer({ min: 2, max: 12 }),
	})
	.map(({ max_sources, extra, max_requests }) => ({
		max_sources,
		search_limit: Math.min(20, max_sources + extra),
		max_requests,
	}));

describe('search_and_read invariants', () => {
	// TESTED: 40 random hit lists x limits x completion orders (the
	// scheduler releases pending fetches in a random order). A model
	// of the documented rules predicts the sources, their statuses and
	// the number of reads; the real server must agree for every order.
	it('follows the ranked de-duplicated hits, bounds its reads by the request budget, and ignores completion order', async () => {
		let reads_seen = 0;
		let budget_skips = 0;
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler(),
				hits,
				limits,
				async (scheduler, found, limit) => {
					const urls_read: string[] = [];
					let calls = 0;
					vi.stubGlobal(
						'fetch',
						vi.fn(
							async (target: string, options: { body: string }) => {
								calls++;
								const body = JSON.parse(options.body);
								if (
									String(target) === 'https://api.tavily.com/search'
								)
									return scheduler.schedule(
										Promise.resolve(
											Response.json({
												results: found.map((url, i) => ({
													url,
													title: `Result ${i}`,
													content: 'needle',
													score: 0.5,
												})),
											}),
										),
									);
								expect(String(target)).toBe(
									'https://api.tavily.com/extract',
								);
								urls_read.push(...body.urls);
								return scheduler.schedule(
									Promise.resolve(
										Response.json({
											results: body.urls
												.filter((u: string) => !refused_reads.has(u))
												.map((url: string) => ({
													url,
													raw_content: `needle page ${url}`,
												})),
											failed_results: body.urls
												.filter((u: string) => refused_reads.has(u))
												.map((url: string) => ({
													url,
													error: 'refused',
												})),
										}),
									),
								);
							},
						),
					);
					const pending_call = call({
						query: 'needle',
						search_provider: 'tavily',
						extract_provider: 'tavily',
						output_budget_bytes: 80000,
						...limit,
					});
					await scheduler.waitFor(pending_call);
					const response = await pending_call;
					expect(
						response.result.isError,
						JSON.stringify(response.result.content),
					).toBeFalsy();
					const out = JSON.parse(response.result.content[0].text);
					expect(out.presentation).toBe('complete');

					// The reference: first spelling of each page wins, unreadable
					// addresses take a source slot but no read slot, and reads
					// beyond the request budget are skipped.
					const seen = new Set<string>();
					const expected: Array<{ url: string; readable: boolean }> =
						[];
					let pending = 0;
					let duplicates = 0;
					for (const url of found.slice(0, limit.search_limit)) {
						const key = canonical_key(url) ?? url;
						if (seen.has(key)) {
							duplicates++;
							continue;
						}
						seen.add(key);
						if (pending >= limit.max_sources) continue;
						const readable = is_valid_url(url) && url.length <= 4096;
						expected.push({ url, readable });
						if (readable) pending++;
					}
					const readable_urls = expected
						.filter((s) => s.readable)
						.map((s) => s.url);
					const reads_allowed = Math.min(
						readable_urls.length,
						limit.max_requests - 1,
					);

					expect(out.sources.map((s: any) => s.id)).toEqual(
						expected.map((_, i) => `/sources/${i}`),
					);
					expect(out.sources.map((s: any) => s.url)).toEqual(
						expected.map((s) => (s.readable ? s.url : undefined)),
					);
					expect(out.metadata.duplicates_removed).toBe(duplicates);
					expect(out.metadata.sources_omitted).toBe(
						seen.size - expected.length,
					);
					// Reads: exactly the first reads_allowed readable sources, in rank order.
					expect(urls_read).toEqual(
						readable_urls.slice(0, reads_allowed),
					);
					expect(calls).toBeLessThanOrEqual(limit.max_requests);
					expect(out.metadata.http_requests).toBeLessThanOrEqual(
						limit.max_requests,
					);
					expect(urls_read.length).toBeLessThanOrEqual(
						limit.max_sources,
					);

					let index = 0;
					for (const [i, source] of expected.entries()) {
						const actual = out.sources[i];
						if (!source.readable) {
							expect(actual.status).toBe('error');
							expect(actual.error).toEqual({
								kind: 'bad_input',
								retryable: false,
							});
							continue;
						}
						if (index >= reads_allowed) {
							expect(actual.status).toBe('skipped');
							expect(actual.error.kind).toBe('request_budget');
							budget_skips++;
						} else if (refused_reads.has(source.url)) {
							expect(actual.status).toBe('error');
						} else {
							expect(actual.status).toBe('ok');
							expect(actual.content).toContain(source.url);
						}
						index++;
					}
					reads_seen += urls_read.length;
					// Every source ends in a terminal status, and 'complete' means
					// every one of them was read.
					for (const source of out.sources)
						expect(['ok', 'error', 'skipped']).toContain(
							source.status,
						);
					expect(out.metadata.complete).toBe(
						out.sources.length > 0 &&
							out.sources.every((s: any) => s.status === 'ok'),
					);
					vi.unstubAllGlobals();
				},
			),
			{ numRuns: 40 * scale, seed },
		);
		expect(reads_seen).toBeGreaterThan(20);
		expect(budget_skips).toBeGreaterThan(0);
	});
});
