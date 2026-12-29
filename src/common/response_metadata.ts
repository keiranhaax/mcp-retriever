import { AsyncLocalStorage } from 'node:async_hooks';
import type { JobMetadata } from './job_state.js';
import { sanitize_exa_control_metadata } from './provider_sanitization.js';
import { get_budget_dispatch } from './request_context.js';

export interface ProviderResponseMetadata {
	request_id?: string;
	response_time_seconds?: number;
	usage?: { credits: number } | { usd: number };
	/** The body was replayed from the HTTP cache; no provider call. */
	cached?: true;
	job?: JobMetadata;
}

const response_metadata = new WeakMap<
	object,
	ProviderResponseMetadata
>();

const partial_results = new WeakSet<object>();
export const mark_provider_partial = (result: object): void => {
	partial_results.add(result);
};
export const provider_partial = (result: unknown): boolean =>
	typeof result === 'object' &&
	result !== null &&
	partial_results.has(result);

// Results assembled from parts of which some were replays, failed or
// reported no usage. Their usage is a real charge but covers only part
// of the work, so it must not price later calls. Kept apart from the
// metadata, which clients see.
const partial_usage = new WeakSet<object>();

/** Its usage covers only some of the parts it was built from. */
export const usage_is_partial = (result: object): boolean =>
	partial_usage.has(result);

const is_record = (
	value: unknown,
): value is Record<string, unknown> =>
	typeof value === 'object' &&
	value !== null &&
	!Array.isArray(value);

const is_measurement = (value: unknown): value is number =>
	typeof value === 'number' && Number.isFinite(value) && value >= 0;

// Where each credential family reports the cost of a call, in which
// unit. Context and Brave Answers are read at the HTTP boundary.
const usage_readers: ReadonlyArray<{
	family: string;
	unit: 'credits' | 'usd';
	read: (raw: Record<string, unknown>) => unknown;
}> = [
	{
		family: 'firecrawl',
		unit: 'credits',
		read: (raw) => raw.creditsUsed,
	},
	{
		family: 'exa',
		unit: 'usd',
		read: (raw) =>
			is_record(raw.costDollars) ? raw.costDollars.total : undefined,
	},
	{
		family: 'tavily',
		unit: 'credits',
		read: (raw) =>
			is_record(raw.usage) ? raw.usage.credits : undefined,
	},
];

const usage_reader = (provider: string) =>
	usage_readers.find(({ family }) => provider.startsWith(family));

/** The unit a provider's responses report usage in, if any. */
export const reported_usage_unit = (
	provider: string,
): 'credits' | 'usd' | undefined =>
	provider === 'brave_answers'
		? 'usd'
		: provider.startsWith('context')
			? 'credits'
			: usage_reader(provider)?.unit;

const reported_credits = (value: unknown) =>
	is_record(value) && is_measurement(value.creditsUsed)
		? value.creditsUsed
		: undefined;

/** Firecrawl reports credits at the top level or under metadata. */
export const firecrawl_credits = (
	body: unknown,
): number | undefined => {
	if (!is_record(body)) return;
	return reported_credits(body) ?? reported_credits(body.metadata);
};

// A scrape's page metadata is the charge used by both page adapters.
export const firecrawl_scrape_credits = (
	raw: Record<string, unknown>,
) => {
	const page = raw.data;
	if (!is_record(page)) return firecrawl_credits(raw);
	return (
		reported_credits(page.metadata) ??
		reported_credits(page) ??
		firecrawl_credits(raw)
	);
};

