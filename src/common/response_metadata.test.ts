import { describe, expect, it } from 'vitest';
import {
	copy_response_metadata,
	get_response_metadata,
	mark_response_cached,
	merge_response_metadata,
	set_response_metadata,
	reported_usage_unit,
	request_metadata,
	set_response_job,
	usage_is_partial,
} from './response_metadata.js';

describe('request-level response metadata', () => {
	it.each([0, 1.25, Number.MAX_VALUE])(
		'captures reported numeric measurements: %o',
		(value) => {
			const result = {};
			const raw = {
				response_time: value,
				usage: { credits: value, private_canary: 'secret' },
				body: 'private-canary',
			};
			set_response_metadata(result, raw);
			raw.usage.credits = -1;
			expect(get_response_metadata(result)).toEqual({
				response_time_seconds: value,
				usage: { credits: value },
			});
		},
	);

	it.each(
		[
			undefined,
			null,
			'1.67',
			'',
			true,
			-1,
			NaN,
			Infinity,
			-Infinity,
			{ private_canary: 'secret' },
			[],
		].map((value) => ({ value })),
	)('omits malformed numeric measurements: %o', ({ value }) => {
		const result = {};
		set_response_metadata(result, {
			request_id: 'safe-request',
			response_time: value,
			usage: { credits: value },
		});
		expect(get_response_metadata(result)).toEqual({
			request_id: 'safe-request',
		});
	});

	it.each(
		[undefined, null, [], 'private-canary', 1, true, {}].map(
			(raw) => ({ raw }),
		),
	)('ignores unknown response metadata: %o', ({ raw }) => {
		const result = {};
		set_response_metadata(result, raw);
		expect(get_response_metadata(result)).toBeUndefined();
	});

	it.each(
		[null, [], 1, 'private-canary', { tokens: 5 }].map((usage) => ({
			usage,
		})),
	)('ignores unknown usage shapes: %o', ({ usage }) => {
		const result = {};
		set_response_metadata(result, { usage });
		expect(get_response_metadata(result)).toBeUndefined();
	});

	it.each(['a', 'a'.repeat(128)])(
		'preserves safe request IDs at the length bounds: %s',
		(request_id) => {
			const result = {};
			set_response_metadata(result, { request_id });
			expect(get_response_metadata(result)).toEqual({ request_id });
		},
	);

	it.each([
		'',
		'a'.repeat(129),
		'leading space',
		'request\n',
		'Bearer private-canary',
		'https://private-canary.test/?token=secret',
		'private.canary',
		'ｒequest',
		null,
		123,
		{ private_canary: true },
	])('omits unsafe request IDs: %o', (request_id) => {
		const result = {};
		set_response_metadata(result, { request_id });
		expect(get_response_metadata(result)).toBeUndefined();
	});

	it('associates a request ID without mutating the legacy result', () => {
		const result = Object.freeze([{ title: 'Evidence' }]);
		const legacy_json = JSON.stringify(result);
		const legacy_keys = Reflect.ownKeys(result);

		set_response_metadata(result, { request_id: 'request-123_abc' });

		expect(get_response_metadata(result)).toEqual({
			request_id: 'request-123_abc',
		});
		expect(JSON.stringify(result)).toBe(legacy_json);
		expect(Reflect.ownKeys(result)).toEqual(legacy_keys);
		expect(get_response_metadata(result[0])).toBeUndefined();
		expect(get_response_metadata([])).toBeUndefined();
	});
});

describe('P2 metadata provenance', () => {
	it.each([0, 2.5])(
		'captures finite Exa USD without inventing credits: %s',
		(usd) => {
			const result: unknown[] = [];
			set_response_metadata(
				result,
				{
					requestId: 'safe-id',
					costDollars: { total: usd, header: 'private' },
					usage: { credits: 42 },
				},
				'exa',
			);
			expect(
				request_metadata(result, 'exa', 'search', 3),
			).toMatchObject({
				request_id: 'safe-id',
				usage: { usd },
				usage_source: 'provider_reported',
				usage_scope: 'request',
				elapsed_ms: 3,
			});
			expect(
				JSON.stringify(request_metadata(result, 'exa', 'search', 3)),
			).not.toContain('private');
		},
	);
	it.each(['1', -1, Infinity, NaN, null, {}, []])(
		'does not coerce malformed Exa costs: %o',
		(total) => {
			const result = {};
			set_response_metadata(
				result,
				{ costDollars: { total } },
				'exa',
			);
			expect(
				request_metadata(result, 'exa', 'search', 1),
			).toMatchObject({
				usage: null,
				usage_source: 'unknown',
				usage_scope: 'unknown',
			});
		},
	);
	it('reports a cached replay as unpaid, keeping the other provenance', () => {
		const result: unknown[] = [];
		set_response_metadata(
			result,
			{ requestId: 'safe-id', costDollars: { total: 0.007 } },
			'exa',
		);
		mark_response_cached(result);
		expect(get_response_metadata(result)).toEqual({
			request_id: 'safe-id',
			cached: true,
		});
		expect(
			request_metadata(result, 'exa', 'search', 1),
		).toMatchObject({
			request_id: 'safe-id',
			cached: true,
			usage: null,
			usage_source: 'cache',
			usage_scope: 'unknown',
		});
		// Marking a result that never carried metadata is still a cache hit.
		const bare = {};
		mark_response_cached(bare);
		expect(request_metadata(bare, 'exa', 'search', 1)).toMatchObject({
			usage: null,
			usage_source: 'cache',
		});
	});
	it('treats repeated Agent observations as job usage, not additional charges', () => {
		const result = {};
		set_response_job(result, {
			id: 'safe-id',
			state: 'running',
			partial: false,
			resumable: true,
		});
		set_response_metadata(
			result,
			{ creditsUsed: 0 },
			'firecrawl_agent',
		);
		expect(
			request_metadata(result, 'firecrawl_agent', 'status', 0),
		).toMatchObject({
			usage: { credits: 0 },
			usage_scope: 'job',
			job: { state: 'running' },
		});
		expect(
			request_metadata(result, 'firecrawl_agent', 'status', 0).usage,
		).toEqual({ credits: 0 });
	});
	it.each([-1, NaN, Infinity])(
		'labels unmeasurable local elapsed time honestly: %s',
		(elapsed) => {
			expect(
				request_metadata(undefined, 'fixture', 'operation', elapsed)
					.elapsed_ms,
			).toBeNull();
		},
	);
});

