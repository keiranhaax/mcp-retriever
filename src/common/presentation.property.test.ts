import { mkdtempSync, rmSync } from 'node:fs';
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
import { present_result, tool_result_bytes } from './presentation.js';

// Property tests for the output-budget rules of 2684dc0 and 70d3f50:
// a compact or full envelope is measured as the exact UTF-8 MCP tool
// result and never exceeds the requested budget, notes a result carries
// are few, short and well formed, and they never push a result that
// would fit out of the envelope.

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-property-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const options = {
	provider: 'fixture',
	operation: 'extract',
	elapsed_ms: 0,
};
const unit = fc
	.array(
		fc.constantFrom(
			'evidence ',
			'needle ',
			'"',
			'\\',
			'\n',
			'\t',
			String.fromCodePoint(0x1f600),
			'漢字',
			'[1] ',
			'lorem ipsum ',
		),
		{ minLength: 1, maxLength: 12 },
	)
	.map((parts) => parts.join(''));
const page = fc
	.tuple(unit, fc.integer({ min: 1, max: 1500 }))
	.map(([chunk, times]) => chunk.repeat(times));
const source = page.map((content) => ({ content }));
const result_of = (
	sources: Array<{ url?: string; content: string }>,
	warnings?: unknown,
) => ({
	content: sources.map((entry) => entry.content).join('\n'),
	raw_contents: sources.map((entry, index) => ({
		url: 'https://example.test/' + index,
		content: entry.content,
	})),
	metadata: warnings === undefined ? {} : { warnings },
	source_provider: 'fixture',
});
const has_lone_surrogate = (text: string) => {
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
			index++;
		} else if (code >= 0xdc00 && code <= 0xdfff) return true;
	}
	return false;
};
const budget = fc.oneof(
	fc.integer({ min: 2048, max: 4500 }),
	fc.integer({ min: 2048, max: 80000 }),
);

describe('present_result budgets (2684dc0, 70d3f50)', () => {
	it('never exceeds the requested byte budget in compact or full mode; the only alternative is the provenance refusal', () => {
		fc.assert(
			fc.property(
				fc.array(source, { minLength: 1, maxLength: 5 }),
				budget,
				fc.constantFrom('compact', 'full'),
				fc.option(fc.constantFrom('needle', 'evidence', 'absent'), {
					nil: undefined,
				}),
				// A caller that measures a larger envelope than text-only MCP.
				fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 2500 })),
				(
					sources,
					output_budget_bytes,
					response_mode,
					query,
					overhead,
				) => {
					const measure_bytes = (value: unknown) =>
						tool_result_bytes(value) + overhead;
					let response: any;
					try {
						response = present_result(result_of(sources), {
							...options,
							response_mode,
							output_budget_bytes,
							query,
							...(overhead ? { measure_bytes } : {}),
						});
					} catch (error: any) {
						expect(error).toMatchObject({
							type: 'INVALID_INPUT',
							message:
								'Output budget cannot fit required result provenance',
						});
						return;
					}
					expect(measure_bytes(response)).toBeLessThanOrEqual(
						output_budget_bytes,
					);
					expect(['complete', 'retained', 'selected']).toContain(
						response.metadata.local_completeness,
					);
					// Only a complete envelope carries the result inline;
					// anything less has a handle to read the rest.
					if (response.metadata.local_completeness === 'complete')
						expect(response.result).toBeDefined();
					else
						expect(response.metadata.local_completeness).not.toBe(
							'complete',
						);
				},
			),
			{ numRuns: 80 },
		);
	});

	it('lifts at most three well-formed notes of at most 300 characters from the result, in order, skipping non-strings and empty strings', () => {
		const note = fc
			.array(
				fc.constantFrom(
					'a',
					'b',
					String.fromCodePoint(0x1f600),
					'漢',
				),
				{
					maxLength: 400,
					size: 'max',
				},
			)
			.map((parts) => parts.join(''));
		const entry = fc.oneof(
			note,
			fc.constant(''),
			fc.constant(null),
			fc.integer(),
			fc.constant({ text: 'object' }),
		);
		fc.assert(
			fc.property(
				fc.array(fc.oneof(note, note, entry), {
					maxLength: 8,
					size: 'max',
				}),
				(entries) => {
					const response: any = present_result(
						result_of(
							[{ url: 'https://example.test/a', content: 'x' }],
							entries,
						),
						{
							...options,
							response_mode: 'full',
							output_budget_bytes: 80000,
						},
					);
					const expected = entries
						.filter(
							(item): item is string =>
								typeof item === 'string' && item.length > 0,
						)
						.slice(0, 3);
					const lifted: string[] = response.warnings ?? [];
					expect(lifted).toHaveLength(expected.length);
					lifted.forEach((warning, index) => {
						expect(warning.length).toBeLessThanOrEqual(300);
						expect(has_lone_surrogate(warning)).toBe(false);
						if (expected[index].length <= 300)
							expect(warning).toBe(expected[index]);
						else {
							expect(warning.endsWith('…')).toBe(true);
							expect(
								expected[index].startsWith(warning.slice(0, -1)),
							).toBe(true);
						}
					});
				},
			),
			{ numRuns: 60 },
		);
	});

	it('notes the result carries never push a complete result out of an envelope that holds it without them', () => {
		fc.assert(
			fc.property(
				fc.array(unit, { minLength: 1, maxLength: 3 }),
				fc
					.array(fc.constantFrom('note one ', 'note two '), {
						minLength: 1,
						maxLength: 3,
					})
					.map((parts) => parts.join('').repeat(8)),
				(units, note) => {
					const sources = units.map((chunk, index) => ({
						url: 'https://example.test/' + index,
						content: chunk.repeat(40),
					}));
					const result = result_of(sources, [note, note, note]);
					const big = {
						...options,
						response_mode: 'compact' as const,
						output_budget_bytes: 80000,
					};
					const with_notes: any = present_result(result, big);
					expect(with_notes.metadata.local_completeness).toBe(
						'complete',
					);
					// The same envelope without the top-level copy of the notes.
					const { warnings: _notes, ...lean } = with_notes;
					const lean_bytes = tool_result_bytes(lean);
					fc.pre(
						lean_bytes >= 2048 &&
							lean_bytes < tool_result_bytes(with_notes),
					);
					const tight: any = present_result(result, {
						...big,
						output_budget_bytes: lean_bytes,
					});
					expect(tight.metadata.local_completeness).toBe('complete');
					expect(tight.warnings).toBeUndefined();
					expect(tight.result).toEqual(with_notes.result);
				},
			),
			{ numRuns: 40 },
		);
	});
});
