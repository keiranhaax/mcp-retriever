import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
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
} from './search_operators.js';

// Property tests for the search-operator bugs fixed by 9145b10
// (parenthesised site: filters broke Brave and Kagi, upstream #53/#55),
// 3bf71aa (regex operators matched inside words and lost repeated
// fields), 2684dc0 (case, bad dates), and 70d3f50 (domain plans).

const word = fc.stringMatching(/^[a-z]{2,8}$/);
const host_label = fc.constantFrom('aa', 'bb', 'cc', 'dd');
const host = fc
	.tuple(host_label, fc.constantFrom('com', 'org', 'io'))
	.map(([name, tld]) => `${name}.${tld}`);
const separator = fc.constantFrom(' ', '  ', '\t', '\n', ' \n ');
const query_token = fc.oneof(
	word,
	fc.constantFrom(
		'site:a.com',
		'-site:b.org',
		'Site:C.io',
		'filetype:pdf',
		'ext:md',
		'intitle:"x y"',
		'inurl:foo',
		'before:2020-02-29',
		'after:2019',
		'lang:en',
		'loc:us',
		'"quoted phrase"',
		'+must',
		'-not',
		'AND',
		'OR',
		'NOT',
		'(',
		')',
		'(a',
		'b)',
		'x"y',
		'"unterminated',
		'a-site:b.com',
		'c++',
	),
);
const grammar_query = fc
	.array(fc.tuple(query_token, separator), { maxLength: 10 })
	.map((parts) => parts.map(([token, gap]) => token + gap).join(''));
const any_query = fc.oneof(
	grammar_query,
	fc.string({ unit: 'binary', maxLength: 40 }),
);

describe('operator parsing round trip (3bf71aa: no lost fields)', () => {
	it('rebuilding from the parsed form returns the query unchanged, whatever the operators, order, quoting or grouping', () => {
		fc.assert(
			fc.property(any_query, (query) => {
				let parsed;
				try {
					parsed = parse_search_operators(query);
				} catch {
					fc.pre(false);
					return;
				}
				expect(
					build_query_with_operators(apply_search_operators(parsed)),
				).toBe(query.trim());
				// Every operator token is a whole token of the source query.
				for (const operator of parsed.operators)
					expect(
						query.slice(
							operator.start,
							(operator.start ?? 0) + operator.original_text.length,
						),
					).toBe(operator.original_text);
				// Nothing but operators leaves the base query.
				const kept = parsed.base_query.split(' ').filter(Boolean);
				const rest = query
					.split(/\s+/)
					.filter(Boolean)
					.filter(
						(token) =>
							!parsed.operators.some(
								(op) => op.original_text === token,
							),
					);
				if (!query.includes('"')) expect(kept).toEqual(rest);
			}),
			{ numRuns: 300 },
		);
	});

	it('keeps repeated site: fields in order (a scalar rebuild would keep only the last)', () => {
		fc.assert(
			fc.property(
				fc.array(host, { minLength: 2, maxLength: 5 }),
				fc.array(word, { maxLength: 3 }),
				(hosts, words) => {
					const query = [
						...words,
						...hosts.map((h) => `site:${h}`),
					].join(' ');
					const params = apply_search_operators(
						parse_search_operators(query),
					);
					expect(params.include_domains).toEqual(hosts);
					expect(build_query_with_operators(params)).toBe(query);
				},
			),
		);
	});

	it('drops only the requested operator types when it rebuilds', () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.oneof(
						word,
						fc.constantFrom(
							'filetype:pdf',
							'ext:md',
							'before:2020-01-02',
							'after:2019-05',
							'site:a.com',
						),
					),
					{ maxLength: 8 },
				),
				fc.boolean(),
				fc.boolean(),
				(tokens, no_file, no_dates) => {
					const query = tokens.join(' ');
					const params = apply_search_operators(
						parse_search_operators(query),
					);
					const result = build_query_with_operators(
						params,
						undefined,
						undefined,
						{
							exclude_file_type: no_file,
							exclude_dates: no_dates,
						},
					);
					const dropped = (token: string) =>
						(no_file && /^(filetype|ext):/.test(token)) ||
						(no_dates && /^(before|after):/.test(token));
					expect(result.split(/\s+/).filter(Boolean)).toEqual(
						tokens.filter((token) => !dropped(token)),
					);
				},
			),
		);
	});
});

