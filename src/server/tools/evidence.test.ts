import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { config } from '../../config/env.js';
import { create_server } from '../create_server.js';
import {
	get_spend_snapshot,
	reset_spend_ledger,
} from '../spend_caps.js';

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let server: ReturnType<typeof create_server>;
let sequence = 0,
	dir = '';
const gone = 'https://example.org/gone';
const live = 'https://example.org/live';
const elsewhere = 'https://example.net/other';
const stamp = '20240102030405';
const snapshot = 'https://web.archive.org/web/' + stamp + '/' + gone;
const available = () =>
	Response.json({
		archived_snapshots: {
			closest: {
				available: true,
				url: snapshot,
				timestamp: stamp,
				status: '200',
			},
		},
	});
const fetch_mock = vi.fn();
const call = async (name: string, args: Record<string, unknown>) => {
	const response: any = await server.receive(
		{
			jsonrpc: '2.0',
			id: ++sequence,
			method: 'tools/call',
			params: { name, arguments: args },
		},
		{} as any,
	);
	return response.result?.structuredContent;
};
const settings = Object.values(config).flatMap((group) =>
	Object.values(group),
);
const keys = settings.map((setting) => setting.api_key);
beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	reset_spend_ledger();
	dir = mkdtempSync(join(tmpdir(), 'audit-tools-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', dir);
	vi.stubEnv(
		'RETRIEVER_SPEND_CAPS',
		'firecrawl:daily:credits=10,exa:daily:usd=0.10,tavily:daily:credits=8',
	);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	for (const group of Object.values(config))
		for (const value of Object.values(group))
			value.api_key = 'offline';
	server = create_server({ name: 'audit', version: '1' });
});
afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});
const fire = (code: number, markdown: string) =>
	Response.json({
		success: true,
		data: {
			markdown,
			metadata: { statusCode: code, creditsUsed: 1 },
		},
	});
const day = (name: string) =>
	get_spend_snapshot().accounts![name].day;
