import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { with_archive_fallback } from '../../../common/archive_fallback.js';
import { ProviderError } from '../../../common/types.js';
import { config } from '../../../config/env.js';
import { FirecrawlScrapeProvider } from './index.js';

/**
 * A page Firecrawl reports with HTTP 404 or 410 is listed as gone even
 * when it yields no text, so the opt-in archive fallback asks
 * archive.org for it on every path: a single URL, a failed item of a
 * partial batch, and a batch where every URL failed.
 */

const fetch_mock = vi.fn();
const previous = { ...config.processing.firecrawl_scrape };
const stamp = '20240102030405';
const gone = 'https://example.com/gone';
const gone_too = 'https://example.com/gone-too';
const live = 'https://example.com/live';
const empty = 'https://example.com/empty';
const archive_hosts: string[] = [];

const extract_url = (url: string) =>
	`https://web.archive.org/web/${stamp}id_/${url}`;
const body_url = (init: RequestInit) =>
	JSON.parse(init.body as string).url as string;
const scraped = (markdown: string, statusCode: number) =>
	Response.json({
		success: true,
		data: { markdown, metadata: { statusCode, creditsUsed: 1 } },
	});

const respond = (status_of: Record<string, number>) =>
	fetch_mock.mockImplementation(
		async (target: string | URL, init: RequestInit = {}) => {
			const url = new URL(String(target));
			if (url.host === 'archive.org') {
				const page = url.searchParams.get('url')!;
				archive_hosts.push(page);
				return Response.json({
					archived_snapshots: {
						closest: {
							available: true,
							status: '200',
							timestamp: stamp,
							url: `http://web.archive.org/web/${stamp}/${page}`,
						},
					},
				});
			}
			const page = body_url(init);
			if (page.startsWith('https://web.archive.org/'))
				return scraped(`archived ${page}`, 200);
			const status = status_of[page] ?? 200;
			return scraped(
				status === 200 && page !== empty ? `live ${page}` : '',
				status,
			);
		},
	);

const run = (targets: string[]) =>
	new FirecrawlScrapeProvider().process_content(targets);

describe('FirecrawlScrapeProvider gone pages without text', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		archive_hosts.length = 0;
		vi.stubGlobal('fetch', fetch_mock);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		config.processing.firecrawl_scrape.api_key = 'fc-test-key';
		config.processing.firecrawl_scrape.base_url =
			'https://api.firecrawl.dev/v2/scrape';
	});
	afterEach(() => {
		Object.assign(config.processing.firecrawl_scrape, previous);
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it.each([404, 410])(
		'lists a single empty HTTP %i page in the no_content error',
		async (status) => {
			respond({ [gone]: status });
			const error = await run([gone]).catch((caught) => caught);
			expect(error).toBeInstanceOf(ProviderError);
			expect(error.details).toMatchObject({
				cause: 'no_content',
				gone_urls: [gone],
			});
		},
	);

	it('does not list an empty page that was not gone', async () => {
		respond({ [empty]: 200 });
		const error = await run([empty]).catch((caught) => caught);
		expect(error.details.cause).toBe('no_content');
		expect(error.details).not.toHaveProperty('gone_urls');
	});

	it('recovers a single empty 404 from the archive', async () => {
		respond({ [gone]: 404 });
		const result = await with_archive_fallback([gone], run);
		expect(archive_hosts).toEqual([gone]);
		expect(result.raw_contents).toEqual([
			expect.objectContaining({
				url: extract_url(gone),
				content: `archived ${extract_url(gone)}`,
			}),
		]);
		expect(result.metadata.archive_fallback).toMatchObject({
			attempted: [gone],
			recovered: [gone],
		});
	});

	it('lists a failed empty 404 of a partial batch', async () => {
		respond({ [gone]: 404, [empty]: 200 });
		const result = await run([live, gone, empty]);
		expect(result.metadata.gone_urls).toEqual([gone]);
		expect(result.metadata.failed).toEqual([
			{ url: gone, kind: 'no_content' },
			{ url: empty, kind: 'no_content' },
		]);
	});

	it('recovers the empty 404 of a partial batch', async () => {
		respond({ [gone]: 404 });
		const result = await with_archive_fallback([live, gone], run);
		expect(archive_hosts).toEqual([gone]);
		expect(result.raw_contents?.map((item) => item.url)).toEqual([
			live,
			extract_url(gone),
		]);
		expect(result.metadata).not.toHaveProperty('failed_urls');
	});

	it('lists every empty gone page when the whole batch fails', async () => {
		respond({ [gone]: 404, [gone_too]: 410, [empty]: 200 });
		const error = await run([gone, empty, gone_too]).catch(
			(caught) => caught,
		);
		expect(error).toBeInstanceOf(ProviderError);
		expect(error.details).toMatchObject({
			cause: 'no_content',
			gone_urls: [gone, gone_too],
		});
	});

	it('recovers the gone pages of a batch where every URL failed', async () => {
		respond({ [gone]: 404, [gone_too]: 410 });
		const result = await with_archive_fallback([gone, gone_too], run);
		expect(archive_hosts.sort()).toEqual([gone, gone_too].sort());
		expect(result.metadata.archive_fallback).toMatchObject({
			recovered: [gone, gone_too],
		});
		expect(result.raw_contents).toHaveLength(2);
	});
});
