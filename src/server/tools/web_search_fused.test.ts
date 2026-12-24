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
import * as v from 'valibot';
import { config } from '../../config/env.js';
import { create_server } from '../create_server.js';
import { reset_provider_cooldowns } from '../provider_cooldown.js';
import {
	get_provider_health_snapshot,
	reset_provider_health,
} from '../provider_health.js';
import { get_provider_metrics_snapshot } from '../provider_metrics.js';
import { get_invocation_snapshot } from '../../common/invocation_metrics.js';
import {
	get_spend_snapshot,
	reset_spend_ledger,
} from '../spend_caps.js';
import { fused_output_schema } from './web_search_fused.js';

/**
 * Explicit multi-provider search through the real server: every
 * provider goes through its ordinary path, so the tests check the
 * fused ranking, the per-provider outcomes, and that caps, cooldowns,
 * health and metrics behave exactly as for single-provider searches.
 */

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
const fetch_mock = vi.fn();
let server: ReturnType<typeof create_server>;
let directory: string;
let sequence = 0;
const now = Date.parse('2026-10-01T12:00:00.000Z');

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

const tavily_body = (urls: string[], credits = 1) => ({
	usage: { credits },
	results: urls.map((url, index) => ({
		title: `Tavily ${index + 1}`,
		url,
		content: `tavily snippet ${index + 1}`,
		score: 1 - index / 10,
	})),
});
const exa_body = (urls: string[], usd = 0.005) => ({
	requestId: 'exa-1',
	costDollars: { total: usd },
	results: urls.map((url, index) => ({
		id: `doc:${index}`,
		title: `Exa ${index + 1}`,
		url,
		text: `exa snippet ${index + 1}`,
	})),
});
const brave_body = (urls: string[]) => ({
	web: {
		results: urls.map((url, index) => ({
			title: `Brave ${index + 1}`,
			url,
			description: `brave snippet ${index + 1}`,
		})),
	},
});
const host = (target: string | URL) => new URL(String(target)).host;
const respond = (
	answers: Record<string, () => Response | Promise<Response>>,
) =>
	fetch_mock.mockImplementation(async (target: string | URL) => {
		const answer = answers[host(target)];
		if (!answer) throw new Error(`unexpected host ${host(target)}`);
		return answer();
	});

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-fused-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	for (const item of settings) item.api_key = undefined;
	config.search.tavily.api_key = 'fused-fixture-key';
	config.search.exa.api_key = 'fused-fixture-key';
	config.search.brave.api_key = 'fused-fixture-key';
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.setSystemTime(now);
	reset_provider_health();
	reset_provider_cooldowns();
	reset_spend_ledger();
	server = create_server({ name: 'fused-offline', version: '1' });
});

afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	reset_provider_health();
	reset_provider_cooldowns();
	reset_spend_ledger();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

