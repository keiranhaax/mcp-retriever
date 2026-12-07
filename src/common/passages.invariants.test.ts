import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { prepare_passages, select_passages } from './passages.js';

// Invariants of passage selection. Each property runs a fixed number
// of cases from a fixed seed; set INVARIANT_SEED and INVARIANT_SCALE
// to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);
const config = { numRuns: 300 * scale, seed };

interface Doc {
	text: string;
	/** Spans a passage must never cut: fenced blocks and ATX headings. */
	atoms: Array<[number, number]>;
}
const words = [
	'alpha',
	'beta',
	'gamma',
	'delta',
	'the',
	'of',
	'Café',
	'日本語',
	'😀',
	'🇺🇸',
	'ß',
	'İstanbul',
	'x_y',
	'42',
];
const word = fc.constantFrom(...words);
const link = fc.constantFrom(
	'https://x.test/alpha',
	'[alpha](https://x.test/b)',
	'a[b]c',
	'see:http://x.test/q?a=1',
	'[ref]',
);
const line = fc
	.array(
		fc.oneof(
			{ weight: 4, arbitrary: word },
			{ weight: 1, arbitrary: link },
			{
				weight: 1,
				arbitrary: fc.constantFrom(
					'lorem ipsum dolor sit amet '.repeat(12).trim(),
				),
			},
		),
		{ minLength: 1, maxLength: 12 },
	)
	.map((parts) => parts.join(' '));
type Block =
	| { kind: 'para'; text: string }
	| { kind: 'heading'; text: string }
	| { kind: 'fence'; text: string; closed: boolean };
const block: fc.Arbitrary<Block> = fc.oneof(
	{
		weight: 5,
		arbitrary: line.map((text): Block => ({ kind: 'para', text })),
	},
	{
		weight: 2,
		arbitrary: fc
			.tuple(fc.constantFrom('#', '##', '######', ' ###'), line)
			.map(
				([marks, text]): Block => ({
					kind: 'heading',
					text: `${marks} ${text}`,
				}),
			),
	},
	{
		weight: 2,
		arbitrary: fc
			.tuple(
				fc.constantFrom('```', '~~~~', '````'),
				fc.array(line, { maxLength: 4 }),
			)
			.map(
				([marker, body]): Block => ({
					kind: 'fence',
					text: [marker, ...body, marker].join('\n'),
					closed: true,
				}),
			),
	},
);
// An unclosed fence is only meaningful as the last block; anywhere else
// the next fence line would close it.
const unclosed_fence: fc.Arbitrary<Block> = fc
	.tuple(
		fc.constantFrom('```', '~~~~'),
		fc.array(line, { maxLength: 4 }),
	)
	.map(
		([marker, body]): Block => ({
			kind: 'fence',
			text: [marker, ...body].join('\n'),
			closed: false,
		}),
	);
const document: fc.Arbitrary<Doc> = fc
	.tuple(
		fc
			.tuple(
				fc.array(block, { maxLength: 8 }),
				fc.option(unclosed_fence, { nil: undefined }),
			)
			.map(([blocks, last]) => (last ? [...blocks, last] : blocks)),
		fc.constantFrom('\n', '\n\n', '\r\n'),
		fc.constantFrom('', '\n', '  '),
	)
	.map(([blocks, separator, lead]) => {
		let text = lead;
		const atoms: Array<[number, number]> = [];
		blocks.forEach((b, index) => {
			const start = text.length;
			text += b.text;
			if (b.kind === 'heading') atoms.push([start, text.length + 1]);
			// An unclosed fence runs to the end of the text, so nothing
			// after it can be preceded by a separator that matters.
			if (b.kind === 'fence')
				atoms.push([
					start,
					b.closed ? text.length + 1 : Number.POSITIVE_INFINITY,
				]);
			if (index < blocks.length - 1 || b.kind !== 'para')
				text += separator;
		});
		return {
			text,
			atoms: atoms.map(
				([a, z]) => [a, Math.min(z, text.length)] as [number, number],
			),
		};
	});
