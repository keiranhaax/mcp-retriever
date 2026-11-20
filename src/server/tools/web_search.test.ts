import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { ValibotJsonSchemaAdapter } from '@tmcp/adapter-valibot';
import * as v from 'valibot';
import { config } from '../../config/env.js';
import {
	get_available_providers,
	initialize_web_search,
	register_web_search,
} from './web_search.js';

const original_keys = {
	tavily: config.search.tavily.api_key,
	exa: config.search.exa.api_key,
};
afterEach(() => {
	config.search.tavily.api_key = original_keys.tavily;
	config.search.exa.api_key = original_keys.exa;
	initialize_web_search();
});

describe('web_search provider-aware limits', () => {
	it('keeps discovery convertible and rejects excessive Tavily limits before networking', async () => {
		config.search.tavily.api_key = 'tavily-test-key';
		config.search.exa.api_key = 'exa-test-key';
		initialize_web_search();
		let schema: v.GenericSchema;
		let handler: (input: any) => Promise<any>;
		register_web_search({
			tool: (
				definition: { schema: v.GenericSchema },
				callback: typeof handler,
			) => {
				schema = definition.schema;
				handler = callback;
			},
		} as any);
		await expect(
			new ValibotJsonSchemaAdapter().toJsonSchema(schema!),
		).resolves.toMatchObject({ type: 'object' });
		expect(
			v.safeParse(schema!, {
				query: 'test',
				provider: 'tavily',
				limit: 20,
			}).success,
		).toBe(true);
		await expect(
			handler!({ query: 'test', provider: 'tavily', limit: 21 }),
		).resolves.toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining('at most 20') }],
		});
		expect(
			v.safeParse(schema!, {
				query: 'test',
				provider: 'exa',
				limit: 100,
			}).success,
		).toBe(true);
	});
});

describe('web_search Context.dev', () => {
	const fetch_mock = vi.fn();
	const search_keys = [
		'tavily',
		'brave',
		'exa',
		'you',
		'context_dev',
	] as const;
	const saved = Object.fromEntries(
		search_keys.map((key) => [key, config.search[key].api_key]),
	);

	const register = () => {
		let schema: v.GenericSchema;
		let handler: (input: any) => Promise<any>;
		initialize_web_search();
		register_web_search({
			tool: (
				definition: { schema: v.GenericSchema },
				callback: typeof handler,
			) => {
				schema = definition.schema;
				handler = callback;
			},
		} as any);
		return { schema: schema!, handler: handler! };
	};

	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		for (const key of search_keys)
			config.search[key].api_key = undefined;
		config.search.context_dev.api_key = 'context-test-key';
	});

	afterEach(() => {
		for (const key of search_keys)
			config.search[key].api_key = saved[key];
		initialize_web_search();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('registers context only when a Context.dev key is configured', () => {
		initialize_web_search();
		expect(get_available_providers()).toEqual(['context']);

		config.search.context_dev.api_key = undefined;
		expect(initialize_web_search()).toBe(false);
		expect(get_available_providers()).toEqual([]);
	});

	it('lists context beside other configured providers', async () => {
		config.search.exa.api_key = 'exa-test-key';
		const { schema } = register();
		expect(get_available_providers()).toEqual(['exa', 'context']);
		for (const provider of ['exa', 'context'])
			expect(
				v.safeParse(schema, { query: 'test', provider }).success,
			).toBe(true);
		expect(
			v.safeParse(schema, { query: 'test', provider: 'you' }).success,
		).toBe(false);
		await expect(
			new ValibotJsonSchemaAdapter().toJsonSchema(schema),
		).resolves.toMatchObject({ type: 'object' });
	});

	it('accepts limits up to 100 for context', () => {
		const { schema } = register();
		for (const [limit, accepted] of [
			[100, true],
			[101, false],
		] as const)
			expect(
				v.safeParse(schema, {
					query: 'test',
					provider: 'context',
					limit,
				}).success,
			).toBe(accepted);
	});

	it('dispatches a context search with filters and returns highlight snippets', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					results: [
						{
							url: 'https://example.com/a',
							title: 'Example A',
							description: 'Plain description',
							relevance: 'high',
							highlights: {
								code: 'SUCCESS',
								highlights: ['First passage.'],
							},
						},
					],
				}),
			),
		);
		const { handler } = register();
		const response = await handler({
			query: 'example query',
			provider: 'context',
			limit: 3,
			include_domains: ['example.com'],
			exclude_domains: ['example.org'],
		});

		expect(response.isError).toBeUndefined();
		expect(response.content[0].text).toContain('First passage.');
		expect(response.content[0].text).not.toContain(
			'context-test-key',
		);
		expect(fetch_mock).toHaveBeenCalledTimes(1);
		const [target, init] = fetch_mock.mock.calls[0];
		expect(target).toBe('https://api.context.dev/v1/web/search');
		expect(JSON.parse(init.body)).toEqual({
			query: 'example query',
			numResults: 3,
			includeDomains: ['example.com'],
			excludeDomains: ['example.org'],
			highlightsOptions: { enabled: true, maxCharacters: 1500 },
		});
	});

	it('keeps Tavily-only controls Tavily-only', async () => {
		const { handler } = register();
		const response = await handler({
			query: 'test',
			provider: 'context',
			time_range: 'week',
		});

		expect(response.isError).toBe(true);
		expect(response.content[0].text).toContain(
			'Tavily search controls require provider=tavily',
		);
		expect(fetch_mock).not.toHaveBeenCalled();
	});

	it.each([
		{ search_type: 'deep' },
		{ category: 'news' },
		{ user_location: 'US' },
		{ contents: { text: true } },
		{ output_schema: { type: 'object' } },
		{ system_prompt: 'be brief' },
		{ additional_queries: ['x'] },
	])(
		'refuses Exa-only controls for another provider: %o',
		async (controls) => {
			const { handler } = register();
			const response = await handler({
				query: 'test',
				provider: 'context',
				...controls,
			});

			expect(response.isError).toBe(true);
			expect(response.content[0].text).toContain(
				'Exa search controls require provider=exa',
			);
			expect(fetch_mock).not.toHaveBeenCalled();
		},
	);

	it('rejects a context query over 500 characters before networking', async () => {
		const { handler } = register();
		const response = await handler({
			query: 'q'.repeat(501),
			provider: 'context',
		});

		expect(response.isError).toBe(true);
		expect(response.content[0].text).toContain('1-500 characters');
		expect(fetch_mock).not.toHaveBeenCalled();
	});
});