it('queries the listed providers in parallel and merges them with RRF', async () => {
	const releases: Array<() => void> = [];
	respond({
		'api.tavily.com': () =>
			new Promise((resolve) =>
				releases.push(() =>
					resolve(
						Response.json(
							tavily_body([
								'https://docs.test/a',
								'https://docs.test/b?utm_source=x',
								'https://docs.test/c',
							]),
						),
					),
				),
			),
		'api.exa.ai': () =>
			new Promise((resolve) =>
				releases.push(() =>
					resolve(
						Response.json(
							exa_body([
								'https://DOCS.test/b/',
								'https://docs.test/d',
								'https://docs.test/a#top',
							]),
						),
					),
				),
			),
	});
	const pending = call({
		query: 'needle',
		providers: ['tavily', 'exa'],
		limit: 3,
	});
	// Both requests are in flight before either answers.
	await vi.waitFor(() => expect(releases).toHaveLength(2));
	for (const release of releases) release();
	const response = await pending;
	expect(response.result.isError).not.toBe(true);
	expect(
		v.safeParse(
			fused_output_schema,
			response.result.structuredContent,
		).success,
	).toBe(true);
	const data = response.result.structuredContent.data;
	expect(data.results.map((item: any) => item.canonical_url)).toEqual(
		[
			'https://docs.test/b',
			'https://docs.test/a',
			'https://docs.test/d',
		],
	);
	expect(data.results[0]).toMatchObject({
		title: 'Tavily 2',
		url: 'https://docs.test/b?utm_source=x',
		snippet: 'tavily snippet 2',
		source_provider: 'tavily',
		source_providers: ['tavily', 'exa'],
		ranks: { tavily: 2, exa: 1 },
		score: Number((1 / 62 + 1 / 61).toFixed(6)),
	});
	expect(data.results[2]).toMatchObject({
		source_provider: 'exa',
		source_providers: ['exa'],
		ranks: { exa: 2 },
	});
	expect(data.providers).toEqual([
		{
			name: 'tavily',
			status: 'ok',
			results: 3,
			elapsed_ms: expect.any(Number),
			usage: { credits: 1 },
			usage_source: 'provider_reported',
		},
		{
			name: 'exa',
			status: 'ok',
			results: 3,
			elapsed_ms: expect.any(Number),
			usage: { usd: 0.005 },
			usage_source: 'provider_reported',
		},
	]);
	expect(data.metadata).toMatchObject({
		fusion: 'rrf',
		k: 60,
		limit: 3,
		requested: 2,
		answered: 2,
		candidates: 4,
		duplicates_removed: 0,
		complete: true,
	});
	// Each provider is asked for enough hits to find consensus below
	// the fused limit, and metrics count both through the normal
	// markers under this tool's name.
	const bodies = fetch_mock.mock.calls.map(([, init]: any) =>
		JSON.parse(init.body),
	);
	expect(
		bodies.map((body) => body.max_results ?? body.numResults),
	).toEqual([10, 10]);
	const metrics = get_provider_metrics_snapshot();
	expect(
		get_invocation_snapshot().tools.web_search_fused,
	).toMatchObject({
		calls: 1,
		operations: 2,
		http_attempts: 2,
		ok: 1,
	});
	expect(metrics.tools.web_search_fused).toMatchObject({
		calls: 2,
		ok: 2,
		usage: { credits: 1, usd: 0.005, reported_calls: 2 },
	});
	expect(metrics.providers['search:tavily']).toMatchObject({
		calls: 1,
	});
	expect(metrics.providers['search:exa']).toMatchObject({ calls: 1 });
	expect(get_provider_health_snapshot().search).toMatchObject({
		tavily: { last_runtime_status: 'ok' },
		exa: { last_runtime_status: 'ok' },
	});
});

it('asks each provider for more hits than the limit so consensus can win', async () => {
	const urls = (prefix: string) => [
		...[1, 2, 3].map((n) => `https://docs.test/${prefix}${n}`),
		'https://docs.test/consensus',
		...[5, 6].map((n) => `https://docs.test/${prefix}${n}`),
	];
	// Each provider returns exactly as many hits as it was asked for.
	fetch_mock.mockImplementation(async (target: string, init: any) => {
		const body = JSON.parse(init.body);
		if (host(target) === 'api.tavily.com')
			return Response.json(
				tavily_body(urls('t').slice(0, body.max_results)),
			);
		return Response.json(
			exa_body(urls('e').slice(0, body.numResults)),
		);
	});
	const response = await call({
		query: 'needle',
		providers: ['tavily', 'exa'],
		limit: 3,
	});
	const data = response.result.structuredContent.data;
	expect(data.results).toHaveLength(3);
	expect(data.results[0]).toMatchObject({
		canonical_url: 'https://docs.test/consensus',
		ranks: { tavily: 4, exa: 4 },
	});
	expect(data.metadata).toMatchObject({ limit: 3, candidates: 11 });
	const sizes = async (limit: number) => {
		fetch_mock.mockClear();
		await call({
			query: 'needle',
			providers: ['tavily', 'exa'],
			limit,
		});
		return fetch_mock.mock.calls.map(([, init]: any) => {
			const body = JSON.parse(init.body);
			return body.max_results ?? body.numResults;
		});
	};
	expect(await sizes(1)).toEqual([10, 10]);
	expect(await sizes(15)).toEqual([15, 15]);
	expect(await sizes(50)).toEqual([20, 20]);
});

