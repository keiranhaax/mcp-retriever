import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../../../config/env.js';

// Plain functions, not vi.fn(): see firecrawl_utils.property.test.ts.
const octokit = vi.hoisted(() => ({
	impl: (async () => ({
		data: { items: [] },
	})) as () => Promise<unknown>,
	calls: 0,
}));
vi.mock('octokit', () => ({
	Octokit: class {
		rest = {
			search: {
				code: () => {
					octokit.calls++;
					return octokit.impl();
				},
				repos: () => {
					octokit.calls++;
					return octokit.impl();
				},
				users: () => {
					octokit.calls++;
					return octokit.impl();
				},
			},
		};
	},
}));

import { GitHubSearchProvider } from './index.js';

// Property tests for c05d136 (cosmetic GitHub fields optional with
// safe defaults; one malformed item must not fail a page) and 70d3f50
// (a GitHub secondary-limit 403 is a rate limit, not an entitlement
// error).

const previous_api_key = config.search.github.api_key;
const text = fc.string({ unit: 'binary', maxLength: 24 });
const maybe = <T>(arbitrary: fc.Arbitrary<T>) =>
	fc.oneof(arbitrary, fc.constant(null), fc.constant(undefined));

const code_item = fc.record(
	{
		name: text,
		path: text,
		html_url: fc.webUrl(),
		score: maybe(fc.double({ noNaN: true, noDefaultInfinity: true })),
		repository: fc.record({ full_name: text, html_url: fc.webUrl() }),
		text_matches: maybe(
			fc.array(fc.record({ fragment: maybe(text) }), {
				maxLength: 3,
			}),
		),
	},
	{ requiredKeys: ['name', 'path', 'html_url', 'repository'] },
);
const repo_item = fc.record(
	{
		full_name: text,
		html_url: fc.webUrl(),
		description: maybe(text),
		stargazers_count: fc.nat(),
		forks_count: fc.nat(),
		pushed_at: maybe(text),
		language: maybe(text),
		score: maybe(fc.double({ noNaN: true, noDefaultInfinity: true })),
	},
	{
		requiredKeys: [
			'full_name',
			'html_url',
			'stargazers_count',
			'forks_count',
		],
	},
);
// Anything that is not a valid item: arbitrary JSON, never an object
// with the required keys.
const garbage = fc
	.jsonValue()
	.filter(
		(value) =>
			value === null ||
			typeof value !== 'object' ||
			Array.isArray(value) ||
			!('html_url' in value),
	);

describe('GitHub search item validation (c05d136)', () => {
	beforeEach(() => {
		octokit.calls = 0;
		config.search.github.api_key = 'github-test-key';
	});
	afterEach(() => {
		config.search.github.api_key = previous_api_key;
	});

	it('returns exactly the valid code items, in order, however many malformed ones surround them', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.oneof(code_item, garbage), { maxLength: 8 }),
				async (items) => {
					octokit.impl = async () => ({ data: { items } });
					const valid = items.filter(
						(item) =>
							item !== null &&
							typeof item === 'object' &&
							'repository' in item &&
							'path' in item,
					) as Array<{ html_url: string }>;
					const outcome = await new GitHubSearchProvider()
						.search({ query: 'q' })
						.then(
							(value) => ({ value }),
							(error: unknown) => ({ error }),
						);
					if (items.length > 0 && valid.length === 0) {
						expect(outcome).toMatchObject({
							error: {
								type: 'PROVIDER_ERROR',
								details: { retryable: false },
							},
						});
					} else {
						const { value } = outcome as {
							value: Array<{
								url: string;
								snippet: string;
								score: number;
							}>;
						};
						expect(value.map((entry) => entry.url)).toEqual(
							valid.map((item) => item.html_url),
						);
						for (const entry of value) {
							expect(typeof entry.snippet).toBe('string');
							expect(Number.isFinite(entry.score)).toBe(true);
						}
					}
				},
			),
			{ numRuns: 100 },
		);
	});

	it('maps a repository item whichever of description, language, pushed_at and score is null or missing', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(repo_item, { maxLength: 6 }),
				async (items) => {
					octokit.impl = async () => ({ data: { items } });
					const found =
						await new GitHubSearchProvider().search_repositories({
							query: 'q',
						});
					expect(found.map((entry) => entry.title)).toEqual(
						items.map((item) => item.full_name),
					);
					for (const entry of found)
						expect(entry.snippet).toMatch(/⭐ \d+/);
				},
			),
			{ numRuns: 100 },
		);
	});
});

describe('GitHub error classification (70d3f50)', () => {
	beforeEach(() => {
		octokit.calls = 0;
		config.search.github.api_key = 'github-test-key';
		// No backoff jitter: a retried rate limit must not slow the run.
		vi.spyOn(Math, 'random').mockReturnValue(0);
	});
	afterEach(() => {
		config.search.github.api_key = previous_api_key;
		vi.restoreAllMocks();
	});

	it('403 is a rate limit exactly when GitHub says so (secondary-limit text, retry-after, spent quota); 429 always is; anything else keeps its own class', async () => {
		const message = fc.constantFrom(
			'You have exceeded a secondary rate limit. Please wait.',
			'You have triggered an abuse detection mechanism.',
			'Resource not accessible by personal access token',
			'Bad credentials',
			'',
		);
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					{ weight: 4, arbitrary: fc.constant(403) },
					{
						weight: 2,
						arbitrary: fc.constantFrom(401, 404, 422, 429, 500, 502),
					},
				),
				message,
				fc.constantFrom(undefined, '0', '17'),
				fc.constantFrom(undefined, '120'),
				async (status, text_message, remaining, retry_after) => {
					const headers: Record<string, string> = {};
					if (remaining !== undefined)
						headers['x-ratelimit-remaining'] = remaining;
					if (retry_after !== undefined)
						headers['retry-after'] = retry_after;
					octokit.impl = async () => {
						throw Object.assign(new Error('octokit'), {
							status,
							response: { headers, data: { message: text_message } },
						});
					};
					const error = await new GitHubSearchProvider()
						.search({ query: 'q' })
						.then(
							() => undefined,
							(caught: {
								type: string;
								details?: { status?: number };
							}) => caught,
						);
					const secondary =
						/secondary rate limit|abuse detection/i.test(
							text_message,
						);
					const limited =
						status === 429 ||
						(status === 403 &&
							(retry_after !== undefined ||
								remaining === '0' ||
								secondary));
					expect(error).toBeDefined();
					if (limited) expect(error!.type).toBe('RATE_LIMIT');
					else if (status === 403)
						expect(error!.type).toBe('ENTITLEMENT_REQUIRED');
					else if (status === 401)
						expect(error!.type).toBe('API_ERROR');
					else if (status === 422)
						expect(error!.type).toBe('INVALID_INPUT');
					else expect(error!.type).toBe('PROVIDER_ERROR');
					expect(error!.details?.status).toBe(status);
				},
			),
			{ numRuns: 200 },
		);
	});
});
