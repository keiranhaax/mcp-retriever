import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
	aggregate_url_results,
	canonical_result,
	fits_text_block,
	format_as_text,
	handle_large_result,
	type LargeResultResponse,
	type Section,
} from './results.js';
import { count_words } from './word_count.js';
import {
	get_result_storage_limit,
	store_result,
} from './result_store.js';

// Differential tests for the faster result shaping. The first
// implementation of each rule is kept below, unchanged, as the oracle
// (old_*); the module's version must give the same answer for every
// generated input, including the edges: lone surrogates, titles that
// straddle the 256-byte cut, the 4000-byte section budget, and the
// 80000-byte envelope limit.

// The store is replaced by a recorder, so the oracle and the module
// each hand it a text and the two texts can be compared byte for byte.
const state = vi.hoisted(() => ({
	stored: [] as string[],
	limit: 25 * 1024 * 1024,
}));
vi.mock('./result_store.js', async (original) => ({
	...(await original<typeof import('./result_store.js')>()),
	get_result_storage_limit: () => state.limit,
	store_result: (text: string) => {
		state.stored.push(text);
		return {
			result_id: 'stored-' + state.stored.length,
			total_lines: text.split('\n').length,
			expires_at: 'expiry',
		};
	},
}));

const CHARS_PER_TOKEN = 4;
const MAX_SAFE_BYTES = 80000;
interface FormatResult {
	text: string;
	sections: Section[];
	sections_truncated: boolean;
	total_lines: number;
}

// ---- oracle: results.ts before the speed-up (8c54ff6) ----

const old_byte_prefix = (
	value: string,
	max_bytes: number,
): string => {
	const bytes = Buffer.from(value);
	let end = Math.min(bytes.length, max_bytes);
	while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
	return bytes.toString('utf8', 0, end);
};