// These endpoints report per-request charges. Job status responses
// instead report cumulative totals, settled by job ID after mapping.
const request_usage_reader = (provider: string) => {
	switch (provider) {
		case 'tavily':
		case 'tavily_extract':
			return usage_reader(provider)?.read;
		case 'firecrawl_search':
		case 'firecrawl_map':
			return firecrawl_credits;
		case 'firecrawl_actions':
			return (raw: Record<string, unknown>) =>
				firecrawl_credits(raw) ?? firecrawl_credits(raw.data);
		case 'firecrawl_scrape':
			return (raw: Record<string, unknown>) => {
				const used = firecrawl_scrape_credits(raw);
				return Number.isSafeInteger(used) ? used : undefined;
			};
		case 'exa':
		case 'exa_contents':
		case 'exa_similar':
		case 'exa_answer':
		case 'exa_deep_research': // One synchronous Exa Search.
			return (raw: Record<string, unknown>) =>
				sanitize_exa_control_metadata(raw).costDollars?.total;
	}
};

// Keep the count off the public usage object. A single final report
// cannot establish how many earlier attempts were billed.
const report_counts = new WeakMap<object, number>();
export const reported_attempts = (usage: object): number =>
	report_counts.get(usage) ?? 1;

// Header costs and pre-projection fields would otherwise disappear on
// mapping or validation failure. Each concurrent provider call has its
// own accumulator. Cache hits never reach the HTTP response reader.
const http_charges = new AsyncLocalStorage<
	Array<number | undefined>
>();
export const capture_http_usage = (
	provider: string,
	headers: Headers,
	read = request_usage_reader(provider),
) => {
	const charges = http_charges.getStore();
	if (!charges) return;
	if (read) {
		const index = charges.push(undefined) - 1;
		return (body: unknown) => {
			if (!is_record(body)) return;
			const used = read(body);
			if (is_measurement(used)) charges[index] = used;
		};
	}
	const brave = provider === 'brave_answers';
	if (!brave && !provider.startsWith('context')) return;
	const header = headers
		.get(brave ? 'X-Request-Total-Cost' : 'X-Credits-Used')
		?.trim();
	const index = charges.length;
	charges.push(
		header && /^\d+(?:\.\d+)?$/.test(header)
			? Number(header)
			: undefined,
	);
	// A failed read still incurred the header charge. A completed Context
	// body can replace that same charge, even with a reported zero.
	if (!brave)
		return (body: unknown) => {
			const value =
				is_record(body) && is_record(body.key_metadata)
					? body.key_metadata.credits_consumed
					: undefined;
			if (is_measurement(value)) charges[index] = value;
		};
};
export const with_http_usage = <T>(
	provider: string,
	run: () => Promise<T>,
	reported_by?: (value: T) => unknown,
): Promise<T> => {
	const unit = reported_usage_unit(provider);
	if (!unit || get_budget_dispatch()) return run();
	const charges: Array<number | undefined> = [];
	const attach = (value: unknown) => {
		if (!value || typeof value !== 'object') return;
		const amounts = charges.filter(is_measurement);
		if (!amounts.length) return;
		const total = amounts.reduce((sum, amount) => sum + amount, 0);
		if (!is_measurement(total)) return;
		const { cached, ...previous } =
			response_metadata.get(value) ?? {};
		if (amounts.length !== charges.length || cached)
			partial_usage.add(value);
		// Replace the adapter's figure, already included in the sum.
		const usage =
			unit === 'usd' ? { usd: total } : { credits: total };
		if (amounts.length > 1) report_counts.set(usage, amounts.length);
		response_metadata.set(value, { ...previous, usage });
	};
	return http_charges.run(charges, async () => {
		try {
			const value = await run();
			if (charges.length)
				attach(reported_by ? reported_by(value) : value);
			return value;
		} catch (error) {
			attach(error);
			throw error;
		}
	});
};

