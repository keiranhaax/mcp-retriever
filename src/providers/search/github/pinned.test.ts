import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { run_with_request_context } from '../../../common/request_context.js';
import { config } from '../../../config/env.js';
import { GitHubSearchProvider } from './index.js';

const previous = { ...config.search.github };
const provider = new GitHubSearchProvider();
const send = vi.fn<typeof fetch>();
const base = 'https://github.example.test/api/v3';
const repo = base + '/repos/org/repo/';
const first = 'a'.repeat(40);
const second = 'b'.repeat(40);
const tag_sha = 'c'.repeat(40);
const input = { repository: 'org/repo', path: 'lib.ts', ref: 'v1' };
const tag = (name = 'v1', sha = first, type = 'commit') => ({
	ref: 'refs/tags/' + name,
	object: { type, sha },
});
const file = (text: string | Buffer = 'abc') => ({
	type: 'file',
	path: input.path,
	sha: 'd'.repeat(40),
	encoding: 'base64',
	content: Buffer.from(text).toString('base64'),
	size: Buffer.byteLength(text),
});
const reply = (body: unknown, init?: ResponseInit) =>
	send.mockResolvedValueOnce(Response.json(body, init));

beforeEach(() => {
	config.search.github.api_key = 'github-test-key';
	config.search.github.base_url = base;
	vi.stubGlobal('fetch', send.mockReset());
});
afterEach(() => {
	Object.assign(config.search.github, previous);
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

it('pins incompatible tags independently, including one annotated tag', async () => {
	const path = 'src/α #?.ts';
	const encoded = 'src/%CE%B1%20%23%3F.ts';
	reply(tag());
	reply({ ...file('old()'), path });
	reply(tag('release/v2', tag_sha, 'tag'));
	reply({ sha: tag_sha, object: { type: 'commit', sha: second } });
	reply({ ...file('new()'), path });
	const budget = { limit: 5, used: 0 };
	await run_with_request_context(
		undefined,
		async () => {
			for (const [ref, commit_sha, content] of [
				['v1', first, 'old()'],
				['release/v2', second, 'new()'],
			]) {
				expect(
					await provider.read_file({ ...input, ref, path }),
				).toEqual({
					repository: input.repository,
					path,
					ref,
					commit_sha,
					content,
					start_line: 1,
					end_line: 1,
					total_lines: 1,
					truncated: false,
					source_provider: 'github',
					url: `https://github.com/org/repo/blob/${commit_sha}/${encoded}#L1`,
				});
			}
		},
		{ http_budget: budget },
	);
	expect(budget.used).toBe(5);
	expect(send.mock.calls.map(([url]) => url)).toEqual([
		repo + 'git/ref/tags/v1',
		`${repo}contents/${encoded}?ref=${first}`,
		repo + 'git/ref/tags/release/v2',
		repo + 'git/tags/' + tag_sha,
		`${repo}contents/${encoded}?ref=${second}`,
	]);
	for (const [url, init] of send.mock.calls) {
		const request = new Request(url, init);
		expect(request.method).toBe('GET');
		expect(request.redirect).toBe('manual');
		expect(request.headers.get('authorization')).toBe(
			'Bearer github-test-key',
		);
		expect(request.headers.get('accept')).toBe(
			'application/vnd.github+json',
		);
		expect(init).not.toHaveProperty('on_success_headers');
	}
});

it('resolves a moving tag again even with the HTTP cache enabled', async () => {
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1048576');
	for (const sha of [first, second]) {
		reply(tag('v1', sha));
		reply(file());
		expect((await provider.read_file(input)).commit_sha).toBe(sha);
		expect(send.mock.calls.at(-1)?.[0]).toBe(
			repo + 'contents/lib.ts?ref=' + sha,
		);
	}
	expect(send).toHaveBeenCalledTimes(4);
});

it('respects the caller request budget before fetching contents', async () => {
	reply(tag());
	const budget = { limit: 1, used: 0 };
	await expect(
		run_with_request_context(
			undefined,
			() => provider.read_file(input),
			{
				http_budget: budget,
			},
		),
	).rejects.toMatchObject({ details: { cause: 'request_budget' } });
	expect(send).toHaveBeenCalledTimes(1);
	expect(budget.used).toBe(1);
});

it('matches the full commit and preserves exact Unicode and CRLF lines', async () => {
	reply({ sha: first });
	const payload = file('intro\r\none 🦉\r\n二\r\n');
	reply({
		...payload,
		content:
			payload.content.slice(0, 4) +
			'\n' +
			payload.content.slice(4) +
			'\n',
	});
	const result = await provider.read_file({
		...input,
		ref: first.toUpperCase(),
		start_line: 2,
		end_line: 3,
	});
	expect(send.mock.calls.map(([url]) => url)).toEqual([
		repo + 'commits/' + first.toUpperCase(),
		repo + 'contents/lib.ts?ref=' + first,
	]);
	expect(result).toMatchObject({
		commit_sha: first,
		content: 'one 🦉\r\n二\r\n',
		start_line: 2,
		end_line: 3,
		total_lines: 3,
		truncated: false,
		url: `https://github.com/org/repo/blob/${first}/lib.ts#L2-L3`,
	});
});

it.each([
	{ repository: '../repo' },
	{ repository: 'org/..' },
	{ repository: 'org/repo?ref=main' },
	{ path: '' },
	{ path: '/file' },
	{ path: 'src/../lib.ts' },
	{ path: 'x\\y' },
	{ path: 'src//f' },
	{ path: '\ud800' },
	{ ref: '' },
	{ ref: 'v1..v2' },
	{ ref: '../main' },
	{ ref: 'a?b' },
	{ ref: 'bad\0tag' },
	{ ref: 'two tags' },
	{ start_line: 0 },
	{ start_line: 1.5 },
	{ start_line: 3, end_line: 2 },
	{ end_line: 201 },
])('rejects invalid inputs before dispatch %j', async (change) => {
	await expect(
		provider.read_file({ ...input, ...change }),
	).rejects.toMatchObject({ type: 'INVALID_INPUT' });
	expect(send).not.toHaveBeenCalled();
});

it('does not dispatch without a configured key', async () => {
	config.search.github.api_key = undefined;
	await expect(provider.read_file(input)).rejects.toMatchObject({
		type: 'INVALID_INPUT',
	});
	expect(send).not.toHaveBeenCalled();
});

it.each([
	['wrong tag', 'v1', [tag('v10')]],
	['branch', 'v1', [{ ...tag(), ref: 'refs/heads/v1' }]],
	['wrong commit', first, [{ sha: second }]],
	['short SHA', 'v1', [tag('v1', 'abc')]],
	['tree', 'v1', [tag('v1', first, 'tree')]],
	[
		'wrong peel',
		'v1',
		[tag('v1', tag_sha, 'tag'), { sha: first, object: tag().object }],
	],
	[
		'nested tag',
		'v1',
		[
			tag('v1', tag_sha, 'tag'),
			{ sha: tag_sha, object: { type: 'tag', sha: second } },
		],
	],
] as const)(
	'never fetches contents for %s',
	async (_, ref, responses) => {
		for (const response of responses) reply(response);
		await expect(
			provider.read_file({ ...input, ref }),
		).rejects.toMatchObject({ type: 'PROVIDER_ERROR' });
		expect(send).toHaveBeenCalledTimes(responses.length);
	},
);

it.each([
	['wrong path', { ...file(), path: 'other.ts' }],
	['directory', []],
	['symlink', { ...file(), type: 'symlink' }],
	['symlink target', { ...file(), target: 'secret' }],
	[
		'submodule',
		{ ...file(), submodule_git_url: 'https://example.test' },
	],
	['truncated', { ...file(), truncated: true }],
	[
		'download',
		{
			...file(),
			encoding: 'none',
			download_url: 'https://example.test/lib.ts',
		},
	],
	['invalid base64', { ...file(), content: '!!!!' }],
	['noncanonical base64', { ...file('a'), content: 'YR==' }],
	['size mismatch', { ...file(), size: 2 }],
	['oversized', file('a'.repeat(256 * 1024 + 1))],
	['NUL', file('a\0b')],
	['invalid UTF-8', file(Buffer.from([0xff, 0xfe]))],
	['controls', file('\x1b[1m')],
	['empty', file('')],
] as const)(
	'returns no content or alternate for %s',
	async (_, payload) => {
		reply(tag());
		reply(payload);
		await expect(provider.read_file(input)).rejects.toMatchObject({
			details: { retryable: false },
		});
		expect(send).toHaveBeenCalledTimes(2);
	},
);

it('accepts the decoded byte ceiling, limiting default reads to 200 whole lines', async () => {
	reply(tag());
	reply(file('a\n'.repeat(128 * 1024)));
	expect(await provider.read_file(input)).toMatchObject({
		start_line: 1,
		end_line: 200,
		total_lines: 128 * 1024,
		content: 'a\n'.repeat(200),
		truncated: true,
		url: `https://github.com/org/repo/blob/${first}/lib.ts#L1-L200`,
	});
});

it('counts escaped bytes at a whole line boundary', async () => {
	const line = '"'.repeat(8190) + '\n';
	reply(tag());
	reply(file(line + 'b'));
	const result = await provider.read_file(input);
	expect(result.content).toBe(line);
	expect(Buffer.byteLength(JSON.stringify(result.content))).toBe(
		16384,
	);
	expect(result).toMatchObject({
		end_line: 1,
		total_lines: 2,
		truncated: true,
	});
	reply({ sha: result.commit_sha });
	reply(file(line + 'b'));
	const next = await provider.read_file({
		...input,
		ref: result.commit_sha,
		start_line: result.end_line + 1,
	});
	expect(send.mock.calls[2][0]).toBe(repo + 'commits/' + first);
	expect(next).toMatchObject({
		start_line: 2,
		end_line: 2,
		truncated: false,
		url: `https://github.com/org/repo/blob/${first}/lib.ts#L2`,
	});
	expect(result.content + next.content).toBe(line + 'b');
});

it.each([
	['x\n', { start_line: 2 }],
	['x\n', { end_line: 2 }],
	['"'.repeat(8192), {}],
	['a\n' + '💡'.repeat(4096), { end_line: 2 }],
] as const)(
	'refuses out-of-file or over-budget lines %#',
	async (text, lines) => {
		reply(tag());
		reply(file(text));
		await expect(
			provider.read_file({ ...input, ...lines }),
		).rejects.toMatchObject({ type: 'INVALID_INPUT' });
	},
);

it.each(['tag', 'file'])(
	'bounds the %s HTTP response before parsing',
	async (stage) => {
		if (stage === 'file') reply(tag());
		reply({ padding: 'x'.repeat(512 * 1024) });
		await expect(provider.read_file(input)).rejects.toMatchObject({
			details: { cause: 'response_too_large', retryable: false },
		});
		expect(send).toHaveBeenCalledTimes(stage === 'file' ? 2 : 1);
	},
);

it.each([
	[401, 'API_ERROR', {}],
	[403, 'ENTITLEMENT_REQUIRED', {}],
	[403, 'RATE_LIMIT', { 'x-ratelimit-remaining': '0' }],
	[404, 'INVALID_INPUT', {}],
	[422, 'INVALID_INPUT', {}],
	[429, 'RATE_LIMIT', { 'retry-after': '1' }],
	[503, 'PROVIDER_ERROR', {}],
] as const)(
	'does not fall back or retry HTTP %i (%s)',
	async (status, type, headers) => {
		reply({ message: 'private sentinel' }, { status, headers });
		const error = await provider
			.read_file(input)
			.catch((failure: unknown) => failure);
		expect(error).toMatchObject({ type, details: { status } });
		expect(JSON.stringify(error)).not.toContain('private sentinel');
		expect(send.mock.calls.map(([url]) => url)).toEqual([
			repo + 'git/ref/tags/v1',
		]);
	},
);

const exhausted = {
	headers: {
		'x-ratelimit-remaining': '0',
		'x-ratelimit-reset': '2000000000',
	},
};

it('never retries a failed pinned contents request at a different ref', async () => {
	reply(tag());
	reply({ message: 'private sentinel' }, { status: 404 });
	await expect(provider.read_file(input)).rejects.toMatchObject({
		type: 'INVALID_INPUT',
		details: { status: 404 },
	});
	expect(send.mock.calls.map(([url]) => url)).toEqual([
		repo + 'git/ref/tags/v1',
		repo + 'contents/lib.ts?ref=' + first,
	]);
});
it.each([false, true])(
	'stops after the last quota unit, annotated=%s',
	async (annotated) => {
		if (annotated) reply(tag('v1', tag_sha, 'tag'));
		reply(
			annotated ? { sha: tag_sha, object: tag().object } : tag(),
			exhausted,
		);
		await expect(provider.read_file(input)).rejects.toMatchObject({
			type: 'RATE_LIMIT',
			details: { reset_time: new Date(2000000000000) },
		});
		expect(send).toHaveBeenCalledTimes(annotated ? 2 : 1);
	},
);

it('keeps the final successful file when it spends the last quota unit', async () => {
	reply(tag());
	reply(file(), exhausted);
	expect((await provider.read_file(input)).content).toBe('abc');
	expect(send).toHaveBeenCalledTimes(2);
});

it.each([false, true])(
	'aborts a stalled file with one shared deadline, cancellation=%s',
	async (cancel) => {
		const caller = new AbortController();
		const deadline = new AbortController();
		const timeout = vi
			.spyOn(AbortSignal, 'timeout')
			.mockReturnValue(deadline.signal);
		reply(tag());
		send.mockImplementationOnce(() => new Promise(() => {}));
		const pending = run_with_request_context(caller.signal, () =>
			provider.read_file(input),
		);
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
		expect(timeout).toHaveBeenCalledTimes(1);
		expect(timeout).toHaveBeenCalledWith(
			config.search.github.timeout,
		);
		if (cancel) caller.abort();
		else deadline.abort(new DOMException('deadline', 'TimeoutError'));
		await expect(pending).rejects.toMatchObject({
			name: cancel ? 'AbortError' : 'TimeoutError',
		});
		expect(send.mock.calls[1][1]?.signal?.aborted).toBe(true);
	},
);
