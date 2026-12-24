import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { provider_partial } from '../../../common/response_metadata.js';
import { config } from '../../../config/env.js';

const code_mock = vi.fn();
const repos_mock = vi.fn();
const users_mock = vi.fn();

import { GitHubSearchProvider } from './index.js';

const previous_api_key = config.search.github.api_key;

describe('GitHubSearchProvider response validation', () => {
	beforeEach(() => {
		vi.stubGlobal('fetch', async (url: string) => {
			const route = new URL(url).pathname;
			const request =
				route === '/search/code'
					? code_mock
					: route === '/search/repositories'
						? repos_mock
						: users_mock;
			return Response.json((await request()).data);
		});
		code_mock.mockReset();
		repos_mock.mockReset();
		users_mock.mockReset();
		config.search.github.api_key = 'github-test-key';
	});

	afterEach(() => {
		config.search.github.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('accepts valid code, repository, and user envelopes', async () => {
		code_mock.mockResolvedValue({
			data: {
				items: [
					{
						name: 'index.ts',
						path: 'src/index.ts',
						html_url:
							'https://github.com/acme/repo/blob/main/src/index.ts',
						score: 1,
						repository: {
							full_name: 'acme/repo',
							html_url: 'https://github.com/acme/repo',
						},
					},
				],
			},
		});
		repos_mock.mockResolvedValue({
			data: {
				items: [
					{
						full_name: 'acme/repo',
						html_url: 'https://github.com/acme/repo',
						description: null,
						stargazers_count: 10,
						forks_count: 2,
						pushed_at: '2026-01-01T00:00:00Z',
						language: null,
						score: 1,
					},
				],
			},
		});
		users_mock.mockResolvedValue({
			data: {
				items: [
					{
						login: 'octocat',
						html_url: 'https://github.com/octocat',
						type: 'User',
						score: 1,
					},
				],
			},
		});

		const provider = new GitHubSearchProvider();
		await expect(
			provider.search_code({ query: 'code' }),
		).resolves.toHaveLength(1);
		await expect(
			provider.search_repositories({ query: 'repo' }),
		).resolves.toHaveLength(1);
		await expect(
			provider.search_users({ query: 'user' }),
		).resolves.toHaveLength(1);
	});

	it.each([
		[true, true],
		[false, false],
		[undefined, false],
		['true', false],
	])(
		'marks every search list when incomplete_results is %j',
		async (incomplete_results, partial) => {
			const data = { items: [], total_count: 0, incomplete_results };
			for (const mock of [code_mock, repos_mock, users_mock])
				mock.mockResolvedValue({ data });
			const provider = new GitHubSearchProvider();
			for (const results of [
				await provider.search_code({ query: 'q' }),
				await provider.search_repositories({ query: 'q' }),
				await provider.search_users({ query: 'q' }),
			]) {
				expect(results).toEqual([]);
				expect(provider_partial(results)).toBe(partial);
			}
			// A timed-out search is reported, never repeated.
			expect(code_mock).toHaveBeenCalledTimes(1);
		},
	);

	it('defaults score to 0 when omitted or null', async () => {
		code_mock.mockResolvedValue({
			data: {
				items: [
					{
						name: 'index.ts',
						path: 'src/index.ts',
						html_url:
							'https://github.com/acme/repo/blob/main/src/index.ts',
						repository: {
							full_name: 'acme/repo',
							html_url: 'https://github.com/acme/repo',
						},
					},
				],
			},
		});
		repos_mock.mockResolvedValue({
			data: {
				items: [
					{
						full_name: 'acme/repo',
						html_url: 'https://github.com/acme/repo',
						description: null,
						stargazers_count: 10,
						forks_count: 2,
						pushed_at: '2026-01-01T00:00:00Z',
						language: null,
						score: null,
					},
				],
			},
		});
		users_mock.mockResolvedValue({
			data: {
				items: [
					{
						login: 'octocat',
						html_url: 'https://github.com/octocat',
						type: 'User',
					},
				],
			},
		});

		const provider = new GitHubSearchProvider();
		await expect(
			provider.search_code({ query: 'code' }),
		).resolves.toMatchObject([{ score: 0 }]);
		await expect(
			provider.search_repositories({ query: 'repo' }),
		).resolves.toMatchObject([{ score: 0 }]);
		await expect(
			provider.search_users({ query: 'user' }),
		).resolves.toMatchObject([{ score: 0 }]);
	});

	it.each([
		[
			'code',
			() => new GitHubSearchProvider().search_code({ query: 'code' }),
			code_mock,
		],
		[
			'repositories',
			() =>
				new GitHubSearchProvider().search_repositories({
					query: 'repo',
				}),
			repos_mock,
		],
		[
			'users',
			() =>
				new GitHubSearchProvider().search_users({ query: 'user' }),
			users_mock,
		],
	] as const)(
		'rejects a malformed %s envelope as a provider error',
		async (_name, call, mock) => {
			mock.mockResolvedValue({
				data: { items: { unexpected: true } },
			});

			await expect(call()).rejects.toMatchObject({
				type: 'PROVIDER_ERROR',
				provider: 'github',
				message: 'Malformed github response',
			});
			expect(mock).toHaveBeenCalledTimes(1);
		},
	);

	it('accepts null optional text fields', async () => {
		repos_mock.mockResolvedValue({
			data: {
				items: [
					{
						full_name: 'a/b',
						html_url: 'https://github.com/a/b',
						description: null,
						stargazers_count: 1,
						forks_count: 0,
						pushed_at: null,
						language: null,
						score: 1,
					},
				],
			},
		});
		code_mock.mockResolvedValue({
			data: {
				items: [
					{
						name: 'index.ts',
						path: 'src/index.ts',
						html_url:
							'https://github.com/acme/repo/blob/main/src/index.ts',
						repository: {
							full_name: 'acme/repo',
							html_url: 'https://github.com/acme/repo',
						},
						text_matches: [{ fragment: null }],
					},
				],
			},
		});
		const provider = new GitHubSearchProvider();
		await expect(
			provider.search_repositories({ query: 'repo' }),
		).resolves.toMatchObject([
			{
				title: 'a/b',
				snippet: expect.stringContaining('No description available.'),
				metadata: { last_push: null, language: null },
			},
		]);
		await expect(
			provider.search_code({ query: 'code' }),
		).resolves.toMatchObject([
			{ snippet: 'No snippet available for src/index.ts' },
		]);
	});

	it('keeps the valid items when one item is malformed', async () => {
		repos_mock.mockResolvedValue({
			data: {
				items: [
					{ full_name: 'broken', stargazers_count: 'many' },
					{
						full_name: 'c/d',
						html_url: 'https://github.com/c/d',
						description: 'ok',
						stargazers_count: 1,
						forks_count: 0,
						pushed_at: '2024-01-01T00:00:00Z',
						language: 'TS',
						score: 1,
					},
				],
			},
		});
		const results =
			await new GitHubSearchProvider().search_repositories({
				query: 'repo',
			});
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({ title: 'c/d' });
	});

	it('still rejects a page whose every item is malformed', async () => {
		users_mock.mockResolvedValue({
			data: { items: [{ login: 1 }, { html_url: null }] },
		});
		await expect(
			new GitHubSearchProvider().search_users({ query: 'user' }),
		).rejects.toMatchObject({
			type: 'PROVIDER_ERROR',
			message: 'Malformed github response',
		});
		expect(users_mock).toHaveBeenCalledTimes(1);
	});
});
