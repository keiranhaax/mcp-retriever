import { Octokit } from 'octokit';
import * as v from 'valibot';
import { parse_provider_response } from '../../../common/provider_response.js';
import {
	combine_request_signal,
	with_abort_signal,
} from '../../../common/request_context.js';
import { retry_with_backoff } from '../../../common/retry.js';
import { retry_after_details } from '../../../common/http.js';
import {
	BaseSearchParams,
	ErrorType,
	ProviderError,
	SearchProvider,
	SearchResult,
} from '../../../common/types.js';
import { validate_api_key } from '../../../common/validation.js';
import { config } from '../../../config/env.js';

const github_code_item_schema = v.object({
	name: v.string(),
	path: v.string(),
	html_url: v.string(),
	score: v.nullish(v.number()),
	repository: v.object({
		full_name: v.string(),
		html_url: v.string(),
	}),
	text_matches: v.nullish(
		v.array(
			v.object({
				fragment: v.nullish(v.string()),
			}),
		),
	),
});

const github_repository_item_schema = v.object({
	full_name: v.string(),
	html_url: v.string(),
	description: v.nullish(v.string()),
	stargazers_count: v.number(),
	forks_count: v.number(),
	pushed_at: v.nullish(v.string()),
	language: v.nullish(v.string()),
	score: v.nullish(v.number()),
});

const github_user_item_schema = v.object({
	login: v.string(),
	html_url: v.string(),
	bio: v.nullish(v.string()),
	type: v.string(),
	score: v.nullish(v.number()),
});

const github_items_schema = v.object({ items: v.array(v.unknown()) });

/**
 * The items of a search page that match the item schema. One malformed
 * item is dropped instead of failing the page; a page with items of
 * which none is usable is still a malformed response.
 */
const parse_items = <
	const TItem extends v.BaseSchema<
		unknown,
		unknown,
		v.BaseIssue<unknown>
	>,
>(
	provider: string,
	item_schema: TItem,
	data: unknown,
): v.InferOutput<TItem>[] => {
	const { items } = parse_provider_response(
		provider,
		github_items_schema,
		data,
	);
	const parsed = items.flatMap((item) => {
		const result = v.safeParse(item_schema, item);
		return result.success ? [result.output] : [];
	});
	if (items.length > 0 && parsed.length === 0)
		parse_provider_response(
			provider,
			v.object({ items: v.array(item_schema) }),
			data,
		);
	return parsed;
};

// GitHub's secondary limits arrive as a 403 that names them. Without a
// header saying how long, its docs ask for a wait of at least a minute.
const secondary_limit_pattern =
	/secondary rate limit|abuse detection/i;
const SECONDARY_LIMIT_WAIT_MS = 60_000;

export class GitHubSearchProvider implements SearchProvider {
	name = 'github';
	description =
		'Search for code on GitHub. This is ideal for finding code examples, tracking down function definitions, or locating files with specific names or paths. Supports advanced query syntax with qualifiers like `filename:`, `path:`, `repo:`, `user:`, `language:`, and `in:file`. For example, to find a file named `settings.json` in a `.claude` directory, you could use the query: `filename:settings.json path:.claude`';

	// Main search method for code search (default behavior)
	async search(params: BaseSearchParams): Promise<SearchResult[]> {
		return this.search_code(params);
	}

	// Dedicated code search method with enhanced snippets
	async search_code(
		params: BaseSearchParams & { include_snippets?: boolean },
	): Promise<SearchResult[]> {
		const api_key = validate_api_key(
			config.search.github.api_key,
			this.name,
		);
		const signal = combine_request_signal(
			AbortSignal.timeout(config.search.github.timeout),
		);
		const octokit = new Octokit({
			auth: api_key,
			request: { signal },
			retry: { enabled: false },
			throttle: { enabled: false },
		});

		const search_request = async () => {
			try {
				// Enable text matches to get better snippets
				const response = await octokit.rest.search.code({
					q: params.query,
					per_page: params.limit ?? 10,
					// Request text matches for better snippets
					headers: {
						accept: 'application/vnd.github.v3.text-match+json',
					},
				});

				const items = parse_items(
					this.name,
					github_code_item_schema,
					response.data,
				);

				return items.map((item) => {
					// Extract better snippet from text matches
					let snippet = `No snippet available for ${item.path}`;
					if (item.text_matches && item.text_matches.length > 0) {
						// Combine multiple fragments for better context
						const fragments = item.text_matches
							.map((match) => match.fragment)
							.filter(Boolean);
						if (fragments.length > 0) {
							snippet = fragments.slice(0, 2).join(' ... ');
						}
					}

					return {
						title: `${item.repository.full_name}/${item.path}`,
						url: item.html_url,
						snippet,
						score: item.score ?? 0,
						source_provider: this.name,
						// Add metadata for better context
						metadata: {
							repository: item.repository.full_name,
							file_path: item.path,
							file_name: item.name,
							search_type: 'code',
						},
					};
				});
			} catch (error) {
				return this.handle_search_error(error);
			}
		};

		return with_abort_signal(
			() => retry_with_backoff(search_request, { signal }),
			signal,
		);
	}

