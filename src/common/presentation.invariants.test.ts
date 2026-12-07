import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	canonical_result,
	present_result,
	tool_result_bytes,
	validate_presentation,
} from './presentation.js';
import { read_result_chunk } from './result_store.js';
import { ErrorType, ProviderError } from './types.js';

// Invariants of result presentation: the byte budget, the offsets of
// selected passages, and recoverability of the canonical result. Each
// property runs a fixed number of cases from a fixed seed; set
// INVARIANT_SEED and INVARIANT_SCALE to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);
const config = { numRuns: 60 * scale, seed };

const needle_words = [
	'needle',
	'alpha',
	'beta',
	'café',
	'日本語',
	'😀',
];
const text = (max: number, min = 0) =>
	fc
		.array(
			fc.oneof(
				{
					weight: 6,
					arbitrary: fc.constantFrom(
						...needle_words,
						'the',
						'of',
						'x',
					),
				},
				{
					weight: 1,
					arbitrary: fc.constantFrom(
						'\n',
						'\n\n',
						' ',
						'# Head\n',
						'```\ncode\n```\n',
						'https://x.test/a',
						'[ref](https://x.test)',
						'"',
						'\\',
						'\x01',
					),
				},
			),
			{ minLength: min, maxLength: max },
		)
		.map((parts) => parts.join(' '));
const url = fc.constantFrom(
	'https://a.test/p',
	'https://b.test/q?x=1',
	'https://c.test/',
);
const search_results = fc.array(
	fc.record({
		title: text(6),
		url,
		snippet: text(260, 60),
		source_provider: fc.constant('fixture'),
	}),
	{ maxLength: 40 },
);
const warnings = fc.oneof(
	fc.constant(undefined),
	fc.array(
		fc.oneof(
			text(8),
			fc.string({ maxLength: 700 }),
			fc.constant('😀'.repeat(160) + 'x'.repeat(0)),
		),
		{ maxLength: 6 },
	),
);
const processing_result = fc
	.tuple(
		fc.array(fc.record({ url, content: text(1800, 300) }), {
			maxLength: 4,
		}),
		text(900),
		fc.boolean(),
		warnings,
		fc.boolean(),
	)
	.map(([raw_contents, content, matches, notes, partial]) => ({
		content:
			matches && raw_contents.length
				? raw_contents.map((item) => item.content).join('\n\n')
				: content,
		...(raw_contents.length ? { raw_contents } : {}),
		metadata: {
			...(notes ? { warnings: notes } : {}),
			...(partial ? { failed_urls: ['https://z.test/'] } : {}),
		},
		source_provider: 'fixture',
	}));
const result = fc.oneof(search_results, processing_result);
const budget = fc.oneof(
	{
		weight: 4,
		arbitrary: fc.constantFrom(2048, 2049, 3000, 4096, 6000, 12000),
	},
	{ weight: 2, arbitrary: fc.integer({ min: 2048, max: 20000 }) },
	{ weight: 1, arbitrary: fc.constantFrom(80000) },
);
const mode = fc.constantFrom('compact', 'full') as fc.Arbitrary<
	'compact' | 'full'
>;
const query = fc.option(
	fc
		.array(fc.constantFrom(...needle_words, 'zzz', 'the'), {
			maxLength: 3,
		})
		.map((words) => words.join(' ')),
	{ nil: undefined },
);

const present = (
	value: unknown,
	response_mode: 'compact' | 'full',
	output_budget_bytes: number,
	q?: string,
) => {
	try {
		return present_result(value, {
			response_mode,
			output_budget_bytes,
			query: q,
			provider: 'fixture',
			operation: 'extract',
			elapsed_ms: 1,
			urls: ['https://a.test/p'],
		}) as Record<string, any>;
	} catch (error) {
		return error as Error;
	}
};
const source_texts = (canonical: any): Map<string, string> => {
	const map = new Map<string, string>();
	if (Array.isArray(canonical))
		canonical.forEach((item, i) =>
			map.set(`/${i}/snippet`, item.snippet),
		);
	else {
		canonical.raw_contents?.forEach((item: any, i: number) =>
			map.set(`/raw_contents/${i}/content`, item.content),
		);
		if (typeof canonical.content === 'string')
			map.set('/content', canonical.content);
	}
	return map;
};
const read_all_json = (result_id: string) => {
	let offset = 1;
	let byte_offset = 0;
	let out = '';
	let direct = true;
	for (let guard = 0; guard < 100000; guard++) {
		const page = read_result_chunk(
			result_id,
			offset,
			500,
			byte_offset,
		);
		out += (out && !direct ? '\n' : '') + page.content;
		if (page.next_offset === undefined) return JSON.parse(out);
		direct = page.next_byte_offset !== undefined;
		offset = page.next_offset;
		byte_offset = page.next_byte_offset ?? 0;
	}
	throw new Error('paging did not terminate');
};
const json_copy = (value: unknown) =>
	JSON.parse(JSON.stringify(value));

