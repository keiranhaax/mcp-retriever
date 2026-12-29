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
const extract = config.processing.firecrawl_extract;
const extract_url = extract.base_url;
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
	extract.base_url = extract_url;
	vi.useRealTimers();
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

it('reserves a Firecrawl search per hit it may return', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
	config.processing.firecrawl_search.api_key = 'spend-fixture-key';
	// One credit per hit.
	fetch_mock.mockImplementation(
		async (_target: string, init: RequestInit) => {
			const { limit } = JSON.parse(init.body as string);
			await new Promise((resolve) => setTimeout(resolve, 20));
			return Response.json({
				success: true,
				creditsUsed: limit,
				data: {
					web: Array.from({ length: limit }, (_, i) => ({
						url: `https://example.test/hit/${i}`,
						title: `Hit ${i}`,
						description: 'snippet',
					})),
				},
			});
		},
	);
	const find = (limit?: number) =>
		call('web_extract', {
			provider: 'firecrawl',
			mode: 'search',
			query: 'pricing',
			...(limit ? { firecrawl_search_options: { limit } } : {}),
		});
	// A basic search asks for 5 hits by default.
	expect((await find()).result.isError).not.toBe(true);
	expect(credits()).toBe(5);
	const responses = await Promise.all([find(50), find(50), find(50)]);
	// Each 50-hit search holds 50 credits: two fit beside the 5, the
	// third sees 5 + 50 + 50 reach the cap of 100.
	expect(
		responses.filter((response) => response.result.isError !== true),
	).toHaveLength(2);
	expect(
		responses.find((response) => response.result.isError === true)
			?.result.structuredContent.error,
	).toMatchObject({ kind: 'spend_cap' });
	expect(credits()).toBe(105);
});

it('keeps a dear Firecrawl search from pricing a later scrape', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=500');
	config.processing.firecrawl_search.api_key = 'spend-fixture-key';
	const scrape = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(
		async (target: string, init: RequestInit) =>
			String(target).endsWith('/search')
				? Response.json({
						success: true,
						creditsUsed: 50,
						data: {
							web: [{ url: 'https://example.test/s', title: 'S' }],
						},
					})
				: scrape(target, init),
	);
	expect(
		(
			await call('web_extract', {
				provider: 'firecrawl',
				mode: 'search',
				query: 'pricing',
			})
		).result.isError,
	).not.toBe(true);
	expect(credits()).toBe(50);
	// Two 10-URL scrapes at once: at 50 credits a unit they would hold
	// 500 each and the second would be refused while the cap has room.
	const responses = await Promise.all([
		call('web_extract', {
			provider: 'firecrawl',
			url: batch('a', 10),
		}),
		call('web_extract', {
			provider: 'firecrawl',
			url: batch('b', 10),
		}),
	]);
	for (const response of responses)
		expect(response.result.isError).not.toBe(true);
	expect(credits()).toBe(70);
});

const extract_page = () =>
	call('web_extract', {
		provider: 'firecrawl',
		mode: 'extract',
		url: 'https://example.test/p',
		query: 'list prices',
	});

it.each([
	{
		status: 400,
		body: { success: false, data: { metadata: { creditsUsed: 2 } } },
		charged: 2,
	},
	{
		status: 200,
		body: {
			success: true,
			data: { json: { title: 'ok' } },
			creditsUsed: 3,
		},
		charged: 3,
	},
])(
	'counts a Cloud JSON scrape returning HTTP $status',
	async ({ status, body, charged }) => {
		extract.api_key = 'spend-fixture-key';
		extract.base_url = 'https://api.firecrawl.dev/v2/extract';
		fetch_mock.mockResolvedValueOnce(Response.json(body, { status }));
		const { result } = await extract_page();
		expect(result.isError === true).toBe(status === 400);
		expect(credits()).toBe(charged);
	},
);

it('counts the final custom extract total once across polls', async () => {
	vi.useFakeTimers();
	extract.api_key = 'spend-fixture-key';
	extract.base_url = 'https://custom.test/v2/extract';
	fetch_mock
		.mockResolvedValueOnce(
			Response.json({ success: true, id: 'fixture', creditsUsed: 1 }),
		)
		.mockResolvedValueOnce(
			Response.json({ status: 'processing', creditsUsed: 2 }),
		)
		.mockResolvedValueOnce(
			Response.json({
				status: 'completed',
				data: { title: 'ok' },
				creditsUsed: 3,
			}),
		);
	const pending = extract_page();
	await vi.advanceTimersByTimeAsync(6000);
	expect((await pending).result.isError).not.toBe(true);
	expect(fetch_mock).toHaveBeenCalledTimes(3);
	expect(credits()).toBe(3);
});

it('counts Firecrawl search credits under metadata', async () => {
	config.processing.firecrawl_search.api_key = 'spend-fixture-key';
	fetch_mock.mockResolvedValueOnce(
		Response.json({
			success: true,
			metadata: { creditsUsed: 4 },
			data: { web: [{ url: 'https://example.test/s', title: 'S' }] },
		}),
	);
	const { result } = await call('web_extract', {
		provider: 'firecrawl',
		mode: 'search',
		query: 'pricing',
	});
	expect(result.isError).not.toBe(true);
	expect(credits()).toBe(4);
});

it('preserves the scrape charge reported in page metadata', async () => {
	fetch_mock.mockResolvedValueOnce(
		Response.json({
			success: true,
			data: {
				markdown: 'page',
				metadata: { creditsUsed: 2 },
				creditsUsed: 0,
			},
		}),
	);
	const { result } = await call('web_extract', {
		provider: 'firecrawl',
		url: 'https://example.test/p',
	});
	expect(result.isError).not.toBe(true);
	expect(credits()).toBe(2);
});