export const set_response_metadata = (
	result: object,
	raw: unknown,
	provider = 'tavily',
): void => {
	if (!is_record(raw)) return;
	const metadata: ProviderResponseMetadata = {
		...response_metadata.get(result),
	};
	const request_id = provider.startsWith('exa')
		? raw.requestId
		: raw.request_id;
	if (
		typeof request_id === 'string' &&
		/^[A-Za-z0-9_-]{1,128}$/.test(request_id)
	) {
		metadata.request_id = request_id;
	}
	if (is_measurement(raw.response_time)) {
		metadata.response_time_seconds = raw.response_time;
	}
	const reader = usage_reader(provider);
	const used = reader?.read(raw);
	if (reader && is_measurement(used)) {
		metadata.usage =
			reader.unit === 'credits' ? { credits: used } : { usd: used };
	}
	if (Object.keys(metadata).length > 0) {
		response_metadata.set(result, metadata);
	}
};

export const get_response_metadata = (
	result: object,
): ProviderResponseMetadata | undefined =>
	response_metadata.get(result);

/**
 * Mark a result as served from the HTTP cache. The replayed body still
 * carries the provider's original usage figures, which were charged on
 * the request that filled the cache, so they are dropped here rather
 * than reported or counted a second time.
 */
export const mark_response_cached = (result: object): void => {
	const { usage: _usage, ...rest } =
		response_metadata.get(result) ?? {};
	response_metadata.set(result, { ...rest, cached: true });
};

export const set_response_job = (
	result: object,
	job: JobMetadata,
): void => {
	response_metadata.set(result, {
		...response_metadata.get(result),
		job,
	});
};

export const copy_response_metadata = (
	from: object,
	to: object,
): void => {
	const metadata = response_metadata.get(from);
	if (metadata) response_metadata.set(to, { ...metadata });
	if (provider_partial(from)) mark_provider_partial(to);
	if (partial_usage.has(from)) partial_usage.add(to);
};

/**
 * Metadata for a result assembled from several provider calls: usage
 * is the sum of the real (uncached) calls, the first request id is
 * kept, and the whole is cached only when every part was. Unless every
 * part was a real call that reported usage, the usage is marked
 * partial (see usage_is_partial).
 */
export const merge_response_metadata = (
	target: object,
	parts: object[],
): void => {
	const found = parts
		.map((part) => response_metadata.get(part))
		.filter((item): item is ProviderResponseMetadata =>
			Boolean(item),
		);
	const replayed =
		found.length === parts.length &&
		found.every((item) => item.cached);
	const partial =
		!replayed &&
		(found.length < parts.length ||
			found.some((item) => item.cached || !item.usage) ||
			parts.some((part) => partial_usage.has(part)));
	if (partial) partial_usage.add(target);
	else partial_usage.delete(target);
	if (!found.length) return;
	const merged: ProviderResponseMetadata = {};
	let credits: number | undefined;
	let usd: number | undefined;
	for (const item of found) {
		if (item.request_id && !merged.request_id)
			merged.request_id = item.request_id;
		if (item.cached || !item.usage) continue;
		if ('credits' in item.usage)
			credits = (credits ?? 0) + item.usage.credits;
		if ('usd' in item.usage) usd = (usd ?? 0) + item.usage.usd;
	}
	if (credits !== undefined) merged.usage = { credits };
	else if (usd !== undefined) merged.usage = { usd };
	if (replayed) merged.cached = true;
	response_metadata.set(target, merged);
};

export const usage_source = (
	reported: ProviderResponseMetadata | undefined,
): 'provider_reported' | 'cache' | 'unknown' =>
	reported?.usage
		? 'provider_reported'
		: reported?.cached
			? 'cache'
			: 'unknown';

export const request_metadata = (
	result: unknown,
	provider: string,
	operation: string,
	elapsed_ms: number,
) => {
	const reported =
		result && typeof result === 'object'
			? get_response_metadata(result)
			: undefined;
	return {
		provider,
		operation,
		elapsed_ms:
			Number.isFinite(elapsed_ms) && elapsed_ms >= 0
				? elapsed_ms
				: null,
		...reported,
		usage: reported?.usage ?? null,
		usage_source: usage_source(reported),
		usage_scope: reported?.usage
			? reported.job
				? 'job'
				: 'request'
			: 'unknown',
	};
};