it('applies top-level site filters to every provider and to the merged list', async () => {
	respond({
		'api.tavily.com': () =>
			Response.json(
				tavily_body([
					'https://docs.test/api/a',
					'https://spam.test/api/b',
				]),
			),
		'api.exa.ai': () =>
			Response.json(
				exa_body([
					'https://other.test/api/c',
					'https://docs.test/api/a',
					'https://docs.test/blog/d',
				]),
			),
		'api.search.brave.com': () =>
			Response.json(
				brave_body([
					'https://www.docs.test/api/e',
					'https://docs.test/api/a',
				]),
			),
	});
	const response = await call({
		query: 'needle Site:docs.test/api -site:spam.test',
		providers: ['tavily', 'exa', 'brave'],
		exclude_domains: ['blocked.test'],
	});
	expect(response.result.isError).not.toBe(true);
	const data = response.result.structuredContent.data;
	const requests = fetch_mock.mock.calls.map(
		([target, init]: any) => ({ host: host(target), target, init }),
	);
	const tavily = JSON.parse(
		requests.find((r) => r.host === 'api.tavily.com')!.init.body,
	);
	expect(tavily).toMatchObject({
		query: 'needle',
		include_domains: ['docs.test'],
		exclude_domains: ['blocked.test', 'spam.test'],
	});
	const exa = JSON.parse(
		requests.find((r) => r.host === 'api.exa.ai')!.init.body,
	);
	expect(exa).toMatchObject({
		query: 'needle',
		includeDomains: ['docs.test'],
		excludeDomains: ['blocked.test', 'spam.test'],
	});
	const brave = new URL(
		String(
			requests.find((r) => r.host === 'api.search.brave.com')!.target,
		),
	).searchParams.get('q');
	expect(brave).toBe(
		'needle site:docs.test -site:blocked.test -site:spam.test',
	);
	// Off-host and off-path results are dropped whoever returned them.
	expect(
		data.results.map((item: any) => item.canonical_url).sort(),
	).toEqual([
		'https://docs.test/api/a',
		'https://www.docs.test/api/e',
	]);
	expect(data.metadata).toMatchObject({ domain_filtered: 3 });
	expect(data.results[0].ranks).toEqual({
		tavily: 1,
		exa: 1,
		brave: 2,
	});
});

it('keeps a site restriction for SearXNG, which has no native domain filter', async () => {
	const previous = config.search.searxng.base_url;
	config.search.searxng.base_url = 'http://searx.test:8080';
	try {
		server = create_server({ name: 'fused-offline', version: '1' });
		const searx_queries: string[] = [];
		fetch_mock.mockImplementation(async (target: string | URL) => {
			const url = new URL(String(target));
			if (url.host === 'searx.test:8080') {
				const q = url.searchParams.get('q')!;
				searx_queries.push(q);
				return Response.json({
					results: q.includes('site:docs.rs')
						? [{ url: 'https://docs.rs/tokio', title: 'tokio' }]
						: [
								{ url: 'https://blog.test/tokio', title: 'off-site' },
								{ url: 'https://news.test/tokio', title: 'off-site' },
							],
				});
			}
			return Response.json(tavily_body(['https://docs.rs/tokio/rt']));
		});
		const response = await call({
			query: 'tokio site:docs.rs',
			providers: ['searxng', 'tavily'],
		});
		const data = response.result.structuredContent.data;
		expect(searx_queries).toEqual(['tokio site:docs.rs']);
		expect(data.providers[0]).toMatchObject({
			name: 'searxng',
			status: 'ok',
			results: 1,
		});
		expect(data.results.map((item: any) => item.url)).toContain(
			'https://docs.rs/tokio',
		);
	} finally {
		config.search.searxng.base_url = previous;
	}
});

it('sends explicit domains as bare hosts and keeps an excluded path local', async () => {
	respond({
		'api.tavily.com': () =>
			Response.json(
				tavily_body([
					'https://docs.test/api/a',
					'https://docs.test/api/private/b',
				]),
			),
		'api.exa.ai': () =>
			Response.json(
				exa_body([
					'https://docs.test/blog/c',
					'https://docs.test/api/a',
				]),
			),
	});
	const response = await call({
		query: 'needle',
		providers: ['tavily', 'exa'],
		include_domains: ['https://Docs.test/api/'],
		exclude_domains: ['docs.test/api/private', 'http://spam.test'],
	});
	const requests = fetch_mock.mock.calls.map(
		([target, init]: any) => ({
			host: host(target),
			body: JSON.parse(init.body),
		}),
	);
	expect(
		requests.find((r) => r.host === 'api.exa.ai')!.body,
	).toMatchObject({
		includeDomains: ['docs.test'],
		excludeDomains: ['spam.test'],
	});
	expect(
		requests.find((r) => r.host === 'api.tavily.com')!.body,
	).toMatchObject({
		include_domains: ['docs.test'],
		exclude_domains: ['spam.test'],
	});
	const data = response.result.structuredContent.data;
	expect(data.results.map((item: any) => item.url)).toEqual([
		'https://docs.test/api/a',
	]);
});

