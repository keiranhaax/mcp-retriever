import * as v from 'valibot';
import { input_error } from '../../../common/errors.js';
import { parse_provider_response } from '../../../common/provider_response.js';
import { retry_with_backoff } from '../../../common/retry.js';
import {
	http_json,
	retry_after_details,
} from '../../../common/http.js';
import { mark_provider_partial } from '../../../common/response_metadata.js';
import {
	BaseSearchParams,
	ErrorType,
	ProviderError,
	SearchProvider,
	SearchResult,
} from '../../../common/types.js';
import { validate_api_key } from '../../../common/validation.js';
import { config } from '../../../config/env.js';
import { read_pinned_file, type FileRequest } from './pinned.js';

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

// A property of an unknown value, or undefined when it is no object.
const field = (value: unknown, key: string): unknown =>
	value && typeof value === 'object'
		? (value as Record<string, unknown>)[key]
		: undefined;

export class GitHubSearchProvider implements SearchProvider {
	name = 'github';
	description =
		'Search for code on GitHub. This is ideal for finding code examples, tracking down function definitions, or locating files with specific names or paths. Supports advanced query syntax with qualifiers like `filename:`, `path:`, `repo:`, `user:`, `language:`, and `in:file`. For example, to find a file named `settings.json` in a `.claude` directory, you could use the query: `filename:settings.json path:.claude`';

	async search(params: BaseSearchParams): Promise<SearchResult[]> {
		return this.search_code(params);
	}

	private request_options(
		kind: 'code' | 'repositories' | 'users' | 'file',
	) {
		const api_key = validate_api_key(
			config.search.github.api_key,
			this.name,
		);
		return {
			headers: {
				Authorization: `Bearer ${api_key}`,
				Accept:
					kind === 'code'
						? 'application/vnd.github.text-match+json'
						: 'application/vnd.github+json',
				'User-Agent': 'mcp-retriever',
				'X-GitHub-Api-Version': '2022-11-28',
			},
			on_http_error: (res: Response, body: unknown) => {
				if (
					kind === 'file' &&
					(res.status === 404 || res.status === 422)
				)
					throw input_error(
						'GitHub repository, revision or file unavailable',
						this.name,
						{ status: res.status },
					);
				return this.handle_github_error(res, body);
			},
		};
	}

	async read_file(params: FileRequest) {
		return read_pinned_file(params, {
			...this.request_options('file'),
			on_success_headers: (headers) => this.check_rate_limit(headers),
		});
	}

	// One authenticated, deadline-bound, retried search call.
	private async run_search<T>(
		kind: 'code' | 'repositories' | 'users',
		params: BaseSearchParams & { sort?: string },
		item_schema: v.GenericSchema<unknown, T>,
		to_result: (item: T) => SearchResult,
	): Promise<SearchResult[]> {
		const options = this.request_options(kind);
		const query = new URLSearchParams({
			q: params.query,
			per_page: String(params.limit ?? 10),
		});
		if (kind === 'repositories' && params.sort)
			query.set('sort', params.sort);
		const url = `${config.search.github.base_url}/search/${kind}?${query}`;
		return retry_with_backoff(
			async () => {
				const data = await http_json<unknown>(
					this.name,
					url,
					options,
				);
				const results = parse_items(this.name, item_schema, data).map(
					to_result,
				);
				if (field(data, 'incomplete_results') === true)
					mark_provider_partial(results);
				return results;
			},
			{ signal: AbortSignal.timeout(config.search.github.timeout) },
		);
	}

	// Code search, with text matches for better snippets
	async search_code(
		params: BaseSearchParams & { include_snippets?: boolean },
	): Promise<SearchResult[]> {
		return this.run_search(
			'code',
			params,
			github_code_item_schema,
			(item) => {
				// Combine multiple fragments for better context
				const fragments = (item.text_matches ?? [])
					.map((match) => match.fragment)
					.filter(Boolean);
				return {
					title: `${item.repository.full_name}/${item.path}`,
					url: item.html_url,
					snippet: fragments.length
						? fragments.slice(0, 2).join(' ... ')
						: `No snippet available for ${item.path}`,
					score: item.score ?? 0,
					source_provider: this.name,
					metadata: {
						repository: item.repository.full_name,
						file_path: item.path,
						file_name: item.name,
						search_type: 'code',
					},
				};
			},
		);
	}

	async search_repositories(
		params: BaseSearchParams & {
			sort?: 'stars' | 'forks' | 'updated';
		},
	): Promise<SearchResult[]> {
		return this.run_search(
			'repositories',
			params,
			github_repository_item_schema,
			(item) => {
				const language = item.language
					? ` • Language: ${item.language}`
					: '';
				return {
					title: item.full_name,
					url: item.html_url,
					snippet: `${item.description ?? 'No description available.'}${language} • ⭐ ${item.stargazers_count} • 🍴 ${item.forks_count}`,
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
			},
		);
	}

	async search_users(
		params: BaseSearchParams,
	): Promise<SearchResult[]> {
		return this.run_search(
			'users',
			params,
			github_user_item_schema,
			(user) => ({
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
			}),
		);
	}

	// A successful lookup can spend the last request before the file GET.
	private check_rate_limit(
		headers: Headers,
		status?: number,
		body?: unknown,
	): void {
		const message = field(body, 'message');
		const secondary_limit =
			status === 403 &&
			typeof message === 'string' &&
			secondary_limit_pattern.test(message);
		const quota_spent = headers.get('x-ratelimit-remaining') === '0';
		const retry_after = headers.get('retry-after');
		const reset = headers.get('x-ratelimit-reset');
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
			(status === undefined && quota_spent) ||
			status === 429 ||
			(status === 403 &&
				(retry_after !== null || quota_spent || secondary_limit))
		) {
			throw new ProviderError(
				ErrorType.RATE_LIMIT,
				'GitHub API rate limit exceeded',
				this.name,
				{
					...(status !== undefined && { status }),
					...reset_details,
				},
			);
		}
	}

	private handle_github_error(
		{ status, headers }: Response,
		body: unknown,
	): never {
		this.check_rate_limit(headers, status, body);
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
