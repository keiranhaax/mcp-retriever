import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
	get_invocation_snapshot as snapshot,
	note_attempt,
	note_eviction,
	note_lookup,
	note_quality,
	note_stored,
	reset_invocation_metrics,
	run_call,
} from './invocation_metrics.js';
import { run_with_request_context } from './request_context.js';
import { http_json } from './http.js';
import {
	get_http_cache_snapshot,
	reset_http_cache,
} from './http_cache.js';
import { PROVIDER_CONCURRENCY } from './resource_limits.js';
import { store_result } from './result_store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

beforeEach(() => {
	reset_invocation_metrics();
	reset_http_cache();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});
const issue = (
	id: string,
	origin:
		| 'overflow'
		| 'explicit_inline'
		| 'explicit_overflow' = 'overflow',
) =>
	run_call('web_read', () => {
		note_stored(
			id,
			new Date(Date.now() + 1000).toISOString(),
			origin,
		);
		return { content: [{ text: JSON.stringify({ result_id: id }) }] };
	});

it('counts only returned handles, continues a page and matures a cohort once', async () => {
	vi.useFakeTimers();
	await issue('private-one');
	await issue('private-two', 'explicit_inline');
	await issue('private-three', 'explicit_overflow');
	await run_call('web_read', () => {
		note_stored(
			'not issued',
			new Date(Date.now() + 1000).toISOString(),
		);
		return { isError: true, content: [{ text: 'refused' }] };
	});
	for (const byte_offset of [0, 50, 0])
		await run_call('result_read', () =>
			note_lookup('private-one', 'page', 'success', {
				offset: 2,
				byte_offset,
				next_offset: 2,
				next_byte_offset: 50,
			}),
		);
	await run_call('result_read', () =>
		note_lookup('other process', 'sources', 'success'),
	);
	await run_call('result_read', () =>
		note_lookup('private-two', 'find', 'failed'),
	);
	note_eviction('private-three');
	expect(snapshot().evidence).toMatchObject({
		issued: 3,
		pending: 2,
		first_redemptions: 1,
		repeat_reads: 2,
		continuations: 1,
		failed: 1,
		early_evictions: 1,
		unmatched: 1,
		overflow: { issued: 1, mature: 0 },
		explicit_inline: { issued: 1 },
		lookups: { page: 3, sources: 1, find: 1, verify: 0 },
	});
	vi.advanceTimersByTime(1001);
	expect(snapshot().evidence).toMatchObject({
		pending: 0,
		overflow: { mature: 1, redeemed_mature: 1 },
		explicit_inline: { mature: 1, redeemed_mature: 0 },
		explicit_overflow: { mature: 0 },
	});
	await run_call('result_read', () =>
		note_lookup('private-one', 'verify', 'success'),
	);
	expect(snapshot().evidence).toMatchObject({
		unmatched: 2,
		repeat_reads: 2,
	});
	expect(JSON.stringify(snapshot())).not.toContain('private-');
});

it('removes known handles lost inside their window and keeps vanished handles out of mature counts', async () => {
	vi.useFakeTimers();
	await issue('removed elsewhere');
	for (const id of [
		'removed elsewhere',
		'untracked',
		'removed elsewhere',
	])
		await run_call('result_read', () =>
			note_lookup(id, 'page', 'missing'),
		);
	vi.advanceTimersByTime(1100);
	expect(snapshot().evidence).toMatchObject({
		early_evictions: 1,
		missing: 3,
		pending: 0,
		overflow: { mature: 0 },
	});
});

