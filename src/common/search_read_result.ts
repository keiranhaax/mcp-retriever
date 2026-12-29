import * as v from 'valibot';
import { fit_passages, prepare_passages } from './passages.js';
import { store_result } from './result_store.js';
import { retention_error } from './errors.js';
import { ErrorType, ProviderError } from './types.js';

const metadata_schema = v.looseObject({
	search_provider: v.string(),
	extract_provider: v.string(),
	http_requests: v.number(),
	complete: v.boolean(),
	considered_hits: v.optional(v.number()),
	duplicates_removed: v.optional(v.number()),
	sources_omitted: v.optional(v.number()),
	max_requests: v.optional(v.number()),
	max_sources: v.optional(v.number()),
	search_limit: v.optional(v.number()),
	elapsed_ms: v.optional(v.number()),
	search_request_metadata: v.optional(
		v.nullable(v.record(v.string(), v.unknown())),
	),
});
const source_schema = v.looseObject({
	id: v.string(),
	url: v.optional(v.string()),
	title: v.optional(v.string()),
	snippet: v.optional(v.string()),
	status: v.picklist(['ok', 'error', 'skipped']),
	content: v.optional(v.string()),
	search_provider: v.string(),
	extract_provider: v.string(),
	error: v.optional(
		v.object({
			kind: v.picklist([
				'authentication',
				'entitlement',
				'rate_limit',
				'timeout',
				'cancelled',
				'endpoint_mismatch',
				'bad_input',
				'storage_failure',
				'upstream_failure',
				'request_budget',
				'queue_full',
				'spend_cap',
				'provider_cooldown',
				'no_content',
				'no_results',
			]),
			retryable: v.boolean(),
			provider: v.optional(v.string()),
			http_status: v.optional(v.number()),
			reset_at: v.optional(v.string()),
			retry_at: v.optional(v.string()),
			trigger_status: v.optional(v.number()),
		}),
	),
	passages: v.optional(
		v.array(
			v.object({
				start: v.number(),
				end: v.number(),
				text: v.string(),
			}),
		),
	),
	selection_method: v.optional(v.string()),
	omitted: v.optional(v.boolean()),
	extraction: v.optional(
		v.looseObject({
			// Page text lives in `content` above; only provider metadata
			// is carried here so evidence is not stored twice.
			content: v.optional(v.string()),
			source_provider: v.string(),
			metadata: v.record(v.string(), v.unknown()),
			raw_contents: v.optional(
				v.array(v.object({ url: v.string(), content: v.string() })),
			),
		}),
	),
	request_metadata: v.optional(
		v.nullable(v.record(v.string(), v.unknown())),
	),
});
export const search_read_data_schema = v.variant('presentation', [
	v.object({
		presentation: v.literal('complete'),
		result_id: v.optional(v.string()),
		total_lines: v.optional(v.number()),
		expires_at: v.optional(v.string()),
		sources: v.array(source_schema),
		metadata: metadata_schema,
	}),
	v.object({
		presentation: v.literal('selected'),
		sources: v.array(source_schema),
		metadata: metadata_schema,
		result_id: v.string(),
		total_lines: v.number(),
		expires_at: v.string(),
		read_hint: v.string(),
		offset_unit: v.literal('utf16_code_units_in_canonical_source'),
	}),
	v.object({
		presentation: v.literal('retained'),
		metadata: metadata_schema,
		result_id: v.string(),
		total_lines: v.number(),
		expires_at: v.string(),
		read_hint: v.string(),
	}),
]);
export type SearchReadResult = {
	presentation: 'complete';
	sources: Array<v.InferOutput<typeof source_schema>>;
	metadata: v.InferOutput<typeof metadata_schema>;
};

export const has_failed_target = (
	source: SearchReadResult['sources'][number],
) =>
	source.status === 'error' &&
	source.error?.kind === 'no_content' &&
	source.error.http_status !== undefined;

// The injected renderer budgets the exact client-visible envelope.
export const present_search_read = (
	result: SearchReadResult,
	query: string,
	budget: number,
	measure: (value: unknown) => number,
	retain = false,
	required_terms?: readonly string[],
): unknown => {
	const fits = measure(result) <= budget;
	if (fits && !retain) return result;
	let stored;
	try {
		stored = store_result(
			JSON.stringify(result, null, 2),
			!retain
				? 'overflow'
				: fits
					? 'explicit_inline'
					: 'explicit_overflow',
		);
	} catch (failure) {
		throw retention_error('presentation', failure);
	}
	if (fits) {
		const inline = { ...result, ...stored };
		if (measure(inline) <= budget) return inline;
	}
	const retained = {
		presentation: 'retained',
		...stored,
		metadata: {
			search_provider: result.metadata.search_provider,
			extract_provider: result.metadata.extract_provider,
			http_requests: result.metadata.http_requests,
			complete: result.metadata.complete,
			...(result.metadata.research
				? { research: result.metadata.research }
				: {}),
			...(result.metadata.recovery
				? { recovery: result.metadata.recovery }
				: {}),
		},
		read_hint: result.metadata.usage_receipt
			? 'Page JSON and usage_receipt via result_read, next_offset and next_byte_offset.'
			: 'Read complete canonical JSON with result_read; follow next_offset and next_byte_offset.',
	};
	// Atoms, terms and hits are found once per source, not per allowance.
	const selectors = result.sources.map((source) =>
		has_failed_target(source)
			? null
			: prepare_passages(source.content ?? '', query, required_terms),
	);
	const selected = fit_passages(
		Math.floor(budget / Math.max(1, result.sources.length)),
		2000,
		64,
		(allowance, mode) => ({
			...retained,
			presentation: 'selected',
			offset_unit: 'utf16_code_units_in_canonical_source',
			sources: result.sources.map((source, index) => {
				const {
					content: _content,
					extraction: _extraction,
					snippet: _snippet,
					request_metadata: _metadata,
					...identity
				} = source;
				const select = selectors[index];
				if (!select)
					return { ...identity, passages: [], omitted: true };
				// A required block can use space left by the other sources.
				// The full serialized reply still has to fit the byte cap.
				const passages = select(
					mode === 'required'
						? allowance * result.sources.length
						: allowance,
					mode,
				);
				return {
					...identity,
					selection_method: passages.method,
					passages: passages.passages,
					omitted: passages.omitted,
				};
			}),
		}),
		(value) => measure(value) <= budget,
		required_terms,
	);
	if (selected) return selected;
	if (measure(retained) <= budget) return retained;
	throw new ProviderError(
		ErrorType.INVALID_INPUT,
		'Output budget cannot fit required result provenance',
		'presentation',
		{ retryable: false },
	);
};
