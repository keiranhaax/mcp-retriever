import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import * as v from 'valibot';
import { config } from '../../config/env.js';
import {
	initialize_brave_llm_context,
	register_brave_llm_context,
} from './brave_llm_context.js';
import {
	initialize_brave_media,
	register_brave_media_search,
} from './brave_media_search.js';
import {
	initialize_context_dev,
	register_context_dev_tools,
} from './context_dev.js';
import {
	initialize_github_search,
	register_github_search,
} from './github_search.js';

/**
 * Length, range and value bounds in the public schemas, chosen so no
 * call that works today is refused: each bound sits at or above what
 * the handler or the provider already accepts.
 */

const keys = [
	config.search.brave_media,
	config.processing.brave_llm_context,
	config.search.github,
	config.search.context_dev,
];
const previous = keys.map((item) => item.api_key);
beforeEach(() => {
	for (const item of keys) item.api_key = 'bounds-fixture-key';
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	keys.forEach((item, i) => {
		item.api_key = previous[i];
	});
	vi.restoreAllMocks();
});

const schemas = () => {
	const found = new Map<string, v.GenericSchema>();
	const server = {
		tool: (definition: { name: string; schema: v.GenericSchema }) =>
			found.set(definition.name, definition.schema),
	};
	initialize_brave_media();
	register_brave_media_search(server as any);
	initialize_brave_llm_context();
	register_brave_llm_context(server as any);
	initialize_github_search();
	register_github_search(server as any);
	initialize_context_dev();
	register_context_dev_tools(server as any);
	return found;
};
const text = (length: number) => 'x'.repeat(length);
const host = (length: number) => {
	// Labels of at most 63 characters joined by dots.
	const labels: string[] = [];
	let left = length - 4;
	while (left > 0) {
		const size = Math.min(63, left);
		labels.push('a'.repeat(size));
		left -= size + 1;
	}
	return `${labels.join('.')}.com`.slice(-length);
};

const cases: Array<
	[
		tool: string,
		base: Record<string, unknown>,
		field: string,
		ok: unknown[],
		bad: unknown[],
	]
