import { randomBytes } from 'node:crypto';
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as v from 'valibot';
import { McpServer } from 'tmcp';
import { ValibotJsonSchemaAdapter } from '@tmcp/adapter-valibot';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { reset_http_cache } from '../../common/http_cache.js';
import { job_metadata } from '../../common/job_state.js';
import {
	mark_response_cached,
	merge_response_metadata,
	set_response_job,
	set_response_metadata,
} from '../../common/response_metadata.js';
import { ErrorType, ProviderError } from '../../common/types.js';
import { config } from '../../config/env.js';
import { create_server } from '../create_server.js';
import {
	get_provider_health_snapshot,
	register_provider,
	reset_provider_health,
} from '../provider_health.js';
import { get_provider_metrics_snapshot } from '../provider_metrics.js';
import { reset_spend_ledger } from '../spend_caps.js';
import { define_legacy_tool } from './define_tool.js';
import { run_provider_call } from './provider_call.js';

/**
 * The shared call lifecycle end to end: spending caps hold under
 * concurrency, count what providers report the moment they return, and
 * a local failure afterwards neither loses that spend nor blames the
 * provider. Every case runs offline against a mocked fetch.
 */

const settings = Object.values(config).flatMap(Object.values) as {
	api_key?: string;
}[];
const keys = settings.map((item) => item.api_key);
const fetch_mock = vi.fn();
let server: ReturnType<typeof create_server>;
let directory: string;
let sequence = 0;
const ledger = () => join(directory, 'spend-ledger.json');
const read_ledger = () =>
	existsSync(ledger())
		? JSON.parse(readFileSync(ledger(), 'utf8'))
		: undefined;
const job_id = (n: number) =>
	`12345678-1234-4234-8234-${String(n).padStart(12, '0')}`;

const call = async (
	name: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
) =>
	(await server.receive(
		{
			jsonrpc: '2.0',
			id: ++sequence,
			method: 'tools/call',
			params: { name, arguments: args },
		},
		{ signal } as any,
	)) as any;

const exa_body = (usd: number, text = 'needle', count = 1) => ({
	requestId: 'req-1',
	costDollars: { total: usd },
	results: Array.from({ length: count }, (_, i) => ({
		id: `doc:${i}`,
		title: `Hit ${i}`,
		url: `https://example.test/${i}`,
		text,
	})),
});
const search = (query = 'q', signal?: AbortSignal) =>
	call('web_search', { query, provider: 'exa' }, signal);
const boot = () => {
	server = create_server({ name: 'provider-call', version: '1' });
};

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-provider-call-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	for (const item of settings) item.api_key = undefined;
	config.search.exa.api_key = 'provider-call-fixture-key';
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_http_cache();
	reset_provider_health();
	reset_spend_ledger();
});

afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	reset_http_cache();
	reset_provider_health();
	reset_spend_ledger();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