it('observes quota pruning of issued files and keeps error receipts outside the cohort', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'metrics-prune-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', dir);
	vi.stubEnv('RETRIEVER_RESULT_STORE_MAX_BYTES', '64');
	try {
		for (const isError of [false, true])
			await run_call('fixture', () => ({
				isError,
				content: [
					{ text: JSON.stringify(store_result('x'.repeat(48))) },
				],
			}));
		expect(snapshot().evidence).toMatchObject({
			issued: 1,
			early_evictions: 1,
			error_receipts: 1,
			pending: 0,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it('bounds overlap bookkeeping and counts late dispatches without reopening the call', async () => {
	const limit = snapshot().overlap_key_limit;
	let release!: () => void;
	const ready = new Promise<void>((resolve) => {
		release = resolve;
	});
	let late!: Promise<unknown>;
	await run_call('fixture', () => {
		const close = Array.from({ length: limit + 1 }, (_, i) =>
			note_attempt('fixture', 'key' + i),
		);
		for (const done of close) done?.();
		late = ready.then(() => note_attempt('fixture'));
	});
	release();
	await late;
	expect(snapshot()).toMatchObject({
		dropped_keys: 1,
		late_attempts: 1,
		http_attempts_by_provider: { fixture: limit + 2 },
		tools: { fixture: { calls: 1, http_attempts: limit + 1 } },
	});
});

it('bounds active correlations and samples without displacing the oldest cohort', async () => {
	vi.useFakeTimers();
	const {
		sample_limit,
		evidence: { handle_limit },
	} = snapshot();
	for (let i = 0; i <= handle_limit; i++) await issue('handle-' + i);
	await run_call('result_read', () =>
		note_lookup('handle-0', 'sources', 'success'),
	);
	expect(snapshot().evidence).toMatchObject({
		pending: handle_limit,
		dropped_correlations: 1,
		first_redemptions: 1,
	});
	expect(snapshot().tools.web_read.handler_ms.samples).toBe(
		sample_limit,
	);
});

it('a reset cannot admit stale completions, even across nested request contexts', async () => {
	let finish!: () => void;
	const barrier = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const pending = run_call('old', async () => {
		await barrier;
		await run_with_request_context(undefined, async () => {
			note_attempt('fixture');
		});
	});
	reset_invocation_metrics();
	finish();
	await pending;
	expect(snapshot()).toMatchObject({
		tools: {},
		http_attempts_by_provider: {},
	});
	expect(Object.keys(snapshot().tools)).toEqual([]);
	expect(Object.keys(snapshot().http_attempts_by_provider)).toEqual(
		[],
	);
});

it('keeps thrown errors and cancellation ahead of partial results, and observations out of the response', async () => {
	const failure = new Error('private');
	await expect(
		run_call('fixture', () => {
			note_quality('partial');
			throw failure;
		}),
	).rejects.toBe(failure);
	const controller = new AbortController();
	await run_with_request_context(controller.signal, () =>
		run_call('fixture', () => {
			note_stored('hidden', '2029-01-01T00:00:00Z');
			controller.abort();
			return { content: [{ text: 'hidden' }] };
		}),
	);
	const response = {
		get content() {
			throw failure;
		},
	};
	expect(
		await run_call('fixture', () => {
			note_stored('ignored', '2029-01-01T00:00:00Z');
			return response;
		}),
	).toBe(response);
	expect(snapshot()).toMatchObject({
		recording_errors: 1,
		tools: { fixture: { calls: 3, failed: 1, cancelled: 1, ok: 1 } },
		evidence: { issued: 0 },
	});
});

it('measures cross-call overlap with caching off, without joining or counting an aborted waiter', async () => {
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
	let release!: () => void;
	const barrier = new Promise<void>((resolve) => {
		release = resolve;
	});
	const network = vi.fn(async () => {
		await barrier;
		return Response.json({ ok: true });
	});
	vi.stubGlobal('fetch', network);
	const call = (signal?: AbortSignal) =>
		run_with_request_context(signal, () =>
			run_call('fixture', () =>
				http_json(
					'fixture',
					'https://example.test/path?name=private',
					{ cacheable: true },
				),
			),
		);
	const running = Array.from({ length: PROVIDER_CONCURRENCY }, () =>
		call(),
	);
	try {
		await vi.waitFor(() =>
			expect(network).toHaveBeenCalledTimes(PROVIDER_CONCURRENCY),
		);
		const controller = new AbortController();
		const queued = call(controller.signal);
		controller.abort();
		await expect(queued).rejects.toMatchObject({
			name: 'AbortError',
		});
	} finally {
		release();
		await Promise.all(running);
	}
	await call();
	expect(snapshot()).toMatchObject({
		overlaps: PROVIDER_CONCURRENCY - 1,
		tools: {
			fixture: {
				ok: PROVIDER_CONCURRENCY + 1,
				cancelled: 1,
				http_attempts: PROVIDER_CONCURRENCY + 1,
			},
		},
	});
	expect(network).toHaveBeenCalledTimes(PROVIDER_CONCURRENCY + 1);
	expect(get_http_cache_snapshot()).toMatchObject({
		entries: 0,
		hits: 0,
		misses: 0,
	});
	expect(JSON.stringify(snapshot())).not.toContain('private');
});