> = [
	[
		'brave_media_search',
		{ type: 'videos' },
		'query',
		['q', text(1000)],
		[text(1001)],
	],
	[
		'brave_media_search',
		{ query: 'q', type: 'videos' },
		'safesearch',
		['off', 'moderate', 'strict'],
		['medium', ''],
	],
	[
		'brave_media_search',
		{ query: 'q', type: 'videos' },
		'country',
		['us', 'ALL'],
		['usa1'],
	],
	[
		'brave_media_search',
		{ query: 'q', type: 'videos' },
		'search_lang',
		['en', 'zh-hans'],
		[text(17)],
	],
	[
		'brave_media_search',
		{ query: 'q', type: 'videos' },
		'freshness',
		['pd', '2026-01-01to2026-02-01'],
		[`${'2026-01-01to2026-02-01'}x`],
	],
	['brave_llm_context', {}, 'query', ['q', text(1000)], [text(1001)]],
	[
		'brave_llm_context',
		{ query: 'q' },
		'loc_lat',
		[-90, 0, 45.5, 90],
		[-90.1, 90.1, Number.NaN],
	],
	[
		'brave_llm_context',
		{ query: 'q' },
		'loc_long',
		[-180, 12.25, 180],
		[-180.5, 181, Number.POSITIVE_INFINITY],
	],
	[
		'brave_llm_context',
		{ query: 'q' },
		'loc_city',
		['Lisbon', text(128)],
		[text(129)],
	],
	[
		'brave_llm_context',
		{ query: 'q' },
		'loc_postal_code',
		['1000-001'],
		[text(129)],
	],
	[
		'brave_llm_context',
		{ query: 'q' },
		'freshness',
		['pw', text(64)],
		[text(65)],
	],
	[
		'brave_llm_context',
		{ query: 'q' },
		'country',
		['us', text(64)],
		[text(65)],
	],
	[
		'brave_llm_context',
		{ query: 'q' },
		'search_lang',
		['en', text(64)],
		[text(65)],
	],
	['github_search', {}, 'query', ['q', text(4096)], ['', text(4097)]],
	[
		'context_web_extract',
		{ mode: 'markdown' },
		'url',
		[`https://example.com/${text(4076)}`],
		[`https://example.com/${text(4077)}`],
	],
	[
		'context_web_extract',
		{ mode: 'sitemap' },
		'domain',
		[host(253)],
		[host(254)],
	],
	[
		'context_web_extract',
		{ mode: 'web_search' },
		'query',
		[text(1000)],
		[text(1001)],
	],
	[
		'context_web_extract',
		{ mode: 'markdown' },
		'maxAgeMs',
		[0, 86_400_000, Number.MAX_SAFE_INTEGER],
		[-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN],
	],
	[
		'context_web_extract',
		{ mode: 'web_search', query: 'q' },
		'includeDomains',
		[
			[],
			['example.com'],
			Array.from({ length: 50 }, (_, i) => `d${i}.com`),
		],
		[Array.from({ length: 51 }, (_, i) => `d${i}.com`), [host(254)]],
	],
	[
		'context_web_extract',
		{ mode: 'web_search', query: 'q' },
		'excludeDomains',
		[['example.org']],
		[Array.from({ length: 51 }, (_, i) => `d${i}.com`), [host(254)]],
	],
	[
		'context_brand_intel',
		{ lookup_type: 'company_name' },
		'value',
		['Acme', text(500)],
		[text(501)],
	],
	[
		'context_brand_intel',
		{ lookup_type: 'domain', value: 'example.com' },
		'maxAgeMs',
		[0, 5000],
		[-5, 0.5],
	],
	['context_styleguide', {}, 'domain', [host(253)], [host(254)]],
	[
		'context_styleguide',
		{},
		'directUrl',
		[`https://example.com/${text(4076)}`],
		[`https://example.com/${text(4077)}`],
	],
	[
		'context_styleguide',
		{ domain: 'example.com' },
		'maxAgeMs',
		[0],
		[-1, 2.5],
	],
	[
		'context_classify',
		{ taxonomy: 'naics' },
		'domain',
		[host(253)],
		[host(254)],
	],
	[
		'context_classify',
		{ taxonomy: 'naics' },
		'name',
		['Acme', text(500)],
		[text(501)],
	],
	[
		'context_transaction_identify',
		{},
		'transaction_info',
		['ACME*STORE 1234', text(1000)],
		[text(1001)],
	],
	[
		'context_transaction_identify',
		{ transaction_info: 't' },
		'country_gl',
		['us', text(64)],
		[text(65)],
	],
	[
		'context_transaction_identify',
		{ transaction_info: 't' },
		'mcc',
		['5411', text(64)],
		[text(65)],
	],
	[
		'context_news',
		{ domain: 'example.com' },
		'date_from',
		['2026-01-01', '2026-01-01T00:00:00.000Z', text(64)],
		[text(65)],
	],
	[
		'context_news',
		{ domain: 'example.com' },
		'date_to',
		['2026-01-31'],
		[text(65)],
	],
];

describe('public schema bounds', () => {
	it.each(
		cases.map(
			([tool, base, field, ok, bad]) =>
				[tool, field, base, ok, bad] as const,
		),
	)('%s bounds %s', (tool, field, base, ok, bad) => {
		const schema = schemas().get(tool);
		expect(schema, tool).toBeDefined();
		for (const value of ok)
			expect(
				v.safeParse(schema!, { ...base, [field]: value }).success,
				`${field} accepts ${JSON.stringify(value)?.slice(0, 40)}`,
			).toBe(true);
		for (const value of bad)
			expect(
				v.safeParse(schema!, { ...base, [field]: value }).success,
				`${field} refuses ${JSON.stringify(value)?.slice(0, 40)}`,
			).toBe(false);
	});
});
