import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../../config/env.js';
import { reset_http_cache } from '../../common/http_cache.js';
import { create_server } from '../create_server.js';
import {
	get_provider_health_snapshot,
	reset_provider_health,
} from '../provider_health.js';
import {
	get_spend_snapshot,
	reset_spend_ledger,
} from '../spend_caps.js';

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
let server: ReturnType<typeof create_server>;
let directory: string;
let sequence = 0;
const fetch_mock = vi.fn();
const first = 'https://example.test/report?edition=2';
const second = 'https://example.test/guide';
const args = {
	query: 'needle',
	search_provider: 'tavily',
	extract_provider: 'tavily',
};
const call = async (
	name: string,
	arguments_: Record<string, unknown> = args,
	signal?: AbortSignal,
) => {
	return (await server.receive(
		{
			jsonrpc: '2.0',
			id: ++sequence,
			method: 'tools/call',
			params: { name, arguments: arguments_ },
		},
		{ signal } as any,
	)) as any;
};
const parsed = (response: any) =>
	JSON.parse(response.result.content[0].text);
const respond = (urls = [first, first, second]) => {
	fetch_mock.mockImplementation(async (target, options) => {
		const body = JSON.parse(options.body);
		if (String(target) === 'https://api.tavily.com/search')
			return Response.json({
				results: urls.map((url, i) => ({
					url,
					title: `Result ${i}`,
					content: 'needle search evidence',
					score: 0.8,
				})),
			});
		expect(String(target)).toBe('https://api.tavily.com/extract');
		return Response.json({
			results: body.urls.map((url: string) => ({
				url,
				raw_content: `# Report\nneedle evidence from ${url}`,
			})),
			failed_results: [],
		});
	});
};
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-workflow-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	for (const item of settings) item.api_key = undefined;
	config.search.tavily.api_key = 'workflow-fixture-key';
	config.processing.tavily_extract.api_key = 'workflow-fixture-key';
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	reset_spend_ledger();
	server = create_server({ name: 'workflow-offline', version: '1' });
});
afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

it.each(['tavily', 'brave', 'exa', 'you'] as const)(
	'dispatches %s search through its existing adapter without fallback',
	async (provider) => {
		config.search[provider].api_key = 'workflow-fixture-key';
		server = create_server({
			name: 'workflow-offline',
			version: '1',
		});
		const calls: Array<{ host: string; path: string }> = [];
		fetch_mock.mockImplementation(async (target, _options) => {
			const url = new URL(String(target));
			calls.push({ host: url.hostname, path: url.pathname });
			if (url.pathname.endsWith('/extract'))
				return Response.json({
					results: [{ url: first, raw_content: 'page evidence' }],
					failed_results: [],
				});
			const hit = {
				url: first,
				title: 'fixture',
				content: 'search evidence',
				text: 'search evidence',
				description: 'search evidence',
				score: 0.8,
			};
			if (provider === 'brave')
				return Response.json({ web: { results: [hit] } });
			if (provider === 'you')
				return Response.json({ results: { web: [hit] } });
			return Response.json({
				results: [hit],
				requestId: 'fixture-id',
				costDollars: { total: 0.001 },
			});
		});
		const result = parsed(
			await call('search_and_read', {
				...args,
				search_provider: provider,
				max_sources: 1,
			}),
		);
		expect(result.sources[0]).toMatchObject({
			status: 'ok',
			content: 'page evidence',
			search_provider: provider,
		});
		expect(calls).toHaveLength(2);
		expect(calls[0].host).toBe(
			new URL(config.search[provider].base_url).hostname,
		);
		expect(calls[1].path).toBe('/extract');
	},
);

it.each(['exa', 'firecrawl'] as const)(
	'uses only the simple %s read operation without synthesis',
	async (provider) => {
		config.processing[
			provider === 'exa' ? 'exa_contents' : 'firecrawl_scrape'
		].api_key = 'workflow-fixture-key';
		server = create_server({
			name: 'workflow-offline',
			version: '1',
		});
		respond([first]);
		const ordinary = fetch_mock.getMockImplementation()!;
		fetch_mock.mockImplementation(async (target, options) => {
			const path = new URL(String(target)).pathname;
			if (path.endsWith('/search')) return ordinary(target, options);
			const body = JSON.parse(options.body);
			if (provider === 'exa') {
				expect(path).toBe('/contents');
				expect(body).toMatchObject({
					urls: [first],
					text: true,
					highlights: false,
				});
				expect(body).not.toHaveProperty('summary');
				return Response.json({
					results: [{ url: first, text: 'read evidence' }],
					costDollars: { total: 0.002 },
				});
			}
			expect(path).toBe('/v2/scrape');
			expect(body.formats).toEqual(['markdown']);
			return Response.json({
				success: true,
				data: { markdown: 'read evidence' },
			});
		});
		const result = parsed(
			await call('search_and_read', {
				...args,
				extract_provider: provider,
				max_sources: 1,
			}),
		);
		expect(result.sources[0]).toMatchObject({
			status: 'ok',
			extract_provider: provider,
		});
		expect(result.sources[0].content).toContain('read evidence');
		expect(result.metadata.http_requests).toBe(2);
	},
);

const status = async () => {
	const response = (await server.receive({
		jsonrpc: '2.0',
		id: ++sequence,
		method: 'resources/read',
		params: { uri: 'retriever://providers/status' },
	})) as any;
	return JSON.parse(response.result.contents[0].text);
};

it('returns an opt-in usage receipt for this workflow without changing provider work', async () => {
	respond();
	const ordinary = parsed(await call('search_and_read'));
	expect(ordinary.metadata).not.toHaveProperty('usage_receipt');
	const reply = await call('search_and_read', {
		...args,
		usage_receipt: true,
	});
	expect(reply.result?.isError).not.toBe(true);
	const data = parsed(reply);
	expect(data.metadata.usage_receipt).toMatchObject({
		operations: 3,
		refused: 0,
		http_attempts: 3,
		cache_hits: 0,
		accounts: { tavily: { http_attempts: 3, unknown: true } },
	});
	expect(reply.result.structuredContent.data).toEqual(data);
	expect(data.sources).toEqual(ordinary.sources);
	expect(fetch_mock).toHaveBeenCalledTimes(6);
});

it('retains the full usage receipt under a tight output limit and pages it without a new request', async () => {
	respond();
	const reply = await call('search_and_read', {
		...args,
		usage_receipt: true,
		retain: true,
		output_budget_bytes: 2048,
	});
	expect(
		Buffer.byteLength(JSON.stringify(reply.result)),
	).toBeLessThanOrEqual(2048);
	const data = parsed(reply);
	expect(data.result_id).toEqual(expect.any(String));
	const stored = JSON.parse(
		parsed(await call('result_read', { result_id: data.result_id }))
			.content,
	);
	expect(stored.metadata.usage_receipt).toMatchObject({
		http_attempts: 3,
		operations: 3,
	});
	expect(stored.sources).toHaveLength(2);
	expect(fetch_mock).toHaveBeenCalledTimes(3);
});

it('keeps a failed search receipt separate from the public error classification', async () => {
	fetch_mock.mockResolvedValueOnce(
		Response.json({}, { status: 401 }),
	);
	const reply = await call('search_and_read', {
		...args,
		usage_receipt: true,
	});
	expect(reply.result.isError).toBe(true);
	expect(reply.result.structuredContent.error.kind).toBe(
		'authentication',
	);
	expect(reply.result._meta.retriever.usage_receipt).toMatchObject({
		operations: 1,
		http_attempts: 1,
		accounts: { tavily: { unknown: true } },
	});
	expect(fetch_mock).toHaveBeenCalledTimes(1);
});