const old_format_as_text = (
	result: Record<string, unknown>,
	json: string,
): FormatResult => {
	const lines: string[] = [];
	const sections: Section[] = [];
	let current_line = 1;
	let section_bytes = 0;
	let sections_truncated = false;
	const add_section = (title: string) => {
		const bounded_title = old_byte_prefix(title, 256);
		if (bounded_title !== title) sections_truncated = true;
		const section = { title: bounded_title, line: current_line };
		const bytes =
			Buffer.byteLength(JSON.stringify(section, null, 2)) + 32;
		if (section_bytes + bytes > 4000) {
			sections_truncated = true;
			return;
		}
		section_bytes += bytes;
		sections.push(section);
	};

	const add_line = (line: string) => {
		if (line.startsWith('URL: ')) add_section(line);
		else if (/^#{1,3} /.test(line))
			add_section(line.slice(line.indexOf(' ') + 1));
		lines.push(line);
		current_line++;
	};

	const add_content = (content: string) => {
		for (const line of content.split('\n')) add_line(line);
	};

	const raw_contents = result.raw_contents as
		| Array<{ url: string; content: string }>
		| undefined;

	// Pages are shown from raw_contents, one section each. A content
	// beside them repeats that text, reformatted at most, so it stays in
	// the canonical JSON only.
	if (raw_contents?.length) {
		for (const item of raw_contents) {
			add_line('='.repeat(80));
			add_line(`URL: ${item.url}`);
			add_line('='.repeat(80));
			if (item.content) {
				add_content(item.content);
			}
			add_line('');
		}
	} else if (typeof result.content === 'string')
		add_content(result.content);

	if (result.metadata) {
		add_line('');
		add_line('='.repeat(80));
		add_section('METADATA');
		add_line('METADATA');
		add_line('='.repeat(80));
		add_content(JSON.stringify(result.metadata, null, 2));
	}

	// The readable view is only an aid; the canonical copy keeps every
	// JSON field (including siblings and per-URL metadata) losslessly.
	add_line('');
	add_section('FULL RESULT JSON');
	add_line('FULL RESULT JSON');
	add_content(json);

	return {
		text: lines.join('\n'),
		sections,
		sections_truncated,
		total_lines: current_line - 1,
	};
};
const old_handle_large_result = <T>(
	input: T,
	_provider_name: string,
	options: { force_storage?: boolean } = {},
): T | LargeResultResponse => {
	const result = canonical_result(input) as T;
	const json = JSON.stringify(result, null, 2);
	const char_count = json.length;

	// MCP carries this JSON as text inside another JSON envelope.
	const payload = JSON.stringify({
		content: [{ type: 'text', text: json }],
	});
	if (
		!options.force_storage &&
		Buffer.byteLength(payload, 'utf8') <= MAX_SAFE_BYTES
	) {
		return result;
	}

	// Do not construct a second, optional view for already-oversized JSON.
	// Compression stores the exact canonical JSON, not a lossy projection.
	const storage_limit = get_result_storage_limit();
	const canonical_bytes = Buffer.byteLength(json);
	let { text, sections, sections_truncated } =
		canonical_bytes > storage_limit
			? {
					text: json,
					sections: [{ title: 'FULL RESULT JSON', line: 1 }],
					sections_truncated: true,
				}
			: old_format_as_text(result as Record<string, unknown>, json);
	if (
		canonical_bytes <= storage_limit &&
		Buffer.byteLength(text) > storage_limit
	) {
		// The readable view is optional; never reject a canonical result
		// that fits simply because its content was repeated for navigation.
		text = `\nFULL RESULT JSON\n${json}`;
		const bare_json =
			Buffer.byteLength(text) > get_result_storage_limit();
		if (bare_json) text = json;
		sections = [
			{ title: 'FULL RESULT JSON', line: bare_json ? 1 : 2 },
		];
		sections_truncated = true;
	}
	const stored = store_result(text);

	const result_obj = result as Record<string, unknown>;
	const metadata = result_obj.metadata as
		| Record<string, unknown>
		| undefined;
	const word_count =
		typeof metadata?.word_count === 'number'
			? metadata.word_count
			: 'unknown';
	const urls_processed =
		typeof metadata?.urls_processed === 'number'
			? metadata.urls_processed
			: 'unknown';

	return {
		result_id: stored.result_id,
		total_lines: stored.total_lines,
		estimated_tokens: Math.round(char_count / CHARS_PER_TOKEN),
		expires_at: stored.expires_at,
		sections,
		sections_truncated,
		read_hint: `Call result_read with result_id="${stored.result_id}", offset=LINE_NUMBER, limit=50. Follow next_offset and next_byte_offset (as byte_offset) when present. The stored FULL RESULT JSON preserves every field.`,
		metadata: {
			word_count,
			urls_processed,
			source_provider:
				typeof result_obj.source_provider === 'string'
					? old_byte_prefix(result_obj.source_provider, 128)
					: undefined,
		},
	};
};

// ---- oracle: the word count and the envelope check ----

const old_count_words = (text: string): number =>
	text.split(/\s+/).filter(Boolean).length;

const old_fits_text_block = (json: string): boolean =>
	Buffer.byteLength(
		JSON.stringify({ content: [{ type: 'text', text: json }] }),
		'utf8',
	) <= MAX_SAFE_BYTES;

// ---- generators ----

const unit = (code: number) => String.fromCharCode(code);
const all_units = fc
	.integer({ min: 0, max: 0xffff })
	.map((code) => unit(code));
// Every UTF-16 unit the engine counts as whitespace, and the units
// just beside them that it does not.
const space_units: string[] = [];
const near_units: string[] = [];
for (let code = 0; code <= 0xffff; code++)
	if (/\s/.test(unit(code))) space_units.push(unit(code));
for (let code = 0; code <= 0xffff; code++)
	if (
		!/\s/.test(unit(code)) &&
		(/\s/.test(unit(code - 1)) || /\s/.test(unit(code + 1)))
	)
		near_units.push(unit(code));

const spacey_text = fc
	.array(
		fc.oneof(
			{
				weight: 4,
				arbitrary: fc.constantFrom('a', 'Z', '0', '-', '#', 'é'),
			},
			{ weight: 3, arbitrary: fc.constantFrom(...space_units) },
			{ weight: 2, arbitrary: fc.constantFrom(...near_units) },
			{ weight: 1, arbitrary: fc.constantFrom('🚀', '日', 'ß') },
			{ weight: 1, arbitrary: all_units },
		),
		{ maxLength: 400 },
	)
	.map((parts) => parts.join(''));

const title = fc.oneof(
	{ weight: 4, arbitrary: fc.string({ maxLength: 4 }) },
	{
		weight: 3,
		arbitrary: fc.string({ unit: 'grapheme-ascii', maxLength: 40 }),
	},
	{
		weight: 2,
		arbitrary: fc.string({ unit: 'binary', maxLength: 30 }),
	},
	// Two, three and four bytes a character, around the 256-byte cut.
	{
		weight: 1,
		arbitrary: fc
			.integer({ min: 120, max: 140 })
			.map((n) => 'é'.repeat(n)),
	},
	{
		weight: 1,
		arbitrary: fc
			.integer({ min: 82, max: 90 })
			.map((n) => unit(0x65e5).repeat(n)),
	},
	{
		weight: 1,
		arbitrary: fc
			.integer({ min: 60, max: 70 })
			.map((n) => '🚀'.repeat(n)),
	},
	{
		weight: 1,
		arbitrary: fc
			.integer({ min: 250, max: 262 })
			.map((n) => 'a'.repeat(n)),
	},
	// A lone surrogate, which the byte copy turns into U+FFFD.
	{
		weight: 1,
		arbitrary: fc.constantFrom(
			unit(0xd800),
			'ab' + unit(0xdc00),
			unit(0xdbff) + 'x',
		),
	},
);
const line = fc.oneof(
	{
		weight: 5,
		arbitrary: fc
			.tuple(
				fc.integer({ min: 0, max: 5 }),
				fc.constantFrom(' ', ' ', ' ', '', '\t'),
				title,
			)
			.map(([hashes, gap, text]) => '#'.repeat(hashes) + gap + text),
	},
	{ weight: 2, arbitrary: title.map((text) => 'URL: ' + text) },
	{ weight: 1, arbitrary: title.map((text) => 'URL:' + text) },
	{ weight: 1, arbitrary: title.map((text) => ' ' + text) },
	{ weight: 1, arbitrary: title.map((text) => 'url: ' + text) },
	{ weight: 3, arbitrary: fc.string({ maxLength: 30 }) },
	{ weight: 1, arbitrary: fc.constant('') },
);
const content = fc
	.tuple(
		fc.array(line, { maxLength: 160 }),
		fc.constantFrom('\n', '\n', '\r\n'),
		fc.constantFrom('', '', '\n'),
		fc.constantFrom('', '', '\n'),
	)
	.map(
		([lines, glue, before, after]) =>
			before + lines.join(glue) + after,
	);
// Short titles, so the 4000-byte budget ends with a small remainder.
const many_short_headings = fc
	.array(
		fc
			.tuple(
				fc.integer({ min: 1, max: 3 }),
				fc.string({ maxLength: 3 }),
			)
			.map(([hashes, text]) => '#'.repeat(hashes) + ' ' + text),
		{ minLength: 40, maxLength: 120 },
	)
	.map((lines) => lines.join('\n'));
const page_content = fc.oneof(
	{ weight: 4, arbitrary: content },
	{ weight: 2, arbitrary: many_short_headings },
	{ weight: 1, arbitrary: fc.constant('') },
);
const url = fc.oneof(
	fc.webUrl(),
	fc.string({ unit: 'binary', maxLength: 20 }),
);
const metadata = fc.oneof(
	fc.constant(undefined),
	fc.constant({}),
	fc.dictionary(
		fc.stringMatching(/^[a-z_]{1,8}$/),
		fc.oneof(
			fc.jsonValue({ depthSize: 'small' }),
			fc.integer(),
			fc.string({ maxLength: 20 }),
		),
		{ maxKeys: 4 },
	),
	fc.record({
		word_count: fc.integer({ min: 0, max: 100000 }),
		urls_processed: fc.integer({ min: 0, max: 20 }),
		title: fc.string({ maxLength: 20 }),
	}),
);
const source_provider = fc.oneof(
	fc.constant(undefined),
	fc.constantFrom('firecrawl_scrape', 'tavily'),
	fc.integer({ min: 40, max: 70 }).map((n) => 'é'.repeat(n)),
	fc.string({ unit: 'binary', maxLength: 10 }),
);
const result_shape = fc
	.tuple(
		fc.option(
			fc.array(fc.record({ url, content: page_content }), {
				maxLength: 3,
			}),
			{ nil: undefined },
		),
		fc.constantFrom('rebuilds', 'differs', 'absent'),
		page_content,
		metadata,
		source_provider,
	)
	.map(([raw_contents, relation, other, meta, provider]) => {
		const rebuilt = (raw_contents ?? [])
			.map((item) => item.content)
			.join('\n\n');
		return {
			...(raw_contents === undefined ? {} : { raw_contents }),
			...(relation === 'absent'
				? {}
				: { content: relation === 'rebuilds' ? rebuilt : other }),
			...(meta === undefined ? {} : { metadata: meta }),
			...(provider === undefined
				? {}
				: { source_provider: provider }),
		} as Record<string, unknown>;
	});

// ---- count_words ----

describe('count_words differs from split(/\\s+/) nowhere', () => {
	it('agrees on every UTF-16 unit alone and in context', () => {
		for (let code = 0; code <= 0xffff; code++) {
			const one = unit(code);
			for (const text of [
				one,
				'a' + one,
				one + 'a',
				'a' + one + 'b',
				one + one,
				'a' + one + one + 'b',
			])
				if (count_words(text) !== old_count_words(text))
					expect.fail(
						'unit ' +
							code.toString(16) +
							' in ' +
							JSON.stringify(text),
					);
		}
	});

	it('agrees on generated texts, whitespace and near-whitespace included', () => {
		fc.assert(
			fc.property(spacey_text, (text) => {
				expect(count_words(text)).toBe(old_count_words(text));
			}),
			{ numRuns: 3000 },
		);
	});

	it('agrees on arbitrary strings', () => {
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', maxLength: 2000 }),
				(text) => {
					expect(count_words(text)).toBe(old_count_words(text));
				},
			),
			{ numRuns: 1500 },
		);
	});

	it('is what aggregate_url_results reports as word_count', () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						url,
						content: spacey_text,
						success: fc.boolean(),
					}),
					{ maxLength: 4 },
				),
				(results) => {
					const succeeded = results.filter((r) => r.success);
					if (succeeded.length === 0) return;
					const aggregated = aggregate_url_results(
						results,
						'p',
						results.map((r) => r.url),
						'basic',
					);
					expect(aggregated.metadata.word_count).toBe(
						old_count_words(
							succeeded.map((r) => r.content).join('\n\n'),
						),
					);
				},
			),
			{ numRuns: 1000 },
		);
	});
});

