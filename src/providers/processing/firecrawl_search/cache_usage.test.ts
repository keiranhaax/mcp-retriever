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
import { FirecrawlSearchProvider } from './index.js';

// Contract C3 (WS1) makes make_firecrawl_request flag a cache replay
// on the data it returns; this stands in for that until it lands.
const state = vi.hoisted(() => ({ replay: false }));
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
				if (state.replay)
					metadata.mark_response_cached(data as object);
				return data;
			}) as typeof actual.make_firecrawl_request,
		};
	},
);
vi.mock(
	'../../../common/response_metadata.js',
	async (import_original) => {
		const actual =
			await import_original<
				typeof import('../../../common/response_metadata.js')
			>();
		return {
			...actual,
			set_response_metadata: vi.fn(actual.set_response_metadata),
		};
	},
);

const fetch_mock = vi.fn();
const previous = { ...config.processing.firecrawl_search };
const set_metadata = vi.mocked(set_response_metadata);

beforeEach(() => {
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
	reset_http_cache();
	fetch_mock.mockReset();
	set_metadata.mockClear();
	state.replay = false;
	vi.stubGlobal('fetch', fetch_mock);
	config.processing.firecrawl_search.api_key = 'fc-test-key';
	config.processing.firecrawl_search.base_url =
		'https://api.firecrawl.dev/v2/search';
	fetch_mock.mockImplementation(async () =>
		Response.json({
			success: true,
			id: 's1',
			creditsUsed: 7,
			data: {
				web: [
					{ url: 'https://a.test', title: 't', description: 'd' },
				],
			},
		}),
	);
});

afterEach(() => {
	Object.assign(config.processing.firecrawl_search, previous);
	reset_http_cache();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe('Firecrawl search cache use', () => {
	it('reuses an identical plain search from the local cache', async () => {
		const provider = new FirecrawlSearchProvider();
		await provider.process_content('q');
		await provider.process_content('q');
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ maxAge: 0 },
		{ maxAge: 1000 },
		{ zeroDataRetention: true },
		{ storeInCache: false },
	])(
		'never replays a search whose hit scrapes are live or private: %j',
		async (controls) => {
			const provider = new FirecrawlSearchProvider();
			const options = {
				scrapeOptions: { formats: ['markdown'], ...controls },
			};
			await provider.process_content('q', 'basic', options);
			await provider.process_content('q', 'basic', options);
			expect(fetch_mock).toHaveBeenCalledTimes(2);
		},
	);
});

describe('Firecrawl search usage', () => {
	it('reports the credits of a real search', async () => {
		const result =
			await new FirecrawlSearchProvider().process_content('q');
		expect(result.metadata.creditsUsed).toBe(7);
		expect(set_metadata).toHaveBeenCalledWith(
			result,
			{ creditsUsed: 7 },
			'firecrawl_search',
		);
	});

	it('marks a replayed search cached and drops its credits', async () => {
		state.replay = true;
		const result =
			await new FirecrawlSearchProvider().process_content('q');
		expect(get_response_metadata(result)).toEqual({ cached: true });
		expect(result.metadata).not.toHaveProperty('creditsUsed');
		expect(set_metadata).not.toHaveBeenCalled();
	});
});
