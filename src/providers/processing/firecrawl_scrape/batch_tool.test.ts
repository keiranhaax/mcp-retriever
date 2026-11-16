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
import { reset_http_cache } from '../../../common/http_cache.js';
import { config } from '../../../config/env.js';
import { create_server } from '../../../server/create_server.js';
import {
	get_provider_cooldown,
	reset_provider_cooldowns,
} from '../../../server/provider_cooldown.js';
import {
	get_provider_health_snapshot,
	reset_provider_health,
} from '../../../server/provider_health.js';
import {
	get_spend_snapshot,
	reset_spend_ledger,
} from '../../../server/spend_caps.js';

/**
 * A scrape batch through the real server, with a credit cap: a stop
 * that every later URL would hit keeps the pages already delivered and
 * paid for, and their credits reach the ledger.
 */

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
const fetch_mock = vi.fn();
let server: ReturnType<typeof create_server>;
let directory: string;
let sequence = 0;

const call = async (args: Record<string, unknown>) =>
	(await server.receive(
		{
			jsonrpc: '2.0',
			id: ++sequence,
			method: 'tools/call',
			params: { name: 'web_extract', arguments: args },
		},
		{} as any,
	)) as any;
const page = (path: string) => `https://example.test/${path}`;
const pages = (...paths: string[]) => paths.map(page);
const good = (url: string) =>
	Response.json({
		success: true,
		data: {
			markdown: `GOOD ${url}`,
			metadata: { sourceURL: url, creditsUsed: 1 },
		},
	});
const later = (ms: number, answer: () => Response) =>
	new Promise<Response>((resolve) =>
		setTimeout(() => resolve(answer()), ms),
	);
const respond = (answer: (url: string) => Promise<Response>) =>
	fetch_mock.mockImplementation(
		async (_target: string, init: RequestInit) =>
			answer(JSON.parse(init.body as string).url),
	);
const credits = () => {
	const snapshot = get_spend_snapshot();
	return snapshot.enabled
		? (snapshot.accounts.firecrawl?.day.credits ?? 0)
		: undefined;
};
const scrape = (urls: string[]) =>
	call({ provider: 'firecrawl', url: urls, response_mode: 'full' });

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-scrape-batch-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
	reset_http_cache();
	for (const item of settings) item.api_key = undefined;
	config.processing.firecrawl_scrape.api_key = 'batch-fixture-key';
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	reset_provider_cooldowns();
	reset_spend_ledger();
	server = create_server({ name: 'scrape-batch', version: '1' });
});

afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	reset_provider_cooldowns();
	reset_provider_health();
	reset_spend_ledger();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

