import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ErrorType, ProviderError } from './types.js';
import {
	apply_search_operators,
	build_query_with_operators,
	domain_plan,
	filter_by_domains,
	matches_domain_filter,
	parse_domain_filter,
	parse_search_operators,
	top_level_operators,
	without_operators,
	type DomainFilter,
	type SearchOperator,
} from './search_operators.js';

// Invariants of the operator parser and the domain plan. Each property
// runs a fixed number of cases from a fixed seed; set INVARIANT_SEED
// and INVARIANT_SCALE to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);
const config = { numRuns: 500 * scale, seed };

type OperatorType = SearchOperator['type'];
// Adding a member to the union makes this object fail to compile, so
// the enumerations below always cover the whole union.
const all_types = {
	site: 'site:example.com',
	exclude_site: '-site:example.org',
	filetype: 'filetype:pdf',
	ext: 'ext:md',
	intitle: 'intitle:word',
	inurl: 'inurl:word',
	inbody: 'inbody:word',
	inpage: 'inpage:word',
	language: 'lang:en',
	location: 'loc:us',
	before: 'before:2020-02',
	after: 'after:2019',
	exact: '"a phrase"',
	force_include: '+must',
	exclude_term: '-nope',
	boolean: 'AND',
} as const satisfies Record<OperatorType, string>;
const type_list = Object.keys(all_types) as OperatorType[];

// ---- Query generator: tokens in random spacing, stray quotes, parens.
const word = fc.oneof(
	fc.stringMatching(/^[a-z]{1,6}$/),
	fc.constantFrom('café', 'x', 'naïve', '日本語', '😀'),
);
const host_text = fc.constantFrom(
	'example.com',
	'a.example.org',
	'Sub.Site.test',
	'x.io',
	'a.b.c.d.example',
);
const operator_token = fc.oneof(
	host_text.map((h) => `site:${h}`),
	host_text.map((h) => `-site:${h}`),
	host_text.map((h) => `site:${h}/docs`),
	fc.constantFrom(
		'filetype:pdf',
		'ext:md',
		'FILETYPE:doc',
		'intitle:x',
		'intitle:"two words"',
		'inurl:a',
		'inbody:b',
		'inpage:c',
		'lang:en',
		'language:fr',
		'loc:us',
		'location:de',
	),
	fc.constantFrom(
		'before:2020',
		'before:2020-02',
		'after:2020-02-29',
		'after:1999-12-31',
		'BEFORE:2024-02-29',
	),
);
const plain_token = fc.oneof(
	word,
	word.map((w) => `"${w} ${w}"`),
	word.map((w) => `+${w}`),
	word.map((w) => `-${w}`),
	fc.constantFrom(
		'AND',
		'OR',
		'NOT',
		'and',
		'or',
		'(',
		')',
		'(a',
		'b)',
		'"',
		'""',
		'site:',
		'site:"',
		'-',
		'+',
		'a:b',
		'-a:b',
		'x\\"y',
	),
);
const token = fc.oneof(
	{ weight: 2, arbitrary: operator_token },
	{ weight: 3, arbitrary: plain_token },
);
const spacing = fc.constantFrom(' ', '  ', '\t', ' \n ');
const query = fc
	.array(fc.tuple(token, spacing), { maxLength: 9 })
	.chain((parts) =>
		fc
			.constantFrom('', ' ')
			.map((lead) => lead + parts.map(([t, s]) => t + s).join('')),
	);
const parse = (text: string) => parse_search_operators(text);

