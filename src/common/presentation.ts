import * as v from 'valibot';
import { canonical_result, handle_large_result } from './results.js';
import { store_result } from './result_store.js';
import { failed_target_status } from './firecrawl_utils.js';
import { fit_passages, prepare_passages } from './passages.js';
import {
	get_response_metadata,
	provider_partial,
	usage_source,
} from './response_metadata.js';
import { ErrorType, ProviderError } from './types.js';
import {
	input_error,
	LegacyRetentionError,
	retention_error,
} from './errors.js';
import { note_quality } from './invocation_metrics.js';

export const presentation_schema = v.object({
	response_mode: v.optional(
		v.pipe(
			v.picklist(['legacy', 'compact', 'full']),
			v.description(
				'Opt-in presentation. Omitted/legacy preserves existing output; compact selects evidence; full retains complete evidence with pagination when needed.',
			),
		),
	),
	output_budget_bytes: v.optional(
		v.pipe(
			v.number(),
			v.integer(),
			v.minValue(2048),
			v.maxValue(80000),
			v.description(
				'UTF-8 byte cap for the serialized MCP tool result, including escaped content, excluding JSON-RPC framing. Compact/full only; defaults 12000/80000.',
			),
		),
	),
});
export interface PresentationOptions {
	retain?: boolean;
	recovery?: Record<string, unknown>;
	response_mode?: 'legacy' | 'compact' | 'full';
	output_budget_bytes?: number;
	query?: string;
	provider: string;
	operation: string;
	elapsed_ms: number;
	urls?: string | string[];
	/** Measure the actual caller envelope; defaults to text-only MCP. */
	measure_bytes?: (value: unknown) => number;
}

export { canonical_result };
export const tool_result_bytes = (value: unknown): number =>
	Buffer.byteLength(
		JSON.stringify({
			content: [
				{ type: 'text', text: JSON.stringify(value, null, 2) },
			],
		}),
		'utf8',
	);

const object = (value: unknown): Record<string, unknown> =>
	value && typeof value === 'object'
		? (value as Record<string, unknown>)
		: {};
// Caller-facing notes a result carries in its own metadata, such as a
// page read from an archived snapshot. Few and short, so a result
// cannot inflate the envelope; the full text stays in the result.
const MAX_RESULT_WARNINGS = 3;
const MAX_WARNING_LENGTH = 300;
const PROVENANCE_REFUSAL =
	'Output budget cannot fit required result provenance';
const provenance_refusal = () =>
	new ProviderError(
		ErrorType.INVALID_INPUT,
		PROVENANCE_REFUSAL,
		'presentation',
		{ retryable: false },
	);
const is_provenance_refusal = (error: unknown) =>
	error instanceof ProviderError &&
	error.message === PROVENANCE_REFUSAL;
const clip_warning = (text: string) => {
	if (text.length <= MAX_WARNING_LENGTH) return text;
	let end = MAX_WARNING_LENGTH - 1;
	// Never split a surrogate pair.
	if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
	return `${text.slice(0, end)}…`;
};
const result_warnings = (result: unknown): string[] => {
	const warnings = object(object(result).metadata).warnings;
	return Array.isArray(warnings)
		? warnings
				.filter(
					(item): item is string =>
						typeof item === 'string' && item.length > 0,
				)
				.slice(0, MAX_RESULT_WARNINGS)
				.map(clip_warning)
		: [];
};
interface Source {
	id: string;
	url?: string;
	title?: string;
	text: string;
}
const sources_of = (
	result: unknown,
	urls?: string | string[],
): Source[] => {
	const value = object(result);
	if (Array.isArray(result))
		return result.map((item, index) => ({
			id: `/${index}/snippet`,
			url: typeof item.url === 'string' ? item.url : undefined,
			title: typeof item.title === 'string' ? item.title : undefined,
			text: typeof item.snippet === 'string' ? item.snippet : '',
		}));
	const sources: Source[] = Array.isArray(value.raw_contents)
		? value.raw_contents.map((item, index) => ({
				id: `/raw_contents/${index}/content`,
				url: typeof item.url === 'string' ? item.url : undefined,
				text: typeof item.content === 'string' ? item.content : '',
			}))
		: [];
	// Exa also formats a page as an aggregate with a heading and URL.
	// Keep that copy in storage without selecting the same evidence twice.
	if (
		value.source_provider === 'exa_contents' &&
		object(value.metadata).extract_depth === 'basic' &&
		sources.length === 1 &&
		sources[0].text &&
		typeof value.content === 'string' &&
		value.content.includes(sources[0].text)
	)
		return sources;
	if (typeof value.content === 'string')
		sources.push({
			id: '/content',
			url:
				sources.length === 0
					? typeof urls === 'string'
						? urls
						: urls?.length === 1
							? urls[0]
							: undefined
					: undefined,
			title:
				typeof object(value.metadata).title === 'string'
					? (object(value.metadata).title as string)
					: undefined,
			text: value.content,
		});
	return sources;
};

