import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { FirecrawlCrawlProvider } from '../../providers/processing/firecrawl_crawl/index.js';
import { FirecrawlScrapeProvider } from '../../providers/processing/firecrawl_scrape/index.js';
import { FirecrawlSearchProvider } from '../../providers/processing/firecrawl_search/index.js';
import { TavilyExtractProvider } from '../../providers/processing/tavily_extract/index.js';
import { ExaSearchProvider } from '../../providers/search/exa/index.js';
import { TavilySearchProvider } from '../../providers/search/tavily/index.js';
import { config } from '../../config/env.js';
import {
	initialize_context_dev,
	register_context_dev_tools,
} from './context_dev.js';
import {
	initialize_web_extract,
	register_web_extract,
} from './web_extract.js';
import {
	initialize_web_search,
	register_web_search,
} from './web_search.js';

/**
 * The spend estimate key and units each tool hands the reservation:
 * modes of one tool that cost differently keep separate estimates.
 */

const reserved = vi.hoisted(
	() =>
		[] as Array<{ provider: string; key?: string; units?: number }>,
);
vi.mock('../spend_caps.js', async (original) => {
	const actual = await original<typeof import('../spend_caps.js')>();
	return {
		...actual,
		reserve_spend: (
			provider: string,
			options: { key?: string; units?: number } = {},
		) => {
			reserved.push({
				provider,
				key: options.key,
				units: options.units,
			});
			return actual.reserve_spend(provider, options);
		},
	};
});

const settings = Object.values(config).flatMap(Object.values) as {
	api_key?: string;
}[];
const keys = settings.map((item) => item.api_key);
const fetch_mock = vi.fn();

const tools_of = (register: (server: any) => void) => {
	const tools = new Map<string, (input: unknown) => Promise<any>>();
	register({
		tool: (definition: { name: string }, handler: any) =>
			tools.set(definition.name, handler),
	});
	return tools;
};
const processed = {
	content: 'page',
	metadata: {},
	source_provider: 'fixture',
};

beforeEach(() => {
	reserved.length = 0;
	for (const item of settings) item.api_key = undefined;
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('web_extract', () => {
	beforeEach(() => {
		config.processing.firecrawl_scrape.api_key = 'fc-fixture-key';
		for (const provider of [
			FirecrawlScrapeProvider,
			FirecrawlSearchProvider,
			FirecrawlCrawlProvider,
		])
			vi.spyOn(
				provider.prototype,
				'process_content',
			).mockResolvedValue(processed);
	});

	it.each([
		[
			'the default mode, per distinct URL',
			{
				url: [
					'https://example.test/a',
					'https://example.test/b',
					'https://example.test/a',
				],
			},
			'scrape',
			2,
		],
		[
			'a crawl, one start',
			{ mode: 'crawl', url: 'https://example.test' },
			'crawl',
			1,
		],
		[
			'a basic search, its default 5 hits',
			{ mode: 'search', query: 'q' },
			'search',
			5,
		],
		[
			'an explicitly basic search, as the default',
			{ mode: 'search', query: 'q', extract_depth: 'basic' },
			'search',
			5,
		],
		[
			'an advanced search, which scrapes its default 10 hits',
			{ mode: 'search', query: 'q', extract_depth: 'advanced' },
			'search:advanced',
			10,
		],
		[
			'an advanced search with a hit limit',
			{
				mode: 'search',
				query: 'q',
				extract_depth: 'advanced',
				firecrawl_search_options: { limit: 30 },
			},
			'search:advanced',
			30,
		],
		[
			'an advanced scrape apart from a basic one',
			{ url: 'https://example.test/a', extract_depth: 'advanced' },
			'scrape:advanced',
			1,
		],
	])(
		'keys %s by its resolved mode and depth',
		async (_, input, mode, units) => {
			const tool = tools_of((server) => {
				initialize_web_extract();
				register_web_extract(server);
			}).get('web_extract')!;
			const response = await tool({
				provider: 'firecrawl',
				...input,
			});
			expect(response.isError).not.toBe(true);
			expect(reserved).toEqual([
				{
					provider: 'firecrawl',
					key: `processing:web_extract:firecrawl:${mode}`,
					units,
				},
			]);
		},
	);
});

describe('web_extract with Tavily', () => {
	it.each([
		['basic', { extract_depth: 'basic' }, 'extract'],
		['advanced', { extract_depth: 'advanced' }, 'extract:advanced'],
	])(
		'keys %s extraction by its depth',
		async (_, input, cost_class) => {
			config.processing.tavily_extract.api_key = 'tvly-fixture-key';
			vi.spyOn(
				TavilyExtractProvider.prototype,
				'process_content',
			).mockResolvedValue(processed);
			const tool = tools_of((server) => {
				initialize_web_extract();
				register_web_extract(server);
			}).get('web_extract')!;
			const response = await tool({
				provider: 'tavily',
				url: 'https://example.test/a',
				...input,
			});
			expect(response.isError).not.toBe(true);
			expect(reserved).toEqual([
				{
					provider: 'tavily',
					key: `processing:web_extract:tavily:${cost_class}`,
					units: 1,
				},
			]);
		},
	);
});

describe('context_web_extract', () => {
	it.each([
		['markdown', { url: 'https://example.test' }],
		['web_search', { query: 'pricing' }],
	])('keys %s by its mode', async (mode, input) => {
		config.search.context_dev.api_key = 'ctx-fixture-key';
		fetch_mock.mockImplementation(async () =>
			Response.json({ success: true, markdown: 'page', results: [] }),
		);
		const tool = tools_of((server) => {
			initialize_context_dev();
			register_context_dev_tools(server);
		}).get('context_web_extract')!;
		await tool({ mode, timeoutMS: 1000, limit: 10, ...input });
		expect(reserved).toEqual([
			{
				provider: 'context_dev',
				key: `processing:context_web_extract:context_dev:${mode}`,
				units: undefined,
			},
		]);
	});
});

describe('web_search', () => {
	const hit = {
		title: 'Hit',
		url: 'https://example.test/hit',
		snippet: 'text',
		source_provider: 'fixture',
	};

	it.each([
		[
			'an Exa search without a type',
			{ provider: 'exa' },
			'search:web_search:exa:auto',
		],
		[
			'an Exa deep search',
			{ provider: 'exa', search_type: 'deep' },
			'search:web_search:exa:deep',
		],
		[
			'a search by another provider',
			{ provider: 'tavily' },
			'search:web_search:tavily',
		],
	])('keys %s by its cost class', async (_, input, key) => {
		config.search.exa.api_key = 'fixture';
		config.search.tavily.api_key = 'fixture';
		for (const provider of [ExaSearchProvider, TavilySearchProvider])
			vi.spyOn(provider.prototype, 'search').mockResolvedValue([hit]);
		const tool = tools_of((server) => {
			initialize_web_search();
			register_web_search(server);
		}).get('web_search')!;
		const response = await tool({ query: 'q', ...input });
		expect(response.isError).not.toBe(true);
		expect(reserved).toEqual([
			{ provider: input.provider, key, units: undefined },
		]);
	});
});
