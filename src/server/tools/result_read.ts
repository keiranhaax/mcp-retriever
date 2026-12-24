import { observed_tool } from './observed_tool.js';
import { note_lookup } from '../../common/invocation_metrics.js';
import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import { create_error_response } from '../../common/errors.js';
import {
	cleanup_expired_results,
	document_failure,
	lookup_failure,
	read_result_chunk,
	RESULT_READ_LIMIT,
	RESULT_READ_MAX_BYTES,
} from '../../common/result_store.js';
import {
	read_evidence,
	type EvidenceQuery,
} from '../../common/stored_evidence.js';
import {
	optional_described,
	optional_integer,
	optional_text,
} from './tool_inputs.js';

const evidence_schema = v.object({
	operation: optional_described(
		v.picklist(['sources', 'find', 'verify']),
		'Local JSON lookup instead of paging. List sources first. Find and verify require source_id.',
	),
	source_id: optional_text(
		80,
		'Exact ID from sources or a selected passage.',
	),
	find: optional_text(500, 'Case-sensitive literal for find.'),
	context_chars: optional_integer(
		0,
		400,
		'Find context per side, default 120.',
	),
	start: optional_integer(
		0,
		Number.MAX_SAFE_INTEGER,
		'Zero-based UTF-16 offset, or next_start for sources/find.',
	),
	end: optional_integer(
		1,
		Number.MAX_SAFE_INTEGER,
		'Exclusive end for verify.',
	),
	quote: optional_text(
		40000,
		'Exact nonempty text to verify at start and end.',
	),
});

const query_for = (
	fields: v.InferOutput<typeof evidence_schema>,
): EvidenceQuery | undefined => {
	const {
		operation,
		source_id,
		find,
		context_chars,
		start,
		end,
		quote,
	} = fields;
	if (
		operation === 'sources' &&
		source_id === undefined &&
		find === undefined &&
		context_chars === undefined &&
		end === undefined &&
		quote === undefined
	)
		return { operation, start };
	if (
		operation === 'find' &&
		source_id &&
		find &&
		end === undefined &&
		quote === undefined
	)
		return { operation, source_id, find, context_chars, start };
	if (
		operation === 'verify' &&
		source_id &&
		quote &&
		start !== undefined &&
		end !== undefined &&
		find === undefined &&
		context_chars === undefined
	)
		return { operation, source_id, start, end, quote };
};

const local_response = (value: unknown, failed = false) => ({
	content: [
		{ type: 'text' as const, text: JSON.stringify(value, null, 2) },
	],
	...(failed && { isError: true as const }),
});

export const register_result_read = (
	server: McpServer<GenericSchema>,
) => {
	cleanup_expired_results();
	observed_tool(
		server,
		{
			name: 'result_read',
			title: 'result_read',
			description: `Page up to ${RESULT_READ_MAX_BYTES} UTF-8 bytes locally or list sources, find text and verify a saved quote. Follow next_offset and next_byte_offset as byte_offset. Join byte continuations directly, line pages with LF. Results expire or may be evicted.`,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			schema: v.object({
				result_id: v.pipe(
					v.string(),
					v.regex(
						/^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[1-5][0-9A-Fa-f]{3}-[89aAbB][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}$/,
						'Invalid result ID',
					),
					v.description(
						'Opaque result ID returned by a Retriever tool',
					),
				),
				offset: optional_integer(
					1,
					Number.MAX_SAFE_INTEGER,
					'One-based line offset (default: 1)',
				),
				byte_offset: optional_integer(
					0,
					Number.MAX_SAFE_INTEGER,
					'UTF-8 byte offset within the selected line; pass next_byte_offset unchanged (default: 0)',
				),
				limit: optional_integer(
					1,
					RESULT_READ_LIMIT,
					`Maximum lines to return (default: 200, max: ${RESULT_READ_LIMIT})`,
				),
				...evidence_schema.entries,
			}),
		},
		async ({ result_id, offset, limit, byte_offset, ...fields }) => {
			if (Object.keys(fields).length) {
				const { operation } = fields;
				const query = query_for(fields);
				if (
					!query ||
					offset !== undefined ||
					limit !== undefined ||
					byte_offset !== undefined
				)
					return local_response(
						{
							operation,
							reason: 'invalid_arguments',
							hint: 'Use offset, byte_offset or limit only for paging. For operation=sources only start is optional. For find give source_id and find, optionally start and context_chars. For verify give source_id, start, end and quote.',
						},
						true,
					);
				try {
					const result = read_evidence(result_id, query);
					if ('reason' in result) {
						note_lookup(result_id, query.operation, 'failed');
						return local_response({ operation, ...result }, true);
					}
					note_lookup(result_id, query.operation, 'success');
					return local_response(result);
				} catch (error) {
					note_lookup(
						result_id,
						query.operation,
						lookup_failure(error),
					);
					return local_response(
						{ operation, reason: document_failure(error) },
						true,
					);
				}
			}
			try {
				const chunk = read_result_chunk(
					result_id,
					offset,
					limit,
					byte_offset,
				);
				note_lookup(result_id, 'page', 'success', chunk);
				return local_response(chunk);
			} catch (error) {
				note_lookup(result_id, 'page', lookup_failure(error));
				const body = create_error_response(error as Error);
				return {
					content: [{ type: 'text' as const, text: body.error }],
					isError: true,
				};
			}
		},
	);
};