describe('web_search domain handling', () => {
	const fetch_mock = vi.fn();
	const keys = [
		'tavily',
		'brave',
		'exa',
		'you',
		'context_dev',
	] as const;
	const saved = Object.fromEntries(
		keys.map((key) => [key, config.search[key].api_key]),
	);
	const register = () => {
		let handler: (input: any) => Promise<any>;
		initialize_web_search();
		register_web_search({
			tool: (_definition: unknown, callback: typeof handler) => {
				handler = callback;
			},
		} as any);
		return handler!;
	};
	const exa_answer = (urls: string[]) =>
		fetch_mock.mockImplementation(async () =>
			Response.json({
				requestId: 'req-1',
				costDollars: { total: 0.005 },
				results: urls.map((url, i) => ({
					id: String(i),
					url,
					title: url,
					text: 'text',
				})),
			}),
		);
	const text_of = (response: any) => response.content[0].text;

	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		for (const key of keys) config.search[key].api_key = 'test-key';
	});
	afterEach(() => {
		for (const key of keys) config.search[key].api_key = saved[key];
		initialize_web_search();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('lifts site: for Exa, sends bare hosts and filters the results', async () => {
		exa_answer([
			'https://github.com/a/b',
			'https://docs.python.org/3/library/os.html',
			'https://docs.python.org/2/library/os.html',
			'https://elsewhere.example/page',
		]);
		const response = await register()({
			query: 'site:github.com foo before:2024-01-01',
			provider: 'exa',
			include_domains: ['https://docs.python.org/3/'],
		});
		expect(response.isError).toBeUndefined();
		const body = JSON.parse(fetch_mock.mock.calls[0][1].body);
		expect(body.query).toBe('foo before:2024-01-01');
		expect(body.includeDomains).toEqual([
			'docs.python.org',
			'github.com',
		]);
		const text = text_of(response);
		expect(text).toContain('https://github.com/a/b');
		expect(text).toContain(
			'https://docs.python.org/3/library/os.html',
		);
		expect(text).not.toContain('docs.python.org/2/');
		expect(text).not.toContain('elsewhere.example');
	});

	it('filters an excluded path locally without excluding its host', async () => {
		exa_answer([
			'https://example.com/blog/post',
			'https://example.com/about',
		]);
		const response = await register()({
			query: 'foo -site:example.com/blog',
			provider: 'exa',
			exclude_domains: ['https://Spam.example/'],
		});
		const body = JSON.parse(fetch_mock.mock.calls[0][1].body);
		expect(body.query).toBe('foo');
		expect(body.excludeDomains).toEqual(['spam.example']);
		const text = text_of(response);
		expect(text).toContain('https://example.com/about');
		expect(text).not.toContain('/blog/post');
	});

	it('keeps the usage of a filtered result list', async () => {
		exa_answer(['https://a.example/1', 'https://b.example/2']);
		const response = await register()({
			query: 'site:a.example foo',
			provider: 'exa',
			response_mode: 'full',
		});
		expect(response.structuredContent?.ok).toBe(true);
		expect(JSON.stringify(response)).toContain('0.005');
		expect(text_of(response)).not.toContain('b.example');
	});

	it('sends a query of nothing but filters as written', async () => {
		exa_answer(['https://example.com/x']);
		await register()({ query: 'site:example.com', provider: 'exa' });
		const body = JSON.parse(fetch_mock.mock.calls[0][1].body);
		expect(body.query).toBe('site:example.com');
		expect(body.includeDomains).toEqual(['example.com']);
	});

	it('does not lift site: out of an OR', async () => {
		exa_answer(['https://example.com/x']);
		await register()({
			query: 'site:a.example OR site:b.example foo',
			provider: 'exa',
		});
		const body = JSON.parse(fetch_mock.mock.calls[0][1].body);
		expect(body.query).toBe('site:a.example OR site:b.example foo');
		expect(body.includeDomains).toBeUndefined();
	});

	it('does not reject a date operator it does not read', async () => {
		exa_answer(['https://example.com/x']);
		const response = await register()({
			query: 'site:example.com foo before:2024-13-01',
			provider: 'exa',
		});
		expect(response.isError).toBeUndefined();
		const body = JSON.parse(fetch_mock.mock.calls[0][1].body);
		expect(body.query).toBe('site:example.com foo before:2024-13-01');
	});

	it('lifts site: for You.com', async () => {
		fetch_mock.mockImplementation(async () =>
			Response.json({ results: { web: [] } }),
		);
		await register()({
			query: 'rust site:example.com',
			provider: 'you',
			include_domains: ['http://www.Rust-Lang.org/learn'],
		});
		const url = new URL(fetch_mock.mock.calls[0][0]);
		expect(url.searchParams.get('query')).toBe('rust');
		expect(url.searchParams.get('include_domains')).toBe(
			'www.rust-lang.org,example.com',
		);
	});

	it('lifts site: for Context.dev', async () => {
		fetch_mock.mockImplementation(async () =>
			Response.json({ results: [] }),
		);
		await register()({
			query: 'site:example.com rust',
			provider: 'context',
		});
		const body = JSON.parse(fetch_mock.mock.calls[0][1].body);
		expect(body.query).toBe('rust');
		expect(body.includeDomains).toEqual(['example.com']);
	});

	it('leaves operators to Brave and normalizes its explicit domains', async () => {
		fetch_mock.mockImplementation(async () =>
			Response.json({ web: { results: [] } }),
		);
		await register()({
			query: 'site:github.com foo',
			provider: 'brave',
			include_domains: ['https://docs.python.org/3/'],
		});
		const q = new URL(fetch_mock.mock.calls[0][0]).searchParams.get(
			'q',
		);
		expect(q).toContain('site:github.com');
		expect(q).toContain('site:docs.python.org');
		expect(q).not.toContain('https://');
		expect(q).not.toContain('/3');
	});

	it('passes an unreadable domain on as written', async () => {
		exa_answer(['https://example.com/x']);
		await register()({
			query: 'foo',
			provider: 'exa',
			include_domains: ['example.com:8443'],
		});
		const body = JSON.parse(fetch_mock.mock.calls[0][1].body);
		expect(body.includeDomains).toEqual(['example.com:8443']);
	});
});

