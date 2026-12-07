import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { prepare_passages, select_passages } from './passages.js';

// Property tests for 2684dc0 (common stopwords no longer decide which
// window is relevant) and 70d3f50 (compact mode prepares the
// budget-independent passage work once per source and reuses it for
// every budget step, which must not change the selection).

const stopwords = [
	'a',
	'the',
	'of',
	'and',
	'is',
	'to',
	'in',
	'for',
	'with',
	'what',
	'how',
];
const all_stopwords = new Set([
	...stopwords,
	'an',
	'are',
	'as',
	'at',
	'be',
	'by',
	'from',
	'it',
	'its',
	'on',
	'or',
	'that',
	'this',
	'was',
	'when',
	'where',
	'which',
	'who',
	'why',
]);
const word = fc
	.stringMatching(/^[a-z]{3,9}$/)
	.filter((value) => !all_stopwords.has(value));
const stopword = fc.constantFrom(...stopwords);
// A small vocabulary, so a query word really occurs in the document.
const vocab = fc.constantFrom(
	'alpha',
	'bravo',
	'charlie',
	'delta',
	'echo',
);
const fence = String.fromCharCode(96).repeat(3);
// Prose with some Markdown, URLs, astral characters and fences, so
// atoms, surrogate pairs and long unbroken tokens all occur.
const piece = fc.oneof(
	vocab,
	vocab,
	word,
	stopword,
	fc.constantFrom(
		'\n',
		'\n\n',
		'# Heading\n',
		fence + '\ncode block\n' + fence + '\n',
		'https://example.test/a/b?c=d',
		'[link](https://example.test)',
		String.fromCodePoint(0x1f600),
		'日本語',
	),
);
const document = fc
	.array(piece, { maxLength: 900, size: 'large' })
	.map((parts) => parts.join(' '));
const budget = fc.oneof(
	fc.integer({ min: 0, max: 700 }),
	fc.integer({ min: 0, max: 5000 }),
);
const query = fc.option(
	fc
		.array(fc.oneof(vocab, stopword), { maxLength: 5 })
		.map((words) => words.join(' ')),
	{ nil: undefined },
);

const well_formed = (
	text: string,
	search: string | undefined,
	max_chars: number,
) => {
	const { passages, omitted } = select_passages(
		text,
		search,
		max_chars,
	);
	let previous_end = 0;
	let total = 0;
	for (const passage of passages) {
		expect(passage.text).toBe(text.slice(passage.start, passage.end));
		expect(passage.start).toBeGreaterThanOrEqual(previous_end);
		expect(passage.end).toBeLessThanOrEqual(text.length);
		previous_end = passage.end;
		total += passage.end - passage.start;
		const first = passage.text.charCodeAt(0);
		const last = passage.text.charCodeAt(passage.text.length - 1);
		expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
		expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
	}
	expect(total).toBeLessThanOrEqual(max_chars);
	expect(omitted).toBe(total !== text.length);
};

describe('select_passages and prepare_passages (2684dc0, 70d3f50)', () => {
	it('a source prepared once gives, for every budget in any order, what a fresh selection gives', () => {
		fc.assert(
			fc.property(
				document,
				query,
				fc.array(budget, { minLength: 2, maxLength: 5 }),
				(text, search, budgets) => {
					const prepared = prepare_passages(text, search);
					for (const max_chars of budgets)
						expect(prepared(max_chars)).toEqual(
							select_passages(text, search, max_chars),
						);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('returns ordered, disjoint slices of the source that never split a surrogate pair and fit the budget', () => {
		fc.assert(fc.property(document, query, budget, well_formed), {
			numRuns: 150,
		});
	});

	it('keeps surrogate pairs whole when the window edge lands inside one', () => {
		const emoji = String.fromCodePoint(0x1f600);
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 400 }),
				fc.integer({ min: 0, max: 400 }),
				fc.integer({ min: 1, max: 300 }),
				(before, after, max_chars) =>
					well_formed(
						emoji.repeat(before) + ' alpha ' + emoji.repeat(after),
						'alpha',
						max_chars,
					),
			),
			{ numRuns: 150 },
		);
	});

	it('ignores common stopwords around a content word, but still searches a query made only of them', () => {
		fc.assert(
			fc.property(
				document,
				vocab,
				fc.array(stopword, { minLength: 1, maxLength: 3 }),
				fc.integer({ min: 200, max: 5000 }),
				(text, content, stops, max_chars) => {
					const bare = select_passages(text, content, max_chars);
					const noisy = select_passages(
						text,
						stops.join(' ') + ' ' + content + ' ' + stops.join(' '),
						max_chars,
					);
					expect(noisy).toEqual(bare);
					// The stopwords alone are a real query, not an empty one.
					const planted = text + ' ' + stops[0] + ' ';
					expect(
						select_passages(planted, stops.join(' '), max_chars)
							.method,
					).toBe('query');
				},
			),
			{ numRuns: 150 },
		);
	});
});
