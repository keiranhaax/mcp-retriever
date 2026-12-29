import { capture_http_usage } from './response_metadata.js';
import {
	note_attempt,
	note_cache_hit,
} from './invocation_metrics.js';
import { handle_rate_limit, safe_endpoint } from './errors.js';
export { safe_endpoint } from './errors.js';
import {
	cache_get,
	cache_key,
	cache_settings,
	hold_cache_candidate,
	mark_served_from_cache,
} from './http_cache.js';
import {
	combine_request_signal,
	consume_http_request,
	consume_response_bytes,
	get_budget_dispatch,
	release_response_bytes,
	throw_if_aborted,
	with_abort_signal,
} from './request_context.js';
import { with_provider_slot } from './resource_limits.js';
import { ErrorType, ProviderError } from './types.js';

export interface HttpJsonOptions extends RequestInit {
	expectedStatuses?: number[];
	/** Provider-specific classification after the shared bounded read. */
	on_http_error?: (response: Response, body: unknown) => never;
	/** Override per-request accounting for a specific operation. */
	read_usage?: (raw: Record<string, unknown>) => number | undefined;
	/** Inspect remaining quota before a dependent request. */
	on_success_headers?: (headers: Headers) => void;
	max_response_bytes?: number;
	/**
	 * Allow an identical successful response to be served from the
	 * in-process cache when RETRIEVER_HTTP_CACHE_BYTES enables it. Only
	 * idempotent lookups opt in; job creation and status never do. A
	 * fresh body is stored only when the caller passes it to
	 * `commit_cached_response` after its own validation succeeded.
	 */
	cacheable?: boolean;
}

export const MAX_HTTP_RESPONSE_BYTES = 25 * 1024 * 1024;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const read_bounded_body = async (
	res: Response,
	provider: string,
	limit: number,
	signal?: AbortSignal,
): Promise<string> => {
	if (!res.body) return '';
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	const chunks: string[] = [];
	let bytes = 0;
	let consumed = 0;
	try {
		while (true) {
			const { done, value } = await with_abort_signal(
				() => reader.read(),
				signal,
			);
			if (done) break;
			bytes += value.byteLength;
			if (bytes > limit) {
				throw new ProviderError(
					ErrorType.PROVIDER_ERROR,
					'Provider response exceeds byte limit',
					provider,
					{
						status: res.status,
						retryable: false,
						cause: 'response_too_large',
					},
				);
			}
			consume_response_bytes(value.byteLength);
			consumed += value.byteLength;
			chunks.push(decoder.decode(value, { stream: true }));
		}
		chunks.push(decoder.decode());
		return chunks.join('');
	} catch (error) {
		// A discarded response must not count against the aggregate
		// budget, or one oversized body fails every later call.
		release_response_bytes(consumed);
		void reader.cancel().catch(() => {});
		throw error;
	} finally {
		reader.releaseLock();
	}
};

