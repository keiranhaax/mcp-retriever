import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../../config/env.js';
import {
	ensure_result_dir,
	read_result_document,
} from '../../common/result_store.js';
import { reset_http_cache } from '../../common/http_cache.js';
import { get_invocation_snapshot } from '../../common/invocation_metrics.js';
import { create_server } from '../create_server.js';
import {
	get_spend_snapshot,
	record_spend,
	reserve_spend,
	reset_spend_ledger,
} from '../spend_caps.js';

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
const make = () =>
	create_server({ name: 'bounded-fixture', version: '1' });
let server: ReturnType<typeof make>;
let seq = 0;
const fetch_mock = vi.fn();
const one = 'https://docs.example.test/a';
const two = 'https://docs.example.test/b';
const three = 'https://docs.example.test/c';
const input = {
	objective: 'migration examples',
	queries: ['first', 'second'],
	search_provider: 'tavily',
	extract_provider: 'tavily',
	max_requests: 5,
	max_tavily_credits: 5,
	max_cost_usd: 0,
};
const call = async (
	args: Record<string, unknown> = {},
	signal?: AbortSignal,
) => {
	const answer = (await server.receive(
		{
			jsonrpc: '2.0',
			id: ++seq,
			method: 'tools/call',
			params: { name: 'research', arguments: { ...input, ...args } },
		},
		{ signal } as any,
	)) as any;
	expect(answer.error).toBeUndefined();
	return answer.result;
};
const parsed = (result: any) => JSON.parse(result.content[0].text);
const failed = (result: any) => {
	expect(result.isError).toBe(true);
	expect(result.structuredContent.ok).toBe(false);
	return parsed(result);
};
const search = (urls: string[], credits = 1) =>
	Response.json({
		results: urls.map((url, i) => ({
			url,
			title: 'Title ' + i,
			content: 'snippet',
			score: 0.9,
		})),
		usage: { credits },
	});
const read = (url: string, text: string, credits = 1) =>
	Response.json({
		results: [{ url, raw_content: text }],
		failed_results: [],
		usage: { credits },
	});
const next = (...responses: Response[]) => {
	for (const response of responses)
		fetch_mock.mockResolvedValueOnce(response);
};

beforeEach(() => {
	vi.stubEnv(
		'RETRIEVER_RESULT_DIR',
		join(ensure_result_dir(), randomUUID()),
	);
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'bounded');
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date('2026-12-26T00:00:00Z'));
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset().mockImplementation(() => {
		throw Error('UNEXPECTED_PROVIDER_NETWORK');
	});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	for (const item of settings) item.api_key = undefined;
	config.search.tavily.api_key =
		config.processing.tavily_extract.api_key = 'bounded-fixture-key';
	config.search.brave.api_key =
		config.processing.exa_contents.api_key = 'bounded-fixture-key';
	reset_spend_ledger();
	reset_http_cache();
	server = make();
});
afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

it('replaces an empty page after two aliases and stops before query two', async () => {
	next(
		search([one, one + '?utm_source=a', one + '#toc', two]),
		read(one, ' ', 0),
		read(two, 'Migration v3 日本語'),
	);
	const result = parsed(
		await call({ queries_per_call: 2, required_terms: ['v3'] }),
	);
	expect(result.metadata.research).toMatchObject({
		stop_reason: 'coverage_met',
		queries_used: 1,
		missing_terms: [],
		can_resume: false,
		remaining: {
			requests: 2,
			tavily_credits: 2,
			unknown_attempts: 0,
		},
	});
	expect(result.metadata.duplicates_removed).toBe(2);
	expect(result.metadata.research).not.toHaveProperty(
		'truncated_sources',
	);
	expect(result.metadata.usage_receipt).toMatchObject({
		http_attempts: 3,
		accounts: {
			tavily: { reported: { credits: 2 }, unknown: false },
		},
	});
	expect(result.sources).toMatchObject([
		{ url: one, status: 'error' },
		{ url: two, content: 'Migration v3 日本語', status: 'ok' },
	]);
	expect(fetch_mock).toHaveBeenCalledTimes(3);
});

const current = 'https://docs.python.org/3/library/functools.html';
const archived = 'https://docs.python.org/3.3/library/functools.html';

it.each([
	current + '?highlight=lru_cache',
	current.replace('/3/', '/3.8/') + '?highlight=',
])(
	'does not buy %s to fill a missing source',
	async (highlighted) => {
		next(
			search([archived, current, highlighted]),
			read(archived, 'Python 3.3'),
			read(highlighted, 'wrong release'),
		);
		const result = parsed(
			await call({
				queries: ['Python 3.3 functools'],
				target_sources: 2,
			}),
		);
		expect(fetch_mock).toHaveBeenCalledTimes(2);
		expect(result.sources).toMatchObject([
			{ url: archived, rank: 1 },
		]);
		expect(result.metadata).toMatchObject({
			duplicates_removed: 0,
			sources_omitted: 2,
			research: {
				stop_reason: 'queries_exhausted',
				needed_sources: 1,
			},
		});
	},
);

it('uses a saved Python highlight across a pause and keeps the original URL', async () => {
	const highlighted =
		current + '?highlight=lru+cache#functools.lru_cache';
	next(
		search([highlighted]),
		read(highlighted, 'first'),
		search([current, archived, two]),
		read(two, 'second'),
	);
	const request = { target_sources: 2, max_reads: 2 };
	const first = parsed(await call(request));
	const result = parsed(
		await call({ ...request, continuation: first.result_id }),
	);
	expect(
		fetch_mock.mock.calls.flatMap(
			([, options]) => JSON.parse(options.body).urls ?? [],
		),
	).toEqual([highlighted, two]);
	expect(result.sources).toMatchObject([
		{ url: highlighted, query_index: 0, rank: 1 },
		{ url: two, query_index: 1, rank: 3 },
	]);
	expect(result.metadata).toMatchObject({
		duplicates_removed: 0,
		sources_omitted: 2,
		research: { stop_reason: 'coverage_met' },
	});
});

it.each(['why?', 'why%3F'])(
	'keeps both requested editions ahead of a second highlight (%s)',
	async (term) => {
		const highlighted = current + '?highlight=' + term;
		next(
			search([highlighted, current, archived]),
			read(highlighted, 'Python 3'),
			read(archived, 'Python 3.3'),
		);
		const result = parsed(
			await call({
				queries: ['Compare Python 3.3 vs current'],
				target_sources: 2,
				max_reads: 2,
			}),
		);
		expect(result.sources).toMatchObject([
			{ url: highlighted, rank: 1, status: 'ok' },
			{ url: archived, rank: 3, status: 'ok' },
		]);
	},
);

it.each([1, 2])(
	'skips another highlight of a failed Python page (%i queries per call)',
	async (queries_per_call) => {
		const highlighted = archived + '?highlight=cache';
		const request = {
			queries: ['Python 3.3 functools', 'Python 3.3 examples'],
			queries_per_call,
			max_reads: 2,
		};
		next(
			search([highlighted]),
			read(highlighted, ' '),
			search([highlighted, archived, current, two]),
			read(two, 'independent example'),
		);
		let reply = await call(request);
		if (queries_per_call === 1) {
			const first = failed(reply);
			expect(first.stop_reason).toBe('query_pause');
			reply = await call({
				...request,
				continuation: first.result_id,
			});
		}
		expect(
			fetch_mock.mock.calls.flatMap(
				([, options]) => JSON.parse(options.body).urls ?? [],
			),
		).toEqual([highlighted, two]);
		const result = parsed(reply);
		expect(result.sources).toMatchObject([
			{ url: highlighted, status: 'error', query_index: 0, rank: 1 },
			{ url: two, status: 'ok', query_index: 1, rank: 4 },
		]);
		expect(result.metadata).toMatchObject({
			considered_hits: 5,
			duplicates_removed: 1,
			sources_omitted: 2,
			research: {
				stop_reason: 'coverage_met',
				remaining: { requests: 1 },
			},
		});
	},
);