describe('spend reservations', () => {
	it('lets parallel calls overrun a cap by at most one call', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		boot();
		fetch_mock.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			return Response.json(exa_body(0.6));
		});
		const results = await Promise.all(
			Array.from({ length: 10 }, (_, i) => search(`q${i}`)),
		);
		const ok = results.filter((r) => r.result.isError !== true);
		const refused = results.filter((r) => r.result.isError === true);
		// The first call is not refused for want of an estimate; the
		// second fits beside it; the rest see 0.6 + 0.6 reaching 1.
		expect(ok).toHaveLength(2);
		expect(fetch_mock).toHaveBeenCalledTimes(2);
		for (const response of refused)
			expect(response.result.structuredContent.error).toMatchObject({
				kind: 'spend_cap',
				provider: 'exa',
			});
		expect(read_ledger().providers.exa.day.usd).toBeCloseTo(1.2);
	});

	it('releases the reservation of aborted and failing calls', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		boot();
		fetch_mock.mockImplementation(async () =>
			Response.json(exa_body(0.6)),
		);
		expect((await search('first')).result.isError).not.toBe(true);

		// Hangs until the caller gives up.
		fetch_mock.mockImplementation(
			(_url: string, init: RequestInit) =>
				new Promise((_, reject) => {
					init.signal?.addEventListener('abort', () =>
						reject(init.signal!.reason),
					);
				}),
		);
		const controller = new AbortController();
		const aborted = search('aborted', controller.signal);
		await new Promise((resolve) => setTimeout(resolve, 10));
		controller.abort();
		await aborted.catch(() => undefined);

		fetch_mock.mockImplementation(
			async () => new Response('{}', { status: 401 }),
		);
		const failed = await search('failed');
		expect(failed.result.structuredContent.error.kind).toBe(
			'authentication',
		);

		// A leaked 0.6 reservation would make 0.6 + 0.6 refuse this one.
		fetch_mock.mockImplementation(async () =>
			Response.json(exa_body(0.3)),
		);
		const next = await search('next');
		expect(next.result.isError).not.toBe(true);
		expect(read_ledger().providers.exa.day.usd).toBeCloseTo(0.9);
	});

	it('does not hold a call of known cost behind a slow probe of another kind', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=5');
		config.processing.exa_contents.api_key =
			'provider-call-fixture-key';
		boot();
		let finish_read: () => void = () => {};
		fetch_mock.mockImplementation(async (target: string | URL) => {
			if (new URL(String(target)).pathname !== '/contents')
				return Response.json(exa_body(0.1));
			await new Promise<void>((resolve) => {
				finish_read = resolve;
			});
			return Response.json({
				results: [{ url: 'https://example.test/a', text: 'page' }],
				costDollars: { total: 0.2 },
			});
		});
		// Teaches web_search on Exa its cost.
		expect((await search('warm')).result.isError).not.toBe(true);
		// The first Exa read after a restart has no estimate: a probe.
		const read = call('web_extract', {
			provider: 'exa',
			url: 'https://example.test/a',
		});
		await vi.waitFor(() =>
			expect(fetch_mock).toHaveBeenCalledTimes(2),
		);
		const during = await Promise.race([
			search('during'),
			new Promise((resolve) => setTimeout(resolve, 1000, 'held')),
		]);
		expect(during).not.toBe('held');
		expect((during as any).result.isError).not.toBe(true);
		finish_read();
		expect((await read).result.isError).not.toBe(true);
		expect(read_ledger().providers.exa.day.usd).toBeCloseTo(0.4);
	});

	it.each(['timeout', 'cancelled'])(
		'keeps Context header spend without blaming the provider on workflow %s',
		async (kind) => {
			vi.stubEnv('RETRIEVER_SPEND_CAPS', 'context:daily:credits=2');
			config.search.context_dev.api_key = 'fixture';
			config.processing.tavily_extract.api_key = 'fixture';
			boot();
			const controller = new AbortController();
			// Wait for the body read, after the charge header was received.
			const body = new ReadableStream(
				{
					pull() {
						if (kind === 'cancelled') controller.abort();
					},
				},
				{ highWaterMark: 0 },
			);
			fetch_mock.mockResolvedValueOnce(
				new Response(body, { headers: { 'X-Credits-Used': '2' } }),
			);
			const args = {
				query: 'example',
				search_provider: 'context',
				extract_provider: 'tavily',
				usage_receipt: true,
				timeout_ms: 100,
			};
			const { result } = await call(
				'search_and_read',
				args,
				controller.signal,
			);
			expect(result.structuredContent.error.kind).toBe(kind);
			expect(
				result._meta.retriever.usage_receipt.accounts.context
					.reported,
			).toEqual({ credits: 2 });
			expect(
				get_provider_health_snapshot().search.context,
			).toMatchObject({
				last_runtime_status: 'unknown',
				active_error: false,
			});
			expect(
				get_provider_metrics_snapshot().providers['search:context'],
			).toBeUndefined();
			expect(read_ledger()?.providers.context.day.credits).toBe(2);
			reset_spend_ledger();
			const next = await call('search_and_read', args);
			expect(next.result.structuredContent.error.kind).toBe(
				'spend_cap',
			);
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);

	it.each([
		['tavily', 200, { usage: { credits: 2 } }, 'credits', 2],
		['tavily', 400, { usage: { credits: 2 } }, 'credits', 2],
		['exa', 200, { costDollars: { total: 0.01 } }, 'usd', 0.01],
	] as const)(
		'counts %s usage on rejected HTTP %i bodies before the next call',
		async (provider, status, usage, unit, amount) => {
			vi.stubEnv(
				'RETRIEVER_SPEND_CAPS',
				`${provider}:daily:${unit}=${amount}`,
			);
			config.search.tavily.api_key = 'fixture';
			boot();
			fetch_mock.mockResolvedValueOnce(
				Response.json({ results: null, ...usage }, { status }),
			);
			const args = { provider, query: 'example' };
			expect((await call('web_search', args)).result.isError).toBe(
				true,
			);
			expect(read_ledger()?.providers[provider].day[unit]).toBe(
				amount,
			);
			expect(
				(await call('web_search', args)).result.structuredContent
					.error.kind,
			).toBe('spend_cap');
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);

	it.each([
		{ final: { credits: 2 }, total: 3, unknown: false },
		{ final: undefined, total: 1, unknown: true },
	])(
		'counts Tavily retry charges once with final usage $final and ignores replays',
		async ({ final, total, unknown }) => {
			vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:daily:credits=10');
			vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '100000');
			config.search.tavily.api_key = 'fixture';
			config.processing.tavily_extract.api_key = 'fixture';
			boot();
			fetch_mock
				.mockResolvedValueOnce(
					Response.json({ usage: { credits: 1 } }, { status: 503 }),
				)
				.mockResolvedValueOnce(
					Response.json({ results: [], usage: final }),
				);
			const args = {
				query: 'example',
				search_provider: 'tavily',
				extract_provider: 'tavily',
				usage_receipt: true,
			};
			const { result } = await call('search_and_read', args);
			expect(
				result.structuredContent.data.metadata.usage_receipt.accounts
					.tavily,
			).toMatchObject({
				http_attempts: 2,
				reported: { credits: total },
				unknown,
			});
			expect(read_ledger().providers.tavily.day.credits).toBe(total);
			const replay = await call('search_and_read', args);
			expect(replay.result.isError).not.toBe(true);
			expect(fetch_mock).toHaveBeenCalledTimes(2);
			expect(read_ledger().providers.tavily.day.credits).toBe(total);
		},
	);

	it.each([false, true])(
		'counts a mixed Firecrawl scrape batch once with first page cached=%s',
		async (cached) => {
			vi.stubEnv(
				'RETRIEVER_SPEND_CAPS',
				'firecrawl:daily:credits=10',
			);
			vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '100000');
			config.processing.firecrawl_scrape.api_key = 'fixture';
			boot();
			fetch_mock.mockImplementation(
				async (_target: string, init: RequestInit) => {
					const url = JSON.parse(init.body as string).url;
					const valid = url.endsWith('/a');
					return Response.json({
						success: true,
						data: {
							markdown: valid ? 'page' : 42,
							metadata: {
								sourceURL: url,
								creditsUsed: valid ? 1 : 2,
							},
						},
					});
				},
			);
			const first = 'https://example.test/a';
			if (cached) {
				await call('web_extract', {
					provider: 'firecrawl',
					url: first,
				});
				expect(read_ledger().providers.firecrawl.day.credits).toBe(1);
			}
			const { result } = await call('web_extract', {
				provider: 'firecrawl',
				url: [first, 'https://example.test/b'],
			});
			expect(result.isError).not.toBe(true);
			expect(fetch_mock).toHaveBeenCalledTimes(2);
			expect(read_ledger()?.providers.firecrawl.day.credits).toBe(3);
		},
	);

	it('records spend before rendering, so a local failure afterwards keeps it and spares the provider', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=5');
		boot();
		fetch_mock.mockImplementation(async () =>
			Response.json(exa_body(0.5)),
		);
		expect((await search('a')).result.isError).not.toBe(true);

		// Too small a quota for the canonical copy: retention fails after
		// the provider already answered and charged.
		vi.stubEnv('RETRIEVER_RESULT_MAX_BYTES', '100');
		fetch_mock.mockImplementation(async () =>
			Response.json(exa_body(0.5, 'x'.repeat(3000), 30)),
		);
		const failed = await call('web_search', {
			query: 'b',
			provider: 'exa',
			response_mode: 'compact',
			output_budget_bytes: 2048,
		});
		expect(failed.result.structuredContent.error.kind).toBe(
			'storage_failure',
		);
		expect(read_ledger().providers.exa.day.usd).toBe(1);
		expect(
			get_provider_metrics_snapshot().providers['search:exa'].usage,
		).toEqual({ credits: 0, usd: 1, reported_calls: 2 });
		expect(get_provider_health_snapshot().search.exa).toMatchObject({
			last_runtime_status: 'ok',
			active_error: false,
		});
	});

	it('keeps a paid call successful when the ledger cannot be written', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=5');
		boot();
		rmSync(directory, { recursive: true, force: true });
		writeFileSync(directory, 'not a directory');
		fetch_mock.mockImplementation(async () =>
			Response.json(exa_body(0.5)),
		);
		const response = await search();
		expect(fetch_mock).toHaveBeenCalledTimes(1);
		expect(response.result.isError).not.toBe(true);
		expect(get_provider_health_snapshot().search.exa).toMatchObject({
			last_runtime_status: 'ok',
		});
	});

	it('fails startup on a cap account no tool records under', () => {
		config.processing.tavily_extract.api_key = 'fixture';
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'tavily_extract:daily:credits=0',
		);
		expect(boot).toThrow(
			'Invalid RETRIEVER_SPEND_CAPS account "tavily_extract": no tool records spend under it; use one of brave,',
		);
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:daily:credits=0');
		boot();
		return call('web_extract', {
			provider: 'tavily',
			url: 'https://example.test/a',
		}).then((response) => {
			expect(response.result.structuredContent.error).toMatchObject({
				kind: 'spend_cap',
				provider: 'tavily',
			});
			expect(fetch_mock).not.toHaveBeenCalled();
		});
	});
});

