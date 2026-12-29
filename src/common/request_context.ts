import { AsyncLocalStorage } from 'node:async_hooks';
import { ErrorType, ProviderError } from './types.js';

export const MAX_REQUEST_RESPONSE_BYTES = 25 * 1024 * 1024;

// The strict budget owns admission and accounting per physical request.
// It reconciles the raw response even if validation fails or it retries.
export type HttpDispatch = (
	provider: string,
	url: string,
	method: string,
	body?: BodyInit | null,
) => (response: unknown) => void;

const request_context = new AsyncLocalStorage<{
	signal: AbortSignal | undefined;
	response_budget: { bytes: number };
	http_budget?: { limit: number; used: number };
	dispatch?: HttpDispatch;
	proxy_result_bytes: number;
}>();

export const run_with_request_context = <T>(
	signal: AbortSignal | undefined,
	fn: () => T,
	options: {
		http_budget?: { limit: number; used: number };
		dispatch?: HttpDispatch;
		proxy_result_bytes?: number;
	} = {},
): T =>
	request_context.run(
		{
			signal,
			response_budget: request_context.getStore()
				?.response_budget ?? { bytes: 0 },
			http_budget:
				request_context.getStore()?.http_budget ??
				options.http_budget,
			dispatch:
				request_context.getStore()?.dispatch ?? options.dispatch,
			proxy_result_bytes:
				request_context.getStore()?.proxy_result_bytes ??
				options.proxy_result_bytes ??
				0,
		},
		fn,
	);

export const get_proxy_result_bytes = () =>
	request_context.getStore()?.proxy_result_bytes ?? 0;

export const get_budget_dispatch = () =>
	request_context.getStore()?.dispatch;

// Count immediately before fetch, including adapter retries. Existing
// callers have no attempt budget and retain their original behavior.
export const consume_http_request = (): boolean => {
	const budget = request_context.getStore()?.http_budget;
	if (!budget) return false;
	if (budget.used >= budget.limit)
		throw new ProviderError(
			ErrorType.PROVIDER_ERROR,
			'Provider request budget exhausted',
			'resource_limits',
			{ retryable: false, cause: 'request_budget' },
		);
	budget.used++;
	return true;
};

export const consume_response_bytes = (bytes: number): void => {
	const budget = request_context.getStore()?.response_budget;
	if (!budget) return;
	// Check before counting so a rejected chunk never poisons the budget.
	if (budget.bytes + bytes > MAX_REQUEST_RESPONSE_BYTES)
		throw new ProviderError(
			ErrorType.PROVIDER_ERROR,
			'Aggregate provider response exceeds byte limit',
			'resource_limits',
			{ retryable: false, cause: 'response_budget' },
		);
	budget.bytes += bytes;
};

/** Refund bytes of a response that was discarded before delivery. */
export const release_response_bytes = (bytes: number): void => {
	const budget = request_context.getStore()?.response_budget;
	if (!budget) return;
	budget.bytes = Math.max(0, budget.bytes - bytes);
};

export const get_request_signal = (): AbortSignal | undefined =>
	request_context.getStore()?.signal;

export const combine_request_signal = (
	signal?: AbortSignal | null,
): AbortSignal | undefined => {
	const request_signal = get_request_signal();
	if (!signal) return request_signal;
	if (!request_signal || request_signal === signal) return signal;
	return AbortSignal.any([request_signal, signal]);
};

const abort_error = (signal: AbortSignal) => {
	const timed_out =
		signal.reason instanceof Error &&
		signal.reason.name === 'TimeoutError';
	return new DOMException(
		timed_out ? 'Operation timed out' : 'Operation cancelled',
		timed_out ? 'TimeoutError' : 'AbortError',
	);
};

export const throw_if_aborted = (signal?: AbortSignal): void => {
	if (signal?.aborted) throw abort_error(signal);
};

// Race even non-cooperative adapters, and always release listeners.
export const with_abort_signal = async <T>(
	fn: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> => {
	throw_if_aborted(signal);
	if (!signal) return fn();
	let on_abort: () => void = () => {};
	try {
		return await new Promise<T>((resolve, reject) => {
			on_abort = () => reject(abort_error(signal));
			signal.addEventListener('abort', on_abort, { once: true });
			fn().then(resolve, reject);
		});
	} finally {
		signal.removeEventListener('abort', on_abort);
	}
};