describe('parse_search_operators invariants', () => {
	// TESTED: 500 structured queries plus 1500 arbitrary strings. The
	// only failure is the documented date refusal.
	it('returns a parse or throws only the public date refusal', () => {
		const attempt = (text: string) => {
			try {
				parse(text);
			} catch (error) {
				expect(error).toBeInstanceOf(ProviderError);
				expect((error as ProviderError).type).toBe(
					ErrorType.INVALID_INPUT,
				);
				expect((error as ProviderError).details.public).toBe(true);
				expect((error as ProviderError).message).toMatch(/real date/);
				expect(text).toMatch(/(?:before|after):/i);
			}
		};
		fc.assert(fc.property(query, attempt), config);
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', maxLength: 50 }),
				attempt,
			),
			{ ...config, numRuns: 1500 * scale },
		);
	});

	// TESTED: build_query_with_operators removes operators by the
	// offsets recorded here, so they must index the original string in
	// UTF-16 units, in order, without overlap.
	it('records offsets that index the original query exactly', () => {
		fc.assert(
			fc.property(query, (text) => {
				const parsed = parse(text);
				expect(parsed.original_query).toBe(text);
				let end = 0;
				for (const operator of parsed.operators) {
					expect(operator.start).toBeDefined();
					expect(operator.start!).toBeGreaterThanOrEqual(end);
					expect(
						text.slice(
							operator.start,
							operator.start! + operator.original_text.length,
						),
					).toBe(operator.original_text);
					end = operator.start! + operator.original_text.length;
					// Operator tokens never contain whitespace outside quotes.
					expect(
						operator.original_text.replace(/"[^"]*"/g, ''),
					).not.toMatch(/\s/);
				}
			}),
			config,
		);
	});

	// TESTED: base_query is the query minus the operator spans, with
	// whitespace collapsed and trimmed, so nothing else is lost.
	it('keeps everything that is not an operator in base_query', () => {
		fc.assert(
			fc.property(query, (text) => {
				const parsed = parse(text);
				let rest = '';
				let cursor = 0;
				for (const operator of parsed.operators) {
					rest += text.slice(cursor, operator.start);
					cursor = operator.start! + operator.original_text.length;
				}
				rest += text.slice(cursor);
				expect(parsed.base_query).toBe(
					rest.replace(/\s+/g, ' ').trim(),
				);
				expect(parsed.base_query).toBe(parsed.base_query.trim());
				expect(parsed.base_query).not.toMatch(/\s\s/);
			}),
			config,
		);
	});

	// TESTED: a second parse of what is left finds no operator, so the
	// removal is complete in one pass.
	it('leaves no operator behind in base_query', () => {
		fc.assert(
			fc.property(query, (text) => {
				expect(parse(parse(text).base_query).operators).toEqual([]);
			}),
			config,
		);
	});

	// PROVED by enumeration of the whole union (16 types; the satisfies
	// check above fails to compile if the union grows): each type has
	// a token that parses to that type, and applying it changes
	// exactly one parameter field other than the query, so the
	// apply switch has no missing case.
	it('maps every operator type to a parser pattern and to a search parameter', () => {
		for (const type of type_list) {
			const parsed = parse(all_types[type]);
			expect(
				parsed.operators.map((o) => o.type),
				type,
			).toEqual([type]);
			expect(parsed.base_query).toBe('');
			const params = apply_search_operators(parsed);
			const {
				query: _query,
				parsed_query: _parsed,
				...fields
			} = params;
			expect(Object.keys(fields), type).toHaveLength(1);
		}
	});

	// TESTED: with nothing excluded and no extra domains, rebuilding
	// the query from its parse gives the query back.
	it('round-trips through apply and build when nothing is excluded', () => {
		fc.assert(
			fc.property(query, (text) => {
				const built = build_query_with_operators(
					apply_search_operators(parse(text)),
				);
				expect(built).toBe(text.trim());
			}),
			config,
		);
	});

	// TESTED: excluding a type removes exactly the tokens of that type.
	it('removes exactly the excluded operator types when rebuilding', () => {
		fc.assert(
			fc.property(
				query,
				fc.subarray(type_list, { maxLength: 4 }),
				(text, excluded) => {
					const parsed = parse(text);
					const built = build_query_with_operators(
						apply_search_operators(parsed),
						undefined,
						undefined,
						{ exclude_operators: excluded },
					);
					const kept = parse(built).operators.map(
						(o) => o.original_text,
					);
					const expected = parsed.operators
						.filter((o) => !excluded.includes(o.type))
						.map((o) => o.original_text);
					expect(kept).toEqual(expected);
				},
			),
			config,
		);
		fc.assert(
			fc.property(
				query,
				fc.boolean(),
				fc.boolean(),
				(text, file_type, dates) => {
					const parsed = parse(text);
					const built = build_query_with_operators(
						apply_search_operators(parsed),
						undefined,
						undefined,
						{ exclude_file_type: file_type, exclude_dates: dates },
					);
					const types = parse(built).operators.map((o) => o.type);
					if (file_type) expect(types).not.toContain('filetype');
					if (file_type) expect(types).not.toContain('ext');
					if (dates) expect(types).not.toContain('before');
					if (dates) expect(types).not.toContain('after');
				},
			),
			config,
		);
	});
});