describe('operator tokens (3bf71aa, 2684dc0)', () => {
	it('punctuation inside an ordinary word is not syntax', () => {
		const stem = fc.stringMatching(/^[a-z0-9]{1,4}$/);
		const tail = fc.constantFrom(
			'site:x.com',
			'-site:x.com',
			'filetype:pdf',
			'intitle:foo',
			'before:2020',
			'+term',
			'-term',
			'lang:en',
			'"phrase"',
		);
		fc.assert(
			fc.property(stem, tail, (head, rest) => {
				const text = `${head}${rest}`;
				const parsed = parse_search_operators(text);
				expect(parsed.operators).toEqual([]);
				expect(parsed.base_query).toBe(text);
			}),
		);
	});

	it('operator names ignore case but the Boolean connectors do not', () => {
		const cased = (text: string) =>
			fc
				.array(fc.boolean(), {
					minLength: text.length,
					maxLength: text.length,
				})
				.map((flags) =>
					Array.from(text)
						.map((c, i) => (flags[i] ? c.toUpperCase() : c))
						.join(''),
				);
		fc.assert(
			fc.property(
				cased('site'),
				cased('filetype'),
				host,
				(site, filetype, domain) => {
					const parsed = parse_search_operators(
						`${site}:${domain} ${filetype}:pdf`,
					);
					expect(parsed.operators.map((op) => op.type)).toEqual([
						'site',
						'filetype',
					]);
					expect(parsed.operators[0].value).toBe(domain);
				},
			),
		);
		fc.assert(
			fc.property(
				fc
					.constantFrom('and', 'or', 'not')
					.chain((connector) =>
						cased(connector).filter(
							(text) => text !== connector.toUpperCase(),
						),
					),
				word,
				(connector, other) => {
					const query = `${other} ${connector} ${other}`;
					const parsed = parse_search_operators(query);
					expect(parsed.operators).toEqual([]);
					expect(parsed.base_query).toBe(query);
				},
			),
		);
		for (const connector of ['AND', 'OR', 'NOT'])
			expect(
				parse_search_operators(`a ${connector} b`).operators.map(
					(op) => op.type,
				),
			).toEqual(['boolean']);
	});

	it('before: and after: accept exactly the real calendar dates', () => {
		const days_in = (year: number, month: number) =>
			[
				31,
				year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
					? 29
					: 28,
				31,
				30,
				31,
				30,
				31,
				31,
				30,
				31,
				30,
				31,
			][month - 1];
		const is_real = (year: number, month?: number, day?: number) =>
			month === undefined ||
			(month >= 1 &&
				month <= 12 &&
				(day === undefined ||
					(day >= 1 && day <= days_in(year, month))));
		const two = (n: number) => String(n).padStart(2, '0');
		fc.assert(
			fc.property(
				fc.constantFrom('before', 'after', 'BEFORE', 'After'),
				fc.integer({ min: 1000, max: 9999 }),
				fc.option(fc.integer({ min: 0, max: 99 }), {
					nil: undefined,
				}),
				fc.option(fc.integer({ min: 0, max: 99 }), {
					nil: undefined,
				}),
				(name, year, month, day) => {
					const date =
						month === undefined
							? String(year)
							: day === undefined
								? `${year}-${two(month)}`
								: `${year}-${two(month)}-${two(day)}`;
					const query = `topic ${name}:${date}`;
					if (is_real(year, month, day)) {
						expect(
							parse_search_operators(query).operators[0].value,
						).toBe(date);
					} else {
						expect(() => parse_search_operators(query)).toThrow(
							/real date/,
						);
					}
				},
			),
			{ numRuns: 300 },
		);
	});
});