describe('estimate keys', () => {
	it('keeps an estimate per cost class, so a dear mode does not price a cheap one', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
		const extract = (cost_class: string) => ({
			category: 'processing' as const,
			provider: 'firecrawl',
			tool: 'web_extract',
			cost_class,
		});
		const priced =
			(credits: number, gate?: Promise<void>) => async () => {
				await gate;
				const result = { content: 'page' };
				set_response_metadata(
					result,
					{ creditsUsed: credits },
					'firecrawl',
				);
				return result;
			};
		await run_provider_call(extract('scrape'), priced(1));
		await run_provider_call(extract('crawl'), priced(60));
		// 61 recorded. A scrape in flight holds 1 credit, not the 60 a
		// crawl cost, so a second scrape still fits under 100.
		let open!: () => void;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const first = run_provider_call(
			extract('scrape'),
			priced(1, gate),
		);
		await new Promise((resolve) => setTimeout(resolve, 10));
		await expect(
			run_provider_call(extract('scrape'), priced(1)),
		).resolves.toMatchObject({ result: { content: 'page' } });
		open();
		await first;
		expect(read_ledger().providers.firecrawl.day.credits).toBe(63);
	});
});

describe('estimates from assembled results', () => {
	// A 10-URL batch as Firecrawl scrape assembles it: one part per URL,
	// credits summed over the real scrapes; a failed scrape reports
	// nothing.
	type Part = 'real' | 'cached' | 'failed';
	const batch = (parts: Part[]) => {
		const result = { content: 'pages' };
		merge_response_metadata(
			result,
			parts.map((kind) => {
				const part = {};
				if (kind === 'failed') return part;
				set_response_metadata(part, { creditsUsed: 1 }, 'firecrawl');
				if (kind === 'cached') mark_response_cached(part);
				return part;
			}),
		);
		return result;
	};
	const of = (kind: Part, count: number) =>
		Array.from({ length: count }, () => kind);
	const scrape = (run: () => Promise<object>) =>
		run_provider_call(
			{
				category: 'processing',
				provider: 'firecrawl',
				tool: 'web_extract',
				cost_class: 'scrape',
				units: 10,
			},
			run,
		);
	const credits = () =>
		read_ledger()?.providers.firecrawl?.day.credits ?? 0;
	const room = (credits_left: number) =>
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			`firecrawl:daily:credits=${credits() + credits_left}`,
		);
	// How many 10-URL scrapes start at once. The held calls return a
	// fully replayed batch, which teaches nothing, so measuring leaves
	// the estimate as it was.
	const admitted_at_once = async (attempts: number) => {
		let admitted = 0;
		let open!: () => void;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const calls = Array.from({ length: attempts }, () =>
			scrape(async () => {
				admitted++;
				await gate;
				return batch(of('cached', 10));
			}).catch((error: unknown) => error),
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		const seen = admitted;
		open();
		await Promise.all(calls);
		return seen;
	};

	it.each([
		['nine replayed pages', [...of('real', 1), ...of('cached', 9)]],
		['nine failed pages', [...of('real', 1), ...of('failed', 9)]],
	] as const)(
		'records but does not learn from batches with %s',
		async (_, parts) => {
			room(100_000);
			// One uncached 10-URL scrape: 10 credits, 1 per URL.
			await scrape(async () => batch(of('real', 10)));
			room(20);
			expect(await admitted_at_once(40)).toBe(2);
			room(100_000);
			const before = credits();
			for (let call = 0; call < 16; call++)
				await scrape(async () => batch([...parts]));
			// Their spend counts exactly as before: one real page each.
			expect(credits()).toBe(before + 16);
			// At 0.1 credit per URL 20 scrapes would start; the estimate
			// is still 1 per URL, so 2 fit in 20 credits.
			room(20);
			expect(await admitted_at_once(40)).toBe(2);
		},
	);

	it('still learns from a batch whose every page was a real, priced call', async () => {
		room(100_000);
		await scrape(async () => batch(of('real', 10)));
		for (let call = 0; call < 16; call++)
			await scrape(async () => {
				// Half a credit per page.
				const result = { content: 'pages' };
				merge_response_metadata(
					result,
					Array.from({ length: 10 }, () => {
						const part = {};
						set_response_metadata(
							part,
							{ creditsUsed: 0.5 },
							'firecrawl',
						);
						return part;
					}),
				);
				return result;
			});
		room(20);
		expect(await admitted_at_once(40)).toBe(4);
	});
});