it('enforces explicit include_domains on the merged list', async () => {
	respond({
		'api.tavily.com': () =>
			Response.json(tavily_body(['https://docs.test/a'])),
		'api.exa.ai': () =>
			Response.json(
				exa_body(['https://elsewhere.test/b', 'https://docs.test/a']),
			),
	});
	const response = await call({
		query: 'needle',
		providers: ['tavily', 'exa'],
		include_domains: ['docs.test'],
	});
	const data = response.result.structuredContent.data;
	expect(data.results.map((item: any) => item.url)).toEqual([
		'https://docs.test/a',
	]);
	expect(data.results[0].ranks).toEqual({ tavily: 1, exa: 1 });
	expect(data.metadata.domain_filtered).toBe(1);
});

it('leaves site operators inside OR groups to each provider', async () => {
	respond({
		'api.tavily.com': () =>
			Response.json(tavily_body(['https://a.test/1'])),
		'api.exa.ai': () => Response.json(exa_body(['https://c.test/2'])),
	});
	const query = 'needle (site:a.test OR site:b.test)';
	const response = await call({
		query,
		providers: ['tavily', 'exa'],
	});
	const data = response.result.structuredContent.data;
	const bodies = fetch_mock.mock.calls.map(([, init]: any) =>
		JSON.parse(init.body),
	);
	expect(bodies.map((body) => body.query)).toEqual([query, query]);
	expect(bodies[1]).not.toHaveProperty('includeDomains');
	expect(data.results).toHaveLength(2);
	expect(data.metadata.domain_filtered).toBe(0);
});

it('refuses an impossible date operator before networking', async () => {
	respond({});
	const response = await call({
		query: 'needle before:2024-13-45',
		providers: ['tavily', 'exa'],
	});
	expect(response.result).toMatchObject({
		isError: true,
		structuredContent: { error: { kind: 'bad_input' } },
	});
	expect(fetch_mock).not.toHaveBeenCalled();
});

it('takes the real title and snippet when the first provider has none', async () => {
	respond({
		'api.exa.ai': () =>
			Response.json({
				results: [
					{ url: 'https://e.test/a' },
					{
						url: 'https://e.test/b',
						title: 'Exa B',
						text: 'exa b text',
					},
				],
			}),
		'api.search.brave.com': () =>
			Response.json({
				web: {
					results: [
						{
							url: 'https://e.test/a?utm_source=br',
							title: 'Brave A',
							description: 'Brave A snippet',
						},
					],
				},
			}),
	});
	const response = await call({
		query: 'needle',
		providers: ['exa', 'brave'],
	});
	const data = response.result.structuredContent.data;
	expect(
		data.results.map((item: any) => [
			item.url,
			item.title,
			item.snippet,
			item.source_providers,
		]),
	).toEqual([
		[
			'https://e.test/a',
			'Brave A',
			'Brave A snippet',
			['exa', 'brave'],
		],
		['https://e.test/b', 'Exa B', 'exa b text', ['exa']],
	]);
});

