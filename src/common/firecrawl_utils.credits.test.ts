import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../config/env.js';
import { create_server } from '../server/create_server.js';
import { reset_provider_cooldowns } from '../server/provider_cooldown.js';
import { reset_provider_health } from '../server/provider_health.js';
import {
	get_spend_snapshot,
	reset_spend_ledger,
} from '../server/spend_caps.js';
import { reset_http_cache } from './http_cache.js';

/**
 * Firecrawl crawl, map, extract and actions credits in the spend
 * ledger, end to end: the real server and a credit cap. The response
 * shapes are assumed from Firecrawl's v2 documentation and never
 * verified live: a numeric `creditsUsed` at the top level of a crawl
 * status and of a map answer, or under `data.metadata` of
 * an actions or JSON scrape. A body without it records nothing and still
 * succeeds; a replay from the local cache adds nothing.
 */

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
const fetch_mock = vi.fn();
let server: ReturnType<typeof create_server>;
let directory: string;
let sequence = 0;

const call = async (name: string, args: Record<string, unknown>) =>
	(await server.receive(
		{
			jsonrpc: '2.0',
			id: ++sequence,
			method: 'tools/call',
			params: { name, arguments: args },
		},
		{} as any,
	)) as any;
const credits = () => {
	const snapshot = get_spend_snapshot();
	return snapshot.enabled
		? (snapshot.accounts.firecrawl?.day.credits ?? 0)
		: undefined;
};

interface Shape {
	crawl?: unknown;
	map?: unknown;
	extract?: { creditsUsed?: unknown; json?: unknown };
	actions?: unknown;
}
const respond = (shape: Shape) =>
	fetch_mock.mockImplementation(
		async (target: string, init: RequestInit = {}) => {
			const url = new URL(String(target));
			if (url.pathname === '/v2/crawl' && init.method === 'POST')
				return Response.json({ success: true, id: 'crawl-1' });
			if (url.pathname === '/v2/crawl/crawl-1')
				return Response.json({
					success: true,
					status: 'completed',
					total: 1,
					completed: 1,
					data: [
						{
							url: 'https://example.com/a',
							markdown: '# Page A',
						},
					],
					...(shape.crawl as object),
				});
			if (url.pathname === '/v2/map')
				return Response.json({
					success: true,
					links: [{ url: 'https://example.com/a' }],
					...(shape.map as object),
				});
			if (url.pathname === '/v2/scrape' && shape.extract)
				return Response.json({
					success: true,
					data: {
						json:
							'json' in shape.extract
								? shape.extract.json
								: { title: 'Extracted' },
						metadata: { creditsUsed: shape.extract.creditsUsed },
					},
				});
			if (url.pathname === '/v2/scrape')
				return Response.json({
					success: true,
					data: {
						markdown: 'After the interactions',
						metadata: { ...(shape.actions as object) },
					},
				});
			throw new Error(`unexpected ${url.pathname}`);
		},
	);

const crawl = () => call('web_crawl', { url: 'https://example.com' });
const map = () => call('web_map', { url: 'https://example.com' });
const extract = () =>
	call('web_extract', {
		provider: 'firecrawl',
		mode: 'extract',
		url: 'https://example.com',
	});
const actions = () =>
	call('web_extract', {
		provider: 'firecrawl',
		mode: 'actions',
		url: 'https://example.com',
	});

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-fc-credits-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=500');
	reset_http_cache();
	for (const item of settings) item.api_key = undefined;
	for (const name of [
		'firecrawl_scrape',
		'firecrawl_crawl',
		'firecrawl_map',
		'firecrawl_extract',
		'firecrawl_actions',
	] as const)
		config.processing[name].api_key = 'credits-fixture-key';
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 50 });
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	reset_provider_cooldowns();
	reset_spend_ledger();
	server = create_server({ name: 'firecrawl-credits', version: '1' });
});

afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	vi.useRealTimers();
	reset_http_cache();
	reset_provider_cooldowns();
	reset_provider_health();
	reset_spend_ledger();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

// The job waits sleep between polls; fake timers skip the sleeps.
const settle = async <T>(promise: Promise<T>) => {
	let done = false;
	void promise.then(
		() => (done = true),
		() => (done = true),
	);
	while (!done) await vi.advanceTimersByTimeAsync(1000);
	return promise;
};

it.each([
	['crawl', crawl, { crawl: { creditsUsed: 25 } }, 25],
	['map', map, { map: { creditsUsed: 5 } }, 5],
	['extract', extract, { extract: { creditsUsed: 15 } }, 15],
	['actions', actions, { actions: { creditsUsed: 7 } }, 7],
] as const)(
	'records the credits a %s response reports',
	async (_mode, run, shape, expected) => {
		respond(shape);
		const response = await settle(run());
		expect(response.result.isError).not.toBe(true);
		expect(credits()).toBe(expected);
	},
);

it.each([
	['crawl', crawl, 'crawl'],
	['map', map, 'map'],
	['extract', extract, 'extract'],
	['actions', actions, 'actions'],
] as const)(
	'succeeds and records nothing when a %s response has no numeric credits',
	async (_mode, run, key) => {
		for (const value of [undefined, '12', -1, null]) {
			respond({ [key]: { creditsUsed: value } });
			const response = await settle(run());
			expect(response.result.isError).not.toBe(true);
		}
		expect(credits()).toBe(0);
	},
);

it('falls back to the page credits of a crawl status without a total', async () => {
	respond({
		crawl: {
			data: [
				{
					url: 'https://example.com/a',
					markdown: '# A',
					metadata: { creditsUsed: 1 },
				},
				{
					url: 'https://example.com/b',
					markdown: '# B',
					metadata: { creditsUsed: 2 },
				},
			],
		},
	});
	expect((await settle(crawl())).result.isError).not.toBe(true);
	expect(credits()).toBe(3);
});

it('counts a crawl total once, not again for each page', async () => {
	respond({
		crawl: {
			creditsUsed: 4,
			data: [
				{
					url: 'https://example.com/a',
					markdown: '# A',
					metadata: { creditsUsed: 4 },
				},
			],
		},
	});
	expect((await settle(crawl())).result.isError).not.toBe(true);
	expect(credits()).toBe(4);
});

it('records nothing for a map replayed from the local cache', async () => {
	respond({ map: { creditsUsed: 5 } });
	expect((await map()).result.isError).not.toBe(true);
	expect((await map()).result.isError).not.toBe(true);
	expect(
		fetch_mock.mock.calls.filter(([target]) =>
			String(target).endsWith('/v2/map'),
		),
	).toHaveLength(1);
	expect(credits()).toBe(5);
});

it.each([
	[
		'a crawl whose pages all failed',
		crawl,
		{
			crawl: {
				creditsUsed: 3,
				data: [{ url: 'https://example.com/a', error: 'blocked' }],
			},
		},
		3,
	],
	[
		'a map that found nothing',
		map,
		{ map: { creditsUsed: 1, links: [] } },
		1,
	],
	[
		'an extract with no data',
		extract,
		{ extract: { creditsUsed: 2, json: null } },
		2,
	],
	[
		'actions that yielded no content',
		actions,
		{ actions: { creditsUsed: 6 } },
		6,
	],
] as const)(
	'records the credits of %s',
	async (label, run, shape, expected) => {
		respond(shape);
		if (label.startsWith('actions'))
			fetch_mock.mockImplementation(async () =>
				Response.json({
					success: true,
					data: { markdown: '', metadata: { creditsUsed: 6 } },
				}),
			);
		const response = await settle(run());
		expect(response.result.isError).toBe(true);
		expect(credits()).toBe(expected);
	},
);
