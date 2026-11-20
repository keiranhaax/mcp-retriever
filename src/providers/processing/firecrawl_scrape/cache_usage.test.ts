import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { reset_http_cache } from '../../../common/http_cache.js';
import {
	get_response_metadata,
	set_response_metadata,
} from '../../../common/response_metadata.js';
import { config } from '../../../config/env.js';
import { FirecrawlScrapeProvider } from './index.js';

// Contract C3 (WS1) makes make_firecrawl_request flag a cache replay
// on the data it returns; this stands in for that until it lands.
const state = vi.hoisted(() => ({
	replay: (_body: Record<string, unknown>): boolean => false,
	credits_for_all: false,
}));
vi.mock(
	'../../../common/firecrawl_utils.js',
	async (import_original) => {
		const actual =
			await import_original<
				typeof import('../../../common/firecrawl_utils.js')
			>();
		const metadata =
			await import('../../../common/response_metadata.js');
		return {
			...actual,
			make_firecrawl_request: (async (...args) => {
				const data = await actual.make_firecrawl_request(...args);
				if (state.replay(args[3]))
					metadata.mark_response_cached(data as object);
				return data;
			}) as typeof actual.make_firecrawl_request,
		};
	},
);
// Contract C2 (WS3) makes set_response_metadata count creditsUsed for
// every Firecrawl provider. The spy records the calls; with
// `credits_for_all` it applies them the way C2 will, so batch sums are
// observable here.
vi.mock(
	'../../../common/response_metadata.js',
	async (import_original) => {
		const actual =
			await import_original<
				typeof import('../../../common/response_metadata.js')
			>();
		return {
			...actual,
			set_response_metadata: vi.fn(
				(result: object, raw: unknown, provider?: string) =>
					actual.set_response_metadata(
						result,
						raw,
						state.credits_for_all ? 'firecrawl_agent' : provider,
					),
			),
		};
	},
);

const fetch_mock = vi.fn();
const previous = { ...config.processing.firecrawl_scrape };
const set_metadata = vi.mocked(set_response_metadata);

const page = (url: string, credits?: number) =>
	Response.json({
		success: true,
		data: {
			markdown: `page ${url}`,
			metadata: {
				sourceURL: url,
				...(credits !== undefined ? { creditsUsed: credits } : {}),
			},
		},
	});

beforeEach(() => {
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
	reset_http_cache();
	fetch_mock.mockReset();
	set_metadata.mockClear();
	state.replay = () => false;
	state.credits_for_all = false;
	vi.stubGlobal('fetch', fetch_mock);
	config.processing.firecrawl_scrape.api_key = 'fc-test-key';
	config.processing.firecrawl_scrape.base_url =
		'https://api.firecrawl.dev/v2/scrape';
	fetch_mock.mockImplementation(async (_url, init) =>
		page(JSON.parse(String(init.body)).url, 1),
	);
});

afterEach(() => {
	Object.assign(config.processing.firecrawl_scrape, previous);
	reset_http_cache();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe('Firecrawl scrape cache use', () => {
	it('reuses an identical plain scrape from the local cache', async () => {
		const provider = new FirecrawlScrapeProvider();
		await provider.process_content('https://example.test/x');
		await provider.process_content('https://example.test/x');
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ maxAge: 0 },
		{ maxAge: 1000 },
		{ zeroDataRetention: true },
		{ storeInCache: false },
	])(
		'never replays a live or private scrape: %j',
		async (options) => {
			const provider = new FirecrawlScrapeProvider();
			const first = await provider.process_content(
				'https://example.test/x',
				'basic',
				options,
			);
			const second = await provider.process_content(
				'https://example.test/x',
				'basic',
				options,
			);
			expect(fetch_mock).toHaveBeenCalledTimes(2);
			expect(first.content).toBe(second.content);
		},
	);
});

describe('Firecrawl scrape maxAge', () => {
	afterEach(() => vi.useRealTimers());

	it('never serves a local entry older than the maxAge it asks for', async () => {
		vi.stubEnv('RETRIEVER_HTTP_CACHE_TTL_MS', '3600000');
		let version = 0;
		fetch_mock.mockImplementation(async () =>
			Response.json({
				success: true,
				data: { markdown: `v${++version}` },
			}),
		);
		const provider = new FirecrawlScrapeProvider();
		const started = Date.now();
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(started);
		const first = await provider.process_content(
			'https://example.test/x',
			'basic',
			{ maxAge: 1000 },
		);
		vi.setSystemTime(started + 120_000);
		const second = await provider.process_content(
			'https://example.test/x',
			'basic',
			{ maxAge: 1000 },
		);
		expect(fetch_mock).toHaveBeenCalledTimes(2);
		expect([first.content, second.content]).toEqual(['v1', 'v2']);
	});
});

describe('Firecrawl scrape usage', () => {
	it('reports the per-document credits of a real scrape', async () => {
		await new FirecrawlScrapeProvider().process_content(
			'https://example.test/x',
		);
		expect(set_metadata).toHaveBeenCalledWith(
			expect.any(Object),
			{ creditsUsed: 1 },
			'firecrawl_scrape',
		);
	});

	it('sums the credits of a batch', async () => {
		state.credits_for_all = true;
		fetch_mock.mockImplementation(async (_url, init) => {
			const url = JSON.parse(String(init.body)).url as string;
			return url.endsWith('/bad')
				? new Response('{}', { status: 500 })
				: page(url, url.endsWith('/a') ? 2 : 3);
		});
		const result =
			await new FirecrawlScrapeProvider().process_content([
				'https://example.test/a',
				'https://example.test/b',
				'https://example.test/bad',
			]);
		expect(get_response_metadata(result)).toMatchObject({
			usage: { credits: 5 },
		});
		expect(get_response_metadata(result)?.cached).toBeUndefined();
	});

	it('marks a replayed scrape cached and reports no credits for it', async () => {
		state.credits_for_all = true;
		state.replay = () => true;
		const result =
			await new FirecrawlScrapeProvider().process_content(
				'https://example.test/x',
			);
		expect(get_response_metadata(result)).toEqual({ cached: true });
		expect(set_metadata).not.toHaveBeenCalled();
		expect(JSON.stringify(result.metadata)).not.toContain(
			'creditsUsed',
		);
	});

	it('counts only the real scrapes of a partly replayed batch', async () => {
		state.credits_for_all = true;
		state.replay = (body) => String(body.url).endsWith('/a');
		const result =
			await new FirecrawlScrapeProvider().process_content([
				'https://example.test/a',
				'https://example.test/b',
			]);
		expect(get_response_metadata(result)).toEqual({
			usage: { credits: 1 },
		});
	});
});