it('Firecrawl paid empty live 404 with recovery', async () => {
	let posts = 0;
	fetch_mock.mockImplementation(async (url, opts) => {
		if (url.startsWith('https://archive.org')) return available();
		posts++;
		const target = JSON.parse(opts.body).url;
		return target === gone
			? fire(404, '')
			: fire(200, 'snapshot page');
	});
	const base = {
		provider: 'firecrawl',
		url: gone,
		response_mode: 'full',
	};
	const recovered = await call('web_extract', {
		...base,
		archive_fallback: true,
	});
	expect(recovered.ok).toBe(true);
	expect(posts).toBe(2);
	expect(recovered.data.metadata.usage.credits).toBe(2);
	expect(day('firecrawl').credits).toBe(2);
});
it('Firecrawl paid archive read fails', async () => {
	fetch_mock.mockImplementation(async (url, opts) =>
		url.startsWith('https://archive.org')
			? available()
			: JSON.parse(opts.body).url === gone
				? fire(404, 'not found')
				: fire(200, ''),
	);
	const x = await call('web_extract', {
		provider: 'firecrawl',
		url: gone,
		response_mode: 'full',
		archive_fallback: true,
	});
	expect(x.data.metadata.usage.credits).toBe(2);
	expect(day('firecrawl').credits).toBe(2);
});
it('Exa paid summaries survive after archive recovery', async () => {
	fetch_mock.mockImplementation(async (url, opts) => {
		if (url.startsWith('https://archive.org')) return available();
		const [target] = JSON.parse(opts.body).urls;
		return Response.json({
			results: [
				{
					url: target,
					text: 'page text',
					summary: 'paid summary',
					highlights: ['paid highlights'],
				},
			],
			statuses:
				target === live
					? [
							{
								id: gone,
								status: 'error',
								error: { httpStatusCode: 404 },
							},
						]
					: [],
			costDollars: { total: 0.005 },
		});
	});
	const base = {
		provider: 'exa',
		url: [live, gone],
		response_mode: 'full',
		extract_depth: 'advanced',
	};
	expect(JSON.stringify(await call('web_extract', base))).toContain(
		'paid summary',
	);
	const x = await call('web_extract', {
		...base,
		archive_fallback: true,
	});
	expect(x.data.result.raw_contents.length).toBe(2);
	expect(x.data.metadata.usage.usd).toBe(0.01);
	expect(JSON.stringify(x)).toContain('paid summary');
	expect(JSON.stringify(x)).toContain('paid highlights');
});
it('search_and_read applies explicit site restriction that web_search enforces', async () => {
	const bodies: any[] = [];
	fetch_mock.mockImplementation(async (url, opts) => {
		const req = JSON.parse(opts.body);
		bodies.push(req);
		if (url.endsWith('/search'))
			return Response.json({
				results: [
					{ url: elsewhere, title: 'other', text: 'other' },
					{ url: live, title: 'wanted', text: 'wanted' },
				],
				costDollars: { total: 0.005 },
			});
		return Response.json({
			results: [{ url: req.urls[0], raw_content: 'read' }],
			failed_results: [],
			usage: { credits: 1 },
		});
	});
	const query = 'needle site:example.org';
	const direct = await call('web_search', { provider: 'exa', query });
	expect(direct.data.map((x: any) => x.url)).toEqual([live]);
	const chain = await call('search_and_read', {
		search_provider: 'exa',
		extract_provider: 'tavily',
		query,
		max_sources: 1,
	});
	expect(chain.data.metadata.complete).toBe(true);
	expect(chain.data.sources[0].url).toBe(live);
	expect(bodies[0].includeDomains).toEqual(['example.org']);
	expect(bodies[1].includeDomains).toEqual(['example.org']);
	expect(bodies[2].urls).toEqual([live]);
	expect(day('tavily').credits).toBe(1);
});
it('USD cap boundary', async () => {
	fetch_mock.mockImplementation(async () =>
		Response.json({
			results: [{ url: live, title: 'wanted', text: 'yes' }],
			costDollars: { total: 0.01 },
		}),
	);
	const search = () =>
		call('web_search', { provider: 'exa', query: 'test' });
	for (let i = 0; i < 10; i++) expect((await search()).ok).toBe(true);
	expect(day('exa').usd).toBe(0.1);
	expect((await search()).error.kind).toBe('spend_cap');
	expect(fetch_mock).toHaveBeenCalledTimes(10);
});
it('web_crawl compact result shows failed job despite explicit partial flag', async () => {
	vi.useFakeTimers();
	try {
		fetch_mock.mockImplementation(async (_url, opts) =>
			opts.method === 'POST'
				? Response.json({ success: true, id: 'offline' })
				: Response.json({
						status: 'failed',
						creditsUsed: 1,
						total: 1,
						completed: 1,
						data: [
							{ url: live, markdown: 'needle ' + 'z'.repeat(14000) },
						],
					}),
		);
		const pending = call('web_crawl', {
			url: live,
			response_mode: 'compact',
		});
		await vi.advanceTimersByTimeAsync(5100);
		const compact = await pending;
		expect(compact.data.metadata.provider_partial).toBe(true);
		expect(JSON.stringify(compact)).toContain('unsuccessfully');
		const full = call('web_crawl', {
			url: live,
			response_mode: 'full',
		});
		await vi.advanceTimersByTimeAsync(5100);
		const expanded = await full;
		expect(expanded.data.result.metadata.partial).toBe(true);
		expect(expanded.data.result.metadata.truncation_reason).toBe(
			'job_failed',
		);
		expect(expanded.data.metadata.provider_partial).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});
it.each([403, 404, 410, 429, 500])(
	'keeps target %i as an error without selecting its body',
	async (code) => {
		fetch_mock.mockImplementation(async (url) =>
			url.endsWith('/search')
				? Response.json({
						results: [{ url: gone, title: 'report', text: 'report' }],
					})
				: fire(code, 'needle error ' + 'x'.repeat(15000)),
		);
		const args = {
			search_provider: 'exa',
			extract_provider: 'firecrawl',
			query: 'needle',
			max_sources: 1,
		};
		const small = await call('search_and_read', args);
		expect(small.data.presentation).toBe('selected');
		expect(small.data.sources[0]).toMatchObject({
			status: 'error',
			error: { http_status: code },
			passages: [],
		});
		expect(small.data.metadata.complete).toBe(false);
		const big = await call('search_and_read', {
			...args,
			output_budget_bytes: 80000,
		});
		expect(big.data.sources[0].content).toContain('needle error');
		expect(big.data.metadata.complete).toBe(false);
		expect(day('firecrawl').credits).toBe(2);
	},
);
it.each([404, 500, 200])(
	'uses only usable archive targets (%i) without replacing a slash variant',
	async (status) => {
		const asked: string[] = [];
		fetch_mock.mockImplementation(async (url, opts) => {
			if (url.startsWith('https://archive.org')) {
				asked.push(new URL(url).searchParams.get('url')!);
				return available();
			}
			const page = JSON.parse(opts.body).url;
			return page === gone
				? fire(404, 'gone')
				: page === gone + '/'
					? fire(200, 'live')
					: fire(status, 'archived');
		});
		const x = await call('web_extract', {
			provider: 'firecrawl',
			url: [gone + '/', gone],
			response_mode: 'full',
			archive_fallback: true,
		});
		expect(asked).toEqual([gone]);
		expect(x.data.result.metadata.archive_fallback.recovered).toEqual(
			status === 200 ? [gone] : [],
		);
		const content = x.data.result.raw_contents.map(
			(row: { content: string }) => row.content,
		);
		expect(content).toContain('live');
		expect(content.includes('archived')).toBe(status === 200);
		expect(day('firecrawl').credits).toBe(3);
	},
);
it('rejects excluded domains for Exa people before dispatch', async () => {
	const x = await call('web_search', {
		provider: 'exa',
		query: 'name -site:example.org',
		category: 'people',
	});
	expect(x.error.kind).toBe('bad_input');
	expect(fetch_mock).not.toHaveBeenCalled();
});
it('keeps partial Context results visible with zero hits', async () => {
	fetch_mock.mockResolvedValueOnce(
		Response.json({ results: [], partial: true }),
	);
	const x = await call('web_search', {
		provider: 'context',
		query: 'search',
		response_mode: 'compact',
	});
	expect(x.data.metadata.provider_partial).toBe(true);
});
it.each(['brave_answers', 'context_answers'] as const)(
	'counts the actual %s charge once before admitting another call',
	async (provider) => {
		const brave = provider === 'brave_answers';
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			brave
				? 'brave_answers:daily:usd=0.01567'
				: 'context:daily:credits=10',
		);
		fetch_mock.mockImplementation(async () =>
			brave
				? Response.json(
						{ choices: [{ message: { content: 'example' } }] },
						{ headers: { 'X-Request-Total-Cost': '0.01567' } },
					)
				: Response.json(
						{
							json_content: { answer: 'test' },
							sources: [live],
							key_metadata: { credits_consumed: 10 },
						},
						{ headers: { 'X-Credits-Used': '10' } },
					),
		);
		const ask = () =>
			call('ai_search', { provider, query: 'explain' });
		await ask();
		expect(
			brave ? day('brave_answers').usd : day('context').credits,
		).toBe(brave ? 0.01567 : 10);
		await ask();
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	},
);
it('holds the auto research ceiling until a terminal status reports usage', async () => {
	const provider = 'tavily_research';
	const job = '123e4567-e89b-12d3-a456-426614174111';
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:daily:credits=250');
	const original = config.ai_response.tavily_research.timeout;
	vi.useFakeTimers();
	try {
		vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
			const ac = new AbortController();
			setTimeout(
				() => ac.abort(new DOMException('Timed out', 'TimeoutError')),
				ms,
			);
			return ac.signal;
		});
		config.ai_response.tavily_research.timeout = 100;
		fetch_mock.mockResolvedValueOnce(
			Response.json({ request_id: job, status: 'pending' }),
		);
		const pending = call('ai_search', {
			provider,
			query: 'example question',
		});
		await vi.advanceTimersByTimeAsync(101);
		await pending;
		expect(day('tavily').reserved_credits).toBe(250);
		await call('ai_search', { provider, query: 'second question' });
		expect(fetch_mock).toHaveBeenCalledTimes(1);
		fetch_mock.mockImplementation(async (url) =>
			Response.json({
				request_id: job,
				status: 'completed',
				content: 'Report',
				usage: {
					credits:
						new URL(url).searchParams.get('include_usage') === 'true'
							? 16
							: 0,
				},
			}),
		);
		for (let i = 0; i < 2; i++)
			await call('ai_search', {
				provider,
				action: 'status',
				request_id: job,
			});
		expect(day('tavily')).toMatchObject({
			credits: 16,
			reserved_credits: 0,
		});
	} finally {
		config.ai_response.tavily_research.timeout = original;
		vi.useRealTimers();
	}
});
it('does not mark a provider unhealthy when the combined byte limit is reached', async () => {
	const {
		run_with_request_context,
		consume_response_bytes,
		MAX_REQUEST_RESPONSE_BYTES,
	} = await import('../../common/request_context.js');
	const { get_provider_health_snapshot, reset_provider_health } =
		await import('../provider_health.js');
	reset_provider_health();
	fetch_mock.mockImplementation(async () =>
		Response.json({ results: [] }),
	);
	await run_with_request_context(undefined, async () => {
		consume_response_bytes(MAX_REQUEST_RESPONSE_BYTES);
		await call('web_search', { provider: 'exa', query: 'lookup' });
	});
	expect(fetch_mock).toHaveBeenCalledTimes(1);
	expect(
		!!get_provider_health_snapshot().search.exa?.active_error,
	).toBe(false);
});
it.each(['tavily', 'brave', 'exa', 'context', 'you'])(
	'keeps the first usable %s hit within the requested maximum',
	async (provider) => {
		const rows = Array.from({ length: 5 }, (_, i) => ({
			url: i ? live + i : '  ',
			title: 'test',
			text: 'page',
			description: 'test',
			content: 'test',
			score: 0.6,
		}));
		const body =
			provider === 'brave'
				? { web: { results: rows } }
				: provider === 'you'
					? { results: { web: rows } }
					: { results: rows };
		fetch_mock.mockResolvedValueOnce(Response.json(body));
		const reply = await call('web_search', {
			provider,
			query: 'example',
			limit: 1,
		});
		expect(reply.data).toMatchObject([{ url: live + '1' }]);
		expect(reply.data).toHaveLength(1);
	},
);
it('counts Context header usage on a malformed reply', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'context:daily:credits=2');
	fetch_mock.mockResolvedValueOnce(
		Response.json(
			{ results: 42 },
			{ headers: { 'X-Credits-Used': '2' } },
		),
	);
	const reply = await call('web_search', {
		provider: 'context',
		query: 'lookup',
	});
	expect(reply.ok).toBe(false);
	expect(day('context').credits).toBe(2);
});
it('does not count replayed Context charges', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'context:daily:credits=10');
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '100000');
	fetch_mock.mockImplementation(async () =>
		Response.json({
			results: [{ title: 'result', url: live }],
			key_metadata: { credits_consumed: 2 },
		}),
	);
	for (let i = 0; i < 2; i++)
		expect(
			(
				await call('web_search', {
					provider: 'context',
					query: 'cached query',
				})
			).ok,
		).toBe(true);
	expect(fetch_mock).toHaveBeenCalledTimes(1);
	expect(day('context').credits).toBe(2);
});
it('keeps a reported header charge if the body exceeds the local budget', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'context:daily:credits=2');
	const {
		run_with_request_context,
		consume_response_bytes,
		MAX_REQUEST_RESPONSE_BYTES,
	} = await import('../../common/request_context.js');
	fetch_mock.mockImplementation(async () =>
		Response.json(
			{ results: [] },
			{ headers: { 'X-Credits-Used': '2' } },
		),
	);
	await run_with_request_context(undefined, async () => {
		consume_response_bytes(MAX_REQUEST_RESPONSE_BYTES);
		const reply = await call('web_search', {
			provider: 'context',
			query: 'header',
		});
		expect(reply.ok).toBe(false);
	});
	expect(day('context').credits).toBe(2);
});
it('keeps partial search and usage through filtering and fusion', async () => {
	fetch_mock.mockImplementation(async (url) =>
		url.includes('context.dev')
			? Response.json({
					partial: true,
					results: [{ url: elsewhere }, { url: live }],
					key_metadata: { credits_consumed: 2 },
				})
			: url.includes('tavily')
				? Response.json({
						results: [{ url: live, raw_content: 'page' }],
						failed_results: [],
					})
				: Response.json({
						results: [{ url: live, title: 'page', text: 'page' }],
					}),
	);
	const result = await call('search_and_read', {
		query: 'test site:example.org',
		search_provider: 'context',
		extract_provider: 'tavily',
		max_sources: 1,
	});
	expect(result.data.sources[0].status).toBe('ok');
	expect(result.data.metadata.search_request_metadata).toMatchObject({
		usage: { credits: 2 },
	});
	expect(result.data.metadata.complete).toBe(false);
	const fused = await call('web_search_fused', {
		query: 'test',
		providers: ['context', 'exa'],
	});
	expect(fused.data.metadata.answered).toBe(2);
	expect(fused.data.metadata.complete).toBe(false);
});