it('counts validated handlers separately from provider operations, HTTP attempts and local calls', async () => {
	respond();
	await call('search_and_read', { ...args, max_sources: 0 });
	const response = await call('search_and_read', {
		...args,
		output_budget_bytes: 2048,
	});
	const result_id = parsed(response).result_id;
	expect(result_id).toEqual(expect.any(String));
	for (let n = 0; n < 2; n++)
		await call('result_read', { result_id });
	await call('result_read', { result_id: 'bad-id' });
	await call('result_read', {
		result_id: '11111111-1111-4111-8111-111111111111',
	});
	const snapshot = await status();
	expect(snapshot.metrics.tools.search_and_read.calls).toBe(3);
	expect(snapshot.invocations).toMatchObject({
		version: 1,
		tools: {
			search_and_read: {
				calls: 1,
				ok: 1,
				operations: 3,
				http_attempts: 3,
			},
			result_read: {
				calls: 3,
				ok: 2,
				failed: 1,
				operations: 0,
				http_attempts: 0,
			},
		},
		evidence: { issued: 1, first_redemptions: 1, repeat_reads: 1 },
	});
	expect(fetch_mock).toHaveBeenCalledTimes(3);
	const serialized = JSON.stringify(snapshot.invocations);
	for (const needle of [
		first,
		result_id,
		args.query,
		'workflow-fixture-key',
	])
		expect(serialized).not.toContain(needle);
});

it.each(['retry', 'cache'])(
	'counts actual dispatches on a %s without changing operations',
	async (scenario) => {
		respond();
		try {
			if (scenario === 'retry') {
				fetch_mock.mockResolvedValueOnce(
					Response.json({}, { status: 503 }),
				);
			} else {
				vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '100000');
				await call('web_read', { url: first, provider: 'tavily' });
				fetch_mock.mockClear();
			}
			const document = parsed(await call('search_and_read'));
			const attempts = scenario === 'retry' ? 4 : 2;
			expect(document.metadata.complete).toBe(true);
			expect(document.metadata.http_requests).toBe(attempts);
			expect(fetch_mock).toHaveBeenCalledTimes(attempts);
			expect(
				(await status()).invocations.tools.search_and_read,
			).toMatchObject({
				calls: 1,
				ok: 1,
				operations: 3,
				http_attempts: attempts,
			});
		} finally {
			reset_http_cache();
		}
	},
);

it('counts a partial workflow separately from returning no readable sources', async () => {
	respond();
	await call('search_and_read', { ...args, max_requests: 2 });
	respond([]);
	await call('search_and_read');
	expect(
		(await status()).invocations.tools.search_and_read,
	).toMatchObject({
		calls: 2,
		partial: 1,
		empty: 1,
		failed: 0,
	});
});

it.each([false, true])(
	'retains an inline workflow only on request (retain %s)',
	async (retain) => {
		respond();
		const response = await call('search_and_read', {
			...args,
			retain,
		});
		const data = parsed(response);
		expect(data.presentation).toBe('complete');
		expect(response.result.structuredContent.data).toEqual(data);
		expect(readdirSync(directory)).toHaveLength(retain ? 1 : 0);
		if (retain) {
			expect(data.result_id).toEqual(expect.any(String));
			const chunk = parsed(
				await call('result_read', { result_id: data.result_id }),
			);
			const canonical = JSON.parse(chunk.content);
			expect(canonical).toEqual({
				presentation: 'complete',
				sources: data.sources,
				metadata: data.metadata,
			});
			expect(chunk.total_lines).toBe(data.total_lines);
		} else expect(data).not.toHaveProperty('result_id');
		expect(fetch_mock).toHaveBeenCalledTimes(3);
	},
);

it('selects query passages with offsets into retained canonical content', async () => {
	respond([first]);
	const ordinary = fetch_mock.getMockImplementation()!;
	const text =
		'# Background\n' +
		'ordinary background text.\n'.repeat(600) +
		'\n# Findings\nneedle citation [1].\n';
	fetch_mock.mockImplementation(async (target, options) =>
		String(target).endsWith('/extract')
			? Response.json({
					results: [{ url: first, raw_content: text }],
					failed_results: [],
				})
			: ordinary(target, options),
	);
	const response = await call('search_and_read', {
		...args,
		output_budget_bytes: 4096,
	});
	const data = parsed(response);
	expect(data.presentation).toBe('selected');
	expect(
		data.sources[0].passages.some((p: any) =>
			p.text.includes('needle citation'),
		),
	).toBe(true);
	for (const p of data.sources[0].passages)
		expect(p.text).toBe(text.slice(p.start, p.end));
	expect(
		Buffer.byteLength(JSON.stringify(response.result)),
	).toBeLessThanOrEqual(4096);
	expect(response.result.structuredContent.data).toEqual(data);
});

it('fails closed when canonical evidence cannot be retained', async () => {
	vi.stubEnv('RETRIEVER_RESULT_MAX_BYTES', '1');
	vi.stubEnv('RETRIEVER_RESULT_STORE_MAX_BYTES', '1');
	respond([first]);
	const ordinary = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(async (target, options) =>
		String(target).endsWith('/extract')
			? Response.json({
					results: [
						{
							url: first,
							raw_content: 'PRIVATE_FULL_EVIDENCE'.repeat(1000),
						},
					],
					failed_results: [],
				})
			: ordinary(target, options),
	);
	const response = await call('search_and_read', {
		...args,
		output_budget_bytes: 2048,
	});
	expect(response.result).toMatchObject({
		isError: true,
		structuredContent: {
			ok: false,
			error: { kind: 'storage_failure' },
		},
	});
	expect(JSON.stringify(response)).not.toContain(
		'PRIVATE_FULL_EVIDENCE',
	);
	expect(JSON.stringify(response)).not.toContain('result_id');
	expect(
		Buffer.byteLength(JSON.stringify(response.result)),
	).toBeLessThanOrEqual(2048);
});

it('compares bundled, per-source and batch primitives on the same offline evidence', async () => {
	respond([first, second]);
	const bundle = await call('search_and_read');
	const bundle_requests = fetch_mock.mock.calls.length;
	fetch_mock.mockClear();
	const search = await call('web_search', {
		provider: 'tavily',
		query: args.query,
		limit: 5,
	});
	const single_reads = [];
	for (const hit of parsed(search))
		single_reads.push(
			await call('web_extract', { provider: 'tavily', url: hit.url }),
		);
	const primitive_requests = fetch_mock.mock.calls.length;
	fetch_mock.mockClear();
	const batch_search = await call('web_search', {
		provider: 'tavily',
		query: args.query,
		limit: 5,
	});
	const batch_read = await call('web_extract', {
		provider: 'tavily',
		url: parsed(batch_search).map((h: any) => h.url),
	});
	const batch_requests = fetch_mock.mock.calls.length;
	expect(parsed(bundle).sources.map((s: any) => s.content)).toEqual(
		single_reads.map((r) => parsed(r).raw_contents[0].content),
	);
	expect(parsed(bundle).sources.map((s: any) => s.content)).toEqual(
		parsed(batch_read).raw_contents.map((r: any) => r.content),
	);
	expect([
		bundle_requests,
		primitive_requests,
		batch_requests,
	]).toEqual([3, 3, 2]);
	const bytes = (r: any) =>
		Buffer.byteLength(JSON.stringify(r.result));
	console.log(
		'OFFLINE_WORKFLOW_COMPARISON',
		JSON.stringify({
			fixture:
				'two short sources, no failures, no model or live provider',
			bundled: {
				mcp_calls: 1,
				provider_http_requests: bundle_requests,
				result_bytes: bytes(bundle),
			},
			per_source_primitives: {
				mcp_calls: 3,
				provider_http_requests: primitive_requests,
				result_bytes:
					bytes(search) +
					single_reads.reduce((sum, r) => sum + bytes(r), 0),
			},
			batched_primitives: {
				mcp_calls: 2,
				provider_http_requests: batch_requests,
				result_bytes: bytes(batch_search) + bytes(batch_read),
			},
			evidence_equal: true,
		}),
	);
});