describe('web_search keeps Exa request-level data through local filtering', () => {
	const fetch_mock = vi.fn();
	const keys = [
		'tavily',
		'brave',
		'exa',
		'you',
		'context_dev',
	] as const;
	const saved = Object.fromEntries(
		keys.map((key) => [key, config.search[key].api_key]),
	);
	const deep_answer = (urls: string[], output = true) =>
		fetch_mock.mockImplementation(async () =>
			Response.json({
				requestId: 'req-deep',
				resolvedSearchType: 'deep',
				autopromptString: 'asyncio docs',
				costDollars: { total: 0.012 },
				notices: ['a notice'],
				warnings: ['a warning'],
				...(output
					? { output: { content: 'DEEP_ANSWER_TEXT' } }
					: {}),
				results: urls.map((url, i) => ({
					id: 'r' + i,
					url,
					title: url,
					text: 'text ' + i,
				})),
			}),
		);
	const search = async (input: Record<string, unknown>) => {
		let handler: (input: any) => Promise<any>;
		initialize_web_search();
		register_web_search({
			tool: (_definition: unknown, callback: typeof handler) => {
				handler = callback;
			},
		} as any);
		const response = await handler!({
			provider: 'exa',
			search_type: 'deep',
			...input,
		});
		const text: string = response.content[0].text;
		return { response, text, results: JSON.parse(text) };
	};
	const request_level = {
		requestId: 'req-deep',
		resolvedSearchType: 'deep',
		autopromptString: 'asyncio docs',
		costDollars: { total: 0.012 },
		output: { content: 'DEEP_ANSWER_TEXT' },
		provider_warnings: ['a warning'],
		provider_notices: ['a notice'],
	};
	const howto = 'https://docs.python.org/3/howto/logging.html';
	const library = 'https://docs.python.org/3/library/asyncio.html';

	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		for (const key of keys) config.search[key].api_key = undefined;
		config.search.exa.api_key = 'exa-test-key';
	});
	afterEach(() => {
		for (const key of keys) config.search[key].api_key = saved[key];
		initialize_web_search();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('returns the deep answer on the first result without a filter', async () => {
		deep_answer([howto, library]);
		const { results } = await search({ query: 'asyncio' });
		expect(results).toHaveLength(2);
		expect(results[0].metadata).toMatchObject(request_level);
	});

	it.each([
		{ query: 'site:docs.python.org/3/library asyncio' },
		{
			query: 'asyncio',
			include_domains: ['docs.python.org/3/library'],
		},
		{ query: 'asyncio -site:docs.python.org/3/howto' },
	])('moves it to the first surviving result: %o', async (input) => {
		deep_answer([howto, library]);
		const { results } = await search(input);
		expect(results.map((r: any) => r.url)).toEqual([library]);
		expect(results[0].metadata).toEqual({
			id: 'r1',
			...request_level,
		});
		expect(results[0].metadata.outside_domain_filter).toBe(undefined);
	});

	it('leaves the data where it is when the first result survives', async () => {
		deep_answer([
			library,
			howto,
			'https://docs.python.org/3/library/os.html',
		]);
		const { results } = await search({
			query: 'site:docs.python.org/3/library asyncio',
		});
		expect(results.map((r: any) => r.url)).toEqual([
			library,
			'https://docs.python.org/3/library/os.html',
		]);
		expect(results[0].metadata).toMatchObject(request_level);
		expect(results[1].metadata).toEqual({ id: 'r2' });
	});

	it('keeps the first result, marked, when nothing survives but an answer was paid for', async () => {
		deep_answer([howto]);
		const { response, results } = await search({
			query: 'site:docs.python.org/3/library asyncio',
		});
		expect(response.isError).toBeUndefined();
		expect(results).toHaveLength(1);
		expect(results[0].url).toBe(howto);
		expect(results[0].metadata).toEqual({
			id: 'r0',
			...request_level,
			outside_domain_filter: true,
		});
	});

	it('drops everything when nothing survives and there is no answer', async () => {
		deep_answer([howto], false);
		const { text } = await search({
			query: 'site:docs.python.org/3/library asyncio',
		});
		expect(text).not.toContain(howto);
		expect(text).not.toContain('req-deep');
	});
});