describe('top-level operators and domain plans (2684dc0, 70d3f50)', () => {
	const term = fc.oneof(
		word,
		host.map((h) => `site:${h}`),
		host.map((h) => `-site:${h}`),
	);

	it('lifts every site: and -site: of a plain conjunction, and the rest of the query is unchanged', () => {
		fc.assert(
			fc.property(
				fc.array(term, { minLength: 1, maxLength: 7 }),
				fc.constantFrom(' ', ' AND '),
				(terms, joiner) => {
					const query = terms.join(joiner);
					const plan = domain_plan(query);
					const sites = terms
						.filter((t) => t.startsWith('site:'))
						.map((t) => t.slice(5));
					const excluded = terms
						.filter((t) => t.startsWith('-site:'))
						.map((t) => t.slice(6));
					expect(plan.include_domains).toEqual([...new Set(sites)]);
					expect(plan.exclude_domains).toEqual([
						...new Set(excluded),
					]);
					const rest = terms.filter((t) => !/^-?site:/.test(t));
					if (rest.length) {
						expect(
							plan.query.split(/\s+/).filter((t) => t && t !== 'AND'),
						).toEqual(rest);
					}
					// A lifted query is never left with a dangling connector.
					expect(plan.query).not.toMatch(
						/^AND\b|\bAND$|\bAND\s+AND\b/,
					);
				},
			),
		);
	});

	it('never lifts an operator that does not constrain the whole query', () => {
		fc.assert(
			fc.property(word, word, host, (left, right, domain) => {
				const op = `site:${domain}`;
				for (const query of [
					`(${left} OR ${op}) ${right}`,
					`${left} NOT ${op}`,
					`${left} OR ${right} ${op}`,
					`${left} (${op} ${right})`,
					`${left} (a (b ${op}) c) ${right}`,
				]) {
					const plan = domain_plan(query);
					expect(plan.include_domains).toEqual([]);
					expect(plan.query).toBe(query);
					expect(
						top_level_operators(parse_search_operators(query), [
							'site',
							'exclude_site',
						]),
					).toEqual([]);
				}
			}),
		);
	});

	it('removing conjuncts leaves a well-formed conjunction', () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.oneof(
						word,
						host.map((h) => `site:${h}`),
					),
					{
						minLength: 1,
						maxLength: 8,
					},
				),
				(terms) => {
					const query = terms.join(' AND ');
					const operators = parse_search_operators(
						query,
					).operators.filter((op) => op.type === 'site');
					const result = without_operators(query, operators);
					const kept = terms.filter((t) => !t.startsWith('site:'));
					expect(result.split(' AND ').filter(Boolean)).toEqual(kept);
					if (kept.length === 0) expect(result).toBe('');
				},
			),
		);
	});

	it('an excluded path never excludes its whole host, and paths are enforced on the results', () => {
		const segment = fc.stringMatching(/^[a-z]{2,6}$/);
		fc.assert(
			fc.property(host, segment, segment, (domain, folder, other) => {
				fc.pre(folder !== other);
				const plan = domain_plan(
					'query',
					[`${domain}/${folder}`],
					[`${domain}/${other}`],
				);
				expect(plan.include_domains).toEqual([domain]);
				expect(plan.exclude_domains).toEqual([]);
				const results = [
					{ url: `https://${domain}/${folder}/a` },
					{ url: `https://${domain}/${other}/a` },
					{ url: `https://${domain}/${folder}x/a` },
					{ url: `https://${domain}/${folder}` },
				];
				const kept = filter_by_domains(
					results,
					plan.include,
					plan.exclude,
				);
				expect(kept.map((r) => r.url)).toEqual([
					`https://${domain}/${folder}/a`,
					`https://${domain}/${folder}`,
				]);
				const lifted = domain_plan(`q -site:${domain}/${other}`);
				expect(lifted.exclude_domains).toEqual([]);
				expect(lifted.exclude).toEqual([
					{ host: domain, path: `/${other}` },
				]);
			}),
		);
	});

	it('a host filter matches that host and its subdomains on label boundaries only', () => {
		fc.assert(
			fc.property(
				host,
				fc.stringMatching(/^[a-z]{1,5}$/),
				(domain, extra) => {
					const filter = parse_domain_filter(domain)!;
					expect(filter).toEqual({ host: domain, path: '' });
					for (const same of [
						`https://${domain}`,
						`http://${domain}./x`,
						`https://${extra}.${domain}/x?y=1`,
						`https://${extra}.${extra}.${domain}/`,
					])
						expect(matches_domain_filter(same, filter)).toBe(true);
					for (const other of [
						`https://${extra}${domain}/`,
						`https://${domain}.${extra}.test/`,
						`https://${extra}.test/${domain}`,
						'not a url',
					])
						expect(matches_domain_filter(other, filter)).toBe(false);
				},
			),
		);
	});

	it('filter_by_domains keeps a result iff it is inside some include filter and outside every exclude filter', () => {
		const filter = fc.record({
			host,
			path: fc.constantFrom('', '/docs', '/a/b'),
		});
		const result_url = fc
			.tuple(
				host,
				fc.constantFrom('', 'www.', 'sub.'),
				fc.constantFrom(
					'/',
					'/docs',
					'/docs/x',
					'/docsx',
					'/a/b/c',
					'/a',
				),
			)
			.map(([h, sub, path]) => `https://${sub}${h}${path}`);
		fc.assert(
			fc.property(
				fc.array(result_url, { maxLength: 10 }),
				fc.array(filter, { maxLength: 3 }),
				fc.array(filter, { maxLength: 3 }),
				(urls, include, exclude) => {
					const results = urls.map((url) => ({ url }));
					const kept = filter_by_domains(results, include, exclude);
					const expected = results.filter(
						(r) =>
							(include.length === 0 ||
								include.some((f) =>
									matches_domain_filter(r.url, f),
								)) &&
							!exclude.some((f) => matches_domain_filter(r.url, f)),
					);
					expect(kept).toEqual(expected);
					for (const r of kept)
						expect(
							exclude.some((f) => matches_domain_filter(r.url, f)),
						).toBe(false);
				},
			),
		);
	});

	it('parse_domain_filter never throws and reads only bare hosts with an optional path', () => {
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', maxLength: 30 }),
				(value) => {
					const filter = parse_domain_filter(value);
					if (filter) {
						expect(filter.host).not.toBe('');
						expect(filter.path).not.toMatch(/\/$/);
					}
				},
			),
			{ numRuns: 400 },
		);
		for (const bad of [
			'user@x.com',
			'x.com:8080',
			'/path',
			'?q',
			'#f',
			'',
			'  ',
		])
			expect(parse_domain_filter(bad)).toBeUndefined();
	});
});

describe('scalar query building (9145b10: no parentheses around site: filters)', () => {
	it('joins include domains as bare site: terms and wraps nothing in parentheses', () => {
		fc.assert(
			fc.property(
				word,
				fc.array(host, { minLength: 1, maxLength: 4 }),
				fc.array(host, { maxLength: 3 }),
				(query, include, exclude) => {
					const built = build_query_with_operators(
						{ query },
						include,
						exclude,
					);
					expect(built).not.toMatch(/[()]/);
					expect(built).toBe(
						[
							query,
							include.map((h) => `site:${h}`).join(' OR '),
							...exclude.map((h) => `-site:${h}`),
						].join(' '),
					);
				},
			),
		);
	});
});