it('does not use highlight selection to accept a mismatched reader URL', async () => {
	const highlighted = current + '?highlight=partial';
	next(search([highlighted]), read(current, 'wrong URL'));
	const error = failed(await call({ queries: ['Python functools'] }));
	expect(error.stop_reason).toBe('queries_exhausted');
	expect(read_result_document(error.result_id)).not.toContain(
		'wrong URL',
	);
});

it('leaves a real coverage gap instead of paying for a second edition', async () => {
	next(
		search([archived, current]),
		read(current, 'lru_cache maxsize'),
	);
	const result = parsed(
		await call({
			objective:
				'How does maxsize affect Python functools lru_cache?',
			queries: [
				'Python functools lru_cache maxsize site:docs.python.org',
			],
			target_sources: 2,
			required_terms: ['lru_cache', 'maxsize'],
		}),
	);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
	expect(JSON.parse(fetch_mock.mock.calls[1][1].body).urls).toEqual([
		current,
	]);
	expect(result.sources).toMatchObject([
		{ url: current, status: 'ok', rank: 2, query_index: 0 },
	]);
	expect(result.metadata).toMatchObject({
		considered_hits: 2,
		duplicates_removed: 0,
		sources_omitted: 1,
		complete: false,
		research: {
			stop_reason: 'queries_exhausted',
			needed_sources: 1,
			remaining: { requests: 3, tavily_credits: 3 },
		},
	});
});

it.each([
	{ objective: 'Python 3.3 functools' },
	{ queries: ['Python v3.3 functools'] },
	{ queries: ['Python 3.3 get current working directory'] },
	{
		queries: [
			'Python 3.3 script directory vs current working directory',
		],
	},
	{
		queries: [
			'Current working directory versus script directory in Python 3.3',
		],
	},
	{
		queries: [
			'Python 3.3 how to compare the current working directory with another path',
		],
	},
	{
		queries: ['Python 3.3 os.getcwd'],
		objective: 'Compare 2 ways to get the current working directory',
	},
	{ required_terms: ['3.3'] },
	{ prefer_domains: ['docs.python.org/3.3'] },
])(
	'honors the requested edition in %j without changing the provider rank',
	async (args) => {
		next(search([current, archived]), read(archived, 'Python 3.3'));
		const result = parsed(
			await call({ queries: ['functools'], ...args }),
		);
		expect(JSON.parse(fetch_mock.mock.calls[1][1].body).urls).toEqual(
			[archived],
		);
		expect(result.sources).toMatchObject([
			{ url: archived, rank: 2, status: 'ok' },
		]);
		expect(result.metadata.research.stop_reason).toBe('coverage_met');
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	},
);

it('ignores a grouped exclusion without rewriting the search', async () => {
	const query = 'functools NOT (3.2 OR 3.3)';
	next(search([current, archived]), read(current, 'Python 3'));
	const result = parsed(await call({ queries: [query] }));
	expect(JSON.parse(fetch_mock.mock.calls[0][1].body).query).toBe(
		query,
	);
	expect(JSON.parse(fetch_mock.mock.calls[1][1].body).urls).toEqual([
		current,
	]);
	expect(result.sources).toMatchObject([{ url: current, rank: 1 }]);
});

