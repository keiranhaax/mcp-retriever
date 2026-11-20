import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { run_with_request_context } from '../../../common/request_context.js';
import { config } from '../../../config/env.js';
import { GitHubSearchProvider } from './index.js';

const fetch_mock = vi.fn();
const previous = { ...config.search.github };
const methods = [
	'search_code',
	'search_repositories',
	'search_users',
] as const;

beforeEach(() => {
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	config.search.github.api_key = 'github-test-key';
	config.search.github.timeout = 1000;
});
afterEach(() => {
	Object.assign(config.search.github, previous);
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('GitHub actual SDK requests', () => {
	it.each([
		['retry-after', '8640000000001'],
		['retry-after', '9'.repeat(400)],
		['x-ratelimit-reset', '8640000000001'],
		['x-ratelimit-reset', '9'.repeat(400)],
	])(
		'fails closed for unrepresentable %s=%s',
		async (header, value) => {
			vi.useFakeTimers();
			vi.spyOn(Math, 'random').mockReturnValue(1);
			fetch_mock.mockImplementation(
				async () =>
					new Response('{}', {
						status: 429,
						headers: {
							'content-type': 'application/json',
							[header]: value,
						},
					}),
			);
			const pending = new GitHubSearchProvider()
				.search_code({ query: 'test' })
				.catch((error) => error);
			await vi.advanceTimersByTimeAsync(500);
			expect(fetch_mock).toHaveBeenCalledTimes(1);
			expect(await pending).toMatchObject({
				type: 'RATE_LIMIT',
				details: { status: 429, retryable: false },
			});
		},
	);
	it.each([403, 429])(
		'honors Retry-After for HTTP %s without SDK retries',
		async (status) => {
			vi.useFakeTimers();
			fetch_mock.mockImplementation(
				async () =>
					new Response(
						JSON.stringify({ message: 'Rate limit exceeded' }),
						{
							status,
							headers: {
								'content-type': 'application/json',
								'retry-after': '60',
							},
						},
					),
			);
			const pending = new GitHubSearchProvider()
				.search_code({ query: 'test' })
				.catch((error) => error);
			await vi.advanceTimersByTimeAsync(500);
			const error = await pending;
			expect(error).toMatchObject({
				type: 'RATE_LIMIT',
				details: { status, reset_time: expect.any(Date) },
			});
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);
	it('does not leak GitHub response messages and keeps HTTP status', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({ message: 'private query sentinel' }),
				{
					status: 422,
					headers: { 'content-type': 'application/json' },
				},
			),
		);
		const error = await new GitHubSearchProvider()
			.search_code({ query: 'test' })
			.catch((error) => error);
		expect(error).toMatchObject({
			type: 'INVALID_INPUT',
			details: { status: 422 },
		});
		expect(error.message).not.toContain('private query sentinel');
		expect(JSON.stringify(error.details)).not.toContain(
			'private query sentinel',
		);
	});
	it.each(['hung request', 'retry wait'])(
		'enforces the whole-call deadline during a %s',
		async (mode) => {
			vi.useFakeTimers();
			config.search.github.timeout = 100;
			vi.spyOn(Math, 'random').mockReturnValue(1);
			vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
				const controller = new AbortController();
				setTimeout(
					() =>
						controller.abort(
							new DOMException('Timed out', 'TimeoutError'),
						),
					ms,
				);
				return controller.signal;
			});
			fetch_mock.mockImplementation(() =>
				mode === 'hung request'
					? new Promise(() => {})
					: Promise.resolve(
							new Response('{}', {
								status: 503,
								headers: { 'content-type': 'application/json' },
							}),
						),
			);
			let settled = false;
			const pending = new GitHubSearchProvider()
				.search_code({ query: 'test' })
				.catch((error) => {
					settled = true;
					return error;
				});
			await vi.advanceTimersByTimeAsync(110);
			expect(settled).toBe(true);
			await expect(pending).resolves.toMatchObject({
				name: 'TimeoutError',
			});
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);
	it('bounds actual HTTP attempts to the shared retry budget', async () => {
		vi.useFakeTimers();
		vi.spyOn(Math, 'random').mockReturnValue(1);
		config.search.github.timeout = 120000;
		fetch_mock.mockImplementation(
			async () =>
				new Response(
					JSON.stringify({ message: 'Service unavailable' }),
					{
						status: 503,
						headers: { 'content-type': 'application/json' },
					},
				),
		);
		const pending = new GitHubSearchProvider()
			.search_code({ query: 'test' })
			.catch((error) => error);
		await vi.advanceTimersByTimeAsync(100000);
		await expect(pending).resolves.toMatchObject({
			provider: 'github',
		});
		expect(fetch_mock).toHaveBeenCalledTimes(2);
	});
	it.each(methods)(
		'%s receives a configured deadline and caller cancellation',
		async (method) => {
			fetch_mock.mockImplementation(
				async () =>
					new Response(JSON.stringify({ items: [] }), {
						headers: { 'content-type': 'application/json' },
					}),
			);
			const caller = new AbortController();
			const timeout_spy = vi.spyOn(AbortSignal, 'timeout');
			await run_with_request_context(caller.signal, () =>
				new GitHubSearchProvider()[method]({ query: 'C++' }),
			);
			expect(timeout_spy).toHaveBeenCalledWith(1000);
			const signal = fetch_mock.mock.calls[0][1].signal;
			expect(signal).toBeInstanceOf(AbortSignal);
			caller.abort();
			expect(signal.aborted).toBe(true);
		},
	);
});