// ---- fits_text_block ----

const special_unit = fc.constantFrom(
	unit(1),
	unit(0x1f),
	'"',
	'\\',
	'\n',
	'é',
	unit(0x65e5),
	unit(0xd800),
	unit(0xdc00),
	'x',
);
const with_specials = (
	filler: string,
	length: number,
	at: number,
	specials: string[],
) => {
	const edge = specials.join('');
	const start = Math.min(at, length - edge.length);
	return (
		filler.repeat(Math.max(0, start)) +
		edge +
		filler.repeat(Math.max(0, length - start - edge.length))
	);
};

describe('fits_text_block agrees with building the MCP text block', () => {
	it('at the length where a plain ASCII text just fits', () => {
		const plain = old_fits_text_block(
			'x'.repeat(MAX_SAFE_BYTES - 39),
		);
		expect(plain).toBe(true);
		fc.assert(
			fc.property(
				fc.integer({ min: -4, max: 4 }),
				fc.nat(80000),
				fc.array(special_unit, { maxLength: 3 }),
				(delta, at, specials) => {
					const json = with_specials(
						'x',
						MAX_SAFE_BYTES - 39 + delta,
						at,
						specials,
					);
					expect(fits_text_block(json)).toBe(
						old_fits_text_block(json),
					);
				},
			),
			{ numRuns: 1500 },
		);
	});

	it('at the length where six bytes a unit just fit', () => {
		// 13326 control characters escape to 79956 bytes, one more does not.
		const edge = Math.floor((MAX_SAFE_BYTES - 39) / 6);
		expect(old_fits_text_block(unit(1).repeat(edge))).toBe(true);
		expect(old_fits_text_block(unit(1).repeat(edge + 1))).toBe(false);
		fc.assert(
			fc.property(
				fc.integer({ min: -4, max: 4 }),
				fc.nat(20000),
				fc.array(special_unit, { maxLength: 3 }),
				fc.constantFrom(unit(1), unit(0x1f), unit(0xd800), '\n', '"'),
				(delta, at, specials, filler) => {
					const json = with_specials(
						filler,
						edge + delta,
						at,
						specials,
					);
					expect(fits_text_block(json)).toBe(
						old_fits_text_block(json),
					);
				},
			),
			{ numRuns: 1500 },
		);
	});

	it('on texts of any length and make-up', () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.oneof(
						special_unit,
						all_units,
						fc.constantFrom('a', 'b', ' '),
					),
					{
						minLength: 1,
						maxLength: 6,
					},
				),
				fc.integer({ min: 0, max: 95000 }),
				(pattern, length) => {
					const chunk = pattern.join('');
					const json = chunk
						.repeat(Math.ceil(length / chunk.length))
						.slice(0, length);
					expect(fits_text_block(json)).toBe(
						old_fits_text_block(json),
					);
				},
			),
			{ numRuns: 1500 },
		);
	});
});