it('keeps a count in the search separate from a comparison in the objective', async () => {
	const stable = 'https://docs.example.test/stable/guide';
	next(
		search(['https://docs.example.test/v2/guide', stable]),
		read(stable, 'answers'),
	);
	const result = parsed(
		await call({
			queries: ['2 examples'],
			objective: 'Compare approaches',
		}),
	);
	expect(result.sources).toMatchObject([
		{ url: stable, status: 'ok' },
	]);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('can use both named channels to meet the source target', async () => {
	const stable = 'https://docs.example.test/stable/guide';
	const latest = 'https://docs.example.test/latest/guide';
	next(
		search([stable, latest]),
		read(stable, 'stable'),
		read(latest, 'latest'),
	);
	const result = parsed(
		await call({
			queries: ['installation'],
			objective: 'Compare stable vs latest',
			target_sources: 2,
		}),
	);
	expect(result.metadata.research.stop_reason).toBe('coverage_met');
	expect(result.sources).toMatchObject([
		{ url: stable },
		{ url: latest },
	]);
	expect(fetch_mock).toHaveBeenCalledTimes(3);
});

it.each([
	['current working directory in stable vs latest', 'stable'],
	[
		'Stable vs latest. Compare relative vs absolute paths in the current working directory',
		'stable',
	],
	[
		'Compare stable vs latest. How to get the current working directory?',
		'stable',
	],
	['latest vs v3 vs v2', 'v2'],
])(
	'meets the target with the available comparison pages for %s',
	async (query, first) => {
		const page = (name: string) =>
			'https://docs.example.test/' + name + '/guide';
		next(
			search([page('current'), page(first), page('latest')]),
			read(page(first), first),
			read(page('latest'), 'latest'),
		);
		const result = parsed(
			await call({ queries: [query], target_sources: 2 }),
		);
		expect(
			fetch_mock.mock.calls
				.slice(1)
				.flatMap(([, options]) => JSON.parse(options.body).urls),
		).toEqual([page(first), page('latest')]);
		expect(result.metadata).toMatchObject({
			sources_omitted: 1,
			research: { stop_reason: 'coverage_met' },
		});
		expect(result.sources).toMatchObject([{ rank: 2 }, { rank: 3 }]);
	},
);

const guide_url = (edition: string) =>
	'https://docs.example.test/' + edition + '/guide';

it.each([
	['v2', undefined],
	['2', 'docs.example.test/2'],
])(
	'uses the highest ranked eligible path for one edition (%s)',
	async (edition, preferred) => {
		next(
			search(['v2', '2', 'latest'].map(guide_url)),
			read(guide_url(edition), 'release'),
			read(guide_url('latest'), 'latest'),
		);
		const result = parsed(
			await call({
				queries: ['v2 vs latest'],
				prefer_domains: preferred ? [preferred] : undefined,
				target_sources: 2,
				max_reads: 2,
			}),
		);
		expect(result.sources).toMatchObject([
			{ url: guide_url(edition), rank: preferred ? 2 : 1 },
			{ url: guide_url('latest'), rank: 3 },
		]);
		expect(result.metadata.research.stop_reason).toBe('coverage_met');
	},
);

it('uses the saved edition when its version directory changes spelling', async () => {
	next(
		search([guide_url('v2')]),
		read(guide_url('v2'), 'release'),
		search([guide_url('2'), guide_url('latest')]),
		read(guide_url('latest'), 'latest'),
	);
	const request = {
		queries: ['v2', 'v2 vs latest'],
		target_sources: 2,
		max_reads: 2,
	};
	const paused = parsed(await call(request));
	const result = parsed(
		await call({ ...request, continuation: paused.result_id }),
	);
	expect(JSON.parse(fetch_mock.mock.calls[3][1].body).urls).toEqual([
		guide_url('latest'),
	]);
	expect(result.metadata).toMatchObject({
		sources_omitted: 1,
		duplicates_removed: 0,
		research: { stop_reason: 'coverage_met' },
	});
});

it('uses the available pages of both explicit comparisons', async () => {
	const urls = ['v2', 'v3', 'stable', 'latest'].map(guide_url);
	next(
		search([guide_url('current'), ...urls]),
		...urls.map((url) => read(url, url)),
	);
	const result = parsed(
		await call({
			queries: ['(v2 vs v3) AND (stable vs latest)'],
			target_sources: 4,
		}),
	);
	expect(result.sources.map((row: any) => row.url)).toEqual(urls);
	expect(result.metadata.research.stop_reason).toBe('coverage_met');
});

it('meets a major-version comparison with the only rolling guide', async () => {
	const stable = 'https://docs.example.test/stable/guide';
	const release = 'https://docs.example.test/v2/guide';
	next(
		search([release, stable]),
		read(release, 'release'),
		read(stable, 'stable'),
	);
	const result = parsed(
		await call({ queries: ['v2 vs current'], target_sources: 2 }),
	);
	expect(result.metadata.research.stop_reason).toBe('coverage_met');
	expect(result.sources).toMatchObject([
		{ url: release },
		{ url: stable },
	]);
});

it.each([1, 2])(
	'keeps the requested release after an empty read when the pair recurs (%i queries per call)',
	async (queries_per_call) => {
		const request = {
			queries: ['Python 3.3 functools', 'functools 3.3 examples'],
			queries_per_call,
		};
		next(
			search([archived, current]),
			read(archived, ' '),
			search([archived, current]),
			read(current, 'wrong edition'),
		);
		let reply = await call(request);
		if (queries_per_call === 1) {
			const first = failed(reply);
			expect(first.stop_reason).toBe('query_pause');
			reply = await call({
				...request,
				continuation: first.result_id,
			});
		}
		expect(fetch_mock).toHaveBeenCalledTimes(3);
		const result = failed(reply);
		expect(result.stop_reason).toBe('queries_exhausted');
		const saved = JSON.parse(read_result_document(result.result_id));
		expect(saved.metadata).toMatchObject({
			considered_hits: 4,
			duplicates_removed: 1,
			sources_omitted: 2,
		});
		expect(saved.sources).toMatchObject([
			{ url: archived, status: 'error' },
		]);
	},
);

it('reports a failed selected edition without reading a different release', async () => {
	next(search([current, archived]), read(current, ' '));
	const result = failed(await call({ queries: ['functools'] }));
	expect(result.stop_reason).toBe('queries_exhausted');
	expect(result.usage_receipt.http_attempts).toBe(2);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it.each([undefined, 'docs.python.org'])(
	'uses saved evidence to avoid an older copy after a pause (preferred %s)',
	async (domain) => {
		next(
			search([current]),
			read(current, 'first page'),
			search([archived, two]),
			read(two, 'independent text'),
		);
		const request = {
			target_sources: 2,
			prefer_domains: domain ? [domain] : undefined,
		};
		const first = parsed(await call(request));
		expect(first.metadata.research.stop_reason).toBe('query_pause');
		server = make();
		const result = parsed(
			await call({ ...request, continuation: first.result_id }),
		);
		expect(result.sources).toMatchObject([
			{ url: current, rank: 1, query_index: 0 },
			{ url: two, rank: 2, query_index: 1 },
		]);
		expect(result.metadata).toMatchObject({
			considered_hits: 3,
			duplicates_removed: 0,
			sources_omitted: 1,
			research: { stop_reason: 'coverage_met' },
		});
		expect(fetch_mock).toHaveBeenCalledTimes(4);
	},
);

it.each(['functools 3.3', 'functools site:docs.python.org/3.3'])(
	'can request an omitted edition on the next query with %s',
	async (followup) => {
		next(
			search([current, archived]),
			read(current, 'first'),
			search([archived]),
			read(archived, 'second'),
		);
		const result = parsed(
			await call({
				queries: ['functools', followup],
				queries_per_call: 2,
				target_sources: 2,
			}),
		);
		expect(result.sources).toMatchObject([
			{ url: current, query_index: 0 },
			{ url: archived, query_index: 1 },
		]);
		expect(result.metadata.research.stop_reason).toBe('coverage_met');
		expect(fetch_mock).toHaveBeenCalledTimes(4);
	},
);

it('resumes a gap once across server instances, keeping evidence and the original limits', async () => {
	next(
		search([one]),
		read(one, 'evidence'),
		search([one, two]),
		read(two, 'v3 migration'),
	);
	const request = { required_terms: ['v3'] };
	const first = parsed(await call(request));
	expect(first.metadata.research).toMatchObject({
		stop_reason: 'query_pause',
		missing_terms: [0],
		can_resume: true,
	});
	const resume = { ...request, continuation: first.result_id };
	server = make();
	expect(
		failed(await call({ ...resume, max_requests: 6 })).stop_reason,
	).toBe('invalid_continuation');
	const pair = await Promise.all([call(resume), call(resume)]);
	const ok = parsed(pair.find((item) => !item.isError));
	expect(failed(pair.find((item) => item.isError)).stop_reason).toBe(
		'invalid_continuation',
	);
	expect(ok.sources.map((source: any) => source.url)).toEqual([
		one,
		two,
	]);
	expect(ok.metadata.research).toMatchObject({
		stop_reason: 'coverage_met',
		queries_used: 2,
		remaining: { requests: 1, tavily_credits: 1 },
	});
	expect(ok.metadata.usage_receipt.http_attempts).toBe(2);
	expect(ok.metadata.attempts).toHaveLength(4);
	expect(
		JSON.parse(read_result_document(first.result_id)).sources,
	).toHaveLength(1);
	expect(fetch_mock).toHaveBeenCalledTimes(4);
});

it.each([false, true])(
	'keeps a resumed read that settles past task expiry, even with concurrent cleanup (%s)',
	async (cleanup) => {
		vi.stubEnv('RETRIEVER_RESULT_TTL_MS', '604800000');
		const args = { target_sources: 2 };
		const start = Date.now();
		next(search([one]), read(one, 'first'), search([two]));
		const first = parsed(await call(args));
		expect(first.metadata.research.can_resume).toBe(true);
		vi.setSystemTime(start + 86_399_999);
		fetch_mock.mockImplementationOnce(async () => {
			vi.setSystemTime(start + 86_400_001);
			if (cleanup) {
				const { open_budget } = await import('../research_budget.js');
				open_budget(input, 'new task').close();
			}
			return read(two, 'second');
		});
		const resume = { ...args, continuation: first.result_id };
		const reply = parsed(await call(resume));
		expect(reply.metadata?.research).toMatchObject({
			stop_reason: 'coverage_met',
			can_resume: false,
			remaining: {
				requests: 1,
				tavily_credits: 1,
				unknown_attempts: 0,
			},
		});
		const saved = JSON.parse(read_result_document(reply.result_id));
		expect(saved.sources.map((row: any) => row.content)).toEqual([
			'first',
			'second',
		]);
		expect(failed(await call(resume)).stop_reason).toBe(
			'invalid_continuation',
		);
		expect(fetch_mock).toHaveBeenCalledTimes(4);
	},
);

it('keeps partial evidence but declines a further paid read when a claimed task expires', async () => {
	vi.stubEnv('RETRIEVER_RESULT_TTL_MS', '604800000');
	const args = { target_sources: 2 };
	const start = Date.now();
	next(search([one]), read(one, 'first'));
	const first = parsed(await call(args));
	vi.setSystemTime(start + 86_399_999);
	fetch_mock.mockImplementationOnce(async () => {
		vi.setSystemTime(start + 86_400_001);
		return search([two]);
	});
	const reply = parsed(
		await call({ ...args, continuation: first.result_id }),
	);
	expect(reply.metadata?.research).toMatchObject({
		stop_reason: 'task_expired',
		can_resume: false,
		remaining: { requests: 2, tavily_credits: 2 },
	});
	expect(reply.sources[0].content).toBe('first');
	expect(fetch_mock).toHaveBeenCalledTimes(3);
});

it('preserves failed evidence and a bounded receipt without returning empty success', async () => {
	next(search([one]), read(two, 'wrong URL'));
	const result = await call({
		queries: ['first'],
		output_budget_bytes: 2048,
	});
	const error = failed(result);
	expect(error.stop_reason).toBe('queries_exhausted');
	expect(error.usage_receipt.http_attempts).toBe(2);
	expect(
		Buffer.byteLength(JSON.stringify(result)),
	).toBeLessThanOrEqual(2048);
	const saved = JSON.parse(read_result_document(error.result_id));
	expect(saved.sources[0].status).toBe('error');
	expect(JSON.stringify(saved)).not.toContain('wrong URL');
});

it('keeps earlier evidence when the next paid read cannot fit', async () => {
	next(search([one, two]), read(one, 'part'));
	const response = parsed(
		await call({ target_sources: 2, max_tavily_credits: 2 }),
	);
	expect(response.metadata.research).toMatchObject({
		stop_reason: 'task_budget',
		remaining: { tavily_credits: 0, requests: 3 },
	});
	expect(response.sources[0].content).toBe('part');
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('refuses missing funds and expired prices before dispatch', async () => {
	expect(
		failed(await call({ max_tavily_credits: 0 })).stop_reason,
	).toBe('task_budget');
	vi.setSystemTime(new Date('2028-01-01T00:00:00Z'));
	expect(failed(await call()).stop_reason).toBe('price_expired');
	expect(fetch_mock).not.toHaveBeenCalled();
});

it('prices the actual Brave search and Exa read separately with unreported search cost', async () => {
	next(
		Response.json({
			web: {
				results: [{ url: one, title: 'hit', description: 'text' }],
			},
		}),
		Response.json({
			results: [{ url: one, text: 'v3 release' }],
			costDollars: { total: 0.001 },
		}),
	);
	const reply = parsed(
		await call({
			search_provider: 'brave',
			extract_provider: 'exa',
			max_cost_usd: 0.006,
			max_tavily_credits: 0,
		}),
	);
	expect(reply.metadata.research.remaining).toEqual({
		requests: 3,
		usd_micros: 0,
		tavily_credits: 0,
		unknown_attempts: 1,
	});
	expect(reply.sources[0].content).toBe('v3 release');
	expect(reply.metadata.usage_receipt.accounts).toMatchObject({
		brave: { unknown: true },
		exa: { reported: { usd: 0.001 } },
	});
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it.each([
	'daily:credits=1',
	'daily:credits=1.5',
	'monthly:credits=1.5',
])(
	'checks %s again on a retry, retaining the first unknown cost',
	async (cap) => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:' + cap);
		vi.spyOn(Math, 'random').mockReturnValue(0);
		next(new Response('private marker', { status: 503 }));
		const failure = failed(
			await call({ extract_provider: 'exa', max_cost_usd: 0.001 }),
		);
		expect(failure.stop_reason).toBe('account_cap');
		expect(failure.usage_receipt).toMatchObject({
			http_attempts: 1,
			accounts: { tavily: { unknown: true } },
		});
		expect(failure.remaining.unknown_attempts).toBe(1);
		expect(fetch_mock).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(failure)).not.toContain('private marker');
	},
);

it('preserves the overcharge and suspends new attempts after a contradictory price', async () => {
	next(search([one], 2));
	const failure = failed(await call());
	expect(failure.stop_reason).toBe('price_mismatch');
	expect(failure.usage_receipt.accounts.tavily.reported.credits).toBe(
		2,
	);
	expect(failed(await call()).stop_reason).toBe('price_mismatch');
	expect(fetch_mock).toHaveBeenCalledTimes(1);
});

it('uses preferred public sources, ignores unsafe hits and can page a tight reply', async () => {
	next(
		search([
			'https://secret:private@internal.test',
			one,
			'https://official.test/v3',
		]),
		read('https://official.test/v3', 'Quoted line\n'.repeat(10000)),
	);
	const reply = await call({
		prefer_domains: ['official.test'],
		output_budget_bytes: 2048,
	});
	const data = parsed(reply);
	expect(
		Buffer.byteLength(JSON.stringify(reply)),
	).toBeLessThanOrEqual(2048);
	expect(data.metadata.research.stop_reason).toBe('coverage_met');
	const saved = JSON.parse(read_result_document(data.result_id));
	expect(JSON.stringify(saved)).not.toContain('private');
	expect(
		saved.sources.find((item: any) => item.status === 'ok').url,
	).toBe('https://official.test/v3');
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('charges a cancelled dispatched request once, with no retry', async () => {
	const abort = new AbortController();
	fetch_mock.mockImplementationOnce(async () => {
		abort.abort();
		return search([one]);
	});
	const error = failed(await call({}, abort.signal));
	expect(error.stop_reason).toBe('cancelled');
	expect(error.remaining).toMatchObject({
		requests: 4,
		tavily_credits: 4,
		unknown_attempts: 1,
	});
	expect(fetch_mock).toHaveBeenCalledTimes(1);
});

it('can cover two queries in one turn when a gap remains after the first', async () => {
	next(
		search([one]),
		read(one, 'one'),
		search([two, three]),
		read(two, 'two'),
	);
	const response = parsed(
		await call({ target_sources: 2, queries_per_call: 2 }),
	);
	expect(response.metadata.research).toMatchObject({
		stop_reason: 'coverage_met',
		queries_used: 2,
	});
	expect(fetch_mock).toHaveBeenCalledTimes(4);
});

it('accounts for history plus a billed 503 before allowing the retry', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:monthly:credits=2');
	record_spend('tavily', { credits: 1 });
	vi.spyOn(Math, 'random').mockReturnValue(0);
	next(
		Response.json({ usage: { credits: 1 } }, { status: 503 }),
		search([one]),
	);
	const error = failed(
		await call({ extract_provider: 'exa', max_cost_usd: 0.001 }),
	);
	expect(error.stop_reason).toBe('account_cap');
	expect(fetch_mock).toHaveBeenCalledTimes(1);
	expect(error.remaining).toMatchObject({
		requests: 4,
		unknown_attempts: 0,
	});
	expect(error.usage_receipt.accounts.tavily.reported.credits).toBe(
		1,
	);
});

it.each([false, true])(
	'adds later ordinary spend without counting a shared success twice (billed error %s)',
	async (billed_error) => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:monthly:credits=2');
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const args = {
			max_requests: 2,
			extract_provider: 'exa',
			max_cost_usd: 0.001,
		};
		const success = () =>
			next(
				search([one]),
				Response.json({
					results: [{ url: one, text: 'text' }],
					costDollars: { total: 0.001 },
				}),
			);
		if (billed_error) {
			next(Response.json({ usage: { credits: 1 } }, { status: 503 }));
			expect(failed(await call(args)).stop_reason).toBe(
				'request_budget',
			);
			reset_spend_ledger();
			const billed = get_spend_snapshot();
			expect(
				billed.enabled && billed.accounts.tavily.month.credits,
			).toBe(1);
			record_spend('tavily', { credits: 1 });
		} else {
			success();
			expect(
				parsed(await call(args)).metadata.research.stop_reason,
			).toBe('coverage_met');
			const snapshot = get_spend_snapshot();
			expect(
				snapshot.enabled && snapshot.accounts.tavily.month.credits,
			).toBe(1);
		}
		reset_spend_ledger();
		server = make();
		success();
		const response = await call(args);
		if (billed_error) {
			expect(failed(response).stop_reason).toBe('account_cap');
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		} else {
			expect(parsed(response).metadata.research.stop_reason).toBe(
				'coverage_met',
			);
			expect(fetch_mock).toHaveBeenCalledTimes(4);
		}
	},
);

it('includes earlier bounded reports when account limits are enabled later', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', '');
	next(search([one]), read(one, 'first'));
	expect(parsed(await call()).metadata.research.stop_reason).toBe(
		'coverage_met',
	);
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:monthly:credits=3');
	reset_spend_ledger();
	record_spend('tavily', { credits: 1 });
	server = make();
	const denied = failed(
		await call({ extract_provider: 'exa', max_cost_usd: 0.001 }),
	);
	expect(denied.stop_reason).toBe('account_cap');
	expect(denied.usage_receipt.http_attempts).toBe(0);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('does not pay for a search when its task cannot afford a single basic read', async () => {
	next(search([one]));
	const error = failed(await call({ max_tavily_credits: 1 }));
	expect(error.stop_reason).toBe('task_budget');
	expect(fetch_mock).not.toHaveBeenCalled();
});

it('uses cache hits without debiting either the request or credit allowance', async () => {
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1000000');
	next(search([one]), read(one, 'hit'));
	expect(
		parsed(await call()).metadata.usage_receipt.http_attempts,
	).toBe(2);
	const second = parsed(await call({ max_tavily_credits: 0 }));
	expect(second.metadata.usage_receipt).toMatchObject({
		cache_hits: 2,
		http_attempts: 0,
	});
	expect(second.metadata.research.remaining).toMatchObject({
		tavily_credits: 0,
		requests: 5,
	});
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it.each([false, true])(
	'does not suggest replaying a paid research call after a transient error (resumed %s)',
	async (resumed) => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		let continuation: string | undefined;
		if (resumed) {
			next(search([one]), read(one, ' '));
			const first = failed(await call());
			expect(first.can_resume).toBe(true);
			continuation = first.result_id;
		}
		next(
			new Response('', { status: 503 }),
			new Response('', { status: 503 }),
		);
		const reply = await call({ continuation });
		const result = failed(reply);
		expect(result.stop_reason).toBe('upstream_failure');
		expect(result.usage_receipt.http_attempts).toBe(2);
		const failure = {
			kind: 'upstream_failure',
			provider: 'tavily',
			http_status: 503,
			retryable: false,
		};
		expect(reply.structuredContent.error).toMatchObject(failure);
		const saved = JSON.parse(read_result_document(result.result_id));
		expect(saved.metadata.failure).toMatchObject(failure);
		if (resumed)
			expect(failed(await call({ continuation })).stop_reason).toBe(
				'invalid_continuation',
			);
		expect(fetch_mock).toHaveBeenCalledTimes(resumed ? 4 : 2);
	},
);

it('charges all attempts and retains missing usage when a retry succeeds', async () => {
	vi.spyOn(Math, 'random').mockReturnValue(0);
	next(
		new Response('unavailable', { status: 503 }),
		search([one]),
		read(one, 'second attempt'),
	);
	const reply = parsed(await call());
	expect(reply.metadata.usage_receipt.accounts.tavily).toEqual({
		unknown: true,
		http_attempts: 3,
		cache_hits: 0,
		reported: { credits: 2 },
		estimated_bound: { credits: 3 },
	});
	expect(reply.metadata.research.remaining).toMatchObject({
		tavily_credits: 2,
		requests: 2,
		unknown_attempts: 1,
	});
	expect(fetch_mock).toHaveBeenCalledTimes(3);
});

it.each(['daily', 'monthly'])(
	'keeps the known overcharge under the %s cap when both currencies appear',
	async (period) => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'tavily:' + period + ':credits=2',
		);
		next(
			Response.json({
				results: [],
				usage: { credits: 2, usd: 0.001 },
			}),
		);
		const error = failed(await call());
		expect(error.stop_reason).toBe('price_mismatch');
		server = make();
		const refused = failed(
			await call({ search_provider: 'brave', max_cost_usd: 0.005 }),
		);
		expect(refused.stop_reason).toBe('account_cap');
		expect(fetch_mock).toHaveBeenCalledTimes(1);
		expect(error.usage_receipt.accounts.tavily).toMatchObject({
			estimated_bound: { credits: 1 },
			reported: { credits: 2 },
			unknown: true,
		});
		const saved = JSON.parse(read_result_document(error.result_id));
		expect(saved.metadata.attempts).toEqual([
			{
				route: 'tavily',
				bound: { credits: 1 },
				reported: { credits: 2 },
				unit_conflict: true,
			},
		]);
	},
);

it.each([1, 2])(
	'mirrors a locked settlement of %i credits exactly once before a switch to daily',
	async (credits) => {
		const { DatabaseSync } = await import('node:sqlite');
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'tavily:monthly:credits=' + credits,
		);
		let blocker: InstanceType<typeof DatabaseSync> | undefined;
		fetch_mock.mockImplementationOnce(async () => {
			blocker = new DatabaseSync(
				join(ensure_result_dir(), 'research.sqlite'),
			);
			blocker.exec('BEGIN IMMEDIATE');
			return search([one], credits);
		});
		try {
			const stopped = failed(
				await call({ extract_provider: 'exa', max_cost_usd: 0.001 }),
			);
			expect(stopped.stop_reason).toBe('storage_failure');
			expect(
				stopped.usage_receipt.accounts.tavily.reported.credits,
			).toBe(credits);
		} finally {
			blocker?.close();
		}
		reset_spend_ledger();
		vi.stubEnv('RETRIEVER_TOOL_GROUPS', 'daily');
		server = make();
		const full = get_spend_snapshot();
		const ordinary = get_spend_snapshot(new Date(), {
			ordinary_only: true,
		});
		expect(full.enabled && full.accounts.tavily.month.credits).toBe(
			credits,
		);
		expect(
			ordinary.enabled && ordinary.accounts.tavily.month.credits,
		).toBe(0);
		next(search([two]));
		const reply = (await server.receive(
			{
				jsonrpc: '2.0',
				id: ++seq,
				method: 'tools/call',
				params: {
					name: 'web_search',
					arguments: { query: 'later', provider: 'tavily' },
				},
			},
			{} as any,
		)) as any;
		expect(reply.result.isError).toBe(true);
		expect(reply.result.structuredContent.error.kind).toBe(
			'spend_cap',
		);
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	},
);

it('keeps a contradictory account closed if another writer prevents settlement', async () => {
	const { DatabaseSync } = await import('node:sqlite');
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:monthly:credits=2');
	let blocker: InstanceType<typeof DatabaseSync> | undefined;
	fetch_mock.mockImplementationOnce(async () => {
		blocker = new DatabaseSync(
			join(ensure_result_dir(), 'research.sqlite'),
		);
		blocker.exec('BEGIN IMMEDIATE');
		return Response.json({
			results: [],
			usage: { credits: 2, usd: 0.001 },
		});
	});
	try {
		const failure = failed(await call());
		expect(failure.stop_reason).toBe('storage_failure');
		expect(failure.usage_receipt.accounts.tavily).toMatchObject({
			unknown: true,
			reported: { credits: 2 },
		});
	} finally {
		blocker?.close();
	}
	reset_spend_ledger();
	server = make();
	expect(
		failed(
			await call({ search_provider: 'brave', max_cost_usd: 0.005 }),
		).stop_reason,
	).toBe('storage_failure');
	expect(
		failed(
			await call({ extract_provider: 'exa', max_cost_usd: 0.001 }),
		).stop_reason,
	).toBe('storage_failure');
	expect(fetch_mock).toHaveBeenCalledTimes(1);
});

it('refuses the wrong currency before using a search response', async () => {
	next(Response.json({ results: [], usage: { usd: 0.001 } }));
	const error = failed(await call());
	expect(error.stop_reason).toBe('price_mismatch');
	expect(failed(await call()).stop_reason).toBe('price_mismatch');
	expect(fetch_mock).toHaveBeenCalledTimes(1);
});

it('matches the literal saved boundaries before paying for another read', async () => {
	next(
		search([one, two]),
		read(one, '  Table\n|v3|stable|\n'),
		read(two, 'unneeded'),
	);
	const reply = parsed(
		await call({ required_terms: ['  Table', '|v3|stable|\n'] }),
	);
	expect(reply.metadata.research).toMatchObject({
		stop_reason: 'coverage_met',
		missing_terms: [],
		useful_sources: 1,
	});
	expect(reply.sources[0].content).toBe('  Table\n|v3|stable|\n');
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it.each([6000, 12000])(
	'shows late exact evidence in a %i-byte selected reply',
	async (output_budget_bytes) => {
		const term = '--preserve-volume';
		const fence = '```sh\ndeploy ' + term + '\n```\n';
		const text =
			'😀 Use deploy --PRESERVE-VOLUME.\n\n' +
			'Migration examples in versioned documentation. '.repeat(260) +
			'\n\n' +
			fence +
			'Supporting material. '.repeat(1200);
		next(search([one]), read(one, text));
		const reply = await call({
			queries: ['migration examples'],
			required_terms: [term],
			output_budget_bytes,
		});
		const data = parsed(reply);
		expect(
			Buffer.byteLength(JSON.stringify(reply)),
		).toBeLessThanOrEqual(output_budget_bytes);
		expect(data).toMatchObject({
			presentation: 'selected',
			offset_unit: 'utf16_code_units_in_canonical_source',
			metadata: {
				complete: false,
				research: {
					stop_reason: 'coverage_met',
					missing_terms: [],
				},
			},
			sources: [{ url: one, truncated: true }],
		});
		expect(JSON.stringify(data.metadata)).not.toContain(term);
		const { passages } = data.sources[0];
		expect(passages).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					text: expect.stringContaining(fence),
				}),
				expect.objectContaining({
					text: expect.stringContaining('Migration examples'),
				}),
			]),
		);
		expect(data.metadata.research.truncated_sources).toBe(1);
		for (const { start, end, text: excerpt } of passages) {
			expect(excerpt).toBe(text.slice(start, end));
			expect(Buffer.from(excerpt).toString()).toBe(excerpt);
		}
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	},
);

it.each([
	[1100, 4500],
	[1300, 5000],
])(
	'fits a %i-unit required code block in %i bytes despite expensive objective text',
	async (length, output_budget_bytes) => {
		const fence =
			'~~~\n' + 'alpha'.padEnd(length - 9, '.') + '\n~~~\n';
		next(
			search([one]),
			read(one, fence + ('界'.repeat(194) + 'needle').repeat(100)),
		);
		const reply = await call({
			objective: 'needle',
			required_terms: ['alpha'],
			output_budget_bytes,
		});
		expect(
			Buffer.byteLength(JSON.stringify(reply)),
		).toBeLessThanOrEqual(output_budget_bytes);
		const data = parsed(reply);
		expect(data.presentation).toBe('selected');
		expect(data.sources[0].passages[0].text).toContain(fence);
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	},
);

it('keeps the objective passage when a shorter occurrence covers the same term', async () => {
	const unrelated = '~~~\n' + 'alpha'.padEnd(1191, '.') + '\n~~~\n';
	const answer =
		'~~~\n' + 'needle alpha'.padEnd(1291, '.') + '\n~~~\n';
	next(
		search([one]),
		read(one, unrelated + 'z'.repeat(500) + '\n' + answer),
	);
	const reply = await call({
		objective: 'needle',
		required_terms: ['alpha'],
		output_budget_bytes: 5000,
	});
	expect(
		Buffer.byteLength(JSON.stringify(reply)),
	).toBeLessThanOrEqual(5000);
	expect(parsed(reply).sources[0].passages[0].text).toContain(answer);
});

it('keeps a joint objective match when separate occurrences crowd each other out', async () => {
	const fence = (text: string, width: number) =>
		'~~~\n' + text.padEnd(width - 9, '.') + '\n~~~\n';
	const joint = fence('needle alpha bravo', 1800);
	const text = [
		fence('alpha', 1600),
		fence('bravo', 1600),
		joint,
	].join('x'.repeat(500) + '\n');
	next(search([one]), read(one, text));
	const reply = await call({
		objective: 'needle',
		required_terms: ['alpha', 'bravo'],
		output_budget_bytes: 6200,
	});
	expect(
		Buffer.byteLength(JSON.stringify(reply)),
	).toBeLessThanOrEqual(6200);
	expect(parsed(reply).sources[0].passages[0].text).toContain(joint);
});

it('prefers an intact match that costs fewer bytes across both MCP copies', async () => {
	const large = '~~~\n' + 'alpha'.padEnd(991, '界') + '\n~~~\n';
	const small = '~~~\n' + 'alpha'.padEnd(1091, '.') + '\n~~~\n';
	next(
		search([one]),
		read(one, large + small + 'needle '.repeat(500)),
	);
	const reply = await call({
		objective: 'needle',
		required_terms: ['alpha'],
		output_budget_bytes: 4500,
	});
	expect(
		Buffer.byteLength(JSON.stringify(reply)),
	).toBeLessThanOrEqual(4500);
	expect(parsed(reply).sources[0].passages[0].text).toContain(small);
});

it.each([
	[2, 1300, 5500],
	[5, 3000, 12000],
])(
	'shares the reply across %i sources without losing match labels',
	async (target_sources, length, output_budget_bytes) => {
		const urls = [one, two, three, one + '/d', one + '/e'].slice(
			0,
			target_sources,
		);
		const fence =
			'~~~\n' + 'alpha'.padEnd(length - 9, '.') + '\n~~~\n';
		const body = ('界'.repeat(194) + 'needle').repeat(85);
		next(
			search(urls),
			...urls.map((url, i) => read(url, (i ? '' : fence) + body + i)),
		);
		const reply = await call({
			objective: 'needle',
			required_terms: ['alpha'],
			output_budget_bytes,
			target_sources,
			max_tavily_credits: target_sources + 1,
			max_requests: target_sources + 1,
		});
		expect(
			Buffer.byteLength(JSON.stringify(reply)),
		).toBeLessThanOrEqual(output_budget_bytes);
		const data = parsed(reply);
		expect(data.sources).toHaveLength(target_sources);
		expect(data.sources[0].passages[0].text).toContain(fence);
		for (const source of data.sources)
			expect(source.selection_method).toBe('query');
		expect(fetch_mock).toHaveBeenCalledTimes(target_sources + 1);
	},
);

it('discloses clipping in a retained reply and finds the saved literal locally', async () => {
	// The long source URL forces retention at the smallest budget.
	const url = one + '/migration-guide'.repeat(48);
	const term = '--preserve-volume';
	const text =
		`😀 Use deploy ${term}. ` + 'Supporting material. '.repeat(1200);
	next(search([url]), read(url, text));
	const reply = await call({
		queries: ['migration examples'],
		required_terms: [term],
		output_budget_bytes: 2048,
	});
	const data = parsed(reply);
	expect(
		Buffer.byteLength(JSON.stringify(reply)),
	).toBeLessThanOrEqual(2048);
	expect(data).toMatchObject({
		presentation: 'retained',
		metadata: {
			complete: false,
			research: {
				stop_reason: 'coverage_met',
				missing_terms: [],
				truncated_sources: 1,
			},
		},
	});
	const lookup = async (args: Record<string, unknown>) => {
		const answer = (await server.receive({
			jsonrpc: '2.0',
			id: ++seq,
			method: 'tools/call',
			params: {
				name: 'result_read',
				arguments: { result_id: data.result_id, ...args },
			},
		})) as any;
		expect(answer.error).toBeUndefined();
		expect(answer.result.isError).not.toBe(true);
		return parsed(answer.result);
	};
	const listed = await lookup({ operation: 'sources' });
	expect(listed).toMatchObject({
		operation: 'sources',
		sources: [{ url, partial: true }],
	});
	const { source_id } = listed.sources[0];
	const start = text.indexOf(term);
	const found = await lookup({
		operation: 'find',
		source_id,
		find: term,
	});
	expect(found).toMatchObject({
		operation: 'find',
		match_count: 1,
		matches: [{ start, end: start + term.length }],
	});
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('does not spend on a follow-up after otherwise adequate coverage from syndicated pages', async () => {
	next(
		search([one, two, three]),
		read(one, 'same'),
		read(two, 'same'),
		read(three, 'different'),
	);
	const reply = parsed(
		await call({ target_sources: 2, queries_per_call: 2 }),
	);
	expect(reply.metadata.research).toMatchObject({
		stop_reason: 'coverage_met',
		useful_sources: 2,
		queries_used: 1,
	});
	expect(reply.sources).toHaveLength(3);
	expect(fetch_mock).toHaveBeenCalledTimes(4);
});

it('does not start a paid read after the deadline while a timer is still pending', async () => {
	const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
	fetch_mock.mockImplementationOnce(async () => {
		// Synchronous work can consume the deadline before timers run.
		clock.mockReturnValue(101);
		return search([one]);
	});
	next(read(one, 'late'));
	const result = await call({ timeout_ms: 100 });
	expect(fetch_mock).toHaveBeenCalledTimes(1);
	expect(failed(result)).toMatchObject({
		stop_reason: 'timeout',
		usage_receipt: { http_attempts: 1 },
		remaining: {
			requests: 4,
			tavily_credits: 4,
			unknown_attempts: 0,
		},
	});
});

it('releases a hold if committing it consumes the deadline before fetch', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:daily:credits=2');
	const { DatabaseSync } = await import('node:sqlite');
	const sql = vi.spyOn(DatabaseSync.prototype, 'exec');
	// The task is created first. The next commit reserves the search.
	const clock = vi
		.spyOn(performance, 'now')
		.mockImplementation(() =>
			sql.mock.calls.filter(([statement]) => statement === 'COMMIT')
				.length >= 2
				? 101
				: 0,
		);
	next(search([one]), read(one, 'admitted'));
	const stopped = await call({ timeout_ms: 100 });
	clock.mockRestore();
	expect(fetch_mock).not.toHaveBeenCalled();
	expect(failed(stopped)).toMatchObject({
		stop_reason: 'timeout',
		remaining: {
			requests: 5,
			tavily_credits: 5,
			unknown_attempts: 0,
		},
	});
	expect(parsed(await call()).metadata.research.stop_reason).toBe(
		'coverage_met',
	);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

const cross_midnight_on_commit = async (boundary: string) => {
	const { DatabaseSync } = await import('node:sqlite');
	const sql = vi.spyOn(DatabaseSync.prototype, 'exec');
	vi.setSystemTime(new Date(Date.parse(boundary) - 1));
	vi.spyOn(performance, 'now').mockImplementation(() => {
		if (
			sql.mock.calls.filter(([statement]) => statement === 'COMMIT')
				.length === 2
		)
			vi.setSystemTime(new Date(boundary));
		return 0;
	});
};

it('stops and refunds an unsent reservation that crosses the price cutoff', async () => {
	await cross_midnight_on_commit('2027-01-25T00:00:00Z');
	next(search([one]));
	const error = failed(await call());
	expect(error.stop_reason).toBe('price_expired');
	expect(fetch_mock).not.toHaveBeenCalled();
	expect(error.remaining).toMatchObject({
		requests: 5,
		tavily_credits: 5,
		unknown_attempts: 0,
	});
});

it('charges an unknown search in the UTC day in which it dispatches', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'brave:daily:usd=0.005');
	await cross_midnight_on_commit('2027-01-01T00:00:00Z');
	const hit = () =>
		Response.json({
			web: {
				results: [{ url: one, title: 'hit', description: 'text' }],
			},
		});
	next(hit(), read(one, 'admitted'), hit(), read(one, 'unexpected'));
	const args = { search_provider: 'brave', max_cost_usd: 0.005 };
	expect(parsed(await call(args)).metadata.research.stop_reason).toBe(
		'coverage_met',
	);
	expect(failed(await call(args)).stop_reason).toBe('account_cap');
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it.each(['daily', 'monthly'])(
	'uses the same %s dispatch period for reader preflight and admission after a late bill',
	async (period) => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'exa:' + period + ':usd=0.001',
		);
		const args = { extract_provider: 'exa', max_cost_usd: 0.001 };
		const exa = (url: string) =>
			Response.json({
				results: [{ url, text: 'text' }],
				costDollars: { total: 0.001 },
			});
		vi.setSystemTime(new Date('2026-12-31T23:59:59.999Z'));
		next(search([one]));
		fetch_mock.mockImplementationOnce(async () => {
			vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
			return exa(one);
		});
		expect(
			parsed(await call(args)).metadata.research.stop_reason,
		).toBe('coverage_met');
		reset_spend_ledger();
		server = make();
		const full = get_spend_snapshot();
		expect(full.enabled && full.accounts.exa.day.usd).toBe(0.001);
		next(search([two]), exa(two));
		const completed = parsed(
			await call({ ...args, queries: ['next'] }),
		);
		expect(completed.metadata?.research.stop_reason).toBe(
			'coverage_met',
		);
		expect(completed.sources[0].url).toBe(two);
		expect(
			failed(await call({ ...args, queries: ['another'] }))
				.stop_reason,
		).toBe('account_cap');
		expect(fetch_mock).toHaveBeenCalledTimes(4);
	},
);

it('refuses the search when an ordinary lease still holds the reader allowance', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=0.001');
	const lease = await reserve_spend('exa', {
		max_usage: { usd: 0.001 },
	});
	try {
		next(search([one]));
		const result = await call({
			extract_provider: 'exa',
			max_cost_usd: 0.001,
		});
		expect(failed(result).stop_reason).toBe('account_cap');
		expect(fetch_mock).not.toHaveBeenCalled();
	} finally {
		lease.release();
	}
});

it.each(['daily', 'monthly'])(
	'keeps a pending read in its own %s dispatch period while other tasks run',
	async (period) => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'exa:' + period + ':usd=0.001',
		);
		vi.setSystemTime(new Date('2026-12-31T23:59:59.999Z'));
		const args = { extract_provider: 'exa', max_cost_usd: 0.001 };
		const exa = (url: string) =>
			Response.json({
				results: [{ url, text: 'text' }],
				costDollars: { total: 0.001 },
			});
		let release!: (response: Response) => void;
		let started!: () => void;
		const pending = new Promise<Response>((resolve) => {
			release = resolve;
		});
		const entered = new Promise<void>((resolve) => {
			started = resolve;
		});
		next(search([one]));
		fetch_mock.mockImplementationOnce(() => {
			started();
			return pending;
		});
		const first = call(args);
		await entered;
		try {
			const blocked = async (query: string) => {
				const reply = failed(
					await call({ ...args, queries: [query] }),
				);
				expect(reply.stop_reason).toBe('account_cap');
				expect(reply.usage_receipt.http_attempts).toBe(0);
			};
			await blocked('same period');
			vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
			await expect(
				reserve_spend('exa', { max_usage: { usd: 0.001 } }),
			).rejects.toThrow('Spending cap');
			next(search([two]), exa(two));
			const later = parsed(
				await call({ ...args, queries: ['new period'] }),
			);
			expect(
				later.metadata?.research.stop_reason ?? later.stop_reason,
			).toBe('coverage_met');
			expect(later.metadata.usage_receipt.http_attempts).toBe(2);
			expect(later.sources[0].url).toBe(two);
			await blocked('already spent');
		} finally {
			release(exa(one));
			expect(parsed(await first).sources[0].url).toBe(one);
		}
		expect(fetch_mock).toHaveBeenCalledTimes(4);
	},
);