describe('GitHub secondary rate limits', () => {
	const forbidden = (
		message: string,
		headers: Record<string, string> = {},
	) =>
		fetch_mock.mockImplementation(
			async () =>
				new Response(JSON.stringify({ message }), {
					status: 403,
					headers: { 'content-type': 'application/json', ...headers },
				}),
		);

	it.each([
		'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
		'You have triggered an abuse detection mechanism. Please wait a few minutes before you try again.',
	])(
		'reads a 403 without headers as a rate limit: %s',
		async (message) => {
			forbidden(message);
			const before = Date.now();
			const error = await new GitHubSearchProvider()
				.search_code({ query: 'test' })
				.catch((failure) => failure);
			expect(error).toMatchObject({
				type: 'RATE_LIMIT',
				details: { status: 403, reset_time: expect.any(Date) },
			});
			const wait = error.details.reset_time.getTime() - before;
			expect(wait).toBeGreaterThanOrEqual(60_000);
			expect(wait).toBeLessThan(61_000);
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);

	it('waits a minute, not for the primary window, while quota remains', async () => {
		const epoch = Math.floor(Date.now() / 1000) + 3000;
		forbidden('You have exceeded a secondary rate limit.', {
			'x-ratelimit-remaining': '4000',
			'x-ratelimit-reset': String(epoch),
		});
		const before = Date.now();
		const error = await new GitHubSearchProvider()
			.search_code({ query: 'test' })
			.catch((failure) => failure);
		expect(error.type).toBe('RATE_LIMIT');
		expect(error.details.reset_time.getTime() - before).toBeLessThan(
			61_000,
		);
	});

	it('keeps Retry-After for a secondary limit', async () => {
		forbidden('You have exceeded a secondary rate limit.', {
			'retry-after': '120',
		});
		const before = Date.now();
		const error = await new GitHubSearchProvider()
			.search_code({ query: 'test' })
			.catch((failure) => failure);
		expect(error.type).toBe('RATE_LIMIT');
		expect(
			error.details.reset_time.getTime() - before,
		).toBeGreaterThanOrEqual(120_000);
	});

	it('keeps a 403 without that text an entitlement error', async () => {
		forbidden('Resource not accessible by personal access token');
		const error = await new GitHubSearchProvider()
			.search_code({ query: 'test' })
			.catch((failure) => failure);
		expect(error).toMatchObject({
			type: 'ENTITLEMENT_REQUIRED',
			details: { status: 403 },
		});
		expect(error.details.reset_time).toBeUndefined();
	});
});
