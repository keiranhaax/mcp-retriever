import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../../config/env.js';
import {
	get_provider_health_snapshot,
	reset_provider_health,
} from '../provider_health.js';
import {
	initialize_github_search,
	register_github_search,
} from './github_search.js';

const previous_key = config.search.github.api_key;
const fetch_mock = vi.fn();

const register = () => {
	let handler: (input: any) => Promise<any>;
	initialize_github_search();
	register_github_search({
		tool: (_definition: unknown, callback: typeof handler) => {
			handler = callback;
		},
	} as any);
	return handler!;
};

beforeEach(() => {
	config.search.github.api_key =
		'ghp_fixturefixturefixturefixture1234';
	fetch_mock.mockReset();
	vi.stubGlobal('fetch', fetch_mock);
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
});

afterEach(() => {
	reset_provider_health();
	config.search.github.api_key = previous_key;
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it.each([undefined, 'code', 'users'] as const)(
	'refuses sort for %s search instead of ignoring it',
	async (search_type) => {
		const handler = register();
		const response = await handler({
			query: 'retriever',
			search_type,
			sort: 'stars',
		});
		expect(response.isError).toBe(true);
		expect(response.content[0].text).toContain(
			'sort is only supported for repository search',
		);
		expect(fetch_mock).not.toHaveBeenCalled();
	},
);

it.each([
	{
		status: 403,
		text: 'github error [ENTITLEMENT_REQUIRED]: API key does not have access to this endpoint',
		kind: 'entitlement',
		runtime: 'entitlement_required',
	},
	{
		status: 401,
		text: 'github error [API_ERROR]: Invalid or unauthorized GitHub API key',
		kind: 'authentication',
		runtime: 'provider_error',
	},
])(
	'reports a non-rate-limit HTTP $status as $kind',
	async ({ status, text, kind, runtime }) => {
		fetch_mock.mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						message:
							'Resource not accessible by personal access token PRIVATE_GITHUB_CANARY',
					}),
					{
						status,
						headers: { 'content-type': 'application/json' },
					},
				),
		);
		const response = await register()({ query: 'retriever' });
		expect(response.isError).toBe(true);
		expect(response.content[0].text).toContain(text);
		expect(response.content[0].text).not.toContain(
			'PRIVATE_GITHUB_CANARY',
		);
		expect(
			get_provider_health_snapshot().search.github,
		).toMatchObject({
			last_runtime_status: runtime,
			last_error_kind: kind,
		});
		expect(fetch_mock).toHaveBeenCalledTimes(1);
	},
);
