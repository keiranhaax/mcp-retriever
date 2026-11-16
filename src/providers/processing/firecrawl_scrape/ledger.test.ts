import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reset_http_cache } from '../../../common/http_cache.js';
import { config } from '../../../config/env.js';
import { create_server } from '../../../server/create_server.js';
import { reset_provider_cooldowns } from '../../../server/provider_cooldown.js';
import { reset_provider_health } from '../../../server/provider_health.js';
import {
	get_spend_snapshot,
	reset_spend_ledger,
} from '../../../server/spend_caps.js';

/**
 * Firecrawl scrape credits in the spend ledger, end to end: the real
 * server, the real HTTP cache and a credit cap. Only real responses
 * count, including ones that turn out empty; a replay adds nothing.
 */

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
const fetch_mock = vi.fn();
let server: ReturnType<typeof create_server>;
let directory: string;
let sequence = 0;

const scrape = async (url: string | string[]) =>
	(await server.receive(
		{
			jsonrpc: '2.0',
			id: ++sequence,
			method: 'tools/call',
			params: {
				name: 'web_extract',
				arguments: { provider: 'firecrawl', url },
			},
		},
		{} as any,
	)) as any;
const document = (url: string, markdown: string, credits: number) =>
	Response.json({
		success: true,
		data: {
			markdown,
			metadata: { sourceURL: url, creditsUsed: credits },
		},
	});
const respond = (answer: (url: string) => Response) =>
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

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-scrape-ledger-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
	reset_http_cache();
	for (const item of settings) item.api_key = undefined;
	config.processing.firecrawl_scrape.api_key = 'ledger-fixture-key';
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	reset_provider_cooldowns();
	reset_spend_ledger();
	server = create_server({ name: 'scrape-ledger', version: '1' });
});

afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	reset_http_cache();
	reset_provider_cooldowns();
	reset_provider_health();
	reset_spend_ledger();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

it('records the credits of a real scrape batch and nothing for its replay', async () => {
	const urls = ['https://example.test/a', 'https://example.test/b'];
	respond((url) =>
		document(url, `page ${url}`, url.endsWith('/a') ? 1 : 2),
	);
	expect((await scrape(urls)).result.isError).not.toBe(true);
	expect(credits()).toBe(3);
	expect(fetch_mock).toHaveBeenCalledTimes(2);

	expect((await scrape(urls)).result.isError).not.toBe(true);
	// Both scrapes were replayed from the cache.
	expect(fetch_mock).toHaveBeenCalledTimes(2);
	expect(credits()).toBe(3);
});

it('records the credits of a single scrape that comes back empty', async () => {
	respond((url) => document(url, '', 1));
	const response = await scrape('https://example.test/empty');
	expect(response.result.isError).toBe(true);
	expect(response.result.content[0].text).toContain(
		'No content extracted from URL',
	);
	expect(credits()).toBe(1);
});

it('records the credits of a batch in which every page is empty', async () => {
	respond((url) => document(url, '', 1));
	const response = await scrape([
		'https://example.test/a',
		'https://example.test/b',
	]);
	expect(response.result.isError).toBe(true);
	expect(response.result.content[0].text).toContain(
		'Failed to extract content from all URLs',
	);
	expect(credits()).toBe(2);
});
