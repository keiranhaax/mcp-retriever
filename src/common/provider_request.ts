import * as v from 'valibot';
import { handle_provider_error } from './errors.js';
import { http_json } from './http.js';
import {
	commit_cached_response,
	was_served_from_cache,
} from './http_cache.js';
import { parse_provider_response } from './provider_response.js';
import { mark_response_cached } from './response_metadata.js';
import { retry_with_backoff } from './retry.js';
import { ErrorType, ProviderError } from './types.js';

/**
 * The answer was understood and no retry changes it: an empty result, a
 * job that failed, a response that broke the contract.
 */
export const terminal_error = (
	message: string,
	provider: string,
	details: Record<string, unknown> = {},
) =>
	new ProviderError(ErrorType.PROVIDER_ERROR, message, provider, {
		retryable: false,
		...details,
	});

/**
 * A rejected argument. Unlike `input_error` it carries no details, so
 * the message is not marked public.
 */
export const plain_input_error = (
	message: string,
	provider: string,
) => new ProviderError(ErrorType.INVALID_INPUT, message, provider);

/** Whitespace-separated words, the count providers report. */
export const count_words = (text: string) =>
	text.split(/\s+/).filter(Boolean).length;

/**
 * One JSON request to a provider with the policy every simple provider
 * previously spelled out by hand: a per-attempt timeout that is also the
 * whole-call budget, bounded retries of transient failures, schema
 * validation of the response, and provider-error wrapping of anything
 * thrown while mapping. `map` runs inside the retried attempt so a
 * malformed body is classified exactly as before.
 */
export interface ProviderJsonRequest<
	TSchema extends v.GenericSchema,
	TResult = unknown,
> {
	url: string;
	method?: 'GET' | 'POST';
	headers: Record<string, string>;
	/** Objects are JSON-encoded; a string is sent as-is. */
	body?: unknown;
	/** Per-attempt timeout in ms; also the whole-call budget. */
	timeout_ms: number;
	schema: TSchema;
	/** Verb phrase for wrapped failures: `Failed to ${operation}`. */
	operation: string;
	/** Defaults to one retry of transient failures; use 0 for paid jobs. */
	max_retries?: number;
	signal?: AbortSignal;
	/**
	 * Whether an identical successful response may be reused from the
	 * optional in-process cache. Defaults to true: every caller here is
	 * an idempotent lookup. Set false for anything with side effects.
	 */
	cacheable?: boolean;
	/**
	 * Whether a mapped outcome is complete enough to replay. The body is
	 * committed to the cache only when this returns true, so a partial
	 * or failed outcome reaches the provider again on the next call.
	 */
	cache_if?: (
		result: NoInfer<TResult>,
		data: v.InferOutput<TSchema>,
	) => boolean;
}

export const provider_json_request = <
	TSchema extends v.GenericSchema,
	TResult,
>(
	provider: string,
	request: ProviderJsonRequest<TSchema, TResult>,
	map: (data: v.InferOutput<TSchema>) => TResult | Promise<TResult>,
): Promise<TResult> =>
	retry_with_backoff(
		async () => {
			try {
				const raw = await http_json(provider, request.url, {
					method: request.method ?? 'GET',
					headers: request.headers,
					...(request.body !== undefined
						? {
								body:
									typeof request.body === 'string'
										? request.body
										: JSON.stringify(request.body),
							}
						: {}),
					signal: AbortSignal.timeout(request.timeout_ms),
					cacheable: request.cacheable ?? true,
				});
				const data = parse_provider_response(
					provider,
					request.schema,
					raw,
				);
				const result = await map(data);
				// Validated, mapped and complete: only now may the body be
				// replayed.
				if (request.cache_if?.(result, data) ?? true)
					commit_cached_response(raw);
				// A replayed body made no provider call: its usage figures
				// were already charged and must not be reported again.
				if (
					was_served_from_cache(raw) &&
					result !== null &&
					typeof result === 'object'
				)
					mark_response_cached(result);
				return result;
			} catch (error) {
				handle_provider_error(error, provider, request.operation);
			}
		},
		{
			timeout_ms: request.timeout_ms,
			...(request.max_retries !== undefined
				? { max_retries: request.max_retries }
				: {}),
			...(request.signal ? { signal: request.signal } : {}),
		},
	);