it('reports the failed attempt, remaining balance and gap on a deadline', async () => {
	fetch_mock.mockImplementationOnce(
		(_url, { signal }) =>
			new Promise((_resolve, reject) =>
				signal.addEventListener('abort', () => reject(signal.reason)),
			),
	);
	const error = failed(await call({ timeout_ms: 100 }));
	expect(error).toMatchObject({
		stop_reason: 'timeout',
		remaining: { unknown_attempts: 1, requests: 4 },
		needed_sources: 1,
	});
	expect(fetch_mock).toHaveBeenCalledTimes(1);
});

it('stops at the read limit and marks the exact stored prefix of an oversized page', async () => {
	next(
		search([one, two]),
		read(one, 'A'.repeat(23_999) + '😀secret'),
	);
	const data = parsed(
		await call({ max_reads: 1, required_terms: ['secret'] }),
	);
	const saved = JSON.parse(read_result_document(data.result_id));
	expect(saved.metadata.research).toMatchObject({
		stop_reason: 'read_limit',
		missing_terms: [0],
	});
	expect(saved.sources[0]).toMatchObject({
		truncated: true,
		content: 'A'.repeat(23_999),
	});
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('marks a changed or missing continuation as bad input before any new dispatch', async () => {
	next(search([one]), read(one, 'first'));
	const first = parsed(await call({ target_sources: 2 }));
	const reply = await call({
		target_sources: 2,
		continuation: first.result_id,
		queries: ['changed', 'second'],
	});
	expect(failed(reply).stop_reason).toBe('invalid_continuation');
	expect(reply.structuredContent.error.kind).toBe('bad_input');
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it.each([
	['tavily:daily:credits=1', 'tavily'],
	['tavily:daily:credits=1.5', 'tavily'],
	['tavily:monthly:credits=1.999999', 'tavily'],
	['exa:monthly:usd=0.0009', 'exa'],
	['exa:daily:usd=0', 'exa'],
])(
	'will not pay for search if %s leaves no room for a first %s read',
	async (cap, extract_provider) => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', cap);
		next(search([one]));
		expect(
			failed(await call({ extract_provider, max_cost_usd: 0.001 }))
				.stop_reason,
		).toBe('account_cap');
		expect(fetch_mock).not.toHaveBeenCalled();
	},
);

it('refuses before a paid search if the reader is cooling down', async () => {
	const { note_provider_failure } =
		await import('../provider_cooldown.js');
	const { ProviderError, ErrorType } =
		await import('../../common/types.js');
	note_provider_failure(
		'processing',
		'exa',
		new ProviderError(ErrorType.RATE_LIMIT, 'private limit', 'exa', {
			status: 429,
		}),
	);
	next(search([one]));
	const error = failed(
		await call({ extract_provider: 'exa', max_cost_usd: 0.001 }),
	);
	expect(error.stop_reason).toBe('provider_cooldown');
	const counts = { refused: 1, operations: 0, http_attempts: 0 };
	expect(error.usage_receipt).toMatchObject(counts);
	expect(get_invocation_snapshot().tools.research).toMatchObject(
		counts,
	);
	expect(fetch_mock).not.toHaveBeenCalled();
});

it('retains a suspended reader across restart and refuses a new search before charging it', async () => {
	next(search([one]), read(one, 'unexpected', 2), search([two]));
	expect(failed(await call()).stop_reason).toBe('price_mismatch');
	server = make();
	expect(failed(await call()).stop_reason).toBe('price_mismatch');
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('withholds credential-bearing URL hits and their snippets, preserving public evidence', async () => {
	next(
		search(['https://example.test/bad?api_key=PRIVATE_MARKER', two]),
		read(two, 'public'),
	);
	const result = await call();
	const saved = JSON.parse(
		read_result_document(parsed(result).result_id),
	);
	expect(saved.sources[0].status).toBe('skipped');
	expect(saved.sources[1]).toMatchObject({ url: two, status: 'ok' });
	expect(JSON.stringify(saved)).not.toContain('PRIVATE_MARKER');
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('will not offer a paid continuation with only one uncached attempt left', async () => {
	next(search([one]), read(one, 'first'));
	const data = parsed(
		await call({ target_sources: 2, max_requests: 3 }),
	);
	expect(data.metadata.research).toMatchObject({
		can_resume: false,
		stop_reason: 'request_budget',
	});
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('refuses a changed evidence document even when its JSON structure is still valid', async () => {
	const { writeFileSync } = await import('node:fs');
	next(
		search([one]),
		read(one, 'before'),
		search([two]),
		read(two, 'after'),
	);
	const data = parsed(await call({ target_sources: 2 }));
	const path = join(ensure_result_dir(), data.result_id + '.txt');
	const content = read_result_document(data.result_id);
	const altered = JSON.parse(content);
	altered.sources[0].content = 'different text';
	writeFileSync(path, JSON.stringify(altered, null, 2));
	const args = { target_sources: 2, continuation: data.result_id };
	expect(failed(await call(args)).stop_reason).toBe(
		'invalid_continuation',
	);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
	writeFileSync(path, content);
	expect(parsed(await call(args)).metadata.research.stop_reason).toBe(
		'coverage_met',
	);
	expect(fetch_mock).toHaveBeenCalledTimes(4);
});

it('counts omitted candidates and preserves the query index and provider rank when reordered', async () => {
	next(search([one, one, two, three]), read(three, 'answer'));
	const result = parsed(
		await call({ prefer_domains: ['docs.example.test/c'] }),
	);
	expect(result.metadata).toMatchObject({
		considered_hits: 4,
		duplicates_removed: 1,
		sources_omitted: 2,
	});
	expect(result.sources).toMatchObject([
		{ url: three, query_index: 0, rank: 4 },
	]);
});

it('refuses a charge when ledger storage is unavailable and preserves an error receipt if retention fails', async () => {
	const { mkdirSync } = await import('node:fs');
	mkdirSync(join(ensure_result_dir(), 'research.sqlite'));
	expect(failed(await call()).stop_reason).toBe('storage_failure');
	expect(fetch_mock).not.toHaveBeenCalled();
	vi.stubEnv(
		'RETRIEVER_RESULT_DIR',
		join(ensure_result_dir(), 'other'),
	);
	vi.stubEnv('RETRIEVER_RESULT_MAX_BYTES', '1');
	next(search([one]), read(one, 'view'));
	const error = failed(await call());
	expect(error.stop_reason).toBe('storage_failure');
	expect(error.usage_receipt.http_attempts).toBe(2);
	expect(fetch_mock).toHaveBeenCalledTimes(2);
});

it('reports a task-level spending refusal as a spend error', async () => {
	const result = await call({ max_tavily_credits: 0 });
	expect(failed(result).stop_reason).toBe('task_budget');
	expect(result.structuredContent.error.kind).toBe('spend_cap');
	expect(fetch_mock).not.toHaveBeenCalled();
});
