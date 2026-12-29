import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { get_request_signal } from './request_context.js';
import { UsageReceipt } from './usage_receipt.js';

// One handler can do many operations, each with zero or more attempts.
// Keep this scope independent of nested deadline and request budgets.
const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_HANDLES = 4096;
const MAX_ACTIVE_KEYS = 256;
const MAX_SAMPLES = 256;

const tool_counter = () => ({
	calls: 0,
	ok: 0,
	partial: 0,
	empty: 0,
	failed: 0,
	cancelled: 0,
	operations: 0,
	refused: 0,
	http_attempts: 0,
	samples: [] as number[],
});
type ToolCounter = ReturnType<typeof tool_counter>;
export type RetentionOrigin =
	| 'overflow'
	| 'explicit_inline'
	| 'explicit_overflow';
type Operation = 'page' | 'sources' | 'find' | 'verify';
interface Cursor {
	offset: number;
	byte_offset: number;
	next_offset?: number;
	next_byte_offset?: number;
}
interface Observation {
	generation: number;
	counter: ToolCounter;
	closed: boolean;
	receipt?: UsageReceipt;
	quality?: 'partial' | 'empty';
	stored?: { id: string; expires: number; origin: RetentionOrigin };
	lookup?: {
		id: string;
		operation: Operation;
		outcome: 'success' | 'missing' | 'expired' | 'failed';
		page?: Cursor;
	};
}

const calls = new AsyncLocalStorage<Observation>();
const tools = new Map<string, ToolCounter>();
const attempts = new Map<string, number>();
const in_flight = new Map<string, Set<{ call: Observation }>>();
const cohort = () => ({ issued: 0, mature: 0, redeemed_mature: 0 });
const evidence_counter = () => ({
	issued: 0,
	error_receipts: 0,
	overflow: cohort(),
	explicit_inline: cohort(),
	explicit_overflow: cohort(),
	first_redemptions: 0,
	repeat_reads: 0,
	continuations: 0,
	lookups: { page: 0, sources: 0, find: 0, verify: 0 },
	failed: 0,
	missing: 0,
	expired: 0,
	unmatched: 0,
	early_evictions: 0,
	dropped_correlations: 0,
});
let evidence = evidence_counter();
let started = Date.now();
let generation = 0;
let late_attempts = 0;
let overlaps = 0;
let dropped_keys = 0;
let recording_errors = 0;

interface Handle {
	origin: RetentionOrigin;
	until: number;
	redeemed: boolean;
	next?: { offset: number; byte_offset: number };
}
// IDs exist on the call only until it completes. No identity, content or
// opaque handle is retained in the observation table or exposed in status.
const handles = new Map<string, Handle>();
const digest = (id: string) =>
	createHash('sha256').update(id).digest('hex');

const mature = (now: number) => {
	for (const [key, entry] of handles) {
		if (entry.until > now) continue;
		const counts = evidence[entry.origin];
		counts.mature++;
		if (entry.redeemed) counts.redeemed_mature++;
		handles.delete(key);
	}
};

export const note_eviction = (id: string) => {
	try {
		const key = digest(id);
		const entry = handles.get(key);
		if (!entry) return;
		if (entry.until <= Date.now()) mature(Date.now());
		else {
			handles.delete(key);
			evidence.early_evictions++;
		}
	} catch {
		recording_errors++;
	}
};

export const note_stored = (
	id: string,
	expires_at: string,
	origin: RetentionOrigin = 'overflow',
) => {
	const call = calls.getStore();
	if (call && !call.closed)
		call.stored = { id, expires: Date.parse(expires_at), origin };
};

export const note_lookup = (
	id: string,
	operation: Operation,
	outcome: 'success' | 'missing' | 'expired' | 'failed',
	page?: Cursor,
) => {
	const call = calls.getStore();
	if (call && !call.closed)
		call.lookup = { id, operation, outcome, page };
};

const record_evidence = (
	call: Observation,
	response: unknown,
	failed: boolean,
) => {
	const { stored, lookup } = call;
	if (!stored && !lookup) return;
	const now = Date.now();
	mature(now);
	// A later provenance refusal can turn a successful write into an
	// error. Only a handle actually returned to the caller was issued.
	if (
		stored &&
		(response as { content?: { text?: string }[] })?.content?.some(
			(block) => block.text?.includes(stored.id),
		)
	) {
		if (failed) {
			evidence.error_receipts++;
			return;
		}
		evidence.issued++;
		evidence[stored.origin].issued++;
		if (handles.size >= MAX_HANDLES || !(stored.expires > now)) {
			evidence.dropped_correlations++;
			return;
		}
		handles.set(digest(stored.id), {
			origin: stored.origin,
			redeemed: false,
			until: Math.min(stored.expires, now + WINDOW_MS),
		});
	}
	if (!lookup) return;
	evidence.lookups[lookup.operation]++;
	if (lookup.outcome !== 'success') {
		evidence[lookup.outcome]++;
		// Another writer may remove a known file before this process
		// observes its expiry. Don't mature a shortened observation.
		if (lookup.outcome === 'missing') note_eviction(lookup.id);
		return;
	}
	if (failed) {
		evidence.failed++;
		return;
	}
	const handle = handles.get(digest(lookup.id));
	if (!handle) {
		evidence.unmatched++;
		return;
	}
	const { page } = lookup;
	if (!handle.redeemed) evidence.first_redemptions++;
	else {
		evidence.repeat_reads++;
		if (
			page &&
			handle.next &&
			page.offset === handle.next.offset &&
			page.byte_offset === handle.next.byte_offset
		)
			evidence.continuations++;
	}
	handle.redeemed = true;
	handle.next =
		page?.next_offset === undefined
			? undefined
			: {
					offset: page.next_offset,
					byte_offset: page.next_byte_offset ?? 0,
				};
};