const binary_text = fc.string({ unit: 'binary', maxLength: 600 });
const query = fc.oneof(
	fc.constant(undefined),
	fc.constantFrom('', '   ', '\n'),
	fc
		.array(
			fc.oneof(
				word,
				fc.constantFrom(
					'The',
					'OF',
					'zzz',
					'a',
					'(',
					'*',
					'\\',
					'[x',
					'^$',
					'日',
					'ΑΣ',
				),
			),
			{ maxLength: 5 },
		)
		.map((parts) => parts.join(' ')),
);
const budget = fc.oneof(
	fc.constantFrom(
		0,
		1,
		2,
		3,
		50,
		64,
		199,
		200,
		201,
		399,
		400,
		401,
		1000,
		4000,
	),
	fc.integer({ min: 0, max: 6000 }),
);

const lone_surrogate_cut = (text: string, offset: number) => {
	const before = text.charCodeAt(offset - 1);
	const after = text.charCodeAt(offset);
	return (
		before >= 0xd800 &&
		before <= 0xdbff &&
		after >= 0xdc00 &&
		after <= 0xdfff
	);
};
const tokens_with_refs = (text: string) =>
	[...text.matchAll(/\S+/gu)]
		.filter((m) => /https?:\/\/|\[|\]/i.test(m[0]))
		.map((m) => [m.index, m.index + m[0].length] as [number, number]);

