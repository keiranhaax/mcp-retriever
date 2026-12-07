import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	canonical_result,
	handle_large_result,
	present_job_result,
	type LargeResultResponse,
} from './results.js';
import {
	read_result_chunk,
	RESULT_READ_LIMIT,
} from './result_store.js';

// The inline limit: 20000 tokens of 4 bytes, applied to the size of
// the MCP text block as it is sent (JSON inside a JSON envelope).
const MAX_SAFE_BYTES = 80_000;

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-results-inv-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_RESULT_TTL_MS', '');
	vi.stubEnv('RETRIEVER_RESULT_MAX_BYTES', '');
	vi.stubEnv('RETRIEVER_RESULT_STORE_MAX_BYTES', '');
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});
const reset_directory = () => {
	rmSync(directory, { recursive: true, force: true });
	mkdirSync(directory, { recursive: true });
};

const payload_bytes = (result: unknown) =>
	Buffer.byteLength(
		JSON.stringify({
			content: [
				{ type: 'text', text: JSON.stringify(result, null, 2) },
			],
		}),
	);

/** Reads a stored result back, page by page, as one text. */
const read_all = (
	result_id: string,
): { text: string; total_lines: number } => {
	const pages: ReturnType<typeof read_result_chunk>[] = [];
	let offset = 1;
	let byte_offset = 0;
	for (let step = 0; step < 100_000; step++) {
		const page = read_result_chunk(
			result_id,
			offset,
			RESULT_READ_LIMIT,
			byte_offset,
		);
		pages.push(page);
		if (page.next_offset === undefined) break;
		offset = page.next_offset;
		byte_offset = page.next_byte_offset ?? 0;
	}
	let text = '';
	pages.forEach((page, index) => {
		if (index > 0 && pages[index - 1].next_byte_offset === undefined)
			text += '\n';
		text += page.content;
	});
	return { text, total_lines: pages[0].total_lines };
};

const line = fc.constantFrom(
	'plain text',
	'# Title',
	'## Subtitle',
	'### Third level',
	'URL: https://example.com/inside',
	'',
	'quote " and \\ backslash',
	'日本語 and 😀',
);
const body = fc
	.tuple(
		fc.array(line, { maxLength: 30 }),
		fc.constantFrom(0, 1_000, 30_000, 70_000, 120_000),
	)
	.map(
		([lines, pad]) =>
			lines.join('\n') + '\n' + 'ab '.repeat(Math.floor(pad / 3)),
	);
const page = fc.record({
	url: fc.constantFrom(
		'https://a.example/x',
		'https://b.example/y?q=1',
	),
	content: body,
});
const metadata = fc.option(
	fc.record({
		word_count: fc.option(fc.integer({ min: 0, max: 1_000_000 }), {
			nil: undefined,
		}),
		urls_processed: fc.option(fc.integer({ min: 0, max: 50 }), {
			nil: undefined,
		}),
	}),
	{ nil: undefined },
);
const result_arb = fc
	.tuple(
		fc.array(page, { minLength: 1, maxLength: 3 }),
		fc.boolean(),
		metadata,
		fc.constantFrom(undefined, 'tavily', 'x'.repeat(300)),
	)
	.map(([raw_contents, reconstructible, meta, provider]) => ({
		content: reconstructible
			? raw_contents.map((item) => item.content).join('\n\n')
			: 'a summary',
		raw_contents,
		...(meta ? { metadata: meta } : {}),
		...(provider ? { source_provider: provider } : {}),
	}));

describe('canonical_result', () => {
	// TESTED over random results: the canonical form removes the
	// "content" field only when it is exactly the pages' contents
	// joined by a blank line, keeps every other field (same values),
	// is idempotent, and leaves every other value as it is (the same
	// object back for a result it cannot shorten).
	it('drops only a content that raw_contents rebuilds exactly', () => {
		fc.assert(
			fc.property(
				result_arb,
				fc.oneof(
					fc.constant(null),
					fc.string(),
					fc.integer(),
					fc.array(fc.integer()),
				),
				(result, other) => {
					const rebuilt =
						result.content ===
						result.raw_contents
							.map((item) => item.content)
							.join('\n\n');
					const canonical = canonical_result(result) as Record<
						string,
						unknown
					>;
					if (rebuilt) {
						expect('content' in canonical).toBe(false);
						const { content: _content, ...rest } = result;
						expect(canonical).toEqual(rest);
					} else {
						expect(canonical).toBe(result);
					}
					expect(canonical_result(canonical)).toBe(canonical);
					expect(canonical_result(other)).toBe(other);
				},
			),
			{ numRuns: 200 },
		);
	});
});