	// Dedicated repository search method with enhanced metadata
	async search_repositories(
		params: BaseSearchParams & {
			sort?: 'stars' | 'forks' | 'updated';
		},
	): Promise<SearchResult[]> {
		const api_key = validate_api_key(
			config.search.github.api_key,
			this.name,
		);
		const signal = combine_request_signal(
			AbortSignal.timeout(config.search.github.timeout),
		);
		const octokit = new Octokit({
			auth: api_key,
			request: { signal },
			retry: { enabled: false },
			throttle: { enabled: false },
		});

		const search_request = async () => {
			try {
				const response = await octokit.rest.search.repos({
					q: params.query,
					per_page: params.limit ?? 10,
					sort: params.sort,
				});

				const items = parse_items(
					this.name,
					github_repository_item_schema,
					response.data,
				);

				return items.map((item) => {
					// Create richer description
					let snippet =
						item.description ?? 'No description available.';
					if (item.language) {
						snippet += ` • Language: ${item.language}`;
					}
					snippet += ` • ⭐ ${item.stargazers_count} • 🍴 ${item.forks_count}`;

					return {
						title: item.full_name,
						url: item.html_url,
						snippet,
						score: item.score ?? 0,
						source_provider: this.name,
						metadata: {
							repository: item.full_name,
							language: item.language,
							stars: item.stargazers_count,
							forks: item.forks_count,
							last_push: item.pushed_at,
							search_type: 'repository',
						},
					};
				});
			} catch (error) {
				return this.handle_search_error(error);
			}
		};

		return with_abort_signal(
			() => retry_with_backoff(search_request, { signal }),
			signal,
		);
	}

	// Alias for backward compatibility
	async repository_search(
		params: BaseSearchParams & {
			sort?: 'stars' | 'forks' | 'updated';
		},
	): Promise<SearchResult[]> {
		return this.search_repositories(params);
	}

	// User search method
	async search_users(
		params: BaseSearchParams,
	): Promise<SearchResult[]> {
		const api_key = validate_api_key(
			config.search.github.api_key,
			this.name,
		);
		const signal = combine_request_signal(
			AbortSignal.timeout(config.search.github.timeout),
		);
		const octokit = new Octokit({
			auth: api_key,
			request: { signal },
			retry: { enabled: false },
			throttle: { enabled: false },
		});

		const search_request = async () => {
			try {
				const response = await octokit.rest.search.users({
					q: params.query,
					per_page: params.limit ?? 10,
				});

				const items = parse_items(
					this.name,
					github_user_item_schema,
					response.data,
				);

				return items.map((user) => ({
					title: user.login,
					url: user.html_url,
					snippet:
						user.bio ?? `GitHub user: ${user.login} • ${user.type}`,
					score: user.score ?? 0,
					source_provider: this.name,
					metadata: {
						username: user.login,
						user_type: user.type,
						search_type: 'user',
					},
				}));
			} catch (error) {
				return this.handle_search_error(error);
			}
		};

		return with_abort_signal(
			() => retry_with_backoff(search_request, { signal }),
			signal,
		);
	}

	// Centralized error handling
	private handle_search_error(error: unknown): never {
		if (error instanceof ProviderError) throw error;

		const status =
			error &&
			typeof error === 'object' &&
			'status' in error &&
			typeof error.status === 'number'
				? error.status
				: 500;
		const response =
			error && typeof error === 'object' && 'response' in error
				? error.response
				: undefined;
		const headers =
			response &&
			typeof response === 'object' &&
			'headers' in response &&
			response.headers &&
			typeof response.headers === 'object'
				? (response.headers as Record<string, unknown>)
				: {};
		const data =
			response && typeof response === 'object' && 'data' in response
				? response.data
				: undefined;
		// Only the structured message is read, never a raw body.
		const message =
			data &&
			typeof data === 'object' &&
			'message' in data &&
			typeof data.message === 'string'
				? data.message
				: '';
		const secondary_limit =
			status === 403 && secondary_limit_pattern.test(message);
		const quota_spent = headers['x-ratelimit-remaining'] === '0';
		const retry_after = headers['retry-after'];
		const reset = headers['x-ratelimit-reset'];
		// x-ratelimit-reset is the primary window's reset; it only says
		// when to retry a secondary limit once that quota is spent too.
		const header_details =
			typeof retry_after === 'string'
				? retry_after_details(retry_after)
				: typeof reset === 'string' &&
					  /^\d+$/.test(reset) &&
					  (quota_spent || !secondary_limit)
					? retry_after_details(reset, 0)
					: {};
		const reset_details =
			secondary_limit &&
			!header_details.reset_time &&
			header_details.retryable !== false
				? {
						reset_time: new Date(
							Date.now() + SECONDARY_LIMIT_WAIT_MS,
						),
					}
				: header_details;
		if (
			status === 429 ||
			(status === 403 &&
				(retry_after !== undefined || quota_spent || secondary_limit))
		) {
			throw new ProviderError(
				ErrorType.RATE_LIMIT,
				'GitHub API rate limit exceeded',
				this.name,
				{
					status,
					...reset_details,
				},
			);
		}
		switch (status) {
			case 401:
				throw new ProviderError(
					ErrorType.API_ERROR,
					'Invalid or unauthorized GitHub API key',
					this.name,
					{ status },
				);
			case 403:
				// Not a rate limit (handled above): the token lacks the
				// scope or access this search needs.
				throw new ProviderError(
					ErrorType.ENTITLEMENT_REQUIRED,
					'API key does not have access to this endpoint',
					this.name,
					{ status },
				);
			case 422:
				throw new ProviderError(
					ErrorType.INVALID_INPUT,
					'Invalid GitHub search query',
					this.name,
					{ status },
				);

			default:
				throw new ProviderError(
					ErrorType.PROVIDER_ERROR,
					'GitHub API error',
					this.name,
					{ status },
				);
		}
	}
}

// Export the provider instance
export const github_search_provider = new GitHubSearchProvider();