// ---- A small boolean-query evaluator: AND (explicit or implicit)
// binds tighter than OR, NOT binds the next item, parentheses group.
// site:/-site: terms read the document's URL.
interface Doc {
	url: string;
	words: string[];
}
const evaluate = (text: string, doc: Doc): boolean => {
	const tokens = text
		.replace(/\(/g, ' ( ')
		.replace(/\)/g, ' ) ')
		.split(/\s+/)
		.filter(Boolean);
	let at = 0;
	const term = (raw: string) => {
		const site = /^(-?)site:(.+)$/i.exec(raw);
		if (site) {
			const filter = parse_domain_filter(site[2])!;
			return (
				matches_domain_filter(doc.url, filter) !== (site[1] === '-')
			);
		}
		return doc.words.includes(raw.toLowerCase());
	};
	const unary = (): boolean => {
		const next = tokens[at++];
		if (next === 'NOT') return !unary();
		if (next === '(') {
			const value = expression();
			at++; // ')'
			return value;
		}
		return term(next);
	};
	const conjunction = (): boolean => {
		let value = unary();
		while (
			at < tokens.length &&
			tokens[at] !== 'OR' &&
			tokens[at] !== ')'
		) {
			if (tokens[at] === 'AND') at++;
			value = unary() && value;
		}
		return value;
	};
	function expression(): boolean {
		let value = conjunction();
		while (tokens[at] === 'OR') {
			at++;
			value = conjunction() || value;
		}
		return value;
	}
	return tokens.length === 0 ? true : expression();
};

// Queries drawn as trees, so every one is well formed. A top-level
// conjunction may hold one site: and several -site: operators.
const vocabulary = ['a', 'b', 'c', 'd'];
const group: fc.Arbitrary<string> = fc.letrec((tie) => ({
	item: fc.oneof(
		{ weight: 4, arbitrary: fc.constantFrom(...vocabulary) },
		{
			weight: 1,
			arbitrary: tie('item').map((s) => `NOT ${String(s)}`),
		},
		{
			weight: 1,
			arbitrary: fc
				.array(tie('conj'), { minLength: 1, maxLength: 3 })
				.map((cs) => `( ${cs.join(' OR ')} )`),
		},
		{
			weight: 1,
			arbitrary: fc
				.constantFrom(
					'site:example.com',
					'-site:a.example.org',
					'site:x.io/docs',
				)
				.map((s) => `( ${s} )`),
		},
	),
	conj: fc
		.array(fc.tuple(tie('item'), fc.constantFrom('', 'AND ')), {
			minLength: 1,
			maxLength: 3,
		})
		.map((xs) =>
			xs.map(([s, and], i) => (i ? and : '') + s).join(' '),
		),
})).conj as fc.Arbitrary<string>;
const top_conjunction = fc
	.tuple(
		group,
		fc.option(
			fc.constantFrom(
				'site:example.com',
				'site:a.example.org',
				'site:x.io/docs',
				'site:x.io',
			),
			{ nil: undefined },
		),
		fc.subarray(
			['-site:example.com', '-site:a.example.org', '-site:x.io/docs'],
			{ maxLength: 2 },
		),
		fc.array(fc.constantFrom('', 'AND '), {
			minLength: 3,
			maxLength: 3,
		}),
		fc.nat(5),
	)
	.map(([body, site, excluded, ands, place]) => {
		const lifts = [...(site ? [site] : []), ...excluded];
		const pieces = [body];
		lifts.forEach((lift, i) => {
			const at = Math.min(place, pieces.length);
			// A leading AND would be malformed.
			pieces.splice(at, 0, (at > 0 ? ands[i] : '') + lift);
		});
		return pieces.join(' ');
	});
const doc = fc.record({
	url: fc.constantFrom(
		'https://example.com/p',
		'https://a.example.org/x',
		'https://x.io/docs/y',
		'https://x.io/other',
		'https://q.net/',
	),
	words: fc.subarray(vocabulary),
});