describe('handle_large_result', () => {
	// TESTED around the limit by enumeration (7 sizes, one byte
	// apart, either side of the exact crossing): a result is returned
	// as it is exactly when its MCP text block is at most 80000
	// bytes, and a handle otherwise, found by padding one string
	// field with single-byte characters. force_storage always gives a
	// handle.
	it('switches from inline to stored at exactly 80000 bytes', () => {
		const padded = (count: number) => ({
			content: 'a'.repeat(count),
		});
		let low = 0;
		let high = 100_000;
		while (low < high) {
			const middle = Math.ceil((low + high) / 2);
			if (payload_bytes(padded(middle)) <= MAX_SAFE_BYTES)
				low = middle;
			else high = middle - 1;
		}
		expect(payload_bytes(padded(low))).toBe(MAX_SAFE_BYTES);
		for (let count = low - 3; count <= low + 3; count++) {
			const input = padded(count);
			const out = handle_large_result(input, 'fixture');
			if (count <= low) expect(out, String(count)).toBe(input);
			else expect(out, String(count)).toHaveProperty('result_id');
		}
		expect(
			handle_large_result(padded(1), 'fixture', {
				force_storage: true,
			}),
		).toHaveProperty('result_id');
	});

	// TESTED over random results (1 to 3 pages with up to 120 kB each,
	// headings and URL lines, quotes and non-ASCII text, with and
	// without a rebuildable content or metadata), with and without
	// forced storage. Invariants:
	//  1. inline exactly when the text block fits and storage is not
	//     forced, and then it is the canonical result;
	//  2. a stored result reads back, page by page, as a text that ends
	//     with the canonical JSON, so no field is lost;
	//  3. the handle's total_lines is the stored text's line count;
	//  4. section markers point at real lines: in order, inside the
	//     text, and each names the text of its own line (unless the
	//     marker list was cut short);
	//  5. a handle is small enough to send in the same envelope.
	it('keeps every field, stores losslessly and describes what it stored', () => {
		fc.assert(
			fc.property(result_arb, fc.boolean(), (result, force) => {
				reset_directory();
				const canonical = canonical_result(result);
				const json = JSON.stringify(canonical, null, 2);
				const fits = payload_bytes(canonical) <= MAX_SAFE_BYTES;
				const out = handle_large_result(result, 'fixture', {
					force_storage: force,
				});
				if (fits && !force) {
					expect(out).toEqual(canonical);
					return;
				}
				const handle = out as LargeResultResponse;
				expect(typeof handle.result_id).toBe('string');
				const stored = read_all(handle.result_id);
				expect(stored.text.endsWith(json)).toBe(true);
				expect(stored.total_lines).toBe(handle.total_lines);
				expect(stored.text.split('\n').length).toBe(
					handle.total_lines,
				);
				const lines = stored.text.split('\n');
				let previous = 0;
				for (const section of handle.sections) {
					expect(section.line).toBeGreaterThanOrEqual(1);
					expect(section.line).toBeLessThanOrEqual(
						handle.total_lines,
					);
					if (!handle.sections_truncated) {
						expect(section.line).toBeGreaterThanOrEqual(previous);
						previous = section.line;
						expect(lines[section.line - 1]).toContain(section.title);
					}
				}
				expect(
					Buffer.byteLength(JSON.stringify(handle)),
				).toBeLessThan(MAX_SAFE_BYTES / 4);
			}),
			{ numRuns: 30 },
		);
	});
});