const failed_target_urls = (metadata: Record<string, unknown>) => {
	const failed = new Set<string>();
	if (Array.isArray(metadata.documents))
		for (const doc of metadata.documents) {
			if (
				failed_target_status(doc) !== undefined &&
				typeof doc.url === 'string'
			)
				failed.add(doc.url);
		}
	return failed;
};

// Selected passages and subsequent lookups must use the same IDs and
// never treat an error document (or an aggregate containing it) as evidence.
export const presented_sources = (
	result: unknown,
	urls?: string | string[],
	failed = failed_target_urls(object(object(result).metadata)),
) =>
	sources_of(result, urls).filter(
		(source) =>
			!failed.size ||
			(source.id !== '/content' && !failed.has(source.url ?? '')),
	);

export const validate_presentation = (
	options: Pick<
		PresentationOptions,
		'response_mode' | 'output_budget_bytes' | 'retain'
	>,
): void => {
	if (
		options.retain &&
		(!options.response_mode || options.response_mode === 'legacy')
	)
		throw input_error(
			'retain requires compact or full mode',
			'web_read',
		);
	if (
		options.output_budget_bytes !== undefined &&
		(!options.response_mode || options.response_mode === 'legacy')
	)
		throw new ProviderError(
			ErrorType.INVALID_INPUT,
			'output_budget_bytes requires response_mode=compact or full',
			'presentation',
			{ retryable: false },
		);
	if (!v.safeParse(presentation_schema, options).success)
		throw new ProviderError(
			ErrorType.INVALID_INPUT,
			'Invalid presentation controls',
			'presentation',
			{ retryable: false },
		);
};

