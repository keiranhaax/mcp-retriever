import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get_response_metadata } from '../../../common/response_metadata.js';
import { config } from '../../../config/env.js';
import { FirecrawlMapProvider } from './index.js';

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

const fetch_mock = vi.fn();
const previous = { ...config.processing.firecrawl_map };

beforeEach(() => {
	fetch_mock.mockReset();
	vi.stubGlobal('fetch', fetch_mock);
	config.processing.firecrawl_map.api_key = 'fc-test-key';
	config.processing.firecrawl_map.base_url =
		'https://api.firecrawl.dev/v2/map';
	fetch_mock.mockImplementation(async () =>
		Response.json({
			success: true,
			links: [{ url: 'https://site.test/a' }],
		}),
	);
});

afterEach(() => {
	Object.assign(config.processing.firecrawl_map, previous);
	state.replay = false;
	vi.unstubAllGlobals();
});

it('marks a replayed map cached', async () => {
	state.replay = true;
	const result = await new FirecrawlMapProvider().process_content(
		'https://site.test',
	);
	expect(get_response_metadata(result)).toEqual({ cached: true });
});

it('leaves a real map unmarked', async () => {
	const result = await new FirecrawlMapProvider().process_content(
		'https://site.test',
	);
	expect(get_response_metadata(result)).toBeUndefined();
});
