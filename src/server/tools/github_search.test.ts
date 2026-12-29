import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
	get_invocation_snapshot,
	reset_invocation_metrics,
} from '../../common/invocation_metrics.js';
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

const file_input = {
	search_type: 'file',
	query: 'org/repo',
	path: 'src/lib.ts',
	ref: 'v1',
};

it('reads a pinned file as one GitHub operation with two attempts', async () => {
	reset_invocation_metrics();
	const sha = 'a'.repeat(40);
	fetch_mock
		.mockResolvedValueOnce(
			Response.json({
				ref: 'refs/tags/v1',
				object: { type: 'commit', sha },
			}),
		)
		.mockResolvedValueOnce(
			Response.json({
				type: 'file',
				path: file_input.path,
				sha: 'b'.repeat(40),
				encoding: 'base64',
				size: 3,
				content: 'YWJj',
			}),
		);
	const response = await register()(file_input);
	expect(response.isError).toBeUndefined();
	expect(JSON.parse(response.content[0].text)).toMatchObject({
		commit_sha: sha,
		content: 'abc',
		url: `https://github.com/org/repo/blob/${sha}/src/lib.ts#L1`,
	});
	expect(get_invocation_snapshot().tools.github_search).toMatchObject(
		{
			calls: 1,
			operations: 1,
			http_attempts: 2,
		},
	);
});

it.each([
	{ limit: 2 },
	{ sort: 'stars' },
	{ path: undefined },
	{ ref: undefined },
	{ search_type: 'repositories' },
	{ search_type: undefined },
	{ search_type: 'users', start_line: 1 },
])(
	'rejects mixed or incomplete file input %j before HTTP',
	async (changes) => {
		const response = await register()({ ...file_input, ...changes });
		expect(response.isError).toBe(true);
		expect(response.content[0].text).toContain('INVALID_INPUT');
		expect(fetch_mock).not.toHaveBeenCalled();
	},
);

it.each(['ref', 'path', 'start_line', 'end_line'])(
	'never runs the default code search with a stray %s',
	async (key) => {
		const response = await register()({
			query: 'retriever',
			[key]: key.endsWith('line') ? 1 : 'v1',
		});
		expect(response.isError).toBe(true);
		expect(fetch_mock).not.toHaveBeenCalled();
	},
);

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
