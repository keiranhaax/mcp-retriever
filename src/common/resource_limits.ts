import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { provider_family } from './provider_family.js';
import { throw_if_aborted } from './request_context.js';
import { ErrorType, ProviderError } from './types.js';

export const PROVIDER_CONCURRENCY = 4;
export const PROVIDER_QUEUE_LIMIT = 32;
const MAX_PROVIDER_KEYS = 64;
interface Waiter {
	resolve: () => void;
	reject: (error: unknown) => void;
	signal?: AbortSignal;
	on_abort: () => void;
}
interface ProviderLoad {
	active: number;
	queue: Waiter[];
	completed: number;
	failed: number;
	rejected: number;
	total_duration_ms: number;
}
const providers = new Map<string, ProviderLoad>();
// Local back-pressure, not a provider refusal: this server's own queue
// for the provider is full. The cause maps to the public `queue_full`
// kind, never starts a cooldown and never degrades provider health.
// The message names only an internal provider key, so it is safe to
// show verbatim.
const busy = (provider: string) =>
	new ProviderError(
		ErrorType.PROVIDER_ERROR,
		`Server request queue for ${provider} is full; retry later`,
		provider,
		{ retryable: false, cause: 'concurrency_limit', public: true },
	);

const acquire = async (
	provider: string,
	signal?: AbortSignal,
	concurrency = PROVIDER_CONCURRENCY,
	queue_limit = PROVIDER_QUEUE_LIMIT,
): Promise<ProviderLoad> => {
	throw_if_aborted(signal);
	let state = providers.get(provider);
	if (!state) {
		if (providers.size >= MAX_PROVIDER_KEYS) throw busy(provider);
		state = {
			active: 0,
			queue: [],
			completed: 0,
			failed: 0,
			rejected: 0,
			total_duration_ms: 0,
		};
		providers.set(provider, state);
	}
	if (state.active < concurrency) {
		state.active++;
		return state;
	}
	if (state.queue.length >= queue_limit) {
		state.rejected++;
		throw busy(provider);
	}
	const load = state;
	await new Promise<void>((resolve, reject) => {
		const waiter: Waiter = {
			resolve,
			reject,
			signal,
			on_abort: () => {
				const index = load.queue.indexOf(waiter);
				if (index < 0) return;
				load.queue.splice(index, 1);
				try {
					throw_if_aborted(signal);
				} catch (error) {
					reject(error);
				}
			},
		};
		load.queue.push(waiter);
		signal?.addEventListener('abort', waiter.on_abort, {
			once: true,
		});
	});
	return load;
};
const release = (state: ProviderLoad) => {
	const next = state.queue.shift();
	if (next) {
		next.signal?.removeEventListener('abort', next.on_abort);
		next.resolve();
	} else state.active--;
};

/**
 * Status reads and cancels of accepted jobs are short requests that a
 * batch of paid requests must not starve: a cancel that waits out its
 * timer never stops the job, and failed polls end a wait. Inside
 * `with_job_control_lane` a request takes a slot from a small pool of
 * its own per family, never from the shared one, so it neither waits
 * behind nor competes with paid work.
 */
export const JOB_CONTROL_CONCURRENCY = 2;
const job_control = new AsyncLocalStorage<true>();

export const with_job_control_lane = <T>(
	fn: () => Promise<T>,
): Promise<T> => job_control.run(true, fn);

export const with_provider_slot = async <T>(
	provider: string,
	signal: AbortSignal | undefined,
	fn: () => Promise<T>,
): Promise<T> => {
	const family = provider_family(provider);
	const state =
		job_control.getStore() === true
			? await acquire(
					`${family}:control`,
					signal,
					JOB_CONTROL_CONCURRENCY,
				)
			: await acquire(family, signal);
	const started = performance.now();
	try {
		throw_if_aborted(signal);
		const result = await fn();
		state.completed++;
		return result;
	} catch (error) {
		state.failed++;
		throw error;
	} finally {
		state.total_duration_ms += performance.now() - started;
		release(state);
	}
};

// P3A admission reservation, not a measurement or a process memory limit.
// Queue entries hold closures/URLs, never fetched HTML. The lease must span
// fetching AND its consumer; returning retained input escapes this accounting.
export const LOCAL_FETCH_CONCURRENCY = 1;
export const LOCAL_FETCH_QUEUE_LIMIT = 8;
export const LOCAL_FETCH_RESERVATION_BYTES = 32 * 1024 * 1024;
let local_fetch_reserved_bytes = 0;

export const with_local_fetch_slot = async <T>(
	signal: AbortSignal | undefined,
	fn: () => Promise<T>,
): Promise<T> => {
	const state = await acquire(
		'local_fetch',
		signal,
		LOCAL_FETCH_CONCURRENCY,
		LOCAL_FETCH_QUEUE_LIMIT,
	);
	local_fetch_reserved_bytes += LOCAL_FETCH_RESERVATION_BYTES;
	try {
		throw_if_aborted(signal);
		const result = await fn();
		throw_if_aborted(signal);
		return result;
	} finally {
		local_fetch_reserved_bytes -= LOCAL_FETCH_RESERVATION_BYTES;
		release(state);
	}
};

export const get_local_fetch_snapshot = () => ({
	active: providers.get('local_fetch')?.active ?? 0,
	queued: providers.get('local_fetch')?.queue.length ?? 0,
	reserved_bytes: local_fetch_reserved_bytes,
});

export const get_resource_snapshot = () => ({
	provider_concurrency: PROVIDER_CONCURRENCY,
	provider_queue_limit: PROVIDER_QUEUE_LIMIT,
	providers: Object.fromEntries(
		[...providers].map(([name, state]) => [
			name,
			{
				active: state.active,
				queued: state.queue.length,
				completed: state.completed,
				failed: state.failed,
				rejected: state.rejected,
				total_duration_ms: Math.round(state.total_duration_ms),
			},
		]),
	),
});
