import * as v from 'valibot';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../config/env.js';
import { FirecrawlScrapeProvider } from '../providers/processing/firecrawl_scrape/index.js';
import {
	cancel_firecrawl_job,
	poll_firecrawl_job,
} from './firecrawl_utils.js';
import { run_with_request_context } from './request_context.js';
import { get_resource_snapshot } from './resource_limits.js';

/**
 * Status polls and cancels of accepted jobs never wait behind a batch
 * of paid scrapes: with every shared Firecrawl slot held and more
 * scrapes queued, a cancel still sends its DELETE and a poll still
 * reads the job status within their own short timers.
 */

const fetch_mock = vi.fn();
const previous = { ...config.processing.firecrawl_scrape };
const job_url = 'https://api.firecrawl.dev/v2/crawl/job-1';

const hang = (init: RequestInit) =>
	new Promise<Response>((_resolve, reject) => {
		init.signal?.addEventListener('abort', () =>
			reject(init.signal?.reason),
		);
	});

// Eight scrapes that never answer: four hold every shared slot and
// four wait in the queue until the caller aborts.
const start_stuck_batch = async () => {
	const controller = new AbortController();
	const urls = Array.from(
		{ length: 8 },
		(_, i) => `https://example.test/s${i}`,
	);
	const batch = run_with_request_context(controller.signal, () =>
		new FirecrawlScrapeProvider().process_content(urls),
	).catch((error: unknown) => error);
	await vi.waitFor(() =>
		expect(
			fetch_mock.mock.calls.filter(
				([, init]) => init.method === 'POST',
			),
		).toHaveLength(4),
	);
	return {
		stop: async () => {
			controller.abort();
			await batch;
		},
	};
};

describe('Firecrawl job control under a full scrape batch', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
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

	it('sends a crawl cancel while every shared slot is held', async () => {
		fetch_mock.mockImplementation(async (_url, init) =>
			init.method === 'DELETE'
				? Response.json({ status: 'cancelled' })
				: hang(init),
		);
		const batch = await start_stuck_batch();
		try {
			expect(
				get_resource_snapshot().providers.firecrawl,
			).toMatchObject({ active: 4 });
			await expect(
				cancel_firecrawl_job(
					'firecrawl_crawl',
					job_url,
					'fc-test-key',
					150,
				),
			).resolves.toBe(true);
			expect(
				fetch_mock.mock.calls.filter(
					([, init]) => init.method === 'DELETE',
				),
			).toHaveLength(1);
		} finally {
			await batch.stop();
		}
	});

	it('reads a job status while every shared slot is held', async () => {
		fetch_mock.mockImplementation(async (_url, init) =>
			init.method === 'GET'
				? Response.json({ status: 'completed', data: 1 })
				: hang(init),
		);
		const batch = await start_stuck_batch();
		try {
			await expect(
				poll_firecrawl_job(
					{
						provider_name: 'firecrawl_crawl',
						status_url: job_url,
						api_key: 'fc-test-key',
						job_id: 'job-1',
						max_attempts: 1,
						poll_interval: 1,
						timeout: 150,
					},
					v.object({ data: v.optional(v.number()) }),
				),
			).resolves.toMatchObject({ status: 'completed', data: 1 });
		} finally {
			await batch.stop();
		}
	});
});
