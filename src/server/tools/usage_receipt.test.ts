import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { http_json } from '../../common/http.js';
import {
	commit_cached_response,
	reset_http_cache,
} from '../../common/http_cache.js';
import {
	enable_usage_receipt,
	get_invocation_snapshot,
	note_attempt,
	note_cache_hit,
	reset_invocation_metrics,
	run_call,
	usage_receipt,
} from '../../common/invocation_metrics.js';
import {
	mark_response_cached,
	merge_response_metadata,
	set_response_metadata,
} from '../../common/response_metadata.js';
import { run_with_request_context } from '../../common/request_context.js';
import { reset_provider_health } from '../provider_health.js';
import { reset_spend_ledger } from '../spend_caps.js';
import { run_provider_call } from './provider_call.js';

const tool = 'search_and_read';
const read = {
	tool,
	category: 'processing',
	provider: 'tavily',
} as const;
const recovery = {
	...read,
	provider: 'exa',
	max_usage: { usd: 0.001 },
};

const collect = (work: () => Promise<unknown>) =>
	run_call(tool, async () => {
		enable_usage_receipt();
		await work();
		return usage_receipt();
	});

const reported = (credits: number) => {
	const result = {};
	set_response_metadata(result, {
		request_id: 'PRIVATE_REQUEST',
		usage: { credits },
	});
	return result;
};