it("returns partial results with the failing provider's typed error", async () => {
	respond({
		'api.tavily.com': () =>
			Response.json(tavily_body(['https://docs.test/a'])),
		'api.exa.ai': () =>
			new Response('{}', {
				status: 429,
				headers: { 'Retry-After': '120' },
			}),
	});
	const response = await call({
		query: 'needle',
		providers: ['tavily', 'exa', 'brave'],
	}).catch((error) => error);
	// Brave never answers here: its key is set but the mock has no host
	// entry, so it fails like a network error.
	expect(response.result.isError).not.toBe(true);
	const data = response.result.structuredContent.data;
	expect(data.results).toHaveLength(1);
	expect(data.providers).toMatchObject([
		{ name: 'tavily', status: 'ok', results: 1 },
		{
			name: 'exa',
			status: 'error',
			results: 0,
			error: {
				kind: 'rate_limit',
				provider: 'exa',
				http_status: 429,
			},
		},
		{
			name: 'brave',
			status: 'error',
			error: { kind: 'upstream_failure', provider: 'brave' },
		},
	]);
	expect(data.metadata).toMatchObject({
		requested: 3,
		answered: 1,
		complete: false,
	});
	expect(get_provider_health_snapshot().search.exa).toMatchObject({
		last_error_kind: 'rate_limit',
		cooldown_until: new Date(now + 120_000).toISOString(),
	});
	expect(
		get_provider_metrics_snapshot().tools.web_search_fused,
	).toMatchObject({
		calls: 3,
		ok: 1,
		failed: 2,
		errors_by_kind: { rate_limit: 1, upstream_failure: 1 },
	});

	// The cooled provider is refused locally on the next call; the others
	// still run, and the refusal is not a health failure.
	const attempts = fetch_mock.mock.calls.length;
	respond({
		'api.tavily.com': () =>
			Response.json(tavily_body(['https://docs.test/a'])),
	});
	const again = await call({
		query: 'needle',
		providers: ['exa', 'tavily'],
	});
	expect(again.result.isError).not.toBe(true);
	expect(
		again.result.structuredContent.data.providers[0],
	).toMatchObject({
		name: 'exa',
		status: 'error',
		error: {
			kind: 'provider_cooldown',
			retry_at: new Date(now + 120_000).toISOString(),
		},
	});
	expect(fetch_mock.mock.calls.length).toBe(attempts + 1);
});

it('fails the call only when every provider failed', async () => {
	respond({
		'api.tavily.com': () => new Response('{}', { status: 401 }),
		'api.exa.ai': () => new Response('{}', { status: 503 }),
	});
	const response = await call({
		query: 'needle',
		providers: ['tavily', 'exa'],
	});
	expect(response.result).toMatchObject({
		isError: true,
		structuredContent: {
			ok: false,
			error: { kind: 'authentication', provider: 'tavily' },
		},
	});
});

it('returns the most useful error when every provider failed', async () => {
	respond({
		'api.tavily.com': () => new Response('{}', { status: 401 }),
		'api.exa.ai': () => new Response('{}', { status: 400 }),
		'api.search.brave.com': () =>
			new Response('{}', {
				status: 429,
				headers: { 'Retry-After': '120' },
			}),
	});
	const limited = await call({
		query: 'needle',
		providers: ['tavily', 'exa', 'brave'],
	});
	expect(limited.result).toMatchObject({
		isError: true,
		structuredContent: {
			error: { kind: 'rate_limit', provider: 'brave' },
		},
	});
	respond({
		'api.tavily.com': () => new Response('{}', { status: 503 }),
		'api.exa.ai': () => new Response('{}', { status: 401 }),
	});
	const unauthenticated = await call({
		query: 'needle',
		providers: ['tavily', 'exa'],
	});
	expect(
		unauthenticated.result.structuredContent.error,
	).toMatchObject({ kind: 'authentication', provider: 'exa' });
});

it('puts a reached spending cap first among failures', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=0');
	server = create_server({ name: 'fused-offline', version: '1' });
	respond({
		'api.tavily.com': () =>
			new Response('{}', {
				status: 429,
				headers: { 'Retry-After': '120' },
			}),
	});
	const response = await call({
		query: 'needle',
		providers: ['tavily', 'exa'],
	});
	expect(response.result.structuredContent.error).toMatchObject({
		kind: 'spend_cap',
		provider: 'exa',
	});
});

it('refuses a capped provider before any request and keeps the others', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=0');
	server = create_server({ name: 'fused-offline', version: '1' });
	respond({
		'api.tavily.com': () =>
			Response.json(tavily_body(['https://docs.test/a'])),
	});
	const response = await call({
		query: 'needle',
		providers: ['tavily', 'exa'],
	});
	expect(response.result.isError).not.toBe(true);
	expect(
		response.result.structuredContent.data.providers[1],
	).toMatchObject({
		name: 'exa',
		status: 'error',
		error: { kind: 'spend_cap', provider: 'exa' },
	});
	expect(
		fetch_mock.mock.calls.map(([target]: any) => host(target)),
	).toEqual(['api.tavily.com']);
	expect(get_provider_health_snapshot().search.exa).toMatchObject({
		last_runtime_status: 'unknown',
	});
});

