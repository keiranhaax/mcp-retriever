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
 * Firecrawl search credits in the spend ledger, end to end: the real
 * server, the real HTTP cache and a credit cap. Only real responses
 * count, including a search that found nothing; a replay adds nothing.
 */

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
const fetch_mock = vi.fn();
let server: ReturnType<typeof create_server>;
let directory: string;
let sequence = 0;

const search = async (query: string) =>
	(await server.receive(
		{
			jsonrpc: '2.0',
			id: ++sequence,
			method: 'tools/call',
			params: {
				name: 'web_extract',
				arguments: { provider: 'firecrawl', mode: 'search', query },
			},
		},
		{} as any,
	)) as any;
const credits = () => {
	const snapshot = get_spend_snapshot();
	return snapshot.enabled
		? (snapshot.accounts.firecrawl?.day.credits ?? 0)
		: undefined;
};

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-search-ledger-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
	reset_http_cache();
	for (const item of settings) item.api_key = undefined;
	// web_extract offers the firecrawl provider once scrape is set.
	config.processing.firecrawl_scrape.api_key = 'ledger-fixture-key';
	config.processing.firecrawl_search.api_key = 'ledger-fixture-key';
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	reset_provider_cooldowns();
	reset_spend_ledger();
	server = create_server({ name: 'search-ledger', version: '1' });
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

it('records the credits of a real search and nothing for its replay', async () => {
	fetch_mock.mockImplementation(async () =>
		Response.json({
			success: true,
			creditsUsed: 2,
			data: {
				web: [
					{
						url: 'https://example.test/hit',
						title: 'Hit',
						description: 'needle',
					},
				],
			},
		}),
	);
	expect((await search('needle')).result.isError).not.toBe(true);
	expect(credits()).toBe(2);

	expect((await search('needle')).result.isError).not.toBe(true);
	// The second search was replayed from the cache.
	expect(fetch_mock).toHaveBeenCalledTimes(1);
	expect(credits()).toBe(2);
});

it('records the credits of a search that found nothing', async () => {
	fetch_mock.mockImplementation(async () =>
		Response.json({
			success: true,
			creditsUsed: 2,
			data: { web: [] },
		}),
	);
	const response = await search('nothing matches this');
	expect(response.result.isError).toBe(true);
	expect(response.result.content[0].text).toContain(
		'No search results returned',
	);
	expect(credits()).toBe(2);
});
