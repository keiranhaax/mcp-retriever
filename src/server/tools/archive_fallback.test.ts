import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	gone_urls_of,
	is_gone_message,
	parse_wayback_snapshot,
	with_archive_fallback,
} from '../../common/archive_fallback.js';
import {
	get_response_metadata,
	set_response_metadata,
} from '../../common/response_metadata.js';
import {
	ErrorType,
	ProviderError,
	type ProcessingResult,
} from '../../common/types.js';
import { config } from '../../config/env.js';
import { create_server } from '../create_server.js';
import {
	get_provider_health_snapshot,
	reset_provider_health,
} from '../provider_health.js';
import { get_provider_metrics_snapshot } from '../provider_metrics.js';

/**
 * Opt-in Wayback Machine recovery for pages a provider reports gone.
 * Every case runs offline: fetch is mocked per host, and the test
 * asserts that archive.org is the only host added to the normal
 * provider traffic, that it is only contacted when asked, and that the
 * snapshot is read by the same provider.
 */

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
const fetch_mock = vi.fn();
let server: ReturnType<typeof create_server>;
let directory: string;
let sequence = 0;

const gone = 'https://example.com/gone';
const live = 'https://example.com/live';
const stamp = '20240102030405';
const snapshot_url = `https://web.archive.org/web/${stamp}/${gone}`;
const extract_url = `https://web.archive.org/web/${stamp}id_/${gone}`;
const availability = (closest?: Record<string, unknown>) =>
	Response.json({
		url: gone,
		archived_snapshots: closest ? { closest } : {},
	});
const found = {
	available: true,
	url: `http://web.archive.org/web/${stamp}/${gone}`,
	timestamp: stamp,
	status: '200',
};

interface Call {
	url: string;
	method: string;
	body: any;
	headers: Record<string, string>;
}
const calls: Call[] = [];
const dispatch = (
	handler: (call: Call) => Response | Promise<Response>,
) =>
	fetch_mock.mockImplementation(
		async (target: string | URL, init: RequestInit = {}) => {
			const call: Call = {
				url: String(target),
				method: init.method ?? 'GET',
				body:
					typeof init.body === 'string'
						? JSON.parse(init.body)
						: undefined,
				headers: (init.headers ?? {}) as Record<string, string>,
			};
			calls.push(call);
			return handler(call);
		},
	);
const hosts = () => [
	...new Set(calls.map((call) => new URL(call.url).host)),
];

const call = async (args: Record<string, unknown>) =>
	(await server.receive(
		{
			jsonrpc: '2.0',
			id: ++sequence,
			method: 'tools/call',
			params: { name: 'web_extract', arguments: args },
		},
		{} as any,
	)) as any;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-archive-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	for (const item of settings) item.api_key = undefined;
	config.processing.tavily_extract.api_key = 'archive-fixture-key';
	config.processing.firecrawl_scrape.api_key = 'archive-fixture-key';
	config.processing.exa_contents.api_key = 'archive-fixture-key';
	vi.stubGlobal('fetch', fetch_mock);
	fetch_mock.mockReset();
	calls.length = 0;
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	server = create_server({ name: 'archive-offline', version: '1' });
});

