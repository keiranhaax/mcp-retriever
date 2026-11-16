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
import { reset_http_cache } from '../../common/http_cache.js';
import { config } from '../../config/env.js';
import { create_server } from '../create_server.js';
import {
	get_provider_cooldown,
	reset_provider_cooldowns,
} from '../provider_cooldown.js';
import {
	get_provider_health_snapshot,
	reset_provider_health,
} from '../provider_health.js';

/**
 * The audit's headline cases through the real server with a stubbed
 * fetch: a provider that worked but found nothing reports that as an
 * outcome, and one page a scraper refuses fails only that page. None
 * of them may mark the provider unhealthy, open a cooldown, or leave
 * an empty answer in the HTTP cache.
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
const health = (provider: string) =>
	get_provider_health_snapshot().processing[provider];
const expect_untouched = (provider: string) => {
	expect(health(provider)).toMatchObject({
		last_runtime_status: 'unknown',
	});
	expect(health(provider).active_error).not.toBe(true);
	expect(
		get_provider_cooldown('processing', provider),
	).toBeUndefined();
};

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-outcomes-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
	reset_http_cache();
	for (const item of settings) item.api_key = undefined;
	config.processing.tavily_extract.api_key = 'outcomes-fixture-key';
	config.processing.firecrawl_scrape.api_key = 'outcomes-fixture-key';
	config.processing.firecrawl_search.api_key = 'outcomes-fixture-key';
	config.processing.firecrawl_map.api_key = 'outcomes-fixture-key';
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	reset_provider_cooldowns();
	server = create_server({ name: 'outcomes-offline', version: '1' });
});

afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	reset_http_cache();
	reset_provider_cooldowns();
	reset_provider_health();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

describe('empty outcomes', () => {
	it.each([
		{
			label: 'a Firecrawl search with zero hits',
			args: {
				provider: 'firecrawl',
				mode: 'search',
				query: 'needle',
			},
			body: { success: true, data: { web: [] } },
			provider: 'firecrawl_search',
			message: 'No search results returned',
		},
		{
			label: 'a Firecrawl map with no links',
			args: {
				provider: 'firecrawl',
				mode: 'map',
				url: 'https://example.com',
			},
			body: { success: true, links: [] },
			provider: 'firecrawl_map',
			message: 'No URLs discovered during mapping',
		},
	])(
		'reports $label as no_results and spares the provider',
		async ({ args, body, provider, message }) => {
			fetch_mock.mockImplementation(async () => Response.json(body));
			const response = await call(args);
			expect(response.result.isError).toBe(true);
			expect(response.result.structuredContent).toEqual({
				ok: false,
				error: { kind: 'no_results', retryable: false, provider },
			});
			expect(response.result.content[0].text).toBe(
				`${provider} error [PROVIDER_ERROR]: ${message}`,
			);
			expect(fetch_mock).toHaveBeenCalledTimes(1);
			expect_untouched('firecrawl');
		},
	);

	it('reports a Tavily page with nothing extractable as no_content and does not cache it', async () => {
		const page = 'https://example.com/paywalled';
		const empty = () =>
			Response.json({
				results: [],
				failed_results: [
					{ url: page, error: 'PRIVATE upstream reason' },
				],
			});
		fetch_mock.mockImplementation(async () => empty());
		for (const _attempt of [1, 2]) {
			const response = await call({ provider: 'tavily', url: page });
			expect(response.result.isError).toBe(true);
			expect(response.result.structuredContent).toEqual({
				ok: false,
				error: {
					kind: 'no_content',
					retryable: false,
					provider: 'tavily_extract',
				},
			});
			expect(JSON.stringify(response)).not.toContain('PRIVATE');
		}
		// Nothing was cached: the second identical call reached Tavily.
		expect(fetch_mock).toHaveBeenCalledTimes(2);
		expect_untouched('tavily');

		// The cache is on: a page that did extract is replayed.
		fetch_mock.mockImplementation(async () =>
			Response.json({
				results: [{ url: page, raw_content: 'Page body' }],
				failed_results: [],
			}),
		);
		for (const _attempt of [1, 2])
			expect(
				(await call({ provider: 'tavily', url: page })).result
					.isError,
			).not.toBe(true);
		expect(fetch_mock).toHaveBeenCalledTimes(3);
	});
});

describe('a Firecrawl scrape batch with one refused page', () => {
	it.each([
		{ label: 'no structured message', body: {} },
		{
			label: 'a site refusal',
			body: {
				success: false,
				error:
					'This website is no longer supported, please reach out to support',
			},
		},
	])(
		'returns the good pages and one blocked entry for a 403 with $label',
		async ({ body }) => {
			const urls = [
				'https://example.com/a',
				'https://example.com/refused',
				'https://example.com/c',
			];
			fetch_mock.mockImplementation(
				async (_target: string, init: RequestInit) => {
					const { url } = JSON.parse(init.body as string);
					if (url.endsWith('/refused'))
						return Response.json(body, { status: 403 });
					return Response.json({
						success: true,
						data: { markdown: `GOOD ${url}` },
					});
				},
			);
			const response = await call({
				provider: 'firecrawl',
				url: urls,
				response_mode: 'full',
			});
			expect(response.result.isError).not.toBe(true);
			const result = response.result.structuredContent.data.result;
			expect(
				result.raw_contents
					.filter((item: any) => item.content)
					.map((item: any) => item.content),
			).toEqual([
				'GOOD https://example.com/a',
				'GOOD https://example.com/c',
			]);
			expect(result.metadata.failed).toEqual([
				{ url: 'https://example.com/refused', kind: 'blocked' },
			]);
			expect(fetch_mock).toHaveBeenCalledTimes(3);
			expect(health('firecrawl').last_runtime_status).not.toBe(
				'entitlement_required',
			);
			expect(health('firecrawl').active_error).not.toBe(true);
			expect(
				get_provider_cooldown('processing', 'firecrawl'),
			).toBeUndefined();

			// The next scrape is admitted at once.
			const next = await call({
				provider: 'firecrawl',
				url: 'https://example.com/next',
			});
			expect(next.result.isError).not.toBe(true);
			expect(fetch_mock).toHaveBeenCalledTimes(4);
		},
	);
});

it('does not read a single refused page as a key problem', async () => {
	fetch_mock.mockImplementation(async () =>
		Response.json(
			{
				success: false,
				error:
					'This website is no longer supported, please reach out to support PRIVATE_SITE_CANARY',
			},
			{ status: 403 },
		),
	);
	const response = await call({
		provider: 'firecrawl',
		url: 'https://example.com/refused',
	});
	expect(response.result.isError).toBe(true);
	expect(response.result.content[0].text).toContain(
		'firecrawl_scrape error [API_ERROR]: Provider rejected the request (HTTP 403)',
	);
	expect(response.result.structuredContent.error).toEqual({
		kind: 'upstream_failure',
		retryable: false,
		http_status: 403,
		provider: 'firecrawl_scrape',
	});
	expect(JSON.stringify(response)).not.toContain(
		'PRIVATE_SITE_CANARY',
	);
	expect(health('firecrawl').last_runtime_status).not.toBe(
		'entitlement_required',
	);
});