describe('estimates from jobs', () => {
	const research = {
		category: 'ai_response' as const,
		provider: 'tavily_research',
		tool: 'ai_search',
	};
	const pending_start = () =>
		run_provider_call(research, async () => {
			const result = { results: [] };
			set_response_job(
				result,
				job_metadata(
					'tavily_research',
					'req-pending',
					'pending',
					false,
				),
			);
			return result;
		});
	const paid_start = () =>
		run_provider_call(research, async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			const result = { results: [] };
			set_response_metadata(
				result,
				{ usage: { credits: 60 } },
				'tavily_research',
			);
			return result;
		});

	it('learns no estimate from a start whose job is still running', async () => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'tavily_research:daily:credits=100',
		);
		await pending_start();
		const outcomes = await Promise.allSettled(
			Array.from({ length: 5 }, paid_start),
		);
		// Still a probe: the first runs alone, the second fits beside
		// its 60, and the rest see 60 + 60 reach the cap.
		expect(
			outcomes.filter((outcome) => outcome.status === 'fulfilled'),
		).toHaveLength(2);
		expect(read_ledger().providers.tavily_research.day.credits).toBe(
			120,
		);
	});
});

describe('firecrawl_agent spend', () => {
	const agent_start = () =>
		Response.json({ success: true, id: job_id(++starts) });
	let starts = 0;
	beforeEach(() => {
		starts = 0;
		config.processing.firecrawl_agent.api_key = 'fixture';
	});
	const posts = () =>
		fetch_mock.mock.calls.filter(
			([, init]) => (init as RequestInit)?.method === 'POST',
		);

	it('reserves max_credits per started job and refuses starts the cap cannot cover', async () => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'firecrawl_agent:daily:credits=10',
		);
		boot();
		fetch_mock.mockImplementation(async () => agent_start());
		const first = await call('firecrawl_agent', {
			prompt: 'job 1',
			max_credits: 6,
		});
		expect(first.result.isError).not.toBe(true);
		expect(read_ledger().jobs).toEqual([
			expect.objectContaining({
				id: job_id(1),
				provider: 'firecrawl_agent',
				reserved: expect.objectContaining({ credits: 6 }),
			}),
		]);
		const second = await call('firecrawl_agent', {
			prompt: 'job 2',
			max_credits: 6,
		});
		expect(second.result._meta.retriever.error).toMatchObject({
			kind: 'spend_cap',
			provider: 'firecrawl_agent',
		});
		expect(second.result.content[0].text).toContain(
			'Spending cap for firecrawl_agent cannot cover 6 credits',
		);
		// The default 100 credits does not fit either.
		const defaulted = await call('firecrawl_agent', {
			prompt: 'job 3',
		});
		expect(defaulted.result._meta.retriever.error.kind).toBe(
			'spend_cap',
		);
		expect(posts()).toHaveLength(1);

		// A status that reports usage replaces the reservation.
		fetch_mock.mockImplementation(async () =>
			Response.json({
				success: true,
				status: 'completed',
				data: 'done',
				creditsUsed: 2,
			}),
		);
		const status = await call('firecrawl_agent', {
			action: 'status',
			job_id: job_id(1),
		});
		expect(status.result.isError).not.toBe(true);
		expect(read_ledger().jobs[0]).not.toHaveProperty('reserved');
		expect(read_ledger().providers.firecrawl_agent.day.credits).toBe(
			2,
		);
		fetch_mock.mockImplementation(async () => agent_start());
		const third = await call('firecrawl_agent', {
			prompt: 'job 4',
			max_credits: 8,
		});
		expect(third.result.isError).not.toBe(true);
		expect(posts()).toHaveLength(2);
	});

	it('keeps status and cancel available once the cap is reached', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=5');
		boot();
		fetch_mock.mockImplementation(async () => agent_start());
		expect(
			(await call('firecrawl_agent', { prompt: 'p', max_credits: 5 }))
				.result.isError,
		).not.toBe(true);
		const refused = await call('firecrawl_agent', {
			prompt: 'p',
			max_credits: 1,
		});
		expect(refused.result._meta.retriever.error.kind).toBe(
			'spend_cap',
		);
		fetch_mock.mockImplementation(async () =>
			Response.json({ success: true, status: 'processing' }),
		);
		const status = await call('firecrawl_agent', {
			action: 'status',
			job_id: job_id(1),
		});
		expect(status.result.isError).not.toBe(true);
		fetch_mock.mockImplementation(async () =>
			Response.json({ success: true }),
		);
		const cancel = await call('firecrawl_agent', {
			action: 'cancel',
			job_id: job_id(1),
		});
		expect(cancel.result.isError).not.toBe(true);
	});

	it('refuses max_credits above the operator ceiling', async () => {
		vi.stubEnv('RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS', '50');
		boot();
		const response = await call('firecrawl_agent', {
			prompt: 'p',
			max_credits: 1_000_000,
		});
		expect(response.result.isError).toBe(true);
		expect(response.result.content[0].text).toContain('max_credits');
		expect(fetch_mock).not.toHaveBeenCalled();
		vi.stubEnv('RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS', 'lots');
		expect(boot).toThrow(
			'Invalid RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS "lots": use a positive integer',
		);
	});
});