describe('provider-reported usage', () => {
	it.each([
		'firecrawl_scrape',
		'firecrawl_crawl',
		'firecrawl_extract',
		'firecrawl_search',
		'firecrawl_agent',
	])('counts a numeric creditsUsed as credits for %s', (provider) => {
		const result = {};
		set_response_metadata(result, { creditsUsed: 3 }, provider);
		expect(get_response_metadata(result)?.usage).toEqual({
			credits: 3,
		});
		expect(reported_usage_unit(provider)).toBe('credits');
	});

	it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, '3', null])(
		'ignores a creditsUsed of %o',
		(creditsUsed) => {
			const result = {};
			set_response_metadata(
				result,
				{ creditsUsed },
				'firecrawl_scrape',
			);
			expect(get_response_metadata(result)).toBeUndefined();
		},
	);

	it('reads usage only where a provider family reports it', () => {
		const result = {};
		set_response_metadata(result, { creditsUsed: 3 }, 'brave');
		expect(get_response_metadata(result)).toBeUndefined();
		expect(reported_usage_unit('exa_answer')).toBe('usd');
		expect(reported_usage_unit('tavily_research')).toBe('credits');
		expect(reported_usage_unit('context_dev')).toBe('credits');
		expect(reported_usage_unit('brave_answers')).toBe('usd');
		for (const provider of [
			'brave',
			'you',
			'linkup',
			'github',
			'searxng',
		])
			expect(reported_usage_unit(provider)).toBeUndefined();
	});
});

describe('assembled results', () => {
	type Part = 'real' | 'cached' | 'failed' | 'unpriced';
	const part = (kind: Part) => {
		const value = {};
		if (kind === 'failed') return value;
		set_response_metadata(
			value,
			kind === 'unpriced'
				? { request_id: 'req-unpriced' }
				: { creditsUsed: 2 },
			'firecrawl',
		);
		if (kind === 'cached') mark_response_cached(value);
		return value;
	};
	const merged = (kinds: Part[]) => {
		const result = {};
		merge_response_metadata(result, kinds.map(part));
		return result;
	};

	it.each([
		['every part was real and priced', ['real', 'real'], false, 4],
		['a part was replayed', ['real', 'cached'], true, 2],
		[
			'a part failed and reported nothing',
			['real', 'failed'],
			true,
			2,
		],
		['a part reported no usage', ['real', 'unpriced'], true, 2],
		[
			'no part reported anything',
			['failed', 'failed'],
			true,
			undefined,
		],
		[
			'every part was replayed',
			['cached', 'cached'],
			false,
			undefined,
		],
	] as const)(
		'when %s, sums the real usage and says whether it is partial',
		(_, kinds, partial, credits) => {
			const result = merged([...kinds]);
			expect(usage_is_partial(result)).toBe(partial);
			expect(get_response_metadata(result)?.usage).toEqual(
				credits === undefined ? undefined : { credits },
			);
		},
	);

	it('keeps the mark internal, out of the metadata clients see', () => {
		const result = merged(['real', 'cached']);
		expect(get_response_metadata(result)).toEqual({
			usage: { credits: 2 },
		});
		expect(
			request_metadata(result, 'firecrawl', 'scrape', 5),
		).not.toHaveProperty('partial');
	});

	it('carries the mark through nesting and copies, and clears it on a whole merge', () => {
		const outer = {};
		merge_response_metadata(outer, [
			merged(['real', 'failed']),
			part('real'),
		]);
		expect(usage_is_partial(outer)).toBe(true);
		const copy = {};
		copy_response_metadata(outer, copy);
		expect(usage_is_partial(copy)).toBe(true);
		merge_response_metadata(outer, [part('real'), part('real')]);
		expect(usage_is_partial(outer)).toBe(false);
		expect(usage_is_partial({})).toBe(false);
	});
});