afterEach(() => {
	settings.forEach((item, i) => {
		item.api_key = keys[i];
	});
	reset_provider_health();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const tavily = (call: Call) => {
	if (call.body.urls[0] === gone)
		return Response.json({
			results: [],
			failed_results: [
				{ url: gone, error: 'Failed to fetch: 404 Client Error' },
			],
			usage: { credits: 1 },
		});
	return Response.json({
		results: [
			{ url: call.body.urls[0], raw_content: 'Archived body' },
		],
		failed_results: [],
		usage: { credits: 1 },
	});
};

describe('web_extract archive_fallback', () => {
	it('reads the closest Wayback snapshot with the same provider and labels it archived', async () => {
		dispatch((call) =>
			call.url.startsWith('https://archive.org/')
				? availability(found)
				: tavily(call),
		);
		const response = await call({
			url: gone,
			provider: 'tavily',
			archive_fallback: true,
			response_mode: 'full',
		});
		expect(response.result.isError).not.toBe(true);
		const data = response.result.structuredContent.data;
		expect(data.result).toMatchObject({
			raw_contents: [{ url: extract_url, content: 'Archived body' }],
			metadata: {
				urls_processed: 1,
				successful_extractions: 1,
				archived: [
					{
						url: gone,
						snapshot_url,
						extract_url,
						timestamp: '2024-01-02T03:04:05.000Z',
					},
				],
				archive_fallback: {
					attempted: [gone],
					recovered: [gone],
					unavailable: [],
					lookup_failed: [],
				},
				warnings: [
					'1 of 1 URL came from a Wayback Machine snapshot, not the live page: https://example.com/gone (captured 2024-01-02)',
				],
			},
			source_provider: 'tavily_extract',
		});
		expect(data.result.metadata).not.toHaveProperty('failed_urls');
		// Both synthetic replies explicitly report a credit. Do not
		// infer actual billing from the failed URL.
		expect(data.metadata).toMatchObject({
			usage: { credits: 2 },
			usage_source: 'provider_reported',
		});
		expect(
			calls.map((item) => `${item.method} ${new URL(item.url).host}`),
		).toEqual([
			'POST api.tavily.com',
			'GET archive.org',
			'POST api.tavily.com',
		]);
		const lookup = calls[1];
		expect(lookup.url).toBe(
			`https://archive.org/wayback/available?url=${encodeURIComponent(gone)}`,
		);
		expect(lookup.headers).not.toHaveProperty('Authorization');
		expect(calls[2].body.urls).toEqual([extract_url]);
		expect(
			get_provider_metrics_snapshot().tools.web_extract,
		).toMatchObject({ calls: 1, ok: 1, usage: { credits: 2 } });
		expect(
			get_provider_health_snapshot().processing,
		).not.toHaveProperty('wayback');
	});

	it('shows the snapshot warning beside the passages in compact mode', async () => {
		// Large enough that compact mode selects passages.
		const body = 'Archived needle body. '.repeat(2000);
		dispatch((call) =>
			call.url.startsWith('https://archive.org/')
				? availability(found)
				: call.body.urls[0] === gone
					? tavily(call)
					: Response.json({
							results: [
								{ url: call.body.urls[0], raw_content: body },
							],
							failed_results: [],
							usage: { credits: 1 },
						}),
		);
		const response = await call({
			url: gone,
			provider: 'tavily',
			archive_fallback: true,
			response_mode: 'compact',
		});
		expect(response.result.isError).not.toBe(true);
		const data = response.result.structuredContent.data;
		expect(data.metadata.local_completeness).toBe('selected');
		expect(data.warnings).toContain(
			'1 of 1 URL came from a Wayback Machine snapshot, not the live page: https://example.com/gone (captured 2024-01-02)',
		);
	});

	it('never contacts archive.org unless asked', async () => {
		dispatch(tavily);
		const response = await call({ url: gone, provider: 'tavily' });
		expect(response.result).toMatchObject({
			isError: true,
			structuredContent: {
				error: {
					kind: 'no_content',
					provider: 'tavily_extract',
				},
			},
		});
		expect(hosts()).toEqual(['api.tavily.com']);
	});

	it.each([
		['no snapshot', availability()],
		[
			'an unavailable snapshot',
			availability({ ...found, available: false }),
		],
		[
			'a snapshot on another host',
			availability({
				...found,
				url: `https://evil.test/web/${stamp}/${gone}`,
			}),
		],
		[
			'a malformed answer',
			Response.json({ archived_snapshots: 'x' }),
		],
		['an archive.org failure', new Response('busy', { status: 503 })],
	])(
		'keeps the original outcome and reads nothing after %s',
		async (_, answer) => {
			dispatch((call) =>
				call.url.startsWith('https://archive.org/')
					? answer
					: tavily(call),
			);
			const response = await call({
				url: gone,
				provider: 'tavily',
				archive_fallback: true,
			});
			expect(response.result).toMatchObject({
				isError: true,
				structuredContent: {
					error: {
						kind: 'no_content',
						provider: 'tavily_extract',
					},
				},
			});
			expect(response.result.content[0].text).toContain(
				'tavily_extract error [PROVIDER_ERROR]',
			);
			expect(calls.map((item) => new URL(item.url).host)).toEqual([
				'api.tavily.com',
				'archive.org',
			]);
		},
	);

	it('merges a recovered Firecrawl 404 page beside the live pages', async () => {
		dispatch((call) => {
			if (call.url.startsWith('https://archive.org/'))
				return availability(found);
			const url = call.body.url as string;
			return Response.json({
				success: true,
				data: {
					markdown:
						url === live
							? 'Live page'
							: url === gone
								? 'Not found page'
								: 'Archived page',
					metadata: {
						title: url,
						sourceURL: url,
						statusCode: url === gone ? 404 : 200,
					},
				},
			});
		});
		const response = await call({
			url: [live, gone],
			provider: 'firecrawl',
			mode: 'scrape',
			archive_fallback: true,
			response_mode: 'full',
		});
		expect(response.result.isError).not.toBe(true);
		const result = response.result.structuredContent.data.result;
		expect(result.raw_contents).toEqual([
			{ url: live, content: 'Live page' },
			{
				url: extract_url,
				content: 'Archived page',
				archived: {
					url: gone,
					snapshot_url,
					timestamp: '2024-01-02T03:04:05.000Z',
				},
			},
		]);
		expect(result.metadata).toMatchObject({
			urls_processed: 2,
			successful_extractions: 2,
			word_count: 4,
			gone_urls: [gone],
			archived: [
				{
					url: gone,
					snapshot_url,
					timestamp: '2024-01-02T03:04:05.000Z',
				},
			],
			archive_fallback: {
				attempted: [gone],
				recovered: [gone],
				unavailable: [],
			},
		});
		expect(
			result.metadata.documents.map((item: any) => item.url),
		).toEqual([live, extract_url]);
		expect(result.metadata).not.toHaveProperty('failed_urls');
		expect(calls.map((item) => item.body?.url ?? 'lookup')).toEqual([
			live,
			gone,
			'lookup',
			extract_url,
		]);
	});

	it('recovers an Exa page reported gone by status and reads the snapshot URL', async () => {
		dispatch((call) => {
			if (call.url.startsWith('https://archive.org/'))
				return availability(found);
			const [url] = call.body.urls as string[];
			return url === gone
				? Response.json({
						requestId: 'r1',
						results: [],
						statuses: [
							{
								id: gone,
								status: 'error',
								error: {
									tag: 'CRAWL_NOT_FOUND',
									httpStatusCode: 410,
								},
							},
						],
						costDollars: { total: 0.001 },
					})
				: Response.json({
						requestId: 'r2',
						results: [
							{
								id: url,
								url,
								title: 'Archived',
								text: 'Archived body',
							},
						],
						statuses: [{ id: url, status: 'success' }],
						costDollars: { total: 0.001 },
					});
		});
		const response = await call({
			url: gone,
			provider: 'exa',
			mode: 'contents',
			archive_fallback: true,
			response_mode: 'full',
		});
		expect(response.result.isError).not.toBe(true);
		const data = response.result.structuredContent.data;
		expect(data.result.raw_contents).toEqual([
			{
				url: extract_url,
				content: 'Archived body',
				archived: {
					url: gone,
					snapshot_url,
					timestamp: '2024-01-02T03:04:05.000Z',
				},
			},
		]);
		expect(data.result.metadata.archived[0]).toMatchObject({
			url: gone,
			timestamp: '2024-01-02T03:04:05.000Z',
		});
		expect(data.metadata).toMatchObject({ usage: { usd: 0.002 } });
		expect(calls[2].body.urls).toEqual([extract_url]);
	});

	it('rejects archive_fallback for modes that do not read the given pages', async () => {
		dispatch(() => Response.json({}));
		const response = await call({
			url: gone,
			provider: 'firecrawl',
			mode: 'map',
			archive_fallback: true,
		});
		expect(response.result.isError).toBe(true);
		expect(response.result.content[0].text).toContain(
			'archive_fallback is only supported for tavily extract, firecrawl scrape or summarize, and exa contents',
		);
		expect(fetch_mock).not.toHaveBeenCalled();
	});
});

describe('with_archive_fallback', () => {
	const other = 'https://example.com/other';
	const snapshot_of = (url: string, status = '200') => ({
		...found,
		url: `http://web.archive.org/web/${stamp}/${url}`,
		status,
	});
	const requested = (item: Call) =>
		new URL(item.url).searchParams.get('url');
	const live_result = (
		gone_urls: string[] = [gone],
	): ProcessingResult => ({
		content: 'Not found page\n\nLIVE',
		raw_contents: [
			{ url: gone, content: 'Not found page' },
			{ url: live, content: 'LIVE' },
		],
		metadata: {
			gone_urls,
			urls_processed: 2,
			successful_extractions: 2,
			word_count: 4,
		},
		source_provider: 'fixture',
	});
	const read = (
		items: Array<{ url: string; content: string }>,
	): ProcessingResult => ({
		content: items.map((item) => item.content).join('\n\n'),
		raw_contents: items,
		metadata: { successful_extractions: items.length },
		source_provider: 'fixture',
	});
	const is_archive = (targets: string[]) =>
		targets.every((target) =>
			target.startsWith('https://web.archive.org/'),
		);
	const marker = {
		url: gone,
		snapshot_url,
		timestamp: '2024-01-02T03:04:05.000Z',
	};

	it.each([
		['the extract URL', extract_url],
		['the extract URL with a trailing slash', `${extract_url}/`],
		['the original page URL', gone],
		[
			'another capture flag and scheme',
			`http://web.archive.org/web/${stamp}if_/http://www.example.com/gone/`,
		],
		['an unrelated URL, by position', 'https://cdn.test/x'],
	])(
		'labels the archived page and drops its live body when the provider echoes %s',
		async (_, echoed) => {
			dispatch(() => availability(snapshot_of(gone)));
			const result = await with_archive_fallback(
				[gone, live],
				async (targets) =>
					is_archive(targets)
						? read([{ url: echoed, content: 'ARCHIVED' }])
						: live_result(),
			);
			expect(result.raw_contents).toEqual([
				{ url: live, content: 'LIVE' },
				{ url: extract_url, content: 'ARCHIVED', archived: marker },
			]);
			expect(result.content).toBe('LIVE\n\nARCHIVED');
			expect(JSON.stringify(result)).not.toContain('Not found page');
			expect(result.metadata).toMatchObject({
				successful_extractions: 2,
				word_count: 2,
				archived: [{ ...marker, extract_url }],
				archive_fallback: {
					attempted: [gone],
					recovered: [gone],
					unavailable: [],
					lookup_failed: [],
				},
				warnings: [
					'1 of 2 URLs came from a Wayback Machine snapshot, not the live page: https://example.com/gone (captured 2024-01-02)',
				],
			});
			expect(result.metadata).not.toHaveProperty('failed_urls');
		},
	);

	it('matches a gone URL the provider reports in normalized form', async () => {
		dispatch(() => availability(snapshot_of(gone)));
		const result = await with_archive_fallback(
			[gone, live],
			async (targets) =>
				is_archive(targets)
					? read([{ url: extract_url, content: 'ARCHIVED' }])
					: live_result([`${gone}/`]),
		);
		expect(requested(calls[0])).toBe(gone);
		expect(result.metadata.archive_fallback.recovered).toEqual([
			gone,
		]);
	});

	it('drops archived content it cannot attribute to a snapshot', async () => {
		dispatch((item) => availability(snapshot_of(requested(item)!)));
		const result = await with_archive_fallback(
			[gone, other, live],
			async (targets) =>
				is_archive(targets)
					? read([{ url: 'https://cdn.test/x', content: 'ARCHIVED' }])
					: live_result([gone, other]),
		);
		expect(JSON.stringify(result)).not.toContain('ARCHIVED');
		expect(result.metadata.archive_fallback).toEqual({
			attempted: [gone, other],
			recovered: [],
			unavailable: [gone, other],
			lookup_failed: [],
		});
		expect(result.metadata).not.toHaveProperty('warnings');
	});

	it('keeps every unread URL in failed_urls when the live run failed for the whole batch', async () => {
		dispatch(() => availability(snapshot_of(gone)));
		const timeout = 'https://example.com/timeout';
		const result = await with_archive_fallback(
			[gone, timeout],
			async (targets) => {
				if (is_archive(targets))
					return read([{ url: extract_url, content: 'ARCHIVED' }]);
				throw new ProviderError(
					ErrorType.PROVIDER_ERROR,
					'No content extracted from URL',
					'fixture',
					{ retryable: false, gone_urls: [gone] },
				);
			},
		);
		expect(result.metadata).toMatchObject({
			urls_processed: 2,
			successful_extractions: 1,
			failed_urls: [timeout],
			archive_fallback: { recovered: [gone] },
		});
		expect(result.raw_contents).toEqual([
			{ url: extract_url, content: 'ARCHIVED', archived: marker },
		]);
	});

	it('keeps the usage of a paid archive read when the live failure is rethrown', async () => {
		dispatch(() => availability(snapshot_of(gone)));
		const live_failure = new ProviderError(
			ErrorType.PROVIDER_ERROR,
			'No content extracted from URL',
			'fixture',
			{ retryable: false, cause: 'no_content', gone_urls: [gone] },
		);
		set_response_metadata(
			live_failure,
			{ usage: { credits: 1 } },
			'tavily',
		);
		let runs = 0;
		const error = await with_archive_fallback(
			[gone],
			async (targets) => {
				runs++;
				if (!is_archive(targets)) throw live_failure;
				// Items the snapshot cannot be paired with.
				const archived = read([
					{ url: 'https://cdn.test/x', content: 'A' },
					{ url: 'https://cdn.test/y', content: 'B' },
				]);
				set_response_metadata(
					archived,
					{ usage: { credits: 5 } },
					'tavily',
				);
				return archived;
			},
		).catch((failure: unknown) => failure);
		expect(runs).toBe(2);
		expect(error).toBe(live_failure);
		// Both paid reads reach the ledger: the live one and the archive one.
		expect(get_response_metadata(error as object)?.usage).toEqual({
			credits: 6,
		});
	});

	it('tells a failed lookup apart from a missing snapshot', async () => {
		dispatch((item) =>
			requested(item) === gone
				? new Response('busy', { status: 503 })
				: availability(),
		);
		const result = await with_archive_fallback(
			[gone, other, live],
			async () => live_result([gone, other]),
		);
		expect(result.metadata.archive_fallback).toEqual({
			attempted: [gone, other],
			recovered: [],
			unavailable: [other],
			lookup_failed: [gone],
		});
		expect(result.raw_contents).toEqual(live_result().raw_contents);
	});

	it('keeps the provider usage when no snapshot is used', async () => {
		dispatch(() => availability());
		const outcome = live_result();
		set_response_metadata(
			outcome,
			{ usage: { credits: 2 } },
			'tavily',
		);
		const result = await with_archive_fallback(
			[gone, live],
			async () => outcome,
		);
		expect(result.metadata.archive_fallback.unavailable).toEqual([
			gone,
		]);
		expect(get_response_metadata(result)?.usage).toEqual({
			credits: 2,
		});
	});

	it('treats a network failure of the lookup as lookup_failed', async () => {
		fetch_mock.mockRejectedValue(new TypeError('fetch failed'));
		const result = await with_archive_fallback(
			[gone, live],
			async () => live_result(),
		);
		expect(result.metadata.archive_fallback).toEqual({
			attempted: [gone],
			recovered: [],
			unavailable: [],
			lookup_failed: [gone],
		});
	});

	it('refuses a snapshot whose capture was not a success', async () => {
		dispatch(() => availability(snapshot_of(gone, '404')));
		const run = vi.fn(async (targets: string[]) =>
			is_archive(targets)
				? read([{ url: extract_url, content: 'ARCHIVED' }])
				: live_result(),
		);
		const result = await with_archive_fallback([gone, live], run);
		expect(run).toHaveBeenCalledTimes(1);
		expect(result.metadata.archive_fallback).toMatchObject({
			recovered: [],
			unavailable: [gone],
		});
	});
});

describe('archive fallback helpers', () => {
	it.each([
		[found, snapshot_url],
		[
			{
				...found,
				url: `https://web.archive.org/web/${stamp}id_/${gone}`,
			},
			snapshot_url,
		],
		[{ ...found, available: false }, undefined],
		[
			{ ...found, url: `https://evil.test/web/${stamp}/${gone}` },
			undefined,
		],
		[
			{ ...found, url: `https://web.archive.org/web/2024/${gone}` },
			undefined,
		],
		[
			{
				...found,
				url: `https://web.archive.org/web/${stamp}/ftp://x`,
			},
			undefined,
		],
		[{ ...found, url: 'not a url' }, undefined],
		[{ ...found, status: '404' }, undefined],
		[{ ...found, status: '302' }, undefined],
		[{ ...found, status: '20' }, undefined],
		[{ ...found, status: '2000' }, undefined],
		[{ ...found, status: '2xx' }, undefined],
		[{ ...found, status: undefined }, undefined],
		[
			{
				...found,
				url: `https://web.archive.org/web/${stamp}/https://example.com/elsewhere`,
			},
			undefined,
		],
		[undefined, undefined],
	])('validates snapshot %j', (closest, expected) => {
		const snapshot = parse_wayback_snapshot(gone, {
			archived_snapshots: closest ? { closest } : {},
		});
		expect(snapshot?.snapshot_url).toBe(expected);
		if (expected)
			expect(snapshot).toMatchObject({
				url: gone,
				extract_url,
				timestamp: '2024-01-02T03:04:05.000Z',
			});
	});

	it.each([
		'20241315120000',
		'20240231120000',
		'20240115250000',
		'20240015120000',
		'20240100120000',
		'20240115126000',
		'20240115120060',
	])('rejects impossible snapshot timestamp %s', (impossible) => {
		expect(
			parse_wayback_snapshot(gone, {
				archived_snapshots: {
					closest: {
						...found,
						url: `https://web.archive.org/web/${impossible}/${gone}`,
					},
				},
			}),
		).toBeUndefined();
	});

	it('accepts a leap day snapshot timestamp', () => {
		expect(
			parse_wayback_snapshot(gone, {
				archived_snapshots: {
					closest: {
						...found,
						url: `https://web.archive.org/web/20240229235959/${gone}`,
					},
				},
			})?.timestamp,
		).toBe('2024-02-29T23:59:59.000Z');
	});

	it('accepts a capture of the same page under another scheme or www', () => {
		const target = 'http://www.example.com/gone/';
		expect(
			parse_wayback_snapshot(gone, {
				archived_snapshots: {
					closest: {
						...found,
						url: `http://web.archive.org/web/${stamp}/${target}`,
					},
				},
			}),
		).toEqual({
			url: gone,
			snapshot_url: `https://web.archive.org/web/${stamp}/${target}`,
			extract_url: `https://web.archive.org/web/${stamp}id_/${target}`,
			timestamp: '2024-01-02T03:04:05.000Z',
		});
	});

	it.each([
		['Failed to fetch: 404 Client Error', true],
		['HTTP 410 Gone', true],
		['Page not found (404)', true],
		['HTTP 404 Not Found', true],
		['Page gone', true],
		['API key not found', false],
		['Request timed out after 410 ms', false],
		[
			'Failed to fetch https://site.com/blog/404-errors-explained: blocked (403)',
			false,
		],
		[
			'Extraction blocked by robots.txt (file not found fallback)',
			false,
		],
		['Timed out after 4040 ms', false],
	])('is_gone_message(%j) is %s', (text, expected) => {
		expect(is_gone_message(text)).toBe(expected);
	});

	it('reads gone URLs only from a result or a provider error, public URLs only', () => {
		expect(
			gone_urls_of({
				metadata: {
					gone_urls: [gone, gone, 'nope', 'http://127.0.0.1/x'],
				},
			}),
		).toEqual([gone]);
		expect(
			gone_urls_of(
				new ProviderError(ErrorType.PROVIDER_ERROR, 'x', 'p', {
					gone_urls: [gone],
				}),
			),
		).toEqual([gone]);
		expect(gone_urls_of(new Error('x'))).toEqual([]);
		expect(gone_urls_of({ metadata: {} })).toEqual([]);
		expect(is_gone_message('HTTP 404 Not Found')).toBe(true);
		expect(is_gone_message('Page gone')).toBe(true);
		expect(is_gone_message('Timed out after 4040 ms')).toBe(false);
		expect(is_gone_message(undefined)).toBe(false);
	});
});
it.each(['lookup', 'read'])(
	'preserves reported live cost on cancellation during archive %s',
	async (stage) => {
		const { run_with_request_context } =
			await import('../../common/request_context.js');
		const controller = new AbortController();
		dispatch(() => {
			if (stage === 'lookup') controller.abort();
			return availability(found);
		});
		const live_result = {
			content: 'missing',
			metadata: { gone_urls: [gone] },
			source_provider: 'fixture',
		};
		set_response_metadata(live_result, { usage: { credits: 1 } });
		const error = await run_with_request_context(
			controller.signal,
			() =>
				with_archive_fallback([gone], async (targets) => {
					if (targets[0] === gone) return live_result;
					controller.abort();
					throw new DOMException('Cancelled', 'AbortError');
				}),
		).catch((failure: unknown) => failure);
		expect(error).toMatchObject({ name: 'AbortError' });
		expect(get_response_metadata(error as object)?.usage).toEqual({
			credits: 1,
		});
	},
);