describe('handle_large_result under a tight storage limit', () => {
	// TESTED on two pinned sizes of one result whose canonical JSON
	// fits the storage limit while its readable view (which repeats the
	// content for navigation) does not: the canonical JSON is still
	// stored whole, never rejected for the optional view. With room for
	// a short header the stored text is that header and the JSON (the
	// marker points at line 2); with room for the JSON only, the bare
	// JSON (marker at line 1). Both report truncated markers.
	it('stores the canonical JSON when only the readable view is too big', () => {
		const result = {
			content: 'word '.repeat(20_000),
			metadata: { word_count: 20_000 },
		};
		const json = JSON.stringify(result, null, 2);
		const json_bytes = Buffer.byteLength(json);
		for (const [room, line_of_marker, header] of [
			[100, 2, '\nFULL RESULT JSON\n'],
			[3, 1, ''],
		] as const) {
			reset_directory();
			vi.stubEnv(
				'RETRIEVER_RESULT_MAX_BYTES',
				String(json_bytes + room),
			);
			const handle = handle_large_result(
				result,
				'fixture',
			) as LargeResultResponse;
			const stored = read_all(handle.result_id);
			expect(stored.text, 'room ' + room).toBe(header + json);
			expect(handle.sections).toEqual([
				{ title: 'FULL RESULT JSON', line: line_of_marker },
			]);
			expect(handle.sections_truncated).toBe(true);
		}
	});
});

describe('present_job_result', () => {
	// TESTED around the envelope limit by enumeration (9 sizes, a few
	// bytes apart, across the exact crossing): a result whose text block
	// fits on its own but not together with the job metadata is stored,
	// and one that fits with the metadata is sent whole. So the answer
	// is "complete" exactly when the whole envelope fits.
	it('counts the job metadata when deciding between sending and storing', () => {
		const meta = {
			provider: 'tavily',
			operation: 'research',
			job_id: 'job-1',
		};
		const envelope = (count: number, local_completeness: string) =>
			Buffer.byteLength(
				JSON.stringify({
					_meta: { retriever: { ...meta, local_completeness } },
					content: [
						{
							type: 'text',
							text: JSON.stringify(
								{ content: 'a'.repeat(count) },
								null,
								2,
							),
						},
					],
				}),
			);
		let low = 0;
		let high = 100_000;
		while (low < high) {
			const middle = Math.ceil((low + high) / 2);
			if (envelope(middle, 'complete') <= MAX_SAFE_BYTES)
				low = middle;
			else high = middle - 1;
		}
		expect(envelope(low, 'complete')).toBe(MAX_SAFE_BYTES);
		for (let count = low - 6; count <= low + 2; count += 1) {
			reset_directory();
			const { local_completeness } = present_job_result(
				{ content: 'a'.repeat(count) },
				'fixture',
				'research',
				meta,
			);
			expect(local_completeness, String(count)).toBe(
				count <= low ? 'complete' : 'retained',
			);
		}
	});

	const small_metadata = fc.record({
		provider: fc.constantFrom('tavily', 'exa'),
		operation: fc.constantFrom('research', 'crawl'),
		job_id: fc.string({ maxLength: 40 }),
	});

	// TESTED over random results up to about 360 kB and small
	// metadata: the job text that is sent, wrapped in the envelope the
	// MCP layer adds (metadata and the text block), never exceeds
	// 80000 bytes, and the completeness it reports says whether the
	// full result was kept in the text ("complete") or stored
	// ("retained"), never the reverse.
	it('keeps its whole envelope within the byte limit and reports honestly', () => {
		fc.assert(
			fc.property(result_arb, small_metadata, (result, meta) => {
				reset_directory();
				const { text, local_completeness } = present_job_result(
					result,
					'fixture',
					'research',
					meta,
				);
				const envelope = Buffer.byteLength(
					JSON.stringify({
						_meta: { retriever: { ...meta, local_completeness } },
						content: [{ type: 'text', text }],
					}),
				);
				expect(envelope).toBeLessThanOrEqual(MAX_SAFE_BYTES);
				const parsed = JSON.parse(text) as Record<string, unknown>;
				if (local_completeness === 'retained') {
					expect(parsed).toHaveProperty('result_id');
				} else {
					expect(local_completeness).toBe('complete');
					expect(parsed).not.toHaveProperty('result_id');
					expect(parsed).toEqual(
						JSON.parse(JSON.stringify(canonical_result(result))),
					);
				}
			}),
			{ numRuns: 30 },
		);
	});
});