describe('present_result invariants', () => {
	// TESTED: 60 random results x modes x budgets from 2048 to 80000.
	// The response fits the budget as measured by the tool-result
	// byte count, or is the one provenance refusal; nothing else
	// escapes.
	it('fits the output budget or refuses with the provenance error', () => {
		let refused = 0;
		let fitted = 0;
		fc.assert(
			fc.property(
				result,
				mode,
				budget,
				query,
				(value, response_mode, limit, q) => {
					const out = present(value, response_mode, limit, q);
					if (out instanceof Error) {
						expect(out).toBeInstanceOf(ProviderError);
						expect((out as ProviderError).type).toBe(
							ErrorType.INVALID_INPUT,
						);
						expect(out.message).toBe(
							'Output budget cannot fit required result provenance',
						);
						refused++;
						return;
					}
					expect(tool_result_bytes(out)).toBeLessThanOrEqual(limit);
					expect(out.response_mode).toBe(response_mode);
					fitted++;
				},
			),
			config,
		);
		// Both the inline and the over-budget paths must be exercised.
		expect(fitted).toBeGreaterThan(20);
		expect(refused).toBeLessThan(fitted);
	});

	// TESTED: every passage a compact response quotes is the exact
	// slice of its source at the stated UTF-16 offsets, passages are
	// ordered and disjoint, and the sources reported plus the sources
	// omitted account for every source in the result.
	it('quotes passages by exact UTF-16 offsets and accounts for every source', () => {
		let quoted = 0;
		fc.assert(
			fc.property(result, budget, query, (value, limit, q) => {
				const out = present(value, 'compact', limit, q);
				if (out instanceof Error || !out.sources) return;
				const texts = source_texts(canonical_result(value));
				expect(out.offset_unit).toBe(
					'utf16_code_units_in_canonical_source',
				);
				expect(out.source_count).toBe(texts.size);
				expect(out.sources.length + out.omitted_sources).toBe(
					out.source_count,
				);
				// The reported sources are the first ones, in order.
				expect(out.sources.map((s: any) => s.id)).toEqual(
					[...texts.keys()].slice(0, out.sources.length),
				);
				for (const source of out.sources) {
					const own = texts.get(source.id)!;
					let previous_end = -1;
					for (const passage of source.passages) {
						expect(passage.end).toBeGreaterThan(passage.start);
						expect(passage.start).toBeGreaterThan(previous_end);
						previous_end = passage.end;
						expect(passage.text).toBe(
							own.slice(passage.start, passage.end),
						);
						quoted++;
					}
					expect(source.omitted).toBe(
						source.passages.reduce(
							(n: number, p: any) => n + p.end - p.start,
							0,
						) !== own.length,
					);
				}
			}),
			config,
		);
		expect(quoted).toBeGreaterThan(20);
	});

	// TESTED: whenever a handle is issued, paging the stored result
	// returns the full canonical JSON, whose result equals the
	// canonical result, so selection never loses evidence.
	it('retains the complete canonical result behind every handle', () => {
		let handles = 0;
		fc.assert(
			fc.property(
				result,
				mode,
				budget,
				query,
				(value, response_mode, limit, q) => {
					const out = present(value, response_mode, limit, q);
					if (out instanceof Error || !out.result_id) return;
					handles++;
					const stored = read_all_json(out.result_id);
					expect(stored.response_mode).toBe(response_mode);
					expect(stored.metadata.local_completeness).toBe('complete');
					expect(stored.result).toEqual(
						json_copy(canonical_result(value)),
					);
					expect(out.metadata.local_completeness).toBe(
						response_mode === 'full' || out.sources === undefined
							? 'retained'
							: 'selected',
					);
					expect(out.read_hint).toMatch(/result_read/);
				},
			),
			config,
		);
		expect(handles).toBeGreaterThan(5);
	});

	// TESTED: a response that carries the result inline carries all of
	// it, and says so.
	it('marks inline results complete and equal to the canonical result', () => {
		fc.assert(
			fc.property(
				result,
				mode,
				budget,
				(value, response_mode, limit) => {
					const out = present(value, response_mode, limit);
					if (out instanceof Error || out.result_id || out.sources)
						return;
					expect(out.metadata.local_completeness).toBe('complete');
					expect(out.result).toEqual(
						json_copy(canonical_result(value)),
					);
				},
			),
			config,
		);
	});

	// TESTED: carried-over warnings are at most three, at most 300
	// UTF-16 units each, and never end in half of a surrogate pair.
	it('bounds lifted warnings in count and length without splitting characters', () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.oneof(
						fc.string({ maxLength: 900 }),
						fc.string({ unit: 'binary', maxLength: 900 }),
						fc
							.tuple(fc.nat(299), fc.constantFrom('😀', '𝒜'))
							.map(([pad, c]) => 'a'.repeat(pad) + c.repeat(3)),
					),
					{ minLength: 1, maxLength: 6 },
				),
				(notes) => {
					const value = {
						content: 'x',
						metadata: { warnings: notes },
						source_provider: 'fixture',
					};
					const out = present(value, 'full', 80000);
					if (out instanceof Error) throw out;
					const shown: string[] = out.warnings ?? [];
					const lifted = notes
						.filter((note) => note.length > 0)
						.slice(0, 3);
					expect(shown).toHaveLength(lifted.length);
					shown.forEach((note, i) => {
						expect(note.length).toBeLessThanOrEqual(300);
						if (lifted[i].length > 300) {
							expect(note.endsWith('…')).toBe(true);
							const code = note.charCodeAt(note.length - 2);
							expect(code >= 0xd800 && code <= 0xdbff).toBe(false);
							expect(lifted[i].startsWith(note.slice(0, -1))).toBe(
								true,
							);
						} else expect(note).toBe(lifted[i]);
					});
				},
			),
			{ ...config, numRuns: 150 * scale },
		);
	});

	// TESTED, bounded to 5 modes x 9 representative budget values (45
	// pairs, valid and invalid): the control check refuses exactly
	// when a budget accompanies legacy or no mode, or the pair is
	// outside the schema. Not exhaustive over all numbers.
	it('validate_presentation accepts exactly the documented combinations', () => {
		const modes = [
			undefined,
			'legacy',
			'compact',
			'full',
			'verbose',
		] as const;
		const budgets = [
			undefined,
			2047,
			2048,
			2049,
			80000,
			80001,
			2048.5,
			Number.NaN,
			1e9,
		] as const;
		for (const response_mode of modes)
			for (const output_budget_bytes of budgets) {
				const expected_ok =
					(response_mode === undefined ||
						['legacy', 'compact', 'full'].includes(response_mode)) &&
					(output_budget_bytes === undefined ||
						(['compact', 'full'].includes(response_mode as string) &&
							Number.isInteger(output_budget_bytes) &&
							output_budget_bytes >= 2048 &&
							output_budget_bytes <= 80000));
				let ok = true;
				try {
					validate_presentation({
						response_mode: response_mode as never,
						output_budget_bytes,
					});
				} catch (error) {
					ok = false;
					expect(error).toBeInstanceOf(ProviderError);
					expect((error as ProviderError).type).toBe(
						ErrorType.INVALID_INPUT,
					);
				}
				expect(ok, `${response_mode} / ${output_budget_bytes}`).toBe(
					expected_ok,
				);
			}
	});

	// TESTED: canonical_result drops only a content that raw_contents
	// rebuilds, so adding it back restores the original.
	it('canonical_result is lossless', () => {
		fc.assert(
			fc.property(
				fc.oneof(processing_result, search_results, fc.anything()),
				(value) => {
					const out = canonical_result(value) as any;
					if (out === value) return;
					expect(out).not.toHaveProperty('content');
					const rebuilt = {
						...out,
						content: out.raw_contents
							.map((item: any) => item.content)
							.join('\n\n'),
					};
					expect(rebuilt).toEqual(value);
					expect(Object.keys(value as object)).toEqual(
						expect.arrayContaining(Object.keys(out)),
					);
				},
			),
			{ ...config, numRuns: 400 * scale },
		);
	});
});
