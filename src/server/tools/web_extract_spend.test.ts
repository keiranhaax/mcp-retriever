import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reset_http_cache } from '../../common/http_cache.js';
import { config } from '../../config/env.js';
import { create_server } from '../create_server.js';
import { reset_provider_cooldowns } from '../provider_cooldown.js';
import { reset_provider_health } from '../provider_health.js';
import {
	get_spend_snapshot,
	reset_spend_ledger,
} from '../spend_caps.js';

/**
 * A read of many URLs costs about that many times a read of one, so a
 * cheap first read must not let parallel large batches all past a cap.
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
const batch = (prefix: string, size: number) =>
	Array.from(
		{ length: size },
		(_, i) => `https://example.test/${prefix}/${i}`,
	);
const credits = () => {
	const snapshot = get_spend_snapshot();
	return snapshot.enabled
		? (snapshot.accounts.firecrawl?.day.credits ?? 0)
		: undefined;
};

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-extract-spend-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=30');
	reset_http_cache();
	for (const item of settings) item.api_key = undefined;
	config.processing.firecrawl_scrape.api_key = 'spend-fixture-key';
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	reset_provider_cooldowns();
	reset_spend_ledger();
	server = create_server({ name: 'extract-spend', version: '1' });
	// One credit per page.
	fetch_mock.mockImplementation(
		async (_target: string, init: RequestInit) => {
			const { url } = JSON.parse(init.body as string);
			await new Promise((resolve) => setTimeout(resolve, 20));
			return Response.json({
				success: true,
				data: {
					markdown: `page ${url}`,
					metadata: { sourceURL: url, creditsUsed: 1 },
				},
			});
		},
	);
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

it.each(['web_extract', 'web_read'])(
	'%s reserves per URL, so parallel 20-URL reads after a 1-URL read do not all run',
	async (tool) => {
		const read = (url: string | string[]) =>
			call(tool, { provider: 'firecrawl', url });
		expect(
			(await read('https://example.test/one')).result.isError,
		).not.toBe(true);
		expect(credits()).toBe(1);
		const responses = await Promise.all(
			Array.from({ length: 5 }, (_, i) => read(batch(`b${i}`, 20))),
		);
		const ran = responses.filter(
			(response) => response.result.isError !== true,
		);
		// Each 20-URL read reserves 20 credits: the first fits, the second
		// fits beside it, the rest see 1 + 20 + 20 reach the cap of 30.
		expect(ran).toHaveLength(2);
		for (const response of responses.filter(
			(item) => item.result.isError === true,
		))
			expect(response.result.structuredContent.error).toMatchObject({
				kind: 'spend_cap',
			});
		expect(credits()).toBe(41);
	},
);