describe('domain lifting invariants', () => {
	// TESTED: lifting top-level site:/-site: into the domain lists, and
	// filtering the results by them, keeps the query's meaning when
	// the query has no top-level OR. Each document is judged by the
	// evaluator above on the original query, and on the rewritten
	// query plus the include/exclude filters.
	it('preserves the meaning of a query whose operators are lifted', () => {
		fc.assert(
			fc.property(top_conjunction, doc, (text, document) => {
				const plan = domain_plan(text);
				const original = evaluate(text, document);
				const rewritten =
					evaluate(plan.query, document) &&
					(!plan.include.length ||
						plan.include.some((f) =>
							matches_domain_filter(document.url, f),
						)) &&
					!plan.exclude.some((f) =>
						matches_domain_filter(document.url, f),
					);
				expect(rewritten, `${text} => ${plan.query}`).toBe(original);
			}),
			{ ...config, numRuns: 1500 * scale },
		);
	});

	// TESTED: lifted operators are removed from the query and nothing
	// else is, and an operator that is not top-level is never lifted.
	it('removes only lifted operators from the query text and keeps their tokens in the plan', () => {
		fc.assert(
			fc.property(query, (text) => {
				let plan;
				try {
					plan = domain_plan(text);
				} catch {
					return; // an unreadable date, covered above
				}
				const tokens = (value: string) =>
					value.split(/\s+/).filter(Boolean);
				// Every token of the plan's query is a token of the original.
				const original = tokens(text);
				let from = 0;
				for (const t of tokens(plan.query)) {
					const found = original.indexOf(t, from);
					expect(found, `${t} in ${text}`).toBeGreaterThanOrEqual(0);
					from = found + 1;
				}
				const lifted = original.filter(
					(t) => !tokens(plan.query).includes(t),
				);
				for (const t of lifted)
					expect(t).toMatch(/^(?:-?site:|AND$)/i);
			}),
			config,
		);
	});

	// TESTED: a top-level OR, or a position inside parentheses or
	// after NOT, blocks lifting.
	it('never lifts from a query with a top-level OR, inside parentheses or after NOT', () => {
		fc.assert(
			fc.property(query, (text) => {
				let parsed;
				try {
					parsed = parse(text);
				} catch {
					return;
				}
				const lifted = top_level_operators(parsed, [
					'site',
					'exclude_site',
				]);
				for (const operator of lifted) {
					expect(parsed.operators).toContain(operator);
					const before = text.slice(0, operator.start);
					const depth = before
						.replace(/"[^"]*"/g, '')
						.split('')
						.reduce(
							(d, c) =>
								c === '('
									? d + 1
									: c === ')'
										? Math.max(0, d - 1)
										: d,
							0,
						);
					expect(depth).toBe(0);
					expect(before.trimEnd().split(/\s+/).at(-1)).not.toBe(
						'NOT',
					);
				}
				if (lifted.length) {
					const outside = text.replace(/"(?:\\.|[^"\\])*"/g, '');
					let depth = 0;
					for (const t of outside.split(/\s+/)) {
						if (depth === 0) expect(t).not.toBe('OR');
						for (const c of t)
							depth =
								c === '('
									? depth + 1
									: c === ')'
										? Math.max(0, depth - 1)
										: depth;
					}
				}
			}),
			config,
		);
	});

	// TESTED: dropping an operator with its joining AND removes at most
	// one AND, and dropping nothing changes nothing.
	it('without_operators drops only the named tokens and at most one joining AND each', () => {
		fc.assert(
			fc.property(query, fc.nat(), (text, pick) => {
				let parsed;
				try {
					parsed = parse(text);
				} catch {
					return;
				}
				expect(without_operators(text, [])).toBe(text.trim());
				// A boolean AND is itself an operator token here; the joining
				// AND rule concerns every other operator.
				const named = parsed.operators.filter(
					(o) => o.type !== 'boolean',
				);
				if (!named.length) return;
				const operator = named[pick % named.length];
				const result = without_operators(text, [operator]);
				const count = (value: string, t: string) =>
					value.split(/\s+/).filter((x) => x === t).length;
				expect(result.length).toBeLessThan(text.length + 1);
				expect(count(result, 'AND')).toBeGreaterThanOrEqual(
					count(text, 'AND') - 1,
				);
				expect(count(result, 'AND')).toBeLessThanOrEqual(
					count(text, 'AND'),
				);
			}),
			config,
		);
	});
});

