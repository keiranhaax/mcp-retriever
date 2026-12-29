import * as v from 'valibot';
import {
	splits_surrogate as split_pair,
	type Passage,
} from './passages.js';
import {
	presented_sources,
	tool_result_bytes,
} from './presentation.js';
import {
	read_result_document,
	RESULT_READ_MAX_BYTES,
} from './result_store.js';
import {
	has_failed_target,
	search_read_data_schema,
} from './search_read_result.js';
import { presentation_result_schema } from './tool_output.js';
import { is_valid_url } from './validation.js';
import { get_proxy_result_bytes } from './request_context.js';

export type EvidenceQuery =
	| { operation: 'sources'; start?: number }
	| {
			operation: 'find';
			source_id: string;
			find: string;
			start?: number;
			context_chars?: number;
	  }
	| {
			operation: 'verify';
			source_id: string;
			start: number;
			end: number;
			quote: string;
	  };

type Source = {
	id: string;
	title?: string;
	url?: string;
	text: string;
	text_kind:
		| 'snippet'
		| 'excerpt'
		| 'aggregate'
		| 'generated'
		| 'provider_text';
	partial?: boolean;
};

type Catalog = {
	sources: Source[];
	excluded_sources?: number;
	provider_partial?: boolean;
};

const offset_unit = 'utf16_code_units_in_canonical_source';
const MAX_ITEMS = 20;
const end_boundary = (text: string, at: number) =>
	split_pair(text, at) ? at - 1 : at;
const lone_surrogate = /[\u{D800}-\u{DFFF}]/u;

// Only the two complete, unselected JSON layouts have stable IDs.
const sources_from = (document: unknown): Catalog | undefined => {
	if (
		v.is(search_read_data_schema, document) &&
		document.presentation === 'complete'
	) {
		const sources: Source[] = [];
		for (const [i, source] of document.sources.entries()) {
			if (source.id !== '/sources/' + i) return;
			if (
				source.status === 'skipped' ||
				has_failed_target(source) ||
				!source.content?.trim()
			)
				continue;
			sources.push({
				id: source.id,
				url: source.url,
				title: source.title,
				text: source.content,
				partial: source.status !== 'ok' || source.truncated === true,
				text_kind:
					source.extract_provider === 'context'
						? 'excerpt'
						: source.extract_provider === 'exa' &&
							  !document.metadata.research
							? 'aggregate'
							: 'provider_text',
			});
		}
		return {
			sources,
			excluded_sources: document.sources.length - sources.length,
		};
	}
	if (
		!v.is(presentation_result_schema, document) ||
		!document.result ||
		document.metadata.local_completeness !== 'complete'
	)
		return;
	const { result, metadata } = document;
	const generated =
		metadata.provider === 'firecrawl' &&
		(metadata.operation === 'summarize' ||
			metadata.operation === 'extract');
	const sources = presented_sources(result)
		.filter((source) => source.text.trim())
		.map(
			(source): Source => ({
				...source,
				text_kind: Array.isArray(result)
					? 'snippet'
					: generated
						? 'generated'
						: metadata.operation === 'highlights'
							? 'excerpt'
							: source.id === '/content' &&
								  result.raw_contents?.length
								? 'aggregate'
								: 'provider_text',
			}),
		);
	return { sources, provider_partial: metadata.provider_partial };
};

const describe = ({
	id,
	title,
	url,
	text,
	text_kind,
	partial,
}: Source) => {
	const show_url = url && url.length <= 1024 && is_valid_url(url);
	return {
		source_id: id,
		text_kind,
		length: text.length,
		...(partial !== undefined && { partial }),
		...(title && { title: title.slice(0, end_boundary(title, 256)) }),
		...(title && title.length > 256 && { title_truncated: true }),
		...(show_url ? { url } : url ? { url_omitted: true } : {}),
	};
};

const list_sources = (
	{ sources, ...summary }: Catalog,
	start = 0,
) => {
	if (start > sources.length)
		return { reason: 'invalid_range' } as const;
	const page = sources.slice(start, start + MAX_ITEMS).map(describe);
	const result = () => ({
		operation: 'sources',
		offset_unit,
		page_completeness: 'unknown',
		...summary,
		total_sources: sources.length,
		sources: page,
		...(start + page.length < sources.length && {
			next_start: start + page.length,
		}),
	});
	while (
		page.length &&
		tool_result_bytes(result()) + get_proxy_result_bytes() >
			RESULT_READ_MAX_BYTES
	)
		page.pop();
	return result();
};

const find_text = (
	text: string,
	query: Extract<EvidenceQuery, { operation: 'find' }>,
	origin: Pick<Source, 'text_kind' | 'partial'> & {
		provider_partial?: boolean;
	},
) => {
	const { source_id, find, start = 0, context_chars = 120 } = query;
	if (
		!find ||
		lone_surrogate.test(find) ||
		start > text.length ||
		split_pair(text, start)
	)
		return { reason: 'invalid_range' } as const;
	const matches: Array<{
		start: number;
		end: number;
		passage: Passage;
	}> = [];
	let at = text.indexOf(find, start);
	while (at !== -1 && matches.length < MAX_ITEMS) {
		const end = at + find.length;
		const left = Math.max(0, at - context_chars);
		const from = split_pair(text, left) ? left + 1 : left;
		const to = end_boundary(
			text,
			Math.min(text.length, end + context_chars),
		);
		matches.push({
			start: at,
			end,
			passage: { start: from, end: to, text: text.slice(from, to) },
		});
		at = text.indexOf(find, end);
	}
	const result = () => ({
		operation: 'find',
		source_id,
		...origin,
		page_completeness: 'unknown',
		offset_unit,
		match_count: matches.length,
		matches,
		...(at !== -1 && { next_start: at }),
	});
	while (
		matches.length &&
		tool_result_bytes(result()) + get_proxy_result_bytes() >
			RESULT_READ_MAX_BYTES
	)
		at = matches.pop()!.start;
	return result();
};

export const read_evidence = (id: string, query: EvidenceQuery) => {
	const text = read_result_document(id);
	// A legacy job can start with an object followed by its readable
	// preamble. This literal line cannot occur inside a JSON string.
	// Never parse the tail of that format as a standalone document.
	if (
		!text.trimStart().startsWith('{') ||
		text.includes('\nFULL RESULT JSON\n')
	)
		return { reason: 'unsupported_layout' } as const;
	const catalog = sources_from(JSON.parse(text));
	if (!catalog) return { reason: 'unsupported_layout' } as const;
	if (query.operation === 'sources')
		return list_sources(catalog, query.start);
	// IDs are opaque labels, never arbitrary object paths.
	const source = catalog.sources.find(
		(item) => item.id === query.source_id,
	);
	if (!source) return { reason: 'unknown_source' } as const;
	const origin = {
		text_kind: source.text_kind,
		...(source.partial !== undefined && { partial: source.partial }),
		...(catalog.provider_partial !== undefined && {
			provider_partial: catalog.provider_partial,
		}),
	};
	if (query.operation === 'find')
		return find_text(source.text, query, origin);
	const { start, end, quote, source_id } = query;
	if (
		start >= end ||
		end > source.text.length ||
		split_pair(source.text, start) ||
		split_pair(source.text, end) ||
		lone_surrogate.test(quote)
	)
		return { reason: 'invalid_range' } as const;
	return {
		operation: 'verify',
		source_id,
		...origin,
		page_completeness: 'unknown',
		offset_unit,
		start,
		end,
		verified: source.text.slice(start, end) === quote,
	};
};