export const present_result = (
	result: unknown,
	options: PresentationOptions,
): unknown => {
	validate_presentation(options);
	const measure_bytes = options.measure_bytes ?? tool_result_bytes;
	const metadata = object(object(result).metadata);
	const failed_urls = metadata.failed_urls;
	const failed = Array.isArray(failed_urls) && failed_urls.length > 0;
	const failed_targets = failed_target_urls(metadata);
	const partial =
		failed ||
		failed_targets.size > 0 ||
		provider_partial(result) ||
		metadata.partial === true ||
		metadata.truncated === true;
	if (
		(Array.isArray(result) && !result.length) ||
		(failed_targets.size > 0 &&
			!presented_sources(result, options.urls, failed_targets).some(
				(source) => source.text.trim(),
			))
	)
		note_quality('empty');
	else if (partial) note_quality('partial');
	if (!options.response_mode || options.response_mode === 'legacy') {
		// Decided on the text block the model reads; structuredContent
		// repeats it for clients that parse it and is not counted.
		try {
			return handle_large_result(result, options.operation);
		} catch (error) {
			throw new LegacyRetentionError(error);
		}
	}
	const budget =
		options.output_budget_bytes ??
		(options.response_mode === 'compact' ? 12000 : 80000);
	const reported =
		result && typeof result === 'object'
			? get_response_metadata(result)
			: undefined;
	const reasons: Record<string, string> = {
		job_failed: 'Crawl ended unsuccessfully.',
		job_cancelled: 'Crawl was cancelled.',
		page_limit: 'Crawl reached the page limit.',
		continuation_failed: 'Crawl could not read a continuation page.',
		poll_exhausted: 'Crawl exceeded the polling budget.',
		poll_failed: 'Crawl status could not be read.',
	};
	const reason =
		typeof metadata.truncation_reason === 'string' &&
		Object.hasOwn(reasons, metadata.truncation_reason)
			? metadata.truncation_reason
			: undefined;
	const own_warnings: string[] = [];
	if (reason) own_warnings.push(reasons[reason]);
	if (failed_targets.size)
		own_warnings.push(
			'Some target pages returned HTTP errors. Their bodies are retained for inspection.',
		);
	if (failed)
		own_warnings.push(
			Array.isArray(metadata.error_documents)
				? 'Crawl reported failed pages. Error documents are retained separately.'
				: 'Provider reported failed sources; retained content includes successful sources only.',
		);
	if (partial && !own_warnings.length)
		own_warnings.push('Provider returned partial results.');
	const lifted = result_warnings(result);
	const warnings = [...own_warnings, ...lifted];
	const full = {
		response_mode: options.response_mode,
		metadata: {
			provider: options.provider,
			...(options.recovery ? { recovery: options.recovery } : {}),
			operation: options.operation,
			elapsed_ms: options.elapsed_ms,
			...reported,
			usage: reported?.usage ?? null,
			usage_source: usage_source(reported),
			local_completeness: 'complete',
			provider_partial: partial,
			...(reason ? { truncation_reason: reason } : {}),
			provider_page_completeness: 'unknown',
		},
		...(warnings.length ? { warnings } : {}),
		result: canonical_result(result),
	};
	const fits = measure_bytes(full) <= budget;
	if (fits && !options.retain) return full;
	// Lifted warnings are also in the inline result's own metadata; they
	// must not push a complete result out of the envelope.
	const { warnings: _lifted, ...lean } = full;
	const without_lifted = {
		...lean,
		...(own_warnings.length ? { warnings: own_warnings } : {}),
	};
	const inline =
		fits ||
		(lifted.length > 0 && measure_bytes(without_lifted) <= budget);
	if (inline && !options.retain) return without_lifted;
	// Always retain the entire normalized canonical result before selecting,
	// including results below the historical 80000-byte offload threshold.
	let stored: ReturnType<typeof store_result>;
	try {
		stored = store_result(
			JSON.stringify(full, null, 2),
			!options.retain
				? 'overflow'
				: inline
					? 'explicit_inline'
					: 'explicit_overflow',
		);
	} catch (failure) {
		throw retention_error('presentation', failure);
	}
	if (inline) {
		const saved = { ...full, ...stored };
		if (measure_bytes(saved) <= budget) return saved;
		if (lifted.length) {
			const smaller = { ...without_lifted, ...stored };
			if (measure_bytes(smaller) <= budget) return smaller;
		}
	}
	try {
		return present_stored(warnings);
	} catch (error) {
		// Lifted warnings stay in the stored result; without them the
		// handle and the selected evidence may still fit.
		if (!lifted.length || !is_provenance_refusal(error)) throw error;
		return present_stored(own_warnings);
	}

	function present_stored(warnings: string[]) {
		const retained = {
			response_mode: options.response_mode,
			metadata: { ...full.metadata, local_completeness: 'retained' },
			...(warnings.length ? { warnings } : {}),
			...stored,
			read_hint:
				'Call result_read; concatenate pages using next_offset and next_byte_offset as byte_offset to recover the complete canonical JSON.',
		};
		// A long diagnostic ID stays in the canonical result. Preserve
		// recovery provenance and the handle even at the minimum budget.
		if (
			options.recovery &&
			retained.metadata.request_id &&
			measure_bytes(retained) > budget
		)
			delete retained.metadata.request_id;
		if (options.response_mode === 'full') {
			if (measure_bytes(retained) > budget)
				throw provenance_refusal();
			return retained;
		}
		const sources = presented_sources(
			full.result,
			['scrape', 'summarize', 'extract', 'contents'].includes(
				options.operation,
			)
				? options.urls
				: undefined,
			failed_targets,
		);
		// Budget the exact escaped MCP tool-result object, not just passage text.
		const compact = {
			...retained,
			metadata: {
				...retained.metadata,
				local_completeness: 'selected',
			},
			warnings: [
				...warnings,
				'Selected gateway evidence only; provider-omitted page content is not recoverable.',
			],
			offset_unit: 'utf16_code_units_in_canonical_source',
			source_count: sources.length,
			omitted_sources: 0,
			sources: [] as Array<
				Omit<Source, 'text'> & {
					selection_method: string;
					passages: Array<{
						start: number;
						end: number;
						text: string;
					}>;
					omitted: boolean;
				}
			>,
		};
		// The budget-independent selection work runs once per source;
		// every budget step below reuses it.
		const prepared: Array<ReturnType<typeof prepare_passages>> = [];
		const select = (index: number, allowance: number) =>
			(prepared[index] ??= prepare_passages(
				sources[index].text,
				options.query,
			))(allowance);
		// Bound work independently of upstream result-count promises. Prefer a
		// smaller source-ordered subset with useful evidence over many empty
		// source identities. Geometric reduction avoids serializing every suffix.
		let count = Math.min(
			sources.length,
			Math.max(1, Math.floor(budget / 512)),
		);
		while (count > 0) {
			const selected = fit_passages(
				Math.floor(budget / count),
				4000,
				32,
				(allowance) => ({
					...compact,
					omitted_sources: sources.length - count,
					sources: sources
						.slice(0, count)
						.map(({ text: _text, ...source }, index) => {
							const selected = select(index, allowance);
							return {
								...source,
								selection_method: selected.method,
								passages: selected.passages,
								omitted: selected.omitted,
							};
						}),
				}),
				(value) => measure_bytes(value) <= budget,
			);
			if (selected) return selected;
			count = Math.floor(count / 2);
		}
		compact.sources = [];
		compact.omitted_sources = sources.length;
		// With an expanded envelope, prefer a recoverable handle to an empty
		// selection. Text-only callers retain their existing compact shape.
		if (options.measure_bytes && measure_bytes(retained) <= budget)
			return retained;
		if (measure_bytes(compact) > budget) {
			if (measure_bytes(retained) <= budget) return retained;
			throw provenance_refusal();
		}
		return compact;
	}
};