describe('domain filter invariants', () => {
	const host = fc.constantFrom(
		'example.com',
		'a.example.org',
		'x.io',
		'Sub.Site.TEST',
		'bücher.example',
		'a-b.c9.net',
	);
	const path = fc.constantFrom(
		'',
		'/',
		'/docs',
		'/docs/',
		'/a/b',
		'/a%20b',
	);
	const filter_text = fc
		.tuple(
			fc.constantFrom('', 'https://', 'HTTP://', '*.'),
			host,
			path,
		)
		.map(([a, b, c]) => a + b + c);

	// TESTED: a filter is a lowercase host and a path with no trailing
	// slash, and reading it again changes nothing.
	it('parse_domain_filter yields a normalised host and path and is idempotent', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					filter_text,
					fc.string({ unit: 'binary', maxLength: 30 }),
				),
				(text) => {
					const filter = parse_domain_filter(text);
					if (!filter) return;
					expect(filter.host).toBe(filter.host.toLowerCase());
					expect(filter.host).not.toMatch(/[/:@\s]/);
					expect(
						filter.path === '' || filter.path.startsWith('/'),
					).toBe(true);
					expect(filter.path).not.toMatch(/\/$/);
					expect(
						parse_domain_filter(filter.host + filter.path),
					).toEqual(filter);
				},
			),
			{ ...config, numRuns: 1500 * scale },
		);
	});

	// TESTED: a URL matches exactly when its host is the filter's host
	// or a subdomain, and its path is the filter's path or below it.
	it('matches the host and its subdomains, never a look-alike, and respects path boundaries', () => {
		fc.assert(
			fc.property(
				host,
				path,
				fc.constantFrom('', 'www.', 'deep.sub.'),
				fc.stringMatching(/^[a-z]{1,4}$/),
				(h, p, sub, extra) => {
					const filter = parse_domain_filter(h + p)!;
					const base = new URL(`https://${h}`).hostname;
					const under = `${filter.path}/${extra}`;
					expect(
						matches_domain_filter(
							`https://${sub}${base}${filter.path || '/'}`,
							filter,
						),
					).toBe(true);
					expect(
						matches_domain_filter(
							`https://${sub}${base}${under}?q=1#f`,
							filter,
						),
					).toBe(true);
					// Look-alike hosts and sibling paths do not match.
					expect(
						matches_domain_filter(`https://${extra}${base}/`, filter),
					).toBe(false);
					expect(
						matches_domain_filter(
							`https://${base}.evil.test/`,
							filter,
						),
					).toBe(false);
					if (filter.path) {
						expect(
							matches_domain_filter(
								`https://${base}${filter.path}${extra}`,
								filter,
							),
						).toBe(false);
						expect(
							matches_domain_filter(`https://${base}/`, filter),
						).toBe(false);
					}
				},
			),
			config,
		);
		expect(
			matches_domain_filter('not a url', {
				host: 'example.com',
				path: '',
			}),
		).toBe(false);
	});

	// TESTED: results are a subsequence of the input in order, each
	// inside an include filter (when any) and outside every exclude.
	it('filter_by_domains keeps an ordered subsequence that satisfies the filters', () => {
		const urls = fc.array(
			fc
				.tuple(host, path, fc.constantFrom('', 'www.'))
				.map(([h, p, sub]) => ({
					url: `https://${sub}${new URL(`https://${h}`).hostname}${p || '/'}`,
				})),
			{ maxLength: 12 },
		);
		const filters = fc.array(
			filter_text
				.map((t) => parse_domain_filter(t))
				.filter((f): f is DomainFilter => !!f),
			{ maxLength: 3 },
		);
		fc.assert(
			fc.property(
				urls,
				filters,
				filters,
				(results, include, exclude) => {
					const kept = filter_by_domains(results, include, exclude);
					if (!include.length && !exclude.length)
						expect(kept).toBe(results);
					let from = 0;
					for (const item of kept) {
						from = results.indexOf(item, from);
						expect(from).toBeGreaterThanOrEqual(0);
						from++;
					}
					for (const item of results) {
						const wanted =
							(!include.length ||
								include.some((f) =>
									matches_domain_filter(item.url, f),
								)) &&
							!exclude.some((f) =>
								matches_domain_filter(item.url, f),
							);
						expect(kept.includes(item)).toBe(wanted);
					}
				},
			),
			config,
		);
	});

	// TESTED: explicit and lifted limits never lose a path: an excluded
	// path is enforced by the result filter and never sent as its
	// whole host, and the lists carry no duplicates.
	it('domain_plan never turns an excluded path into a host exclusion', () => {
		fc.assert(
			fc.property(
				fc.array(filter_text, { maxLength: 4 }),
				fc.array(filter_text, { maxLength: 4 }),
				(include, exclude) => {
					const plan = domain_plan('a b', include, exclude);
					expect(new Set(plan.include_domains).size).toBe(
						plan.include_domains.length,
					);
					expect(new Set(plan.exclude_domains).size).toBe(
						plan.exclude_domains.length,
					);
					for (const value of exclude) {
						const filter = parse_domain_filter(value);
						if (filter?.path) {
							expect(plan.exclude).toContainEqual(filter);
							// Another path-free entry may name the same host.
							const sibling = exclude.some((other) => {
								const f = parse_domain_filter(other);
								return f && !f.path && f.host === filter.host;
							});
							if (!sibling)
								expect(plan.exclude_domains).not.toContain(
									filter.host,
								);
						}
					}
					// An include list is checked only when every entry is readable.
					const readable = include.every((value) =>
						parse_domain_filter(value),
					);
					expect(plan.include.length > 0).toBe(
						readable && include.length > 0,
					);
				},
			),
			config,
		);
	});
});
