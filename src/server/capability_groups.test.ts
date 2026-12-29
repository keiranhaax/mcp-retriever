import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../config/env.js';
import { create_server } from './create_server.js';

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
let sequence = 0;
const make = () =>
	create_server({ name: 'group-fixture', version: '1' });
const discover = async (server: ReturnType<typeof make>) => {
	const result: any = await server.receive({
		jsonrpc: '2.0',
		id: ++sequence,
		method: 'tools/list',
		params: {},
	});
	return result.result.tools
		.map((tool: any) => tool.name)
		.sort() as string[];
};
const call = async (
	server: ReturnType<typeof make>,
	name: string,
	args = {},
) => {
	return (await server.receive({
		jsonrpc: '2.0',
		id: ++sequence,
		method: 'tools/call',
		params: { name, arguments: args },
	})) as any;
};
const fetch_mock = vi.fn(() => {
	throw new Error('UNEXPECTED_PROVIDER_NETWORK');
});
beforeEach(() => {
	for (const item of settings) item.api_key = 'group-fixture-key';
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', undefined);
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockClear();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	settings.forEach((item, index) => {
		item.api_key = keys[index];
	});
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	expect(fetch_mock).not.toHaveBeenCalled();
});

it.each([
	'',
	' ',
	'research,',
	'none,research',
	'all,media',
	'daily,bounded',
	'daily_bounded,media',
	'unknown',
	'RESEARCH',
	'x'.repeat(300),
])(
	'rejects invalid group configuration without echoing its value: %j',
	async (value) => {
		vi.stubEnv('RETRIEVER_TOOL_GROUPS', value);
		expect(make).toThrow('Invalid RETRIEVER_TOOL_GROUPS');
		if (value === 'unknown') expect(make).not.toThrow(value);
	},
);

it('requires an explicit capability classification for every registered tool', async () => {
	const { tool_groups, tool_allowed, configured_tool_groups } =
		await import('./capability_groups.js');
	for (const name of await discover(make()))
		expect(Object.hasOwn(tool_groups, name)).toBe(true);
	for (const name of [
		'unknown_future_tool',
		'__proto__',
		'constructor',
	])
		expect(tool_allowed(name, configured_tool_groups())).toBe(false);
});

it('none leaves only retained-result retrieval and rejects every provider call', async () => {
	const all = await discover(make());
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'none');
	const restricted = make();
	expect(await discover(restricted)).toEqual(['result_read']);
	for (const name of all.filter((name) => name !== 'result_read'))
		expect((await call(restricted, name)).error?.code).toBe(-32602);
});

it('keeps bounded research out of ordinary groups and requires both kinds of provider', async () => {
	for (const groups of ['all', 'daily', 'research', 'none']) {
		vi.stubEnv('RETRIEVER_TOOL_GROUPS', groups);
		const server = make();
		expect(await discover(server)).not.toContain('research');
		expect((await call(server, 'research')).error?.code).toBe(-32602);
	}
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'bounded');
	const bounded = make();
	expect(await discover(bounded)).toEqual([
		'research',
		'result_read',
	]);
	expect((await call(bounded, 'web_search')).error?.code).toBe(
		-32602,
	);
	config.processing.exa_contents.api_key = undefined;
	config.processing.tavily_extract.api_key = undefined;
	expect(await discover(make())).toEqual(['result_read']);
	config.processing.exa_contents.api_key = 'group-fixture-key';
	config.search.brave.api_key = undefined;
	config.search.tavily.api_key = undefined;
	expect(await discover(make())).toEqual(['result_read']);
});

it('daily_bounded adds only research to daily and explains both workflows', async () => {
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'daily');
	const daily = await discover(make());
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'daily_bounded');
	const combined = make();
	expect(await discover(combined)).toEqual(
		[...daily, 'research'].sort(),
	);
	expect((await call(combined, 'web_crawl')).error?.code).toBe(
		-32602,
	);
	const init: any = await combined.receive({
		jsonrpc: '2.0',
		id: ++sequence,
		method: 'initialize',
		params: {
			protocolVersion: '2025-11-25',
			capabilities: {},
			clientInfo: { name: 'group-fixture', version: '1' },
		},
	});
	expect(init.result.instructions).toContain('web_read');
	expect(init.result.instructions).toContain('max_cost_usd');
	expect(init.result.instructions).toContain('max_tavily_credits');
	const guide: any = await combined.receive({
		jsonrpc: '2.0',
		id: ++sequence,
		method: 'resources/read',
		params: { uri: 'skill://retriever-research/SKILL.md' },
	});
	const text = guide.result.contents[0].text;
	expect(text).toContain('web_read');
	expect(text).toContain('can_resume');
	expect(text).not.toContain('web_crawl');
});

