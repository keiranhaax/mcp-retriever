import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	aggregate_url_results,
	canonical_result,
	handle_large_result,
	type LargeResultResponse,
} from './results.js';
import { read_result_chunk } from './result_store.js';
import { ErrorType, ProviderError } from './types.js';

// Property tests for how large results are kept (3bf71aa, 65977a9,
// 70d3f50): a stored result carries every field of the canonical
// result, content is dropped only when raw_contents rebuilds it
// exactly, and a result goes inline exactly when its MCP text block
// fits.

let result_dir: string;
const saved = {
	dir: process.env.RETRIEVER_RESULT_DIR,
	max: process.env.RETRIEVER_RESULT_MAX_BYTES,
};
beforeEach(() => {
	result_dir = mkdtempSync(join(tmpdir(), 'retriever-results-prop-'));
	process.env.RETRIEVER_RESULT_DIR = result_dir;
	delete process.env.RETRIEVER_RESULT_MAX_BYTES;
});
afterEach(() => {
	if (saved.dir === undefined)
		delete process.env.RETRIEVER_RESULT_DIR;
	else process.env.RETRIEVER_RESULT_DIR = saved.dir;
	if (saved.max === undefined)
		delete process.env.RETRIEVER_RESULT_MAX_BYTES;
	else process.env.RETRIEVER_RESULT_MAX_BYTES = saved.max;
	rmSync(result_dir, { recursive: true, force: true });
});

const read_whole = (result_id: string) => {
	let offset = 1;
	let byte_offset = 0;
	let text = '';
	for (;;) {
		const chunk = read_result_chunk(
			result_id,
			offset,
			500,
			byte_offset,
		);
		text += chunk.content;
		if (chunk.next_offset === undefined) return text;
		if (chunk.next_byte_offset === undefined) text += '\n';
		offset = chunk.next_offset;
		byte_offset = chunk.next_byte_offset ?? 0;
	}
};

// The canonical JSON a stored text ends with, however it was framed.
const stored_json = (text: string): unknown => {
	try {
		return JSON.parse(text);
	} catch {
		const marker = '\nFULL RESULT JSON\n';
		return JSON.parse(
			text.slice(text.lastIndexOf(marker) + marker.length),
		);
	}
};

const words = fc.string({ unit: 'grapheme', maxLength: 30 });
const page = fc.record({
	url: fc.webUrl({ withQueryParameters: true }),
	content: fc.oneof(
		words,
		fc.constant(''),
		fc.string({ unit: 'binary', maxLength: 30 }),
	),
});
const result_arbitrary = fc
	.tuple(
		fc.array(page, { maxLength: 4 }),
		fc.constantFrom('rebuilds', 'differs', 'absent'),
		words,
		fc.dictionary(
			fc.stringMatching(/^[a-z_]{1,8}$/),
			fc.jsonValue({ depthSize: 'small' }),
			{ maxKeys: 4 },
		),
		fc.option(fc.jsonValue({ depthSize: 'small' }), {
			nil: undefined,
		}),
	)
	.map(([raw_contents, relation, content, extras, metadata]) => {
		const rebuilt = raw_contents
			.map((item) => item.content)
			.join('\n\n');
		return {
			...extras,
			raw_contents,
			...(relation === 'absent'
				? {}
				: {
						content:
							relation === 'rebuilds'
								? rebuilt
								: rebuilt + content + 'x',
					}),
			...(metadata === undefined ? {} : { metadata }),
		} as Record<string, unknown>;
	});

describe('canonical_result', () => {
	it('drops content only when raw_contents rebuilds it exactly', () => {
		fc.assert(
			fc.property(result_arbitrary, (result) => {
				const before = JSON.stringify(result);
				const canonical = canonical_result(result) as Record<
					string,
					unknown
				>;
				expect(JSON.stringify(result)).toBe(before);
				const pages = result.raw_contents as Array<{
					content: string;
				}>;
				const rebuilds =
					pages.length > 0 &&
					result.content ===
						pages.map((item) => item.content).join('\n\n');
				if (rebuilds) {
					expect('content' in canonical).toBe(false);
					const { content: _dropped, ...rest } = result;
					expect(canonical).toEqual(rest);
				} else {
					expect(canonical).toBe(result);
				}
			}),
			{ numRuns: 300 },
		);
	});

	it('passes anything that is not a plain object through untouched', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constant(null),
					fc.constant(undefined),
					fc.string(),
					fc.integer(),
					fc.array(fc.jsonValue({ depthSize: 'small' })),
				),
				(value) => {
					expect(canonical_result(value)).toBe(value);
				},
			),
		);
	});
});

