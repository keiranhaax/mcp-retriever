import * as v from 'valibot';
import { get_proxy_result_bytes } from './request_context.js';
import type { PublicErrorMetadata } from './errors.js';
import {
	create_error_response,
	PUBLIC_ERROR_KINDS,
	public_error_metadata,
} from './errors.js';

/** The public error classification, as carried by every envelope. */
export const error_metadata_schema = v.object({
	kind: v.picklist(PUBLIC_ERROR_KINDS),
	retryable: v.boolean(),
	provider: v.optional(v.string()),
	http_status: v.optional(v.number()),
	job_id: v.optional(v.string()),
	request_id: v.optional(v.string()),
	reset_at: v.optional(v.string()),
	retry_at: v.optional(v.string()),
	trigger_status: v.optional(v.number()),
});

// MCP requires an object-root output schema. The helpers emit exactly
// one branch: { ok: true, data } or { ok: false, error }.
export const create_output_schema = <T extends v.GenericSchema>(
	data_schema: T,
) =>
	v.object({
		ok: v.boolean(),
		data: v.optional(data_schema),
		error: v.optional(error_metadata_schema),
	});

const metadata_schema = v.record(v.string(), v.unknown());
const search_results_schema = v.array(
	v.looseObject({
		title: v.string(),
		url: v.string(),
		snippet: v.string(),
		score: v.optional(v.number()),
		source_provider: v.string(),
		metadata: v.optional(metadata_schema),
	}),
);
const processing_entries = {
	content: v.string(),
	raw_contents: v.optional(
		v.array(
			v.looseObject({
				url: v.string(),
				content: v.string(),
			}),
		),
	),
	metadata: metadata_schema,
	source_provider: v.string(),
};
// Every mode removes content only when raw_contents reconstructs it.
const processing_schema = v.looseObject({
	...processing_entries,
	content: v.optional(v.string()),
});
const stored_entries = {
	result_id: v.string(),
	total_lines: v.number(),
	expires_at: v.string(),
};
/** An oversized result handed over as an opaque result-store handle. */
export const retained_schema = v.looseObject({
	...stored_entries,
	estimated_tokens: v.number(),
	sections: v.array(
		v.object({ title: v.string(), line: v.number() }),
	),
	sections_truncated: v.boolean(),
	read_hint: v.string(),
	metadata: v.optional(metadata_schema),
});
export const presentation_result_schema = v.looseObject({
	response_mode: v.picklist(['compact', 'full']),
	metadata: v.looseObject({
		provider: v.string(),
		operation: v.string(),
		elapsed_ms: v.number(),
		request_id: v.optional(v.string()),
		response_time_seconds: v.optional(v.number()),
		usage: v.nullable(
			v.union([
				v.object({ credits: v.number() }),
				v.object({ usd: v.number() }),
			]),
		),
		usage_source: v.picklist([
			'provider_reported',
			'cache',
			'unknown',
		]),
		local_completeness: v.picklist([
			'complete',
			'retained',
			'selected',
		]),
		provider_partial: v.boolean(),
		provider_page_completeness: v.literal('unknown'),
	}),
	warnings: v.optional(v.array(v.string())),
	result: v.optional(
		v.union([search_results_schema, processing_schema]),
	),
	...v.partial(v.object(stored_entries)).entries,
	read_hint: v.optional(v.string()),
	offset_unit: v.optional(
		v.literal('utf16_code_units_in_canonical_source'),
	),
	source_count: v.optional(v.number()),
	omitted_sources: v.optional(v.number()),
	sources: v.optional(
		v.array(
			v.object({
				id: v.string(),
				url: v.optional(v.string()),
				title: v.optional(v.string()),
				selection_method: v.string(),
				omitted: v.boolean(),
				passages: v.array(
					v.object({
						start: v.number(),
						end: v.number(),
						text: v.string(),
					}),
				),
			}),
		),
	),
});

export const output_schema: v.GenericSchema<{
	ok: boolean;
	data?: unknown;
	error?: PublicErrorMetadata;
}> = create_output_schema(
	v.union([
		search_results_schema,
		processing_schema,
		retained_schema,
		presentation_result_schema,
	]),
);

export const tool_success = <T>(value: T, compact_text = false) => ({
	content: [
		{
			type: 'text' as const,
			text: JSON.stringify(value, null, compact_text ? 0 : 2),
		},
	],
	structuredContent: { ok: true as const, data: value },
});

export const tool_success_bytes = (value: unknown): number =>
	Buffer.byteLength(JSON.stringify(tool_success(value)), 'utf8');

export const compact_success_bytes = (value: unknown): number =>
	Buffer.byteLength(JSON.stringify(tool_success(value, true))) +
	get_proxy_result_bytes();

// The pre-receipt measurement classifies what would have fit without
// retention. Only the new explicit receipts use compact JSON on the wire.
export const retained_success_bytes = (value: unknown): number =>
	value && typeof value === 'object' && 'result_id' in value
		? compact_success_bytes(value)
		: tool_success_bytes(value);

export const tool_error = (error: unknown) => ({
	content: [
		{
			type: 'text' as const,
			text: create_error_response(error).error,
		},
	],
	isError: true as const,
	structuredContent: {
		ok: false as const,
		error: public_error_metadata(error),
	},
});