it.each(['reader', 'searcher'])(
	'daily_bounded preserves the available daily tools without a research %s',
	async (missing) => {
		if (missing === 'reader') {
			config.processing.exa_contents.api_key = undefined;
			config.processing.tavily_extract.api_key = undefined;
		} else {
			config.search.brave.api_key = undefined;
			config.search.tavily.api_key = undefined;
		}
		vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'daily');
		const daily = await discover(make());
		vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'daily_bounded');
		const combined = make();
		expect(await discover(combined)).toEqual(daily);
		expect((await call(combined, 'research')).error?.code).toBe(
			-32602,
		);
	},
);

it('routes focused tools into research and automation without mixed legacy entry points', async () => {
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'research');
	const research = make();
	expect(await discover(research)).toContain('web_read');
	for (const name of ['web_crawl', 'web_map']) {
		expect(await discover(research)).not.toContain(name);
		expect((await call(research, name)).error?.code).toBe(-32602);
	}
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'automation');
	const automation = make();
	expect(await discover(automation)).toEqual([
		'firecrawl_agent',
		'result_read',
		'web_crawl',
		'web_map',
	]);
	expect((await call(automation, 'web_read')).error?.code).toBe(
		-32602,
	);
	expect((await call(automation, 'web_extract')).error?.code).toBe(
		-32602,
	);
});

it('explicit all matches unset and group selections are fixed for each server instance', async () => {
	const original = make();
	const all = await discover(original);
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'all');
	expect(await discover(make())).toEqual(all);
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'none');
	const empty = make();
	expect(await discover(original)).toEqual(all);
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'all');
	expect(await discover(empty)).toEqual(['result_read']);
	expect((await call(empty, 'web_search')).error?.code).toBe(-32602);
});

it('mixed groups require all declared capabilities rather than any overlap', async () => {
	vi.stubEnv(
		'RETRIEVER_TOOL_GROUPS',
		' research, automation,research ',
	);
	const names = await discover(make());
	expect(names).not.toContain('web_extract');
	expect(names).not.toContain('context_web_extract');
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'research,automation,media');
	const mixed = await discover(make());
	expect(mixed).toContain('context_web_extract');
	expect(mixed).toContain('web_extract');
});

it.each([
	{ group: 'media', allowed: ['result_read', 'brave_media_search'] },
	{
		group: 'business',
		allowed: [
			'result_read',
			'context_brand_intel',
			'context_styleguide',
			'context_classify',
			'context_transaction_identify',
		],
	},
])(
	'$group only exposes its explicit operations',
	async ({ group, allowed }) => {
		vi.stubEnv('RETRIEVER_TOOL_GROUPS', group);
		expect(await discover(make())).toEqual(allowed.sort());
	},
);

it('cold startup without provider credentials cannot enable tools through a group', async () => {
	vi.resetModules();
	const fresh_config = (await import('../config/env.js')).config;
	for (const item of Object.values(fresh_config).flatMap(
		Object.values,
	))
		item.api_key = undefined;
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'research');
	const fresh_create = (await import('./create_server.js'))
		.create_server;
	expect(
		await discover(
			fresh_create({ name: 'cold-fixture', version: '1' }),
		),
	).toEqual(['result_read']);
});

it('research-only omits mixed-purpose and other groups from discovery and direct calls', async () => {
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'research');
	const server = make();
	const names = await discover(server);
	expect(names).toContain('web_search');
	expect(names).toContain('search_and_read');
	expect(names).toContain('context_news');
	for (const name of [
		'web_extract',
		'context_web_extract',
		'firecrawl_agent',
		'brave_media_search',
		'context_brand_intel',
	]) {
		expect(names).not.toContain(name);
		const result = await call(server, name);
		expect(result.error?.code).toBe(-32602);
	}
});

it('daily keeps the twelve routine tools, hides the others and still honors credentials', async () => {
	const all = await discover(make());
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'daily');
	const daily = make();
	const names = await discover(daily);
	expect(names).toEqual(
		[
			'result_read',
			'web_search',
			'web_search_fused',
			'web_read',
			'web_map',
			'web_extract',
			'search_and_read',
			'context_web_extract',
			'github_search',
			'brave_media_search',
			'brave_news_search',
			'brave_llm_context',
		].sort(),
	);
	const guide: any = await daily.receive({
		jsonrpc: '2.0',
		id: ++sequence,
		method: 'resources/read',
		params: { uri: 'skill://retriever-research/SKILL.md' },
	});
	expect(guide.result.contents[0].text).toContain('web_read');
	for (const hidden of all.filter((name) => !names.includes(name))) {
		expect((await call(daily, hidden)).error?.code).toBe(-32602);
		expect(guide.result.contents[0].text).not.toContain(hidden);
	}
	for (const item of settings) item.api_key = undefined;
	expect(await discover(make())).toEqual(['result_read']);
});

it('uses short distinct titles for every discovered tool', async () => {
	const response: any = await make().receive({
		jsonrpc: '2.0',
		id: ++sequence,
		method: 'tools/list',
		params: {},
	});
	for (const tool of response.result.tools) {
		expect(tool.title).toBe(tool.name);
		expect(tool.description.length).toBeGreaterThan(0);
	}
});