const tryParseJson = (text: string) => {
	if (!text) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

const entitlement_pattern =
	/(does not have access|not authorized|forbidden|entitlement|requires?.*plan|upgrade|subscription|insufficient permissions|option.not.in.plan|not.subscribed)/i;
const endpoint_missing_pattern =
	/(cannot (get|post|put|patch|delete)\s+\/|endpoint not found|route not found|unknown endpoint)/i;

export const retry_after_details = (
	value: string | null,
	now = Date.now(),
): { reset_time?: Date; retryable?: false } => {
	if (!value) return {};
	const text = value.trim();
	if (/^\d+$/.test(text)) {
		const seconds = Number(text);
		// An unrepresentable but valid delay must disable retry, not
		// disappear or overflow into an immediate timer.
		if (
			!Number.isSafeInteger(seconds) ||
			seconds > (8_640_000_000_000_000 - now) / 1000
		) {
			return { retryable: false };
		}
		return { reset_time: new Date(now + seconds * 1000) };
	}
	const timestamp = /^[a-z]{3}/i.test(text) ? Date.parse(text) : NaN;
	return Number.isFinite(timestamp)
		? { reset_time: new Date(timestamp) }
		: {};
};

// Longest wait read as seconds until reset, and how far ahead an
// absolute reset may lie. Values between the two are ambiguous.
const MAX_RESET_SECONDS = 86_400;

const integer_list = (value: string | null): number[] | undefined => {
	if (!value) return undefined;
	const parts = value.split(',').map((part) => part.trim());
	return parts.every((part) => /^\d{1,15}$/.test(part))
		? parts.map(Number)
		: undefined;
};

/**
 * X-RateLimit-Reset has no standard meaning: some providers send
 * seconds until reset, others an epoch time. Brave sends one value per
 * window (per second, then per month) in both X-RateLimit-Reset and
 * X-RateLimit-Remaining: the binding reset is the largest among the
 * windows with nothing remaining, or the smallest when none is spent.
 * Several windows that cannot be paired with their remaining counts
 * say nothing about which one binds. Read the result only when it can
 * mean one thing; anything else gives no reset time.
 */
export const rate_limit_reset_details = (
	value: string | null,
	remaining_value: string | null,
	now = Date.now(),
): { reset_time?: Date } => {
	const resets = integer_list(value);
	if (!resets) return {};
	let seconds = resets[0];
	if (resets.length > 1) {
		const remaining = integer_list(remaining_value);
		if (remaining?.length !== resets.length) return {};
		const spent = resets.filter((_, index) => remaining[index] === 0);
		seconds = spent.length ? Math.max(...spent) : Math.min(...resets);
	}
	if (seconds <= MAX_RESET_SECONDS)
		return { reset_time: new Date(now + seconds * 1000) };
	const now_s = Math.floor(now / 1000);
	return seconds >= now_s && seconds <= now_s + MAX_RESET_SECONDS
		? { reset_time: new Date(seconds * 1000) }
		: {};
};

const reset_details = (res: Response) => {
	const retry_after = res.headers.get('Retry-After');
	// Only a 429 says the quota is spent: other responses can carry the
	// headers of a quota that still has room.
	return retry_after === null && res.status === 429
		? rate_limit_reset_details(
				res.headers.get('X-RateLimit-Reset'),
				res.headers.get('X-RateLimit-Remaining'),
			)
		: retry_after_details(retry_after);
};

export const http_json = async <T = any>(
	provider: string,
	url: string,
	options: HttpJsonOptions = {},
): Promise<T> => {
	const max_response_bytes =
		options.max_response_bytes ?? MAX_HTTP_RESPONSE_BYTES;
	if (
		!Number.isSafeInteger(max_response_bytes) ||
		max_response_bytes < 1 ||
		max_response_bytes > MAX_HTTP_RESPONSE_BYTES
	) {
		throw new RangeError(
			'max_response_bytes must be between 1 byte and 25 MiB',
		);
	}
	const signal = combine_request_signal(options.signal);
	const {
		cacheable,
		on_http_error,
		read_usage,
		on_success_headers,
		...fetch_options
	} = options;
	const method = (options.method || 'GET').toUpperCase();
	const eligible_key = cacheable
		? cache_key(
				provider,
				method,
				url,
				typeof options.body === 'string' ? options.body : undefined,
				options.headers as Record<string, string> | undefined,
			)
		: undefined;
	const key =
		eligible_key && cache_settings().bytes > 0
			? eligible_key
			: undefined;
	if (key !== undefined) {
		const cached = cache_get(key);
		if (cached !== undefined) {
			throw_if_aborted(signal);
			// A hit still counts toward the response byte budget, but not
			// toward the request budget: no provider call was made.
			consume_response_bytes(Buffer.byteLength(cached, 'utf8'));
			const body = JSON.parse(cached);
			mark_served_from_cache(body);
			note_cache_hit(provider);
			return body as T;
		}
	}
	let res: Response;
	let apply_body_usage: ReturnType<typeof capture_http_usage>;
	let reconcile: ((response: unknown) => void) | undefined;
	let raw: string;
	try {
		({ res, raw } = await with_abort_signal(
			() =>
				with_provider_slot(provider, signal, async () => {
					// Keep the permit until fetch itself settles, not just its abort race.
					throw_if_aborted(signal);
					consume_http_request();
					reconcile = get_budget_dispatch()?.(
						provider,
						url,
						method,
						options.body,
					);
					const finished = note_attempt(provider, eligible_key);
					try {
						// Never follow a redirect: fetch would resend provider
						// keys, prompts and bodies to whatever the target names.
						const res = await fetch(url, {
							...fetch_options,
							signal,
							redirect: 'manual',
						});
						apply_body_usage = capture_http_usage(
							provider,
							res.headers,
							read_usage,
						);
						if (signal?.aborted) {
							void res.body?.cancel().catch(() => {});
							throw_if_aborted(signal);
						}
						if (REDIRECT_STATUSES.has(res.status)) {
							void res.body?.cancel().catch(() => {});
							throw new ProviderError(
								ErrorType.PROVIDER_ERROR,
								'Provider redirected the request; redirects are not followed',
								provider,
								{
									status: res.status,
									url: safe_endpoint(url),
									method,
									retryable: false,
									cause: 'redirect',
								},
							);
						}
						const raw = await read_bounded_body(
							res,
							provider,
							max_response_bytes,
							signal,
						);
						return { res, raw };
					} finally {
						finished?.();
					}
				}),
			signal,
		));
	} catch (error) {
		throw_if_aborted(signal);
		if (error instanceof TypeError) {
			throw new ProviderError(
				ErrorType.API_ERROR,
				'Network request failed',
				provider,
				{ retryable: true, cause: 'network' },
			);
		}
		throw error;
	}
	const body = tryParseJson(raw);
	apply_body_usage?.(body);
	reconcile?.(body);

	const okOrExpected =
		res.ok ||
		(options.expectedStatuses &&
			options.expectedStatuses.includes(res.status));

	if (!okOrExpected) {
		if (on_http_error) on_http_error(res, body);
		// Only structured error fields are trusted for classification. A
		// raw body may echo caller input or a maintenance page and must
		// not turn into an entitlement verdict.
		const structured_message =
			body &&
			(body.message ||
				body.detail ||
				(typeof body.error === 'string'
					? body.error
					: body.error?.detail || body.error?.message) ||
				(body.error?.code
					? `${body.error.code}: ${body.error.detail || ''}`
					: undefined));
		const as_text = (value: unknown) =>
			typeof value === 'string' ? value : JSON.stringify(value);
		const message = as_text(
			structured_message || raw || res.statusText,
		);
		const classified_message = structured_message
			? as_text(structured_message)
			: '';
		const details = {
			status: res.status,
			url: safe_endpoint(url),
			method,
			...reset_details(res),
		};

		const fail = (type: ErrorType, text: string) =>
			new ProviderError(type, text, provider, details);
		const no_access = () =>
			fail(
				ErrorType.ENTITLEMENT_REQUIRED,
				'API key does not have access to this endpoint',
			);

		if (
			['context_dev', 'context', 'context_highlights'].includes(
				provider,
			) &&
			(res.status === 400 || res.status === 404)
		) {
			const path = new URL(url).pathname;
			const mode =
				/\/web\/(?:scrape\/(markdown|html|images)|(screenshot|scrape))$/.exec(
					path,
				);
			const context_mode = mode?.[1] ?? mode?.[2];
			if (
				res.status === 404 &&
				body?.error_code === 'ENDPOINT_NOT_FOUND'
			)
				throw new ProviderError(
					ErrorType.ENDPOINT_NOT_FOUND,
					'Endpoint not found',
					provider,
					{ ...details, context_mode, retryable: false },
				);
			if (context_mode && body?.error_code === 'NOT_FOUND')
				throw new ProviderError(
					ErrorType.API_ERROR,
					'Page not found. Try another URL.',
					provider,
					{
						...details,
						context_mode,
						retryable: false,
						cause: 'no_content',
					},
				);
		}
		switch (res.status) {
			case 401:
				throw fail(ErrorType.API_ERROR, 'Invalid API key');
			case 402:
				// Credit exhaustion or a missing plan. Retrying cannot
				// help, and the body is deliberately not echoed.
				throw fail(
					ErrorType.API_ERROR,
					'Provider credits exhausted or payment required',
				);
			case 403:
				// A 403 can also refuse one target, such as a site a scraper
				// will not fetch. Only a structured message that does not
				// read as an access problem makes it a plain rejection.
				if (
					classified_message &&
					!entitlement_pattern.test(classified_message)
				)
					throw fail(
						ErrorType.API_ERROR,
						'Provider rejected the request (HTTP 403)',
					);
				throw no_access();
			case 429:
				handle_rate_limit(provider, details.reset_time, details);
			default:
				// A 5xx is transient by definition; classify it before any
				// text matching so a maintenance page stays retryable.
				if (res.status >= 500)
					throw fail(
						ErrorType.PROVIDER_ERROR,
						`${provider} API internal error`,
					);
				if (
					res.status === 404 &&
					endpoint_missing_pattern.test(message)
				)
					throw fail(
						ErrorType.ENDPOINT_NOT_FOUND,
						'Endpoint not found',
					);
				if (entitlement_pattern.test(classified_message))
					throw no_access();
				throw fail(
					ErrorType.API_ERROR,
					`Provider rejected the request (HTTP ${res.status})`,
				);
		}
	}

	if (body === undefined) {
		throw new ProviderError(
			ErrorType.PROVIDER_ERROR,
			'Provider returned invalid JSON',
			provider,
			{ status: res.status, retryable: false, cause: 'invalid_json' },
		);
	}
	if (res.ok) on_success_headers?.(res.headers);
	// Only a fully read, successful, well-formed body is worth reusing,
	// and only once the caller has accepted it.
	if (key !== undefined && res.ok)
		hold_cache_candidate(body, key, raw);
	return body as T;
};
