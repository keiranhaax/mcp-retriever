import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { config } from '../../../config/env.js';
import { run_with_request_context } from '../../../common/request_context.js';
import { GitHubSearchProvider } from './index.js';

const previous = { ...config.search.github };
const provider = new GitHubSearchProvider();
const send = vi.fn();
beforeEach(() => {
	config.search.github.api_key = 'github-test-key';
	config.search.github.base_url =
		'https://github.example.test/api/v3';
	vi.stubGlobal('fetch', send);
	send
		.mockReset()
		.mockImplementation(async () => Response.json({ items: [] }));
});
afterEach(() => {
	Object.assign(config.search.github, previous);
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

it('uses bounded uncached GETs for all three searches and encodes query qualifiers once', async () => {
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
	const query = 'C++ & "a#b" repo:org/repo';
	const budget = { limit: 4, used: 0 };
	await run_with_request_context(
		undefined,
		async () => {
			await provider.search_code({ query, limit: 5 });
			await provider.search_repositories({ query, sort: 'stars' });
			await provider.search_users({ query });
			await provider.search_users({ query });
		},
		{ http_budget: budget },
	);
	expect(send).toHaveBeenCalledTimes(4);
	expect(budget.used).toBe(4);
	for (const [i, [url, init]] of send.mock.calls.entries()) {
		const req = new Request(url, init);
		const target = new URL(req.url);
		expect(req.method).toBe('GET');
		expect(req.redirect).toBe('manual');
		expect(target.origin).toBe(
			config.search.github.base_url.split('/api/')[0],
		);
		expect(target.pathname).toBe(
			'/api/v3/search/' +
				['code', 'repositories', 'users', 'users'][i],
		);
		expect(Object.fromEntries(target.searchParams)).toEqual({
			q: query,
			per_page: i === 0 ? '5' : '10',
			...(i === 1 ? { sort: 'stars' } : {}),
		});
		expect(req.headers.get('authorization')).toBe(
			'Bearer github-test-key',
		);
		expect(req.headers.get('user-agent')).toBeTruthy();
		expect(req.headers.get('accept')).toBe(
			i === 0
				? 'application/vnd.github.text-match+json'
				: 'application/vnd.github+json',
		);
		expect(req.headers.get('x-github-api-version')).toBe(
			'2022-11-28',
		);
	}
});
it('applies one shared retry to a transient failure', async () => {
	send.mockImplementation(async () =>
		Response.json({}, { status: 503 }),
	);
	await expect(provider.search({ query: 'x' })).rejects.toMatchObject(
		{ details: { status: 503 } },
	);
	expect(send).toHaveBeenCalledTimes(2);
});
it.each([false, true])(
	'aborts even a stalled request (caller cancellation %s)',
	async (caller) => {
		const controller = new AbortController();
		config.search.github.timeout = caller ? 1000 : 30;
		send.mockImplementation(() => new Promise(() => {}));
		const result = run_with_request_context(controller.signal, () =>
			provider.search({ query: 'x' }),
		);
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), {
			interval: 1,
		});
		if (caller) controller.abort();
		await expect(result).rejects.toMatchObject({
			name: caller ? 'AbortError' : 'TimeoutError',
		});
		expect(send.mock.calls[0][1].signal.aborted).toBe(true);
	},
);
it.each(['primary', 'secondary', 'both', 'retry-after'])(
	'uses the right %s rate limit window',
	async (kind) => {
		const now = Date.now();
		const reset = Math.ceil(now / 1000) + 160;
		const headers: Record<string, string> = {
			'x-ratelimit-reset': String(reset),
			'x-ratelimit-remaining': kind === 'secondary' ? '9' : '0',
		};
		if (kind === 'retry-after') headers['retry-after'] = '90';
		send.mockImplementation(async () =>
			Response.json(
				{
					message:
						kind === 'primary' ? 'quota' : 'secondary rate limit',
				},
				{ status: 403, headers },
			),
		);
		const failure = await provider
			.search({ query: 'x' })
			.catch((e) => e);
		expect(failure.type).toBe('RATE_LIMIT');
		expect(send).toHaveBeenCalledTimes(1);
		const expected =
			kind === 'secondary'
				? now + 60000
				: kind === 'retry-after'
					? now + 90000
					: reset * 1000;
		expect(
			Math.abs(failure.details.reset_time.getTime() - expected),
		).toBeLessThan(1000);
	},
);