it('reports budget exhaustion during an adapter retry and stops later reads', async () => {
	respond([first, second]);
	const ordinary = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(async (target, options) => {
		if (String(target).endsWith('/extract'))
			return Response.json({}, { status: 503 });
		return ordinary(target, options);
	});
	const result = parsed(
		await call('search_and_read', { ...args, max_requests: 2 }),
	);
	expect(result.sources[0]).toMatchObject({
		status: 'error',
		error: { kind: 'request_budget', retryable: false },
	});
	expect(result.sources[1]).toMatchObject({
		status: 'skipped',
		error: { kind: 'request_budget' },
	});
	expect(result.metadata.http_requests).toBe(2);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
	const { get_provider_health_snapshot } =
		await import('../provider_health.js');
	expect(
		get_provider_health_snapshot().processing.tavily.active_error,
	).not.toBe(true);
});

it('does not advertise an extraction provider that only has a non-read mode', async () => {
	config.processing.exa_similar.api_key = 'workflow-fixture-key';
	config.processing.exa_contents.api_key = undefined;
	server = create_server({ name: 'workflow-offline', version: '1' });
	const response: any = await server.receive({
		jsonrpc: '2.0',
		id: ++sequence,
		method: 'tools/list',
		params: {},
	});
	const workflow = response.result.tools.find(
		(t: any) => t.name === 'search_and_read',
	);
	expect(
		workflow.inputSchema.properties.extract_provider.enum,
	).toEqual(['tavily']);
});

it('offers context for both pickers only when Context.dev is configured', async () => {
	const pickers = async () => {
		const response: any = await server.receive({
			jsonrpc: '2.0',
			id: ++sequence,
			method: 'tools/list',
			params: {},
		});
		const workflow = response.result.tools.find(
			(t: any) => t.name === 'search_and_read',
		);
		return {
			search: workflow.inputSchema.properties.search_provider.enum,
			extract: workflow.inputSchema.properties.extract_provider.enum,
		};
	};
	expect(await pickers()).toEqual({
		search: ['tavily'],
		extract: ['tavily'],
	});

	config.search.context_dev.api_key = 'workflow-fixture-key';
	config.processing.context_highlights.api_key =
		'workflow-fixture-key';
	server = create_server({ name: 'workflow-offline', version: '1' });
	expect(await pickers()).toEqual({
		search: ['tavily', 'context'],
		extract: ['tavily', 'context'],
	});
});

it('searches and reads through Context.dev using the query for highlights', async () => {
	config.search.context_dev.api_key = 'workflow-fixture-key';
	config.processing.context_highlights.api_key =
		'workflow-fixture-key';
	server = create_server({ name: 'workflow-offline', version: '1' });
	const requests: Array<{ path: string; body: any }> = [];
	fetch_mock.mockImplementation(async (target, options) => {
		const url = new URL(String(target));
		const body = JSON.parse(options.body);
		requests.push({ path: url.pathname, body });
		expect(url.hostname).toBe('api.context.dev');
		if (url.pathname === '/v1/web/search')
			return Response.json({
				results: [
					{
						url: first,
						title: 'Result 0',
						description: 'plain description',
						highlights: {
							code: 'SUCCESS',
							highlights: ['search passage'],
						},
					},
				],
			});
		expect(url.pathname).toBe('/v1/web/scrape');
		return Response.json({
			highlights: {
				requested: true,
				success: true,
				data: ['read passage about needle'],
			},
			markdown: { requested: false, success: null, data: null },
			metadata: { title: 'Report' },
		});
	});
	const result = parsed(
		await call('search_and_read', {
			...args,
			search_provider: 'context',
			extract_provider: 'context',
			max_sources: 1,
		}),
	);

	expect(result.sources[0]).toMatchObject({
		status: 'ok',
		url: first,
		search_provider: 'context',
		extract_provider: 'context',
	});
	expect(result.sources[0].content).toContain(
		'read passage about needle',
	);
	expect(result.metadata.http_requests).toBe(2);
	expect(requests.map((item) => item.path)).toEqual([
		'/v1/web/search',
		'/v1/web/scrape',
	]);
	expect(requests[0].body).toMatchObject({
		query: 'needle',
		numResults: 5,
	});
	expect(requests[1].body).toEqual({
		url: first,
		formats: { highlights: true },
		highlightsParams: { query: 'needle', maxCharacters: 4000 },
	});
});

it('reads with Context.dev highlights after a different search provider', async () => {
	config.processing.context_highlights.api_key =
		'workflow-fixture-key';
	server = create_server({ name: 'workflow-offline', version: '1' });
	respond([first]);
	const ordinary = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(async (target, options) => {
		const url = new URL(String(target));
		if (url.hostname === 'api.tavily.com')
			return ordinary(target, options);
		expect(url.pathname).toBe('/v1/web/scrape');
		return Response.json({
			highlights: {
				requested: true,
				success: true,
				data: ['mixed provider passage'],
			},
		});
	});
	const result = parsed(
		await call('search_and_read', {
			...args,
			extract_provider: 'context',
			max_sources: 1,
		}),
	);

	expect(result.sources[0]).toMatchObject({
		status: 'ok',
		search_provider: 'tavily',
		extract_provider: 'context',
	});
	expect(result.sources[0].content).toContain(
		'mixed provider passage',
	);
});