describe('a scrape batch stopped midway', () => {
	it('returns six pages and one rate_limited entry for a 429 on URL 5 of 7', async () => {
		respond(async (url) =>
			url.endsWith('/e')
				? later(50, () =>
						Response.json(
							{ error: 'Rate limit exceeded' },
							{ status: 429, headers: { 'Retry-After': '30' } },
						),
					)
				: good(url),
		);
		const response = await scrape(
			pages('a', 'b', 'c', 'd', 'e', 'f', 'g'),
		);
		expect(response.result.isError).not.toBe(true);
		const data = response.result.structuredContent.data;
		expect(
			data.result.raw_contents.map((item: any) => item.content),
		).toEqual(
			['a', 'b', 'c', 'd', 'f', 'g'].map(
				(path) => `GOOD ${page(path)}`,
			),
		);
		expect(data.result.metadata.failed).toEqual([
			{ url: page('e'), kind: 'rate_limited' },
		]);
		const warning =
			'Scrape batch stopped early by a provider rate limit: 1 of 7 URLs were not read. Retry the URLs listed in metadata.failed with kind rate_limited or stopped.';
		expect(data.result.metadata.warnings).toEqual([warning]);
		expect(data.warnings).toContain(warning);
		expect(fetch_mock).toHaveBeenCalledTimes(7);
		expect(credits()).toBe(6);
	});

	it('returns the delivered pages and records their credits after a 402 on the third URL', async () => {
		respond(async (url) =>
			url.endsWith('/c')
				? later(50, () =>
						Response.json(
							{ error: 'Payment required' },
							{ status: 402 },
						),
					)
				: later(100, () => good(url)),
		);
		const response = await scrape(
			pages('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'),
		);
		expect(response.result.isError).not.toBe(true);
		const result = response.result.structuredContent.data.result;
		// The pages already in flight finish; nothing new is sent.
		expect(
			result.raw_contents.map((item: any) => item.content),
		).toEqual(['a', 'b', 'd'].map((path) => `GOOD ${page(path)}`));
		expect(result.metadata.failed).toEqual(
			['c', 'e', 'f', 'g', 'h'].map((path) => ({
				url: page(path),
				kind: 'stopped',
			})),
		);
		expect(result.metadata.warnings).toEqual([
			'Scrape batch stopped early because the provider refused further requests: 5 of 8 URLs were not read. Retry the URLs listed in metadata.failed with kind rate_limited or stopped.',
		]);
		expect(fetch_mock).toHaveBeenCalledTimes(4);
		expect(credits()).toBe(3);
	});

	it('still throws rate_limit when a 429 comes before any page', async () => {
		respond(async (url) =>
			url.endsWith('/a')
				? Response.json(
						{ error: 'Rate limit exceeded' },
						{ status: 429, headers: { 'Retry-After': '30' } },
					)
				: later(20, () =>
						Response.json({ error: 'missing' }, { status: 404 }),
					),
		);
		const response = await scrape(pages('a', 'b', 'c'));
		expect(response.result.isError).toBe(true);
		expect(response.result.structuredContent.error).toMatchObject({
			kind: 'rate_limit',
			http_status: 429,
		});
		expect(credits()).toBe(0);
	});

	it('still fails a 401 midway, but records the pages already billed', async () => {
		respond(async (url) =>
			url.endsWith('/c')
				? later(50, () =>
						Response.json({ error: 'Unauthorized' }, { status: 401 }),
					)
				: later(100, () => good(url)),
		);
		const response = await scrape(pages('a', 'b', 'c', 'd', 'e'));
		expect(response.result.isError).toBe(true);
		expect(response.result.structuredContent.error).toMatchObject({
			kind: 'authentication',
			http_status: 401,
		});
		expect(fetch_mock).toHaveBeenCalledTimes(4);
		expect(credits()).toBe(3);
	});
});

describe('a scrape batch where every URL is refused for the key', () => {
	it('reports entitlement, not no_content, and records it in health', async () => {
		respond(async () =>
			Response.json(
				{
					error: 'Your API key does not have access to this endpoint',
				},
				{ status: 403 },
			),
		);
		const response = await scrape(
			pages('a', 'b', 'c', 'd', 'e', 'f'),
		);
		expect(response.result.isError).toBe(true);
		expect(response.result.structuredContent.error).toMatchObject({
			kind: 'entitlement',
			http_status: 403,
		});
		expect(
			get_provider_health_snapshot().processing.firecrawl,
		).toMatchObject({ last_runtime_status: 'entitlement_required' });
		expect(
			get_provider_cooldown('processing', 'firecrawl'),
		).toBeUndefined();
	});

	it('keeps per-URL blocked entries when only some URLs are refused', async () => {
		respond(async (url) =>
			url.endsWith('/b')
				? Response.json(
						{
							error:
								'Your API key does not have access to this endpoint',
						},
						{ status: 403 },
					)
				: good(url),
		);
		const response = await scrape(pages('a', 'b', 'c'));
		expect(response.result.isError).not.toBe(true);
		expect(
			response.result.structuredContent.data.result.metadata.failed,
		).toEqual([{ url: page('b'), kind: 'blocked' }]);
	});
});