it('lets parallel fused calls overrun a spend cap by at most one call', async () => {
	vi.useRealTimers();
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
	server = create_server({ name: 'fused-offline', version: '1' });
	fetch_mock.mockImplementation(async (target: string | URL) => {
		await new Promise((resolve) => setTimeout(resolve, 20));
		return host(target) === 'api.exa.ai'
			? Response.json(exa_body(['https://docs.test/e'], 0.6))
			: Response.json(tavily_body(['https://docs.test/t']));
	});
	const responses = await Promise.all(
		Array.from({ length: 10 }, (_, i) =>
			call({ query: `needle ${i}`, providers: ['tavily', 'exa'] }),
		),
	);
	const exa = responses.map(
		(response) => response.result.structuredContent.data.providers[1],
	);
	// The first Exa leg runs as the probe, the second fits beside its
	// 0.6 estimate, and the rest see 0.6 + 0.6 reach the cap.
	expect(
		exa.filter((outcome) => outcome.status === 'ok'),
	).toHaveLength(2);
	for (const outcome of exa.filter((item) => item.status === 'error'))
		expect(outcome.error).toMatchObject({
			kind: 'spend_cap',
			provider: 'exa',
		});
	expect(
		fetch_mock.mock.calls.filter(
			([target]: any) => host(target) === 'api.exa.ai',
		),
	).toHaveLength(2);
	const snapshot = get_spend_snapshot();
	expect(
		snapshot.enabled && snapshot.accounts.exa.day.usd,
	).toBeCloseTo(1.2);
});

it('rejects duplicate providers and bad limits before networking', async () => {
	respond({});
	const duplicate = await call({
		query: 'needle',
		providers: ['tavily', 'tavily'],
	});
	expect(duplicate.result).toMatchObject({
		isError: true,
		structuredContent: { error: { kind: 'bad_input' } },
	});
	expect(duplicate.result.content[0].text).toContain(
		'providers must be distinct',
	);
	for (const args of [
		{ query: 'needle', providers: ['tavily'] },
		{ query: 'needle', providers: ['tavily', 'exa', 'brave', 'you'] },
		{ query: 'needle', providers: ['tavily', 'exa'], limit: 0 },
		{ query: 'needle', providers: ['tavily', 'exa'], mode: 'x' },
	]) {
		const response = await call(args);
		expect(response.error ?? response.result?.isError).toBeTruthy();
	}
	expect(fetch_mock).not.toHaveBeenCalled();
});

it('reports a provider that misses the deadline as a timeout without failing the rest', async () => {
	vi.useRealTimers();
	respond({
		'api.tavily.com': () =>
			Response.json(tavily_body(['https://docs.test/a'])),
		'api.exa.ai': () =>
			new Promise(() => {
				// Never answers; the whole-call deadline ends it.
			}),
	});
	const response = await call({
		query: 'needle',
		providers: ['tavily', 'exa'],
		timeout_ms: 200,
	});
	expect(response.result.isError).not.toBe(true);
	const data = response.result.structuredContent.data;
	expect(data.providers).toMatchObject([
		{ name: 'tavily', status: 'ok' },
		{ name: 'exa', status: 'error', error: { kind: 'timeout' } },
	]);
	expect(data.results).toHaveLength(1);
	// A local deadline is not a provider fault.
	expect(get_provider_health_snapshot().search.exa).toMatchObject({
		last_runtime_status: 'unknown',
	});
});