// ---- format_as_text ----

describe('format_as_text gives the text, sections and line count it always did', () => {
	it('for generated results and JSON', () => {
		fc.assert(
			fc.property(
				result_shape,
				fc.oneof(
					fc.constant(undefined),
					content,
					many_short_headings,
				),
				(result, other_json) => {
					const json = other_json ?? JSON.stringify(result, null, 2);
					expect(format_as_text(result, json)).toStrictEqual(
						old_format_as_text(result, json),
					);
				},
			),
			{ numRuns: 2000 },
		);
	});

	it('for results whose headings use up the section budget', () => {
		fc.assert(
			fc.property(
				many_short_headings,
				many_short_headings,
				fc.integer({ min: 0, max: 1 }),
				(first, second, with_metadata) => {
					const result: Record<string, unknown> = {
						raw_contents: [
							{ url: 'https://example.com/a', content: first },
							{ url: 'https://example.com/b', content: second },
						],
						...(with_metadata ? { metadata: { word_count: 3 } } : {}),
					};
					const json = JSON.stringify(result, null, 2);
					expect(format_as_text(result, json)).toStrictEqual(
						old_format_as_text(result, json),
					);
				},
			),
			{ numRuns: 1000 },
		);
	});
});

// ---- handle_large_result ----

interface Outcome {
	value: unknown;
	stored: string[];
}
const outcome_of = (
	fn: typeof handle_large_result,
	input: unknown,
	options: { force_storage?: boolean },
	limit: number,
): Outcome => {
	state.stored = [];
	state.limit = limit;
	const value = fn(input, 'op', options);
	return { value, stored: state.stored.slice() };
};

