import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
	mkdtempSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { present_result, tool_result_bytes } from './presentation.js';
import { present_search_read } from './search_read_result.js';
import { tool_success_bytes } from './tool_output.js';
import { handle_large_result } from './results.js';
import {
	read_evidence,
	type EvidenceQuery,
} from './stored_evidence.js';
import {
	document_failure,
	EVIDENCE_MAX_BYTES,
	read_result_chunk,
	read_result_document,
	RESULT_READ_MAX_BYTES,
	store_result,
} from './result_store.js';

let directory: string;
const url = 'https://example.test/doc';
const source_id = '/raw_contents/0/content';
const options = {
	provider: 'tavily',
	operation: 'extract',
	elapsed_ms: 1,
	response_mode: 'compact' as const,
	retain: true,
	measure_bytes: tool_success_bytes,
};
const page = (content: string) => ({
	content,
	raw_contents: [{ url, content }],
	source_provider: 'tavily_extract',
	metadata: {},
});
const save = (text: string) =>
	(present_result(page(text), options) as { result_id: string })
		.result_id;
const lookup = (id: string, query: EvidenceQuery) => {
	const data = read_evidence(id, query);
	expect(tool_result_bytes(data)).toBeLessThanOrEqual(
		RESULT_READ_MAX_BYTES,
	);
	return data as any;
};
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-evidence-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubGlobal(
		'fetch',
		vi.fn(() => {
			throw new Error('unexpected network');
		}),
	);
});
afterEach(() => {
	expect(fetch).not.toHaveBeenCalled();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

it('verifies the selected slice only on the named source and version', () => {
	const text =
		'timeout details 😀 e\u0301\n| 値 |\\n |\n~~~js\nconst a = "é"\n~~~';
	const id = save(text);
	const check = {
		operation: 'verify',
		source_id,
		quote: 'timeout',
		start: 0,
		end: 7,
	} as const;
	expect(lookup(id, check).verified).toBe(true);
	expect(lookup(save('Timeout details'), check).verified).toBe(false);
	expect(lookup(id, { ...check, start: 1, end: 8 }).verified).toBe(
		false,
	);
	for (const sid of [
		'/content',
		'/raw_contents/1/content',
		'__proto__',
		'/metadata/provider',
	])
		expect(lookup(id, { ...check, source_id: sid }).reason).toBe(
			'unknown_source',
		);
	const emoji = text.indexOf('😀');
	for (const [start, end] of [
		[emoji, emoji + 1],
		[emoji + 1, emoji + 2],
		[3, 3],
		[0, text.length + 1],
		[3, 1],
	]) {
		expect(lookup(id, { ...check, start, end }).reason).toBe(
			'invalid_range',
		);
	}
	for (const find of [
		'😀',
		'e\u0301',
		'値',
		'\\n',
		'const a = "é"',
	]) {
		const result = lookup(id, {
			operation: 'find',
			source_id,
			find,
			context_chars: 1,
		});
		const { start, end, passage } = result.matches[0];
		expect(text.slice(start, end)).toBe(find);
		expect(passage.text).toBe(text.slice(passage.start, passage.end));
		expect(
			lookup(id, { ...check, start, end, quote: find }).verified,
		).toBe(true);
	}
	expect(
		lookup(id, { operation: 'find', source_id, find: '\uD83D' })
			.reason,
	).toBe('invalid_range');
	expect(
		lookup(id, { operation: 'find', source_id, find: 'é' })
			.match_count,
	).toBe(1);
	expect(
		lookup(id, {
			...check,
			quote: 'é',
			start: text.indexOf('e\u0301'),
			end: text.indexOf('e\u0301') + 2,
		}).verified,
	).toBe(false);
});

it('bounds serialized pages, preserves surrogate boundaries and advances without gaps', () => {
	const text = ('😀timeout😀' + '\0'.repeat(800)).repeat(45);
	const id = save(text);
	const offsets: number[] = [];
	let start = 0;
	for (let n = 0; n < 50; n++) {
		const found = lookup(id, {
			operation: 'find',
			source_id,
			start,
			find: 'timeout',
			context_chars: 400,
		});
		expect(found.match_count).toBeGreaterThan(0);
		expect(found.match_count).toBeLessThanOrEqual(20);
		for (const match of found.matches) {
			offsets.push(match.start);
			const {
				text: passage,
				start: left,
				end: right,
			} = match.passage;
			expect(passage).toBe(text.slice(left, right));
			expect(passage).not.toMatch(/[\u{D800}-\u{DFFF}]/u);
		}
		if (found.next_start === undefined) break;
		expect(found.next_start).toBeGreaterThan(start);
		start = found.next_start;
	}
	expect(offsets).toEqual(
		Array.from(text.matchAll(/timeout/g), (m) => m.index),
	);
	const short = lookup(id, {
		operation: 'find',
		source_id,
		find: 'timeout',
		context_chars: 1,
	});
	expect(short.matches[0].passage.text).toBe('timeout');
	expect(short.matches).toHaveLength(20);
});

it('keeps snippet IDs stable across bounded source pages and omits unusable URLs', () => {
	const hits = Array.from({ length: 35 }, (_, i) => ({
		title: '😀'.repeat(130),
		url:
			i === 0
				? 'https://user:secret@example.test/'
				: url + 'a'.repeat(900),
		snippet: 'needle ' + i,
		source_provider: 'fixture',
	}));
	const { result_id } = present_result(hits, {
		...options,
		operation: 'search',
	}) as any;
	let start = 0;
	const ids: string[] = [];
	while (start < hits.length) {
		const data = lookup(result_id, { operation: 'sources', start });
		expect(data.sources.length).toBeGreaterThan(0);
		expect(JSON.stringify(data)).not.toContain('secret');
		for (const item of data.sources) {
			expect(item.text_kind).toBe('snippet');
			expect(item.title_truncated).toBe(true);
			ids.push(item.source_id);
		}
		if (data.next_start === undefined) break;
		expect(data.next_start).toBeGreaterThan(start);
		start = data.next_start;
	}
	expect(ids).toEqual(hits.map((_, i) => '/' + i + '/snippet'));
});

it('excludes target errors, duplicate Exa headers and incomplete legacy layouts', () => {
	const bad = 'https://example.test/bad';
	const original = {
		...page('ok'),
		content: 'ok\nerror',
		raw_contents: [
			{ url, content: 'ok' },
			{ url: bad, content: 'error' },
		],
		metadata: {
			documents: [{ url: bad, metadata: { statusCode: 503 } }],
		},
	};
	const { result_id } = present_result(original, {
		...options,
		provider: 'firecrawl',
		operation: 'scrape',
	}) as any;
	const listing = lookup(result_id, { operation: 'sources' });
	expect(listing.provider_partial).toBe(true);
	expect(listing.sources).toMatchObject([{ source_id }]);
	expect(listing.sources[0]).not.toHaveProperty('partial');
	const exa = {
		...page('original'),
		source_provider: 'exa_contents',
		content: 'heading\noriginal',
		metadata: { extract_depth: 'basic' },
	};
	const saved = present_result(exa, {
		...options,
		provider: 'exa',
		operation: 'contents',
	}) as any;
	expect(
		lookup(saved.result_id, { operation: 'sources' }).sources,
	).toMatchObject([{ source_id }]);
	for (const text of [
		'legacy\nFULL RESULT JSON\n' + read_result_document(result_id),
		'{}',
		'{"presentation":"complete","sources":[null]}',
	]) {
		const handle = store_result(text);
		expect(
			lookup(handle.result_id, { operation: 'sources' }).reason,
		).toBe('unsupported_layout');
		expect(read_result_chunk(handle.result_id).content).toBe(text);
	}
});

it('keeps readable legacy jobs with JSON-like content available for ordinary paging', () => {
	const job = handle_large_result(
		{
			content: JSON.stringify({ findings: ['one', 'two'] }),
			metadata: { status: 'completed' },
			source_provider: 'firecrawl_agent',
		},
		'firecrawl_agent',
		{ force_storage: true },
	) as { result_id: string };
	const before = read_result_chunk(job.result_id);
	expect(before.content.startsWith('{')).toBe(true);
	expect(before.content).toContain('FULL RESULT JSON');
	expect(lookup(job.result_id, { operation: 'sources' }).reason).toBe(
		'unsupported_layout',
	);
	expect(read_result_chunk(job.result_id)).toEqual(before);
	for (const code of ['EIO', 'EMFILE', 'EACCES']) {
		expect(
			document_failure(Object.assign(new Error(), { code })),
		).toBe('storage_failure');
	}
});

it.each(['summarize', 'extract'])(
	'identifies generated Firecrawl %s text even without source listing',
	(operation) => {
		const { result_id } = present_result(page('summary'), {
			...options,
			provider: 'firecrawl',
			operation,
		}) as { result_id: string };
		const listing = lookup(result_id, { operation: 'sources' });
		expect(listing.sources[0].text_kind).toBe('generated');
		for (const data of [
			lookup(result_id, {
				operation: 'find',
				find: 'sum',
				source_id,
			}),
			lookup(result_id, {
				operation: 'verify',
				quote: 'sum',
				source_id,
				start: 0,
				end: 3,
			}),
		])
			expect(data).toMatchObject({
				provider_partial: false,
				text_kind: 'generated',
				page_completeness: 'unknown',
			});
	},
);

it.each([
	['research', 'provider_text'],
	['search_and_read', 'aggregate'],
])('labels Exa text saved by %s as %s', (tool, text_kind) => {
	const shared = {
		search_provider: 'brave',
		extract_provider: 'exa',
	};
	const research = tool === 'research';
	const id = '/sources/0';
	const content = research ? 'page' : '## Title\n\npage';
	const { result_id } = store_result(
		JSON.stringify({
			presentation: 'complete',
			metadata: {
				...shared,
				http_requests: 2,
				complete: true,
				...(research && {
					research: { stop_reason: 'coverage_met' },
				}),
			},
			sources: [{ ...shared, id, status: 'ok', content }],
		}),
	);
	expect(lookup(result_id, { operation: 'sources' }).sources).toEqual(
		[expect.objectContaining({ source_id: id, text_kind })],
	);
	const match = lookup(result_id, {
		operation: 'find',
		source_id: id,
		find: 'page',
	});
	expect(match.text_kind).toBe(text_kind);
	const { start, end } = match.matches[0];
	expect(
		lookup(result_id, {
			operation: 'verify',
			source_id: id,
			quote: 'page',
			start,
			end,
		}),
	).toMatchObject({ verified: true, text_kind });
});

it('reports workflow exclusions and the status of the particular source checked', () => {
	const shared = {
		search_provider: 'brave',
		extract_provider: 'context',
	};
	const id = store_result(
		JSON.stringify({
			presentation: 'complete',
			metadata: { ...shared, http_requests: 3, complete: false },
			sources: [
				{ ...shared, id: '/sources/0', status: 'skipped' },
				{
					...shared,
					id: '/sources/1',
					status: 'error',
					content: 'timeout',
				},
				{ ...shared, id: '/sources/2', status: 'ok', content: 'ok' },
			],
		}),
	).result_id;
	const listing = lookup(id, { operation: 'sources' });
	expect(listing).toMatchObject({
		total_sources: 2,
		excluded_sources: 1,
		sources: [
			{ source_id: '/sources/1', partial: true },
			{ source_id: '/sources/2', partial: false },
		],
	});
	expect(
		lookup(id, {
			operation: 'verify',
			source_id: '/sources/1',
			quote: 'timeout',
			start: 0,
			end: 7,
		}),
	).toMatchObject({
		verified: true,
		partial: true,
		text_kind: 'excerpt',
	});
});

it.each([2048, 6000, 12000, 16000, 20000])(
	'fits both copies in %i bytes and verifies every selected passage',
	(budget) => {
		for (const count of [1, 3]) {
			const content = 'x'.repeat(24000);
			const sources = Array.from({ length: count }, (_, i) => ({
				id: '/sources/' + i,
				url: url + '/' + i,
				content,
				status: 'ok' as const,
				search_provider: 'brave',
				extract_provider: 'tavily',
			}));
			const data = {
				presentation: 'complete' as const,
				sources,
				metadata: {
					search_provider: 'brave',
					extract_provider: 'tavily',
					http_requests: count + 1,
					complete: true,
				},
			};
			const raw = {
				...page(content),
				content: sources.map((s) => s.content).join('\n\n'),
				raw_contents: sources.map(({ url, content }) => ({
					url,
					content,
				})),
			};
			const start = readdirSync(directory).length;
			const read = (retain: boolean) =>
				present_result(raw, {
					...options,
					output_budget_bytes: budget,
					retain,
				});
			const workflow = (retain: boolean) =>
				present_search_read(
					data,
					'missing',
					budget,
					tool_success_bytes,
					retain,
				);
			for (const present of [read, workflow]) {
				const plain = present(false) as any;
				const retained = present(true) as any;
				expect(tool_success_bytes(retained)).toBeLessThanOrEqual(
					budget,
				);
				expect(read_result_document(retained.result_id)).toEqual(
					read_result_document(plain.result_id),
				);
				expect(retained.sources).toEqual(plain.sources);
				for (const source of retained.sources ?? []) {
					for (const { start, end, text } of source.passages) {
						expect(
							lookup(retained.result_id, {
								operation: 'verify',
								source_id: source.id,
								start,
								end,
								quote: text,
							}).verified,
						).toBe(true);
					}
				}
			}
			expect(readdirSync(directory).length - start).toBe(4);
		}
	},
);

it('preserves a complete canonical document when only the receipt forces selection', () => {
	const content = 'test'.repeat(300);
	const inline = present_result(page(content), {
		...options,
		retain: false,
	});
	const budget = tool_success_bytes(inline);
	expect(budget).toBeGreaterThan(2048);
	const response = present_result(page(content), {
		...options,
		output_budget_bytes: budget,
	}) as any;
	expect(tool_success_bytes(response)).toBeLessThanOrEqual(budget);
	expect(response.metadata.local_completeness).not.toBe('complete');
	expect(
		JSON.parse(read_result_document(response.result_id)),
	).toEqual(inline);
	expect(readdirSync(directory)).toHaveLength(1);
});

const compressed = (content: Buffer, declared: number) => {
	const id = randomUUID();
	const header = Buffer.alloc(8);
	header.write('OMR1');
	header.writeUInt32LE(declared, 4);
	writeFileSync(
		join(directory, id + '.omr'),
		Buffer.concat([header, gzipSync(content)]),
	);
	return id;
};

it('caps plain and compressed input, declared and actual decode size without limiting paging', () => {
	const base = read_result_document(save('timeout'));
	const exact = base.padEnd(EVIDENCE_MAX_BYTES, ' ');
	const over = exact + ' ';
	for (const id of [
		store_result(exact).result_id,
		compressed(Buffer.from(exact), exact.length),
	])
		expect(
			lookup(id, { operation: 'sources' }).sources[0].length,
		).toBe(7);
	const big = store_result(over);
	expect(read_result_chunk(big.result_id).content).toContain(
		'timeout',
	);
	for (const [id, reason] of [
		[big.result_id, 'too_large'],
		[compressed(Buffer.from(over), over.length), 'too_large'],
		[compressed(Buffer.from(over), 8), 'corrupt'],
		[compressed(Buffer.from(exact), 1), 'corrupt'],
		[compressed(Buffer.from('abc'), 4), 'corrupt'],
		[compressed(Buffer.from([255]), 1), 'corrupt'],
		[store_result('{bad json').result_id, 'corrupt'],
	]) {
		const outcome = () => {
			try {
				return lookup(id, { operation: 'sources' });
			} catch (error) {
				return document_failure(error);
			}
		};
		expect(outcome()).toBe(reason);
	}
});

it('respects deletion, expiry and capacity eviction on each lookup', () => {
	const id = save('text');
	const fail = () => {
		try {
			return read_result_document(id);
		} catch (error) {
			return document_failure(error);
		}
	};
	const path = join(directory, id + '.txt');
	utimesSync(path, 0, 0);
	expect(fail()).toBe('not_found');
	rmSync(path);
	expect(fail()).toBe('not_found');
	const second = save('new text');
	vi.stubEnv('RETRIEVER_RESULT_STORE_MAX_BYTES', '100');
	store_result('x'.repeat(100));
	expect(() => read_result_document(second)).toThrow();
});