describe('grace period after the first answer', () => {
	const later = (ms: number, answer: () => Response) =>
		new Promise<Response>((resolve) =>
			setTimeout(() => resolve(answer()), ms),
		);
	let settled = false;
	const start = (args: Record<string, unknown>) => {
		settled = false;
		return call(args).finally(() => {
			settled = true;
		});
	};

	beforeEach(() => {
		vi.useFakeTimers({
			toFake: ['setTimeout', 'clearTimeout', 'performance'],
		});
	});

	it('cuts off a provider still running 3x the fastest answer later', async () => {
		let exa_signal: AbortSignal | undefined;
		fetch_mock.mockImplementation(
			async (target: string, init: any) => {
				if (host(target) === 'api.tavily.com')
					return later(1500, () =>
						Response.json(tavily_body(['https://docs.test/a'])),
					);
				exa_signal = init.signal;
				return new Promise(() => {
					// Never answers on its own.
				});
			},
		);
		const pending = start({
			query: 'needle',
			providers: ['tavily', 'exa'],
		});
		// Tavily answers at 1.5 s, so Exa may run until 1.5 + 4.5 s.
		await vi.advanceTimersByTimeAsync(5900);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(200);
		expect(settled).toBe(true);
		const response = await pending;
		expect(response.result.isError).not.toBe(true);
		const data = response.result.structuredContent.data;
		expect(data.providers).toMatchObject([
			{ name: 'tavily', status: 'ok', elapsed_ms: 1500 },
			{
				name: 'exa',
				status: 'error',
				elapsed_ms: 6000,
				error: { kind: 'timeout', provider: 'exa' },
			},
		]);
		expect(data.results).toHaveLength(1);
		expect(data.metadata).toMatchObject({
			answered: 1,
			complete: false,
		});
		// The request was aborted, and a cut-off is not a provider fault.
		expect(exa_signal?.aborted).toBe(true);
		expect(get_provider_health_snapshot().search.exa).toMatchObject({
			last_runtime_status: 'unknown',
		});
	});

	it('waits at least three seconds after a fast answer, then stops a long Retry-After', async () => {
		respond({
			'api.tavily.com': () =>
				Response.json(tavily_body(['https://docs.test/a'])),
			'api.exa.ai': () =>
				new Response('{}', {
					status: 429,
					headers: { 'Retry-After': '10' },
				}),
		});
		const pending = start({
			query: 'needle',
			providers: ['tavily', 'exa'],
		});
		await vi.advanceTimersByTimeAsync(2900);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(200);
		expect(settled).toBe(true);
		const response = await pending;
		const data = response.result.structuredContent.data;
		expect(data.providers[1]).toMatchObject({
			name: 'exa',
			status: 'error',
			error: { kind: 'timeout' },
		});
		expect(data.providers[1].elapsed_ms).toBeLessThan(3100);
		// The retry the 429 asked for never went out.
		expect(
			fetch_mock.mock.calls.filter(
				([target]: any) => host(target) === 'api.exa.ai',
			),
		).toHaveLength(1);
	});

	it('does not start the grace period on a failure', async () => {
		fetch_mock.mockImplementation(async (target: string) => {
			if (host(target) === 'api.tavily.com')
				return new Response('{}', { status: 401 });
			return later(8000, () =>
				Response.json(exa_body(['https://docs.test/a'])),
			);
		});
		const pending = start({
			query: 'needle',
			providers: ['tavily', 'exa'],
		});
		await vi.advanceTimersByTimeAsync(8000);
		const response = await pending;
		expect(
			response.result.structuredContent.data.providers,
		).toMatchObject([
			{ name: 'tavily', status: 'error' },
			{ name: 'exa', status: 'ok', results: 1 },
		]);
	});

	it('never extends past the whole-call deadline', async () => {
		fetch_mock.mockImplementation(async (target: string) => {
			if (host(target) === 'api.tavily.com')
				return later(900, () =>
					Response.json(tavily_body(['https://docs.test/a'])),
				);
			return new Promise(() => {});
		});
		const pending = start({
			query: 'needle',
			providers: ['tavily', 'exa'],
			timeout_ms: 2000,
		});
		await vi.advanceTimersByTimeAsync(2000);
		const response = await pending;
		expect(
			response.result.structuredContent.data.providers[1],
		).toMatchObject({
			status: 'error',
			elapsed_ms: 2000,
			error: { kind: 'timeout' },
		});
	});
});

it('offloads an oversized fused result to the result store', async () => {
	const urls = Array.from(
		{ length: 20 },
		(_, index) => `https://docs.test/${index}`,
	);
	const long = 'x'.repeat(6000);
	respond({
		'api.tavily.com': () =>
			Response.json({
				results: urls.map((url) => ({
					title: 't',
					url,
					content: long,
					score: 1,
				})),
			}),
		'api.search.brave.com': () => Response.json(brave_body(urls)),
	});
	const response = await call({
		query: 'needle',
		providers: ['tavily', 'brave'],
		limit: 20,
	});
	expect(response.result.isError).not.toBe(true);
	expect(response.result.structuredContent.data).toMatchObject({
		result_id: expect.any(String),
		read_hint: expect.stringContaining('result_read'),
	});
	expect(
		v.safeParse(
			fused_output_schema,
			response.result.structuredContent,
		).success,
	).toBe(true);
});