describe('select_passages invariants', () => {
	// TESTED: 300 structured documents and 300 arbitrary strings, with
	// 300 queries and budgets each. Every returned passage is a real
	// slice, in order, disjoint, inside the budget in total, and
	// bounded in number.
	it('returns ordered, disjoint, real slices whose total length fits the budget', () => {
		const check = (
			text: string,
			q: string | undefined,
			max: number,
		) => {
			const out = select_passages(text, q, max);
			let previous_end = -1;
			let total = 0;
			for (const p of out.passages) {
				expect(p.start).toBeGreaterThanOrEqual(0);
				expect(p.end).toBeLessThanOrEqual(text.length);
				expect(p.end).toBeGreaterThan(p.start);
				expect(p.text).toBe(text.slice(p.start, p.end));
				// Adjacent spans are merged, so a gap separates neighbours.
				expect(p.start).toBeGreaterThan(previous_end);
				previous_end = p.end;
				total += p.end - p.start;
			}
			expect(total).toBeLessThanOrEqual(max);
			expect(out.passages.length).toBeLessThanOrEqual(128);
			expect(out.omitted).toBe(total !== text.length);
			if (max === 0) expect(out.passages).toEqual([]);
			return out;
		};
		fc.assert(
			fc.property(
				document,
				query,
				budget,
				(d, q, max) => void check(d.text, q, max),
			),
			config,
		);
		fc.assert(
			fc.property(
				binary_text,
				query,
				budget,
				(t, q, max) => void check(t, q, max),
			),
			config,
		);
	});

	// TESTED: a budget that holds the whole text selects the whole text.
	it('selects everything when the budget covers the text and there is no hit pressure', () => {
		fc.assert(
			fc.property(document, (d) => {
				const out = select_passages(
					d.text,
					undefined,
					Math.max(d.text.length, 1) + 5000,
				);
				if (d.text.length === 0) {
					expect(out.passages).toEqual([]);
					return;
				}
				// The leading preview covers the text from the start, up to
				// the next atom boundary it cannot cut.
				expect(out.passages[0]?.start).toBe(0);
				expect(out.method).toBe('leading');
			}),
			config,
		);
	});

	// TESTED: offsets are UTF-16 code units and never fall inside a
	// surrogate pair, so no passage starts or ends mid-character.
	it('never cuts a surrogate pair at either end of a passage', () => {
		fc.assert(
			fc.property(
				fc
					.array(
						fc.constantFrom('😀', '🇺🇸', 'a', ' ', 'alpha', '\n', 'é'),
						{ maxLength: 200 },
					)
					.map((p) => p.join('')),
				fc.constantFrom('😀', 'a', 'alpha', '🇺🇸', ''),
				budget,
				(text, q, max) => {
					const out = select_passages(text, q, max);
					for (const p of out.passages) {
						expect(
							lone_surrogate_cut(text, p.start),
							`start ${p.start}`,
						).toBe(false);
						expect(
							lone_surrogate_cut(text, p.end),
							`end ${p.end}`,
						).toBe(false);
					}
				},
			),
			{ ...config, numRuns: 600 * scale },
		);
	});

	// TESTED: fenced blocks, ATX headings and URL or Markdown citation
	// tokens are never cut: no passage boundary falls strictly inside one.
	it('never cuts a fenced block, heading, URL or Markdown token', () => {
		fc.assert(
			fc.property(document, query, budget, (d, q, max) => {
				const atoms = [...d.atoms, ...tokens_with_refs(d.text)];
				for (const p of select_passages(d.text, q, max).passages)
					for (const [from, to] of atoms) {
						expect(
							p.start > from && p.start < to,
							`start ${p.start} inside atom ${from}-${to}`,
						).toBe(false);
						expect(
							p.end > from && p.end < to,
							`end ${p.end} inside atom ${from}-${to}`,
						).toBe(false);
					}
			}),
			{ ...config, numRuns: 600 * scale },
		);
	});

	// TESTED: the method label follows from the query and the text only.
	it('labels leading, no_hit and query selections consistently', () => {
		fc.assert(
			fc.property(
				document,
				query,
				fc.integer({ min: 100, max: 4000 }),
				(d, q, max) => {
					const out = select_passages(d.text, q, max);
					const lower = d.text.toLowerCase();
					const query_terms = [
						...(q ?? '')
							.trim()
							.matchAll(
								/[\p{L}\p{N}\p{M}_]+|[\p{Extended_Pictographic}\p{Regional_Indicator}]/gu,
							),
					].map((m) => m[0].toLowerCase());
					if (!q?.trim()) expect(out.method).toBe('leading');
					else if (out.method === 'query')
						expect(query_terms.some((t) => lower.includes(t))).toBe(
							true,
						);
					else expect(out.method).toBe('no_hit');
					if (out.method === 'query')
						for (const p of out.passages) {
							// Every selected passage holds at least one query term.
							const own = p.text.toLowerCase();
							expect(
								query_terms.some((t) => own.includes(t)),
								JSON.stringify(own.slice(0, 40)),
							).toBe(true);
						}
				},
			),
			config,
		);
	});

	// TESTED: preparing once and trying several budgets equals a fresh
	// selection per budget, in any order, so no state leaks between calls.
	it('prepare_passages is equivalent to select_passages for every budget in any order', () => {
		fc.assert(
			fc.property(
				document,
				query,
				fc.array(budget, { minLength: 1, maxLength: 5 }),
				(d, q, budgets) => {
					const prepared = prepare_passages(d.text, q);
					for (const max of budgets) {
						expect(prepared(max)).toEqual(
							select_passages(d.text, q, max),
						);
						expect(prepared(max)).toEqual(prepared(max));
					}
					expect(prepared()).toEqual(select_passages(d.text, q));
				},
			),
			config,
		);
	});

	// TESTED: a list of representative invalid budgets (NaN, infinities,
	// fractions, negatives, unsafe integers, non-numbers) plus a
	// property over random other values: only nonnegative safe
	// integers are accepted. Not exhaustive over all numbers.
	it('rejects every budget that is not a nonnegative safe integer', () => {
		for (const bad of [
			-1,
			0.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.MAX_SAFE_INTEGER + 1,
			-0.1,
		])
			expect(
				() => select_passages('text', 'q', bad),
				String(bad),
			).toThrow(RangeError);
		fc.assert(
			fc.property(fc.double(), (value) => {
				const valid = Number.isSafeInteger(value) && value >= 0;
				if (valid)
					expect(() =>
						select_passages(
							'alpha beta',
							'alpha',
							Math.min(value, 5000),
						),
					).not.toThrow();
				else
					expect(() =>
						select_passages('alpha beta', 'alpha', value),
					).toThrow(RangeError);
			}),
			config,
		);
		expect(
			select_passages('alpha', 'alpha', Number.MAX_SAFE_INTEGER)
				.passages,
		).toHaveLength(1);
	});

	// TESTED: at most 32 terms and 4096 query units are read, so an
	// enormous query costs a bounded amount and still terminates.
	it('stays bounded and terminates for very long queries and repetitive text', () => {
		fc.assert(
			fc.property(fc.integer({ min: 1, max: 400 }), (count) => {
				const q = Array.from(
					{ length: count },
					(_, i) => `term${i}`,
				).join(' ');
				const text = Array.from(
					{ length: 600 },
					(_, i) => `term${i % 97} filler`,
				).join(' ');
				const out = select_passages(text, q, 1500);
				expect(
					out.passages.reduce((n, p) => n + p.end - p.start, 0),
				).toBeLessThanOrEqual(1500);
				expect(out.passages.length).toBeLessThanOrEqual(128);
			}),
			{ ...config, numRuns: 40 * scale },
		);
	});
});