describe('handle_large_result keeps its decisions and what it stores', () => {
	it('for results of any size, quota and force_storage', () => {
		fc.assert(
			fc.property(
				result_shape,
				fc.oneof(
					{ weight: 5, arbitrary: fc.integer({ min: 1, max: 3 }) },
					{ weight: 2, arbitrary: fc.integer({ min: 4, max: 30 }) },
					{ weight: 1, arbitrary: fc.integer({ min: 31, max: 150 }) },
				),
				fc.boolean(),
				fc.constantFrom(0, 1, 2, 3, 4, 5, 6, 7),
				(shape, repeat, force_storage, limit_kind) => {
					const result = {
						...shape,
						raw_contents: (
							(shape.raw_contents as
								| Array<{ url: string; content: string }>
								| undefined) ?? [
								{ url: 'https://example.com', content: '' },
							]
						).map((item) => ({
							url: item.url,
							content: item.content.repeat(repeat),
						})),
					};
					const options = { force_storage };
					const roomy = 25 * 1024 * 1024;
					const expected = outcome_of(
						old_handle_large_result,
						result,
						options,
						roomy,
					);
					const actual = outcome_of(
						handle_large_result,
						result,
						options,
						roomy,
					);
					expect(actual).toStrictEqual(expected);

					// The quota at, and either side of, the two sizes it is
					// compared with: the canonical JSON and the readable text.
					const json = JSON.stringify(
						canonical_result(result),
						null,
						2,
					);
					const json_bytes = Buffer.byteLength(json);
					const text_bytes = Buffer.byteLength(
						expected.stored[0] ?? json,
					);
					const limit = [
						json_bytes - 1,
						json_bytes,
						json_bytes + 1,
						text_bytes - 1,
						text_bytes,
						text_bytes + 1,
						json_bytes + 20,
						300,
					][limit_kind];
					expect(
						outcome_of(handle_large_result, result, options, limit),
					).toStrictEqual(
						outcome_of(
							old_handle_large_result,
							result,
							options,
							limit,
						),
					);
				},
			),
			{ numRuns: 1200 },
		);
	});

	it('for results just either side of the inline limit', () => {
		fc.assert(
			fc.property(
				fc.array(special_unit, { maxLength: 40 }),
				fc.integer({ min: -40, max: 40 }),
				fc.constantFrom(false, true),
				(specials, delta, plain_tail) => {
					const extras = specials.join('');
					const bytes_of = (pad: number) => {
						const probe = { note: extras + 'x'.repeat(pad) };
						return Buffer.byteLength(
							JSON.stringify({
								content: [
									{
										type: 'text',
										text: JSON.stringify(probe, null, 2),
									},
								],
							}),
						);
					};
					const pad = Math.max(
						0,
						MAX_SAFE_BYTES - bytes_of(0) + delta,
					);
					const result = {
						note: extras + 'x'.repeat(pad),
						...(plain_tail ? { source_provider: 'p' } : {}),
					};
					const options = {};
					const roomy = 25 * 1024 * 1024;
					expect(
						outcome_of(handle_large_result, result, options, roomy),
					).toStrictEqual(
						outcome_of(
							old_handle_large_result,
							result,
							options,
							roomy,
						),
					);
				},
			),
			{ numRuns: 1200 },
		);
	});
});