describe('handle_large_result', () => {
	it('keeps every field of the canonical result in what it stores', () => {
		fc.assert(
			fc.property(result_arbitrary, (result) => {
				const handle = handle_large_result(result, 'prop', {
					force_storage: true,
				}) as LargeResultResponse;
				expect(handle.result_id).toMatch(/^[0-9a-f-]{36}$/);
				const stored = stored_json(read_whole(handle.result_id));
				expect(stored).toEqual(
					JSON.parse(JSON.stringify(canonical_result(result))),
				);
				// A client can always rebuild what was left out.
				const back = stored as Record<string, unknown>;
				const pages = back.raw_contents as Array<{ content: string }>;
				if (!('content' in back) && 'content' in result)
					expect(result.content).toBe(
						pages.map((item) => item.content).join('\n\n'),
					);
				expect(handle.sections.at(-1)?.title).toBe(
					'FULL RESULT JSON',
				);
				for (const section of handle.sections)
					expect(section.line).toBeGreaterThanOrEqual(1);
				expect(handle.total_lines).toBeGreaterThanOrEqual(1);
			}),
			{ numRuns: 120 },
		);
	});

	it('keeps them too when the canonical JSON is beyond the readable-view quota', () => {
		// 65977a9: an oversized canonical result is stored compressed and
		// whole, with no second readable copy of it.
		fc.assert(
			fc.property(
				result_arbitrary,
				fc.integer({ min: 450, max: 900 }),
				(result, repeat) => {
					process.env.RETRIEVER_RESULT_MAX_BYTES = '4000';
					const big = {
						...result,
						filler: 'abc def ghi '.repeat(repeat),
					};
					const handle = handle_large_result(big, 'prop', {
						force_storage: true,
					}) as LargeResultResponse;
					expect(
						readdirSync(result_dir).filter((name) =>
							name.endsWith('.omr'),
						),
					).toHaveLength(1);
					// The stored text is the bare canonical JSON itself.
					expect(JSON.parse(read_whole(handle.result_id))).toEqual(
						JSON.parse(JSON.stringify(canonical_result(big))),
					);
					expect(handle.sections).toEqual([
						{ title: 'FULL RESULT JSON', line: 1 },
					]);
					expect(handle.sections_truncated).toBe(true);
					for (const name of readdirSync(result_dir))
						rmSync(join(result_dir, name));
				},
			),
			{ numRuns: 25 },
		);
	});

	it('goes inline exactly when its MCP text block fits in 80000 bytes', () => {
		// 70d3f50: the limit counts the text block the client receives,
		// including the escaping JSON adds, and nothing else.
		fc.assert(
			fc.property(
				fc.integer({ min: 20_000, max: 40_000 }),
				fc.constantFrom('a', '"', '\\', '\n', '\u{e9}', '\u{1f600}'),
				fc.integer({ min: -30, max: 30 }),
				(count, char, nudge) => {
					const result = { content: char.repeat(count + nudge * 10) };
					const json = JSON.stringify(result, null, 2);
					const envelope = Buffer.byteLength(
						JSON.stringify({
							content: [{ type: 'text', text: json }],
						}),
					);
					const handled = handle_large_result(result, 'prop');
					if (envelope <= 80_000) expect(handled).toBe(result);
					else expect(handled).toHaveProperty('result_id');
				},
			),
			{ numRuns: 120 },
		);
	});
});

describe('aggregate_url_results', () => {
	const outcome = fc.record({
		url: fc.webUrl(),
		content: words,
		success: fc.boolean(),
		metadata: fc.option(fc.record({ title: words }), {
			nil: undefined,
		}),
	});

	it('fails without a retry only when every URL failed, and reports each URL once', () => {
		fc.assert(
			fc.property(
				fc.array(outcome, { minLength: 1, maxLength: 8 }),
				fc.constantFrom('basic', 'advanced'),
				(outcomes, depth) => {
					const urls = outcomes.map((item) => item.url);
					const good = outcomes.filter((item) => item.success);
					if (good.length === 0) {
						let failure: unknown;
						try {
							aggregate_url_results(outcomes, 'prov', urls, depth);
						} catch (error) {
							failure = error;
						}
						expect(failure).toBeInstanceOf(ProviderError);
						expect((failure as ProviderError).type).toBe(
							ErrorType.PROVIDER_ERROR,
						);
						expect(
							(failure as ProviderError).details?.retryable,
						).toBe(false);
						return;
					}
					const result = aggregate_url_results(
						outcomes,
						'prov',
						urls,
						depth,
					);
					expect(result.raw_contents).toEqual(
						good.map(({ url, content }) => ({ url, content })),
					);
					expect(result.content).toBe(
						good.map((item) => item.content).join('\n\n'),
					);
					expect(result.metadata.successful_extractions).toBe(
						good.length,
					);
					expect(result.metadata.urls_processed).toBe(urls.length);
					const failed = outcomes.filter((item) => !item.success);
					expect(result.metadata.failed_urls).toEqual(
						failed.length
							? failed.map((item) => item.url)
							: undefined,
					);
					// What it returns is what canonical_result can rebuild.
					expect(canonical_result(result)).not.toHaveProperty(
						'content',
					);
				},
			),
			{ numRuns: 200 },
		);
	});
});