beforeEach(() => {
	reset_invocation_metrics();
	reset_provider_health();
	reset_spend_ledger();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	reset_http_cache();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

it('isolates overlapping calls of the same tool and nested request contexts', async () => {
	let resume!: () => void;
	const held = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const first = collect(() =>
		run_provider_call(read, async () => {
			note_attempt('tavily_extract', 'PRIVATE_KEY')?.();
			await held;
			return reported(0);
		}),
	);
	const other = collect(() =>
		run_with_request_context(undefined, () =>
			run_provider_call(read, async () => {
				note_attempt('tavily_extract');
				note_attempt('tavily_extract');
				return reported(2);
			}),
		),
	).finally(resume);
	const [initial, second] = await Promise.all([first, other]);
	expect(initial).toEqual({
		operations: 1,
		refused: 0,
		http_attempts: 1,
		cache_hits: 0,
		accounts: {
			tavily: {
				http_attempts: 1,
				cache_hits: 0,
				reported: { credits: 0 },
				unknown: false,
			},
		},
	});
	expect(second).toMatchObject({
		operations: 1,
		http_attempts: 2,
		accounts: {
			tavily: { reported: { credits: 2 }, unknown: true },
		},
	});
	expect(get_invocation_snapshot().tools[tool]).toMatchObject({
		calls: 2,
		operations: 2,
		http_attempts: 3,
	});
});

it('keeps a charged error, replay and dispatched fallback bound separate', async () => {
	const failure = new Error('PRIVATE_FAILURE');
	set_response_metadata(failure, { usage: { credits: 3 } });
	const receipt = await collect(async () => {
		await run_provider_call(read, async () => {
			note_cache_hit('tavily_extract');
			const replay = reported(8);
			mark_response_cached(replay);
			return replay;
		});
		await expect(
			run_provider_call(read, async () => {
				note_attempt('tavily_extract');
				throw failure;
			}),
		).rejects.toBe(failure);
		await run_provider_call(recovery, async () => {
			note_attempt('exa_contents');
			const result = {};
			set_response_metadata(
				result,
				{ costDollars: { total: 0.0007 } },
				'exa',
			);
			return result;
		});
	});
	expect(receipt).toEqual({
		operations: 3,
		refused: 0,
		http_attempts: 2,
		cache_hits: 1,
		accounts: {
			tavily: {
				http_attempts: 1,
				cache_hits: 1,
				reported: { credits: 3 },
				unknown: false,
			},
			exa: {
				http_attempts: 1,
				cache_hits: 0,
				reported: { usd: 0.0007 },
				estimated_bound: { usd: 0.001 },
				unknown: false,
			},
		},
	});
});

it('keeps an unpriced Exa search unknown after a bounded Exa read reports its cost', async () => {
	const receipt = await collect(async () => {
		await run_provider_call(
			{ tool, category: 'search', provider: 'exa' },
			async () => {
				note_attempt('exa');
				return {};
			},
		);
		await run_provider_call(recovery, async () => {
			note_attempt('exa_contents');
			const result = {};
			set_response_metadata(
				result,
				{ costDollars: { total: 0.001 } },
				'exa',
			);
			return result;
		});
	});
	expect(receipt).toEqual({
		operations: 2,
		refused: 0,
		http_attempts: 2,
		cache_hits: 0,
		accounts: {
			exa: {
				http_attempts: 2,
				cache_hits: 0,
				reported: { usd: 0.001 },
				estimated_bound: { usd: 0.001 },
				unknown: true,
			},
		},
	});
});

it('distinguishes a refused operation from cancellation after dispatch', async () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:daily:credits=0');
	const refused = vi.fn();
	const receipt = await collect(async () => {
		await expect(run_provider_call(read, refused)).rejects.toThrow();
		await expect(
			run_provider_call(
				{ ...recovery, local_failure: () => true },
				async () => {
					note_attempt('exa_contents');
					throw new DOMException('cancelled', 'AbortError');
				},
			),
		).rejects.toMatchObject({ name: 'AbortError' });
	});
	expect(refused).not.toHaveBeenCalled();
	expect(receipt).toEqual({
		operations: 1,
		refused: 1,
		http_attempts: 1,
		cache_hits: 0,
		accounts: {
			exa: {
				http_attempts: 1,
				cache_hits: 0,
				estimated_bound: { usd: 0.001 },
				unknown: true,
			},
		},
	});
});

it('does not price a replay or a local failure before dispatch', async () => {
	const receipt = await collect(async () => {
		await run_provider_call(recovery, async () => {
			note_cache_hit('exa_contents');
			const replay = {};
			mark_response_cached(replay);
			return replay;
		});
		await expect(
			run_provider_call(recovery, async () => {
				throw new Error('no request slot');
			}),
		).rejects.toThrow('no request slot');
	});
	expect(receipt?.accounts).toEqual({
		exa: { http_attempts: 0, cache_hits: 1, unknown: false },
	});
});

it('keeps a partial subtotal alongside unpriced work on the same account', async () => {
	const receipt = await collect(async () => {
		await run_provider_call(read, async () => {
			note_attempt('tavily_extract');
			const partial = {};
			merge_response_metadata(partial, [reported(2), {}]);
			return partial;
		});
		await run_provider_call(read, async () => {
			note_attempt('tavily_extract');
			return reported(4);
		});
	});
	expect(receipt?.accounts.tavily).toEqual({
		http_attempts: 2,
		cache_hits: 0,
		reported: { credits: 6 },
		unknown: true,
	});
});

it('counts real HTTP replay once and keeps credits separate by account', async () => {
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1024');
	const fetch = vi.fn(async () =>
		Response.json(
			{ ok: true },
			{ headers: { 'X-Credits-Used': '3' } },
		),
	);
	vi.stubGlobal('fetch', fetch);
	const highlights = () =>
		run_provider_call({ ...read, provider: 'context' }, async () => {
			const body = await http_json(
				'context_highlights',
				'https://example.test/private',
				{
					cacheable: true,
				},
			);
			commit_cached_response(body);
			return body;
		});
	const receipt = await collect(async () => {
		await highlights();
		await highlights();
		await run_provider_call(read, async () => {
			note_attempt('tavily_extract');
			return reported(4);
		});
	});
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(receipt?.accounts).toEqual({
		context: {
			http_attempts: 1,
			cache_hits: 1,
			reported: { credits: 3 },
			unknown: false,
		},
		tavily: {
			http_attempts: 1,
			cache_hits: 0,
			reported: { credits: 4 },
			unknown: false,
		},
	});
});

it('leaves ordinary calls alone and returns detached snapshots', async () => {
	expect(usage_receipt()).toBeUndefined();
	await run_call(tool, async () => {
		await run_provider_call(read, async () => {
			note_attempt('tavily_extract');
			return reported(1);
		});
		expect(usage_receipt()).toBeUndefined();
	});
	await collect(async () => {
		await run_provider_call(read, async () => {
			note_attempt('tavily_extract');
			return reported(1);
		});
		const before = usage_receipt();
		Object.assign(usage_receipt()!.accounts.tavily.reported!, {
			credits: 9,
		});
		await run_provider_call(read, async () => {
			note_attempt('tavily_extract');
			return reported(3);
		});
		expect(before?.accounts.tavily.reported).toEqual({ credits: 1 });
		expect(usage_receipt()?.accounts.tavily.reported).toEqual({
			credits: 4,
		});
	});
	expect(usage_receipt()).toBeUndefined();
});
