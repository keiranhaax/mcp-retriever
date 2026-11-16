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
import { config } from '../../../config/env.js';
import { create_server } from '../../../server/create_server.js';
import { reset_provider_cooldowns } from '../../../server/provider_cooldown.js';
import { reset_provider_health } from '../../../server/provider_health.js';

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

beforeEach(() => {
	directory = mkdtempSync(
		join(tmpdir(), 'retriever-batch-cooldown-'),
	);
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	for (const item of settings) item.api_key = undefined;
	config.processing.firecrawl_scrape.api_key = 'fixture';
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	reset_provider_cooldowns();
	server = create_server({ name: 'batch-cooldown', version: '1' });
});

afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	reset_provider_cooldowns();
	reset_provider_health();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

describe('web_extract Firecrawl batch with one failing URL', () => {
	it('returns the good pages and opens no provider cooldown', async () => {
		fetch_mock.mockImplementation(
			async (_url: string, init: RequestInit) => {
				const { url } = JSON.parse(init.body as string);
				if (url.endsWith('/bad'))
					return new Response(
						JSON.stringify({
							success: false,
							error: 'all engines failed',
						}),
						{ status: 500 },
					);
				return Response.json({
					success: true,
					data: { markdown: `GOOD ${url}` },
				});
			},
		);
		const first = await call({
			provider: 'firecrawl',
			url: [
				'https://example.com/a',
				'https://example.com/bad',
				'https://example.com/c',
			],
		});
		expect(first.result?.isError).toBeFalsy();
		const text = JSON.stringify(first.result);
		expect(text).toContain('GOOD https://example.com/a');
		expect(text).toContain('GOOD https://example.com/c');
		expect(text).toContain('upstream_error');

		const second = await call({
			provider: 'firecrawl',
			url: 'https://example.com/a',
		});
		expect(second.result?.isError).toBeFalsy();
		expect(JSON.stringify(second.result)).not.toContain(
			'provider_cooldown',
		);
		expect(fetch_mock).toHaveBeenCalledTimes(4);
	});
});