describe('ai_search spend', () => {
	it('records a paid answer even when rendering it fails', async () => {
		config.ai_response.exa_answer.api_key = 'fixture';
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=5');
		vi.stubEnv('RETRIEVER_RESULT_MAX_BYTES', '100');
		boot();
		fetch_mock.mockImplementation(async () =>
			Response.json({
				answer: 'x'.repeat(200_000),
				citations: [],
				requestId: 'req-1',
				costDollars: { total: 0.25 },
			}),
		);
		const response = await call('ai_search', {
			query: 'q',
			provider: 'exa_answer',
		});
		expect(response.result.isError).toBe(true);
		expect(response.result._meta.retriever.error.kind).toBe(
			'storage_failure',
		);
		expect(read_ledger().providers.exa_answer.day.usd).toBe(0.25);
		expect(
			get_provider_health_snapshot().ai_response.exa_answer,
		).toMatchObject({ last_runtime_status: 'ok' });
	});
});

describe('legacy tools', () => {
	const legacy = (run: (query: string) => Promise<unknown>) => {
		const fixture = new McpServer<v.GenericSchema>(
			{ name: 'legacy-fixture', version: '1' },
			{
				adapter: new ValibotJsonSchemaAdapter(),
				capabilities: { tools: {} },
			},
		);
		register_provider('search', 'fixture');
		define_legacy_tool(
			fixture,
			{
				name: 'fixture_legacy',
				description: 'd',
				annotations: {
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
				category: 'search',
				provider: 'fixture',
				schema: v.object({ query: v.string() }),
			},
			({ query }) => run(query),
		);
		return async (query: string) =>
			(
				(await fixture.receive(
					{
						jsonrpc: '2.0',
						id: ++sequence,
						method: 'tools/call',
						params: {
							name: 'fixture_legacy',
							arguments: { query },
						},
					},
					{} as any,
				)) as any
			).result;
	};

	it('reports a local retention failure as storage, not as a provider fault', async () => {
		vi.stubEnv('RETRIEVER_RESULT_MAX_BYTES', '100');
		const run = legacy(async () => [
			{ title: randomBytes(60000).toString('hex') },
		]);
		const result = await run('q');
		expect(result).toEqual({
			content: [
				{
					type: 'text',
					text: 'result_store error [PROVIDER_ERROR]: Cannot retain complete canonical result; no evidence was returned',
				},
			],
			isError: true,
		});
		expect(
			get_provider_health_snapshot().search.fixture,
		).toMatchObject({ last_runtime_status: 'ok' });
	});

	it('logs what failed: the classification for providers, the error name for bugs', async () => {
		const run = legacy(async (query) => {
			if (query === 'bug')
				return (undefined as any).property_of_undefined;
			throw Object.defineProperty(
				new ProviderError(
					ErrorType.API_ERROR,
					'PRIVATE provider message',
					'fixture',
					{
						retryable: false,
						status: 502,
						url: 'https://api.example.test/PRIVATE?key=SECRET',
					},
				),
				'cause',
				{
					value: Object.assign(new Error('fetch failed'), {
						code: 'ECONNREFUSED',
					}),
				},
			);
		});
		await run('bug');
		await run('upstream');
		const lines = vi
			.mocked(console.warn)
			.mock.calls.map(([line]) => String(line));
		expect(lines).toEqual([
			'Provider runtime issue: category=search provider=fixture tool=fixture_legacy unexpected=TypeError',
			'Provider runtime issue: category=search provider=fixture tool=fixture_legacy kind=upstream_failure http_status=502 code=ECONNREFUSED endpoint=https://api.example.test',
		]);
		expect(lines.join('\n')).not.toMatch(/PRIVATE|SECRET|at /);
	});
});