export const note_quality = (quality: 'partial' | 'empty') => {
	const call = calls.getStore();
	if (call && !call.closed) call.quality = quality;
};

export const enable_usage_receipt = () => {
	const call = calls.getStore();
	if (call && !call.closed) call.receipt ??= new UsageReceipt();
};

export const usage_receipt = () =>
	calls.getStore()?.receipt?.snapshot();

export const note_cache_hit = (provider: string) => {
	calls.getStore()?.receipt?.cache_hit(provider);
};

export const note_operation = (outcome: 'started' | 'refused') => {
	const call = calls.getStore();
	if (!call || call.closed) return;
	const field = outcome === 'started' ? 'operations' : 'refused';
	call.counter[field]++;
	if (call.receipt) call.receipt[field]++;
	return call.receipt;
};

// Measure potential cross-call joins only. The caller still fetches
// normally and releases the marker when the physical request settles.
export const note_attempt = (provider: string, key?: string) => {
	const call = calls.getStore();
	if (!call || call.generation !== generation) return;
	attempts.set(provider, (attempts.get(provider) ?? 0) + 1);
	if (call.closed) {
		late_attempts++;
		return;
	}
	call.counter.http_attempts++;
	call.receipt?.attempt(provider);
	if (key === undefined) return;
	let active = in_flight.get(key);
	if (!active) {
		if (in_flight.size >= MAX_ACTIVE_KEYS) {
			dropped_keys++;
			return;
		}
		active = new Set();
		in_flight.set(key, active);
	}
	for (const other of active)
		if (other.call !== call) {
			overlaps++;
			break;
		}
	const attempt = { call };
	active.add(attempt);
	return () => {
		active.delete(attempt);
		if (!active.size && in_flight.get(key) === active)
			in_flight.delete(key);
	};
};

export const run_call = async <T>(
	tool: string,
	invoke: () => T | Promise<T>,
): Promise<T> => {
	const signal = get_request_signal();
	const start = performance.now();
	const counter = tools.get(tool) ?? tool_counter();
	tools.set(tool, counter);
	const call: Observation = { generation, counter, closed: false };
	let response: T | undefined;
	let threw = true;
	try {
		response = await calls.run(call, invoke);
		threw = false;
		return response;
	} finally {
		call.closed = true;
		if (call.generation === generation) {
			try {
				const failed =
					threw ||
					(response as { isError?: boolean })?.isError === true;
				const outcome = signal?.aborted
					? 'cancelled'
					: failed
						? 'failed'
						: (call.quality ?? 'ok');
				counter.calls++;
				counter[outcome]++;
				if (counter.samples.length === MAX_SAMPLES)
					counter.samples.shift();
				counter.samples.push(performance.now() - start);
				if (!signal?.aborted) record_evidence(call, response, failed);
			} catch {
				// Measurement must never replace the result or the original error.
				recording_errors++;
			}
		}
		delete call.stored;
		delete call.lookup;
		delete call.receipt;
	}
};

const summarize = ({ samples, ...counts }: ToolCounter) => {
	const sorted = [...samples].sort((a, b) => a - b);
	const percentile = (fraction: number) =>
		sorted.length
			? Math.round(
					sorted[Math.ceil(sorted.length * fraction) - 1] * 100,
				) / 100
			: null;
	return {
		...counts,
		handler_ms: {
			samples: samples.length,
			p50: percentile(0.5),
			p95: percentile(0.95),
		},
	};
};

export const get_invocation_snapshot = () => {
	mature(Date.now());
	return {
		version: 1,
		started_at: new Date(started).toISOString(),
		reset: 'process_restart',
		sample_limit: MAX_SAMPLES,
		tools: Object.fromEntries(
			Array.from(tools, ([name, data]) => [name, summarize(data)]),
		),
		http_attempts_by_provider: Object.fromEntries(attempts),
		late_attempts,
		overlaps,
		dropped_keys,
		overlap_key_limit: MAX_ACTIVE_KEYS,
		recording_errors,
		evidence: {
			...evidence,
			lookups: { ...evidence.lookups },
			overflow: { ...evidence.overflow },
			explicit_inline: { ...evidence.explicit_inline },
			explicit_overflow: { ...evidence.explicit_overflow },
			window_ms: WINDOW_MS,
			handle_limit: MAX_HANDLES,
			pending: handles.size,
		},
	};
};

export const reset_invocation_metrics = () => {
	generation++;
	started = Date.now();
	tools.clear();
	attempts.clear();
	in_flight.clear();
	handles.clear();
	evidence = evidence_counter();
	late_attempts = overlaps = dropped_keys = recording_errors = 0;
};