it('reports intentional source-limit omissions without claiming all hits were read', async () => {
	respond([first, first, second, 'https://example.test/third']);
	const data = parsed(
		await call('search_and_read', { ...args, max_sources: 1 }),
	);
	expect(data.sources).toHaveLength(1);
	expect(data.metadata).toMatchObject({
		considered_hits: 4,
		duplicates_removed: 1,
		sources_omitted: 2,
		complete: true,
	});
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('exposes typed per-source errors and evidence passages in discovery', async () => {
	const response: any = await server.receive({
		jsonrpc: '2.0',
		id: ++sequence,
		method: 'tools/list',
		params: {},
	});
	const schema = response.result.tools.find(
		(t: any) => t.name === 'search_and_read',
	).outputSchema;
	const branches = schema.properties.data.oneOf;
	const selected = branches.find(
		(b: any) => b.properties.presentation.const === 'selected',
	);
	expect(selected.properties.sources.items.properties).toMatchObject({
		error: {
			type: 'object',
			properties: {
				kind: expect.any(Object),
				retryable: { type: 'boolean' },
			},
		},
		passages: {
			type: 'array',
			items: {
				properties: {
					start: { type: 'number' },
					end: { type: 'number' },
					text: { type: 'string' },
				},
			},
		},
	});
});

it('bounds structured plus text output and retains exact full evidence for pagination', async () => {
	respond([first]);
	const ordinary = fetch_mock.getMockImplementation()!;
	const text =
		'# Intro\n' +
		'漢字😀 background.\n'.repeat(500) +
		'\n# Findings\nneedle exact evidence [1].\n';
	fetch_mock.mockImplementation(async (target, options) => {
		if (String(target).endsWith('/extract'))
			return Response.json({
				results: [{ url: first, raw_content: text }],
				failed_results: [],
			});
		return ordinary(target, options);
	});
	const response = await call('search_and_read', {
		...args,
		output_budget_bytes: 2048,
	});
	expect(
		Buffer.byteLength(JSON.stringify(response.result)),
	).toBeLessThanOrEqual(2048);
	const compact = parsed(response);
	expect(response.result.structuredContent).toEqual({
		ok: true,
		data: compact,
	});
	expect(compact.result_id).toEqual(expect.any(String));
	let offset = 1,
		byte_offset = 0,
		recovered = '';
	for (let count = 0; count < 100; count++) {
		const page = parsed(
			await call('result_read', {
				result_id: compact.result_id,
				offset,
				byte_offset,
				limit: 500,
			}),
		);
		recovered += page.content;
		if (page.next_offset === undefined) break;
		if (page.next_byte_offset === undefined) recovered += '\n';
		offset = page.next_offset;
		byte_offset = page.next_byte_offset ?? 0;
	}
	const canonical = JSON.parse(recovered);
	expect(canonical.sources[0].content).toBe(text);
	expect(canonical.metadata.complete).toBe(true);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it.each([
	[second],
	[first, second],
	[''],
	[undefined],
	[first.replace('edition=2', 'edition=3')],
	[first.replace('https://', 'https://user@')],
])('rejects unverified page attribution for %j', async (...urls) => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:daily:credits=10');
	config.processing.exa_contents.api_key = 'workflow-fixture-key';
	server = create_server({ name: 'workflow-offline', version: '1' });
	respond([first]);
	const ordinary = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(async (target, options) =>
		String(target).endsWith('/extract')
			? Response.json({
					results: urls.map((url) => ({
						url,
						raw_content: 'unexpected text',
					})),
					failed_results: [],
					usage: { credits: 3 },
				})
			: ordinary(target, options),
	);
	const response = await call('search_and_read', {
		...args,
		retain: true,
		usage_receipt: true,
		fallback_provider: 'exa',
	});
	const data = parsed(response);
	expect(data.sources[0]).toMatchObject({
		url: first,
		status: 'error',
		error: { kind: 'upstream_failure', retryable: false },
	});
	expect(data.metadata.complete).toBe(false);
	expect(JSON.stringify(response)).not.toContain('unexpected text');
	const saved = { result_id: data.result_id };
	expect(
		parsed(await call('result_read', saved)).content,
	).not.toContain('unexpected text');
	expect(
		parsed(
			await call('result_read', { ...saved, operation: 'sources' }),
		),
	).toMatchObject({ sources: [], excluded_sources: 1 });
	expect(fetch_mock).toHaveBeenCalledTimes(2);
	expect(
		data.metadata.usage_receipt.accounts.tavily.reported,
	).toEqual({
		credits: 3,
	});
	expect(get_spend_snapshot().accounts!.tavily.day.credits).toBe(3);
});

it('preserves multiple excerpts attributed to the selected page', async () => {
	respond([first]);
	const ordinary = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(async (target, options) =>
		String(target).endsWith('/extract')
			? Response.json({
					results: [
						{ url: first, raw_content: 'one' },
						{ url: first, raw_content: 'two' },
					],
					failed_results: [],
				})
			: ordinary(target, options),
	);
	const data = parsed(await call('search_and_read', args));
	expect(data.sources[0]).toMatchObject({
		status: 'ok',
		content: 'one\n\ntwo',
	});
});

it('excludes Firecrawl text when sourceURL conflicts with the requested page', async () => {
	config.processing.firecrawl_scrape.api_key = 'workflow-fixture-key';
	server = create_server({ name: 'workflow-offline', version: '1' });
	respond([first]);
	const ordinary = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(async (target, options) =>
		String(target).endsWith('/scrape')
			? Response.json({
					success: true,
					data: {
						markdown: 'another page',
						metadata: { sourceURL: second, creditsUsed: 3 },
					},
				})
			: ordinary(target, options),
	);
	const response = await call('search_and_read', {
		...args,
		extract_provider: 'firecrawl',
		usage_receipt: true,
	});
	const data = parsed(response);
	expect(data.sources[0]).toMatchObject({
		url: first,
		status: 'error',
		error: { kind: 'upstream_failure', retryable: false },
	});
	expect(JSON.stringify(response)).not.toContain('another page');
	expect(
		data.metadata.usage_receipt.accounts.firecrawl.reported,
	).toEqual({
		credits: 3,
	});
});

it('keeps the formatted Exa page for a canonical alias', async () => {
	config.processing.exa_contents.api_key = 'workflow-fixture-key';
	server = create_server({ name: 'workflow-offline', version: '1' });
	respond([first]);
	const ordinary = fetch_mock.getMockImplementation()!;
	const alias =
		'http://www.example.test/report/?utm_source=q&edition=2';
	fetch_mock.mockImplementation(async (target, options) =>
		String(target).endsWith('/contents')
			? Response.json({
					results: [{ url: alias, title: 'Report', text: 'page' }],
				})
			: ordinary(target, options),
	);
	const data = parsed(
		await call('search_and_read', {
			...args,
			extract_provider: 'exa',
		}),
	);
	expect(data.sources[0]).toMatchObject({
		status: 'ok',
		url: first,
		content: `## Report\n\n**URL:** ${alias}\n\npage\n\n---\n\n`,
	});
});

it('retains partial provider evidence while marking that source incomplete', async () => {
	respond([first]);
	const ordinary = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(async (target, options) => {
		if (String(target).endsWith('/extract'))
			return Response.json({
				results: [{ url: first, raw_content: 'Partial evidence' }],
				failed_results: [
					{ url: first, error: 'unavailable section' },
				],
			});
		return ordinary(target, options);
	});
	const result = parsed(await call('search_and_read'));
	expect(result.sources[0]).toMatchObject({
		status: 'error',
		content: 'Partial evidence',
		error: { kind: 'upstream_failure' },
	});
	expect(result.metadata.complete).toBe(false);
	expect(
		(await status()).invocations.tools.search_and_read,
	).toMatchObject({ partial: 1, empty: 0 });
});

it('returns completed evidence on deadline and does not start further reads', async () => {
	respond([first, second, 'https://example.test/third']);
	const ordinary = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(async (target, options) => {
		if (
			String(target).endsWith('/extract') &&
			JSON.parse(options.body).urls.includes(second)
		)
			return new Promise((_resolve, reject) =>
				options.signal.addEventListener(
					'abort',
					() => reject(options.signal.reason),
					{ once: true },
				),
			);
		return ordinary(target, options);
	});
	const result = parsed(
		await call('search_and_read', { ...args, timeout_ms: 100 }),
	);
	// Reads run in parallel: the third source completes while the second
	// is still hanging, so only the hung read reports the deadline.
	expect(result.sources.map((s: any) => s.status)).toEqual([
		'ok',
		'error',
		'ok',
	]);
	expect(result.sources[1].error.kind).toBe('timeout');
	expect(result.metadata.complete).toBe(false);
	expect(fetch_mock).toHaveBeenCalledTimes(4);
});

it('skips reads still queued at the deadline instead of starting them', async () => {
	const urls = Array.from(
		{ length: 5 },
		(_, i) => `https://example.test/page-${i}`,
	);
	respond(urls);
	const ordinary = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(async (target, options) => {
		if (String(target).endsWith('/extract'))
			return new Promise((_resolve, reject) =>
				options.signal.addEventListener(
					'abort',
					() => reject(options.signal.reason),
					{ once: true },
				),
			);
		return ordinary(target, options);
	});
	const result = parsed(
		await call('search_and_read', {
			...args,
			max_sources: 5,
			search_limit: 5,
			timeout_ms: 100,
		}),
	);
	// Four reads start together (the concurrency bound); the fifth is
	// still queued when the deadline hits and is never sent.
	expect(result.sources.map((s: any) => s.status)).toEqual([
		'error',
		'error',
		'error',
		'error',
		'skipped',
	]);
	expect(result.sources.map((s: any) => s.error.kind)).toEqual(
		Array(5).fill('timeout'),
	);
	expect(fetch_mock).toHaveBeenCalledTimes(5);
});

it('reads independent sources concurrently in ranked order', async () => {
	const third = 'https://example.test/third';
	respond([first, second, third]);
	const ordinary = fetch_mock.getMockImplementation()!;
	const started: string[] = [];
	const release: Array<() => void> = [];
	fetch_mock.mockImplementation(async (target, options) => {
		if (!String(target).endsWith('/extract'))
			return ordinary(target, options);
		const url = JSON.parse(options.body).urls[0];
		started.push(url);
		await new Promise<void>((resolve) => release.push(resolve));
		return ordinary(target, options);
	});
	const pending = call('search_and_read', {
		...args,
		max_sources: 3,
	});
	await vi.waitFor(() => expect(started).toHaveLength(3));
	// All three reads were issued before any of them completed.
	expect(started).toEqual([first, second, third]);
	// Finish out of order; the result keeps the ranked order.
	release[2]();
	release[0]();
	release[1]();
	const result = parsed(await pending);
	expect(result.sources.map((s: any) => s.url)).toEqual([
		first,
		second,
		third,
	]);
	expect(result.sources.map((s: any) => s.status)).toEqual([
		'ok',
		'ok',
		'ok',
	]);
	expect(result.metadata).toMatchObject({
		http_requests: 4,
		complete: true,
	});
});

it('lets in-flight reads reserve the request budget before starting more', async () => {
	// Budget 3: one search plus two reads. The third source must be
	// skipped as request_budget, not started optimistically.
	const third = 'https://example.test/third';
	respond([first, second, third]);
	const result = parsed(
		await call('search_and_read', {
			...args,
			max_sources: 3,
			max_requests: 3,
		}),
	);
	expect(result.sources.map((s: any) => s.status)).toEqual([
		'ok',
		'ok',
		'skipped',
	]);
	expect(result.sources[2].error.kind).toBe('request_budget');
	expect(result.metadata.http_requests).toBe(3);
	expect(fetch_mock).toHaveBeenCalledTimes(3);
});

it('honors caller cancellation before any provider request', async () => {
	respond();
	const controller = new AbortController();
	controller.abort();
	const response = await call(
		'search_and_read',
		args,
		controller.signal,
	);
	expect(response.result.isError).toBe(true);
	expect(fetch_mock).not.toHaveBeenCalled();
});

it.each([
	{ max_sources: 0 },
	{ max_sources: 6 },
	{ max_requests: 1 },
	{ max_requests: 21 },
	{ max_requests: 2.1 },
	{ timeout_ms: 99 },
	{ timeout_ms: 60001 },
	{ output_budget_bytes: 2047 },
	{ output_budget_bytes: 80001 },
	{ search_limit: 2, max_sources: 3 },
	{ query: '  ' },
	{ search_provider: 'missing' },
	{ extract_provider: 'missing' },
	{ mode: 'crawl' },
	{ max_sources: null },
])(
	'rejects invalid or unsupported controls before networking: %j',
	async (invalid) => {
		respond();
		const response = await call('search_and_read', {
			...args,
			...invalid,
		});
		expect(
			response.result?.isError === true ||
				response.error !== undefined,
		).toBe(true);
		expect(fetch_mock).not.toHaveBeenCalled();
	},
);

it('returns no sources without making extraction calls for empty search results', async () => {
	respond([]);
	const result = parsed(await call('search_and_read'));
	expect(result.sources).toEqual([]);
	expect(result.metadata.http_requests).toBe(1);
	// Nothing was read, so the evidence is not complete.
	expect(result.metadata.complete).toBe(false);
	expect(fetch_mock).toHaveBeenCalledTimes(1);
});

it('reads one page once however the search spells its URL', async () => {
	const spellings = [
		'https://example.test/a',
		'https://example.test/a?utm_source=x',
		'https://example.test/a/',
		'https://example.test/a#top',
		'https://EXAMPLE.test/a',
		'http://www.example.test/a',
	];
	respond([...spellings, second]);
	const result = parsed(
		await call('search_and_read', {
			...args,
			max_sources: 5,
			search_limit: 10,
		}),
	);
	expect(
		result.sources.map((source: any) => [source.url, source.status]),
	).toEqual([
		[spellings[0], 'ok'],
		[second, 'ok'],
	]);
	const extracted = fetch_mock.mock.calls
		.filter(([target]) => String(target).endsWith('/extract'))
		.flatMap(([, options]) => JSON.parse(options.body).urls);
	expect(extracted).toEqual([spellings[0], second]);
	expect(result.metadata).toMatchObject({
		duplicates_removed: 5,
		considered_hits: 7,
		sources_omitted: 0,
		complete: true,
	});
});

const current = 'https://docs.python.org/3/library/functools.html';
const archived = 'https://docs.python.org/3.3/library/functools.html';
const related = 'https://docs.python.org/3/howto/functional.html';
const highlighted = current + '?highlight=lru_cache';

it.each([
	['Python functools', current, highlighted, current],
	['Python functools', archived + '?highlight=', current, current],
	[
		'Python 3.3 functools',
		archived,
		current.replace('/3/', '/3.8/') + '?highlight=',
		archived,
	],
	[
		'Python functools',
		current + '?highlight=lru+cache',
		current + '?highlight=lru%20cache',
		current + '?highlight=lru+cache',
	],
	['Python functools', highlighted, current, highlighted],
	['Python functools', archived, highlighted, highlighted],
	['Python 3.3 functools', highlighted, archived, archived],
	[
		'Python 3.3 functools',
		current + '?highlight=why?',
		archived,
		archived,
	],
	[
		'Python 3.3 functools',
		current + '?highlight=why%3F',
		archived,
		archived,
	],
	[
		'Python 3.3 functools',
		highlighted + '&utm_source=search',
		archived,
		archived,
	],
	['Python 3.3 functools', archived, highlighted, archived],
])(
	'skips redundant Python highlights for %s with %s then %s',
	async (query, a, b, chosen) => {
		respond([a, b, related]);
		const result = parsed(
			await call('search_and_read', {
				...args,
				query,
				max_sources: 2,
				usage_receipt: true,
			}),
		);
		expect(
			fetch_mock.mock.calls
				.slice(1)
				.flatMap(([, options]) => JSON.parse(options.body).urls),
		).toEqual([chosen, related]);
		expect(result.sources.map((s: any) => s.url)).toEqual([
			chosen,
			related,
		]);
		expect(result.metadata).toMatchObject({
			considered_hits: 3,
			duplicates_removed: 0,
			sources_omitted: 1,
			usage_receipt: { http_attempts: 3 },
		});
	},
);

it('keeps both requested Python editions when one has a search highlight', async () => {
	respond([highlighted, current, archived]);
	const result = parsed(
		await call('search_and_read', {
			...args,
			query: 'Compare Python 3.3 vs current',
			max_sources: 2,
		}),
	);
	expect(result.sources.map((s: any) => s.url)).toEqual([
		highlighted,
		archived,
	]);
});

it.each([
	['Python functools lru_cache maxsize documentation', current],
	['Python 3.3 functools', archived],
	['Python 3.30 functools', current],
	['current Python 3 functools', current],
	['Python 3.3.1 functools', archived],
	['Python functools -3.3', current],
	['functools NOT 3.3', current],
	['functools NOT (3.2 OR 3.3)', current],
	['functools NOT (3.3 OR 3.2)', current],
	['functools NOT (3.2 OR (3.1 OR 3.3))', current],
	['functools NOT (3.2 OR 3.1) 3.3', archived],
	['functools (NOT 3.3)', current],
	['functools (NOT (3.2 OR 3.1) AND 3.3)', archived],
	['functools -(3.2 OR 3.3)', current],
	['functools NOT intitle:"Python 3.3"', current],
	['functools intitle:"Python 3.3"', archived],
	[
		'Compare 2 approaches to current working directory detection in Python 3.3',
		archived,
	],
	['functools -"Python 3.3"', current],
	['latest Python 3.3 documentation', archived],
	['Python 3.3 get current working directory', archived],
	[
		'Python 3.3 script directory vs current working directory',
		archived,
	],
	[
		'Current working directory versus script directory in Python 3.3',
		archived,
	],
	[
		'Python 3.3 how to compare the current working directory with another path',
		archived,
	],
	[
		'Compare current working directory examples for Python 3.3',
		archived,
	],
	['Python "3.3" functools', archived],
])(
	'chooses one edition before paying for %s',
	async (query, chosen) => {
		respond([current, archived, archived + '#toc', related]);
		const result = parsed(
			await call('search_and_read', {
				...args,
				query: query + ' site:docs.python.org',
				max_sources: 2,
				usage_receipt: true,
			}),
		);
		expect(result.sources.map((row: any) => row.url)).toEqual([
			chosen,
			related,
		]);
		expect(result.metadata).toMatchObject({
			considered_hits: 4,
			duplicates_removed: 1,
			sources_omitted: 1,
			usage_receipt: { http_attempts: 3 },
		});
		expect(
			fetch_mock.mock.calls
				.slice(1)
				.map(([, options]) => JSON.parse(options.body).urls[0]),
		).toEqual([chosen, related]);
	},
);

it.each([
	'Compare Python 3.3 vs current functools',
	'Compare Python 3.3 vs latest functools',
	'Python 3.3 vs. current',
	'Compare Python 3.3 to current',
	'Compare current with Python 3.3',
	'Compare Python 3 with 3.3 functools',
	'Compare Python 3.3 and Python 3',
])('keeps the two relevant editions for %s', async (query) => {
	respond([archived.replace('3.3', '3.2'), archived, current]);
	const result = parsed(
		await call('search_and_read', {
			...args,
			query,
			max_sources: 2,
		}),
	);
	expect(result.sources.map((row: any) => row.url)).toEqual([
		archived,
		current,
	]);
});

it.each([
	[
		['2.7', '3.3', '3'],
		['3.3', '3'],
	],
	[['3.2', '3.1', '3.3'], ['3.3']],
])(
	'does not fill a comparison with other releases from %j',
	async (versions, expected) => {
		const guide = (version: string) =>
			archived.replace('/3.3/', '/' + version + '/');
		respond(versions.map(guide));
		await call('search_and_read', {
			...args,
			query: 'Compare Python 3.3 vs current functools',
			max_sources: 2,
		});
		expect(
			fetch_mock.mock.calls
				.slice(1)
				.flatMap(([, opts]) => JSON.parse(opts.body).urls),
		).toEqual(expected.map(guide));
	},
);

it.each([
	['https://example.test/3/guide', 'https://example.test/3.3/guide'],
	[current, archived + '?edition=print'],
	[current, archived + '?highlight=cache&edition=print'],
	[current, archived + '?highlight=cache&highlight=lru'],
	[current, archived + '?highlight=cache#/other'],
	[current, archived + '?highlight'],
	[current, archived + '?highlight=&edition=print'],
	[current, archived + '?highlight=&highlight=cache'],
	[current, archived + '?highlight=#/other'],
	[current, highlighted.replace('/3/', '/es/3/')],
	[current, highlighted.replace('.org/', '.org:8443/')],
	[current, highlighted.replace('highlight=', 'Highlight=')],
	[
		current.replace('.org', '.net'),
		highlighted.replace('.org', '.net'),
	],
	[
		current.replace('.html', '.json'),
		highlighted.replace('.html', '.json'),
	],
	[current, archived + '#/another'],
	[current, archived.replace('.org', '.net')],
	[current, archived.replace('/3.3/', '/es/3.3/')],
	[archived, archived.replace('3.3', '3.4')],
])('keeps distinct hits %s and %s', async (a, b) => {
	respond([a, b]);
	const result = parsed(await call('search_and_read'));
	expect(result.sources.map((row: any) => row.url)).toEqual([a, b]);
	expect(fetch_mock).toHaveBeenCalledTimes(3);
});

it.each([
	['Getting started', 'stable'],
	['Show 2 examples', 'stable'],
	['Compare 2 examples', 'stable'],
	['Compare 2 examples with 3 scenarios', 'stable'],
	['Getting started v2', 'v2'],
])(
	'selects the documentation path for %s',
	async (query, version) => {
		const page = (v: string) =>
			'https://example.test/docs/en/' + v + '/start';
		respond([page('v2'), page('stable')]);
		const result = parsed(
			await call('search_and_read', { ...args, query }),
		);
		expect(result.sources.map((row: any) => row.url)).toEqual([
			page(version),
		]);
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	},
);

it.each([
	'stable vs latest',
	'latest vs stable',
	'current working directory in stable vs latest',
	'Compare stable vs latest. How to get the current working directory?',
	'Compare stable vs latest and show the current working directory',
	'Stable vs latest. Compare relative vs absolute paths in the current working directory',
	'current working directory in latest versus stable',
	'current working directory in v2 vs stable vs latest',
	'current working directory in stable vs v2 vs latest',
])('keeps both requested channels for %s', async (query) => {
	const stable = 'https://docs.example.test/stable/guide';
	const latest = 'https://docs.example.test/latest/guide';
	respond([
		'https://docs.example.test/current/guide',
		stable,
		latest,
	]);
	const result = parsed(
		await call('search_and_read', {
			...args,
			query,
			max_sources: 2,
		}),
	);
	expect(result.sources.map((row: any) => row.url)).toEqual([
		stable,
		latest,
	]);
	expect(result.metadata.sources_omitted).toBe(1);
});

const guide_url = (edition: string) =>
	'https://docs.example.test/' + edition + '/guide';

it('leaves different paths with the same label in order without an edition request', async () => {
	const urls = ['v2', '2'].map(guide_url);
	respond(urls);
	const result = parsed(await call('search_and_read'));
	expect(result.sources.map((row: any) => row.url)).toEqual(urls);
});

it('keeps a gap when the only requested version has two paths', async () => {
	respond(['v2', '2'].map(guide_url));
	const result = parsed(
		await call('search_and_read', {
			...args,
			query: 'v2 vs latest',
			max_sources: 2,
		}),
	);
	expect(result.sources.map((row: any) => row.url)).toEqual([
		guide_url('v2'),
	]);
	expect(result.metadata.sources_omitted).toBe(1);
});

it.each([
	['v2', '2'],
	['2', 'v2'],
])(
	'uses one comparison slot for %s and %s without merging canonical keys',
	async (first, other) => {
		respond([
			guide_url(first),
			guide_url(first) + '#toc',
			guide_url(other),
			guide_url('latest'),
		]);
		const result = parsed(
			await call('search_and_read', {
				...args,
				query: 'v2 vs v3 vs latest',
				max_sources: 2,
			}),
		);
		expect(
			fetch_mock.mock.calls
				.slice(1)
				.flatMap(([, options]) => JSON.parse(options.body).urls),
		).toEqual([guide_url(first), guide_url('latest')]);
		expect(result.metadata).toMatchObject({
			considered_hits: 4,
			duplicates_removed: 1,
			sources_omitted: 1,
		});
	},
);

it.each([
	'(v2 vs v3) AND (stable vs latest)',
	'(stable vs latest) AND (v2 vs v3)',
])('keeps both explicit comparisons for %s', async (query) => {
	const urls = ['v2', 'v3', 'stable', 'latest'].map(guide_url);
	respond([guide_url('current'), ...urls]);
	const result = parsed(
		await call('search_and_read', {
			...args,
			query: 'current working directory in ' + query,
			max_sources: 4,
		}),
	);
	expect(result.sources.map((row: any) => row.url)).toEqual(urls);
	expect(result.metadata.sources_omitted).toBe(1);
});

it.each(['v2 vs v3 vs latest', 'latest versus v3 vs v2'])(
	'keeps available endpoints when the middle release is absent in %s',
	async (query) => {
		const urls = ['v2', 'latest'].map(
			(name) => 'https://docs.example.test/' + name + '/guide',
		);
		respond(['https://docs.example.test/current/guide', ...urls]);
		const result = parsed(
			await call('search_and_read', {
				...args,
				query,
				max_sources: 2,
			}),
		);
		expect(result.sources.map((row: any) => row.url)).toEqual(urls);
		expect(result.metadata.sources_omitted).toBe(1);
	},
);

it.each([
	'v2 vs stable vs latest',
	'stable vs v2 vs latest',
	'latest versus stable vs v2',
])('keeps all editions in the comparison %s', async (query) => {
	const urls = ['v2', 'stable', 'latest'].map(
		(name) => 'https://docs.example.test/' + name + '/guide',
	);
	respond(['https://docs.example.test/current/guide', ...urls]);
	const result = parsed(
		await call('search_and_read', {
			...args,
			query: 'current working directory in ' + query,
			max_sources: 3,
		}),
	);
	expect(result.sources.map((row: any) => row.url)).toEqual(urls);
});

it.each([
	['3.3 vs current', 'stable', '3.3'],
	['v2 vs current', 'stable', 'v2'],
	['current vs version 2', 'latest', 'v2'],
])(
	'keeps the single rolling guide for %s',
	async (query, channel, version) => {
		const urls = [channel, version].map(
			(name) => 'https://docs.example.test/' + name + '/guide',
		);
		respond(urls);
		const result = parsed(
			await call('search_and_read', { ...args, query }),
		);
		expect(result.sources.map((row: any) => row.url)).toEqual(urls);
	},
);

it('does not let an inaccessible or out-of-window edition hide a readable hit', async () => {
	respond([
		current.replace('https://', 'https://user@'),
		archived,
		current,
	]);
	const result = parsed(
		await call('search_and_read', {
			...args,
			max_sources: 1,
			search_limit: 2,
		}),
	);
	expect(result.sources).toMatchObject([
		{ status: 'error', error: { kind: 'bad_input' } },
		{ url: archived, status: 'ok' },
	]);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('deduplicates unsafe aliases separately from readable pages', async () => {
	respond([
		'https://localhost/guide#one',
		'https://localhost/guide#two',
		first,
	]);
	const result = parsed(await call('search_and_read'));
	expect(result.sources).toMatchObject([
		{ status: 'error' },
		{ status: 'ok', url: first },
	]);
	expect(result.metadata.duplicates_removed).toBe(1);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('keeps valid documentation when a malformed hit spells its canonical key', async () => {
	respond([current.slice('https://'.length), current, archived]);
	const result = parsed(await call('search_and_read'));
	expect(result.sources).toMatchObject([
		{ status: 'error' },
		{ status: 'ok', url: current },
	]);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('does not spend a source slot on a hit it cannot read', async () => {
	respond([
		'https://user:PRIVATE_URL_PASSWORD@127.0.0.1/secret',
		'not a url',
		first,
		second,
		'https://example.test/third',
	]);
	const result = parsed(
		await call('search_and_read', { ...args, max_sources: 2 }),
	);
	expect(
		result.sources.map((source: any) => [
			source.id,
			source.url,
			source.status,
		]),
	).toEqual([
		['/sources/0', undefined, 'error'],
		['/sources/1', undefined, 'error'],
		['/sources/2', first, 'ok'],
		['/sources/3', second, 'ok'],
	]);
	expect(result.metadata).toMatchObject({
		sources_omitted: 1,
		complete: false,
	});
	expect(JSON.stringify(result)).not.toContain(
		'PRIVATE_URL_PASSWORD',
	);
	// One search and two reads.
	expect(fetch_mock).toHaveBeenCalledTimes(3);
});

it('treats an empty provider extraction as a failed source, not complete evidence', async () => {
	respond([first]);
	const ordinary = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(async (target, options) => {
		if (String(target).endsWith('/extract'))
			return Response.json({
				results: [{ url: first, raw_content: '' }],
				failed_results: [],
			});
		return ordinary(target, options);
	});
	const result = parsed(await call('search_and_read'));
	expect(result.sources[0]).toMatchObject({
		status: 'error',
		error: { kind: 'no_content', retryable: false },
	});
	expect(result.metadata.complete).toBe(false);
});

it('keeps successful evidence and records a failed page without fallback', async () => {
	respond([first, second]);
	const ordinary = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(async (target, options) => {
		if (
			String(target).endsWith('/extract') &&
			JSON.parse(options.body).urls.includes(second)
		)
			return Response.json(
				{ error: 'PRIVATE_PROVIDER_CANARY' },
				{ status: 403 },
			);
		return ordinary(target, options);
	});
	const result = parsed(await call('search_and_read'));
	expect(result.sources[0].status).toBe('ok');
	// The 403 names no access problem, so it is a refused page.
	expect(result.sources[1]).toMatchObject({
		status: 'error',
		error: {
			kind: 'upstream_failure',
			retryable: false,
			http_status: 403,
		},
	});
	expect(result.metadata.complete).toBe(false);
	expect(JSON.stringify(result)).not.toContain(
		'PRIVATE_PROVIDER_CANARY',
	);
	expect(fetch_mock).toHaveBeenCalledTimes(3);
});

it('stops before its request cap and reports unread sources explicitly', async () => {
	respond([first, second]);
	const result = parsed(
		await call('search_and_read', { ...args, max_requests: 2 }),
	);
	expect(result.metadata).toMatchObject({
		http_requests: 2,
		complete: false,
	});
	expect(result.sources[1]).toMatchObject({
		status: 'skipped',
		error: { kind: 'request_budget' },
	});
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('rejects unsafe URLs without leaking credentials or fetching them', async () => {
	respond([
		'https://user:PRIVATE_URL_PASSWORD@127.0.0.1/secret',
		first,
	]);
	const result = parsed(await call('search_and_read'));
	expect(result.sources[0]).toMatchObject({
		status: 'error',
		error: { kind: 'bad_input' },
	});
	expect(result.sources[0]).not.toHaveProperty('url');
	expect(JSON.stringify(result)).not.toContain(
		'PRIVATE_URL_PASSWORD',
	);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('searches once, deduplicates URLs and returns source-linked evidence without synthesis', async () => {
	respond();
	const response = await call('search_and_read');
	expect(response.error).toBeUndefined();
	expect(response.result.isError).not.toBe(true);
	const result = parsed(response);
	expect(result.sources.map((source: any) => source.url)).toEqual([
		first,
		second,
	]);
	expect(result.sources.map((source: any) => source.status)).toEqual([
		'ok',
		'ok',
	]);
	expect(result.sources[0].content).toContain('needle evidence');
	// The page text appears once; `extraction` carries provider metadata
	// only, so canonical results are not inflated with copies.
	expect(result.sources[0].extraction).toMatchObject({
		source_provider: 'tavily_extract',
		metadata: { successful_extractions: 1 },
	});
	expect(result.sources[0].extraction).not.toHaveProperty('content');
	expect(result.sources[0].extraction).not.toHaveProperty(
		'raw_contents',
	);
	expect(result.metadata).toMatchObject({
		search_provider: 'tavily',
		extract_provider: 'tavily',
		http_requests: 3,
		duplicates_removed: 1,
		complete: true,
	});
	expect(fetch_mock).toHaveBeenCalledTimes(3);
});

it('lets parallel calls overrun a spend cap by at most one read', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	config.search.brave.api_key = 'workflow-fixture-key';
	config.processing.exa_contents.api_key = 'workflow-fixture-key';
	server = create_server({ name: 'workflow-offline', version: '1' });
	fetch_mock.mockImplementation(async (target, options) => {
		const url = new URL(String(target));
		if (url.hostname === 'api.search.brave.com') {
			const query = url.searchParams.get('q');
			return Response.json({
				web: {
					results: [
						{
							url: `https://example.test/${encodeURIComponent(query!)}`,
							title: 'hit',
							description: 'needle search evidence',
						},
					],
				},
			});
		}
		expect(url.pathname).toBe('/contents');
		await new Promise((resolve) => setTimeout(resolve, 20));
		return Response.json({
			results: JSON.parse(options.body).urls.map((page: string) => ({
				url: page,
				text: 'needle evidence',
			})),
			costDollars: { total: 0.6 },
		});
	});
	const results = (
		await Promise.all(
			Array.from({ length: 10 }, (_, i) =>
				call('search_and_read', {
					query: `needle ${i}`,
					search_provider: 'brave',
					extract_provider: 'exa',
					max_sources: 1,
				}),
			),
		)
	).map(parsed);
	const reads = results.map((result) => result.sources[0]);
	// The first read runs as the probe, the second fits beside its 0.6
	// estimate, and the rest see 0.6 + 0.6 reach the cap.
	expect(
		reads.filter((source) => source.status === 'ok'),
	).toHaveLength(2);
	for (const source of reads.filter(
		(item) => item.status === 'error',
	))
		expect(source.error).toMatchObject({
			kind: 'spend_cap',
			provider: 'exa',
		});
	expect(
		fetch_mock.mock.calls.filter(([target]) =>
			String(target).endsWith('/contents'),
		),
	).toHaveLength(2);
	const snapshot = get_spend_snapshot();
	expect(
		snapshot.enabled && snapshot.accounts.exa.day.usd,
	).toBeCloseTo(1.2);
});

it('keeps the search and read estimates of one provider apart', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:daily:credits=8');
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	server = create_server({ name: 'workflow-offline', version: '1' });
	const urls = Array.from(
		{ length: 4 },
		(_, i) => `https://example.test/page-${i}`,
	);
	fetch_mock.mockImplementation(async (target, options) => {
		if (String(target) === 'https://api.tavily.com/search')
			return Response.json({
				usage: { credits: 1 },
				results: urls.map((url) => ({
					url,
					title: 'hit',
					content: 'needle search evidence',
					score: 0.8,
				})),
			});
		await new Promise((resolve) => setTimeout(resolve, 20));
		return Response.json({
			usage: { credits: 5 },
			results: JSON.parse(options.body).urls.map((url: string) => ({
				url,
				raw_content: `needle evidence from ${url}`,
			})),
			failed_results: [],
		});
	});
	const result = parsed(
		await call('search_and_read', {
			...args,
			max_sources: 4,
			search_limit: 4,
		}),
	);
	// A 1-credit search must not set the estimate for 5-credit reads:
	// the first read probes alone, the second fits beside it, the rest
	// are refused. Shared, all four would run and spend 21 credits.
	const statuses = result.sources.map((source: any) => source.status);
	expect(statuses.filter((s: string) => s === 'ok')).toHaveLength(2);
	expect(
		result.sources
			.filter((source: any) => source.status === 'error')
			.map((source: any) => source.error.kind),
	).toEqual(['spend_cap', 'spend_cap']);
	const snapshot = get_spend_snapshot();
	expect(
		snapshot.enabled && snapshot.accounts.tavily.day.credits,
	).toBe(11);
});

it('does not blame the extract provider for a read the deadline cut', async () => {
	respond([first]);
	const ordinary = fetch_mock.getMockImplementation()!;
	fetch_mock.mockImplementation(async (target, options) => {
		if (String(target).endsWith('/extract'))
			return new Promise((_resolve, reject) =>
				options.signal.addEventListener(
					'abort',
					() => reject(options.signal.reason),
					{ once: true },
				),
			);
		return ordinary(target, options);
	});
	const result = parsed(
		await call('search_and_read', { ...args, timeout_ms: 100 }),
	);
	expect(result.sources[0]).toMatchObject({
		status: 'error',
		error: { kind: 'timeout' },
	});
	expect(
		get_provider_health_snapshot().processing.tavily,
	).toMatchObject({ last_runtime_status: 'unknown' });
});

it('records the spend of a read it rejects as incomplete', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:daily:credits=100');
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	server = create_server({ name: 'workflow-offline', version: '1' });
	fetch_mock.mockImplementation(async (target) => {
		if (String(target) === 'https://api.tavily.com/search')
			return Response.json({
				usage: { credits: 1 },
				results: [
					{ url: first, title: 'hit', content: 'x', score: 0.8 },
				],
			});
		return Response.json({
			usage: { credits: 3 },
			results: [{ url: first, raw_content: 'Partial evidence' }],
			failed_results: [{ url: first, error: 'unavailable section' }],
		});
	});
	const result = parsed(await call('search_and_read'));
	expect(result.sources[0]).toMatchObject({
		status: 'error',
		error: { kind: 'upstream_failure' },
	});
	// The provider answered and charged; the rejection is the tool's.
	const snapshot = get_spend_snapshot();
	expect(
		snapshot.enabled && snapshot.accounts.tavily.day.credits,
	).toBe(4);
});

it.each([
	'blank',
	'useful',
	'limited',
	'empty-alternate',
	'wrong-alternate',
	'transient',
	'gone',
	'capped',
])(
	'limits opt-in recovery to one ranked source on %s reads',
	async (scenario) => {
		config.processing.exa_contents.api_key = 'workflow-fixture-key';
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			scenario === 'capped'
				? 'exa:daily:usd=0.0005'
				: 'exa:daily:usd=1',
		);
		server = create_server({
			name: 'workflow-offline',
			version: '1',
		});
		respond([first, second]);
		const ordinary = fetch_mock.getMockImplementation()!;
		const alternates: string[] = [];
		fetch_mock.mockImplementation(async (target, options) => {
			const urls = JSON.parse(options.body).urls;
			if (!urls) return ordinary(target, options);
			if (String(target).endsWith('/contents')) {
				alternates.push(...urls);
				if (scenario === 'empty-alternate')
					return Response.json({
						results: [],
						costDollars: { total: 0.001 },
					});
				if (scenario === 'transient')
					return Response.json({}, { status: 503 });
				return Response.json({
					results: [
						{
							url: scenario === 'wrong-alternate' ? second : urls[0],
							text: 'recovered',
						},
					],
					costDollars: { total: 0.001 },
				});
			}
			if (scenario === 'useful' && urls[0] === second)
				return ordinary(target, options);
			return Response.json({
				results: [],
				usage: { credits: 1 },
				failed_results:
					scenario === 'gone'
						? [{ url: urls[0], error: '404 not found' }]
						: [],
			});
		});
		const response = await call('search_and_read', {
			...args,
			max_requests: scenario === 'limited' ? 3 : 8,
			fallback_provider: 'exa',
		});
		const data = parsed(response);
		if (scenario === 'empty-alternate')
			expect(data.metadata.recovery).toMatchObject({
				primary_usage: { credits: 1 },
				usage: { usd: 0.001 },
				error: { kind: 'no_content' },
			});
		if (scenario === 'wrong-alternate') {
			expect(data.metadata.recovery).toMatchObject({
				primary_usage: { credits: 1 },
				usage: { usd: 0.001 },
				error: { kind: 'upstream_failure', retryable: false },
			});
			expect(JSON.stringify(response)).not.toContain('recovered');
			expect(get_spend_snapshot().accounts!.exa.day.usd).toBe(0.001);
		}
		const attempted = [
			'wrong-alternate',
			'blank',
			'transient',
			'empty-alternate',
		].includes(scenario);
		expect(alternates).toEqual(attempted ? [first] : []);
		expect(data.metadata.http_requests).toBe(attempted ? 4 : 3);
		if (scenario === 'blank') {
			expect(data.sources[0]).toMatchObject({
				status: 'ok',
				extract_provider: 'exa',
				content: expect.stringContaining('recovered'),
			});
			expect(data.metadata.recovery).toMatchObject({
				primary_error: { kind: 'no_content' },
				source_id: '/sources/0',
				usage: { usd: 0.001 },
			});
			const snapshot = get_spend_snapshot();
			expect(
				snapshot.enabled && snapshot.accounts.exa.day.usd,
			).toBeCloseTo(0.001);
		} else expect(data.sources[0].error.kind).toBe('no_content');
	},
);
