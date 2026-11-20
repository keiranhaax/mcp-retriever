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

describe('parse_search_operators', () => {
	it.each([
		'mcp-retriever',
		'C++',
		'https://example.com/site:docs',
		'before:2024-invalid',
	])(
		'does not parse punctuation within %s as an operator',
		(query) => {
			expect(parse_search_operators(query)).toMatchObject({
				base_query: query,
				operators: [],
			});
		},
	);

	it('extracts supported operators and preserves the base query', () => {
		const parsed = parse_search_operators(
			'sveltekit site:kit.svelte.dev -site:spam.dev filetype:pdf ext:md intitle:guide inurl:docs inbody:"load" inpage:"actions" lang:en location:us before:2024-01-01 after:2023-01-01 "remote functions" +forms -legacy AND OR NOT',
		);

		expect(parsed.base_query).toBe('sveltekit');
		expect(parsed.operators).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: 'site',
					value: 'kit.svelte.dev',
				}),
				expect.objectContaining({
					type: 'exclude_site',
					value: 'spam.dev',
				}),
				expect.objectContaining({
					type: 'filetype',
					value: 'pdf',
				}),
				expect.objectContaining({
					type: 'ext',
					value: 'md',
				}),
				expect.objectContaining({
					type: 'intitle',
					value: 'guide',
				}),
				expect.objectContaining({
					type: 'inurl',
					value: 'docs',
				}),
				expect.objectContaining({
					type: 'inbody',
					value: 'load',
				}),
				expect.objectContaining({
					type: 'inpage',
					value: 'actions',
				}),
				expect.objectContaining({
					type: 'language',
					value: 'en',
				}),
				expect.objectContaining({
					type: 'location',
					value: 'us',
				}),
				expect.objectContaining({
					type: 'before',
					value: '2024-01-01',
				}),
				expect.objectContaining({
					type: 'after',
					value: '2023-01-01',
				}),
				expect.objectContaining({
					type: 'exact',
					value: 'remote functions',
				}),
				expect.objectContaining({
					type: 'force_include',
					value: 'forms',
				}),
				expect.objectContaining({
					type: 'exclude_term',
					value: 'legacy',
				}),
				expect.objectContaining({
					type: 'boolean',
					value: 'AND',
				}),
				expect.objectContaining({
					type: 'boolean',
					value: 'OR',
				}),
				expect.objectContaining({
					type: 'boolean',
					value: 'NOT',
				}),
			]),
		);
	});
});

describe('apply_search_operators', () => {
	it('maps parsed operators into structured search params', () => {
		const params = apply_search_operators({
			base_query: 'sveltekit',
			operators: [
				{ type: 'site', value: 'kit.svelte.dev', original_text: '' },
				{
					type: 'exclude_site',
					value: 'spam.dev',
					original_text: '',
				},
				{ type: 'filetype', value: 'pdf', original_text: '' },
				{ type: 'intitle', value: 'guide', original_text: '' },
				{ type: 'inurl', value: 'docs', original_text: '' },
				{ type: 'inbody', value: 'load', original_text: '' },
				{ type: 'inpage', value: 'actions', original_text: '' },
				{ type: 'language', value: 'en', original_text: '' },
				{ type: 'location', value: 'us', original_text: '' },
				{ type: 'before', value: '2024-01-01', original_text: '' },
				{ type: 'after', value: '2023-01-01', original_text: '' },
				{
					type: 'exact',
					value: 'remote functions',
					original_text: '',
				},
				{ type: 'force_include', value: 'forms', original_text: '' },
				{ type: 'exclude_term', value: 'legacy', original_text: '' },
				{ type: 'boolean', value: 'AND', original_text: '' },
			],
		});

		expect(params).toEqual({
			query: 'sveltekit',
			include_domains: ['kit.svelte.dev'],
			exclude_domains: ['spam.dev'],
			file_type: 'pdf',
			title_filter: 'guide',
			url_filter: 'docs',
			body_filter: 'load',
			page_filter: 'actions',
			language: 'en',
			location: 'us',
			date_before: '2024-01-01',
			date_after: '2023-01-01',
			exact_phrases: ['remote functions'],
			force_include_terms: ['forms'],
			exclude_terms: ['legacy'],
			boolean_operators: [{ type: 'AND', terms: [] }],
		});
	});
});

describe('build_query_with_operators', () => {
	it.each([
		'cats OR dogs',
		'"cats AND dogs" OR +birds NOT -fish',
		'(site:a.example OR site:b.example) AND C++',
		'intitle:"C++ guide" OR intitle:manual filetype:pdf filetype:md',
		'"literal site:example.com and -term" mcp-retriever',
	])('preserves query order and every term in %s', (query) => {
		expect(
			build_query_with_operators(
				apply_search_operators(parse_search_operators(query)),
			),
		).toBe(query);
	});

	it('rebuilds the query with explicit and parsed filters', () => {
		const query = build_query_with_operators(
			{
				query: 'sveltekit',
				include_domains: ['kit.svelte.dev'],
				exclude_domains: ['spam.dev'],
				file_type: 'pdf',
				title_filter: 'guide',
				url_filter: 'docs',
				body_filter: 'load',
				page_filter: 'actions',
				language: 'en',
				location: 'us',
				date_before: '2024-01-01',
				date_after: '2023-01-01',
				exact_phrases: ['remote functions'],
				force_include_terms: ['forms'],
				exclude_terms: ['legacy'],
			},
			['docs.example.com'],
			['ads.example.com'],
		);

		expect(query).toBe(
			'sveltekit site:docs.example.com OR site:kit.svelte.dev -site:ads.example.com -site:spam.dev filetype:pdf intitle:guide inurl:docs inbody:load inpage:actions lang:en loc:us before:2024-01-01 after:2023-01-01 "remote functions" +forms -legacy',
		);
	});

	it('can exclude file type and date filters for provider-specific handling', () => {
		const query = build_query_with_operators(
			{
				query: 'sveltekit',
				file_type: 'pdf',
				date_before: '2024-01-01',
				date_after: '2023-01-01',
				exact_phrases: ['remote functions'],
			},
			undefined,
			undefined,
			{ exclude_file_type: true, exclude_dates: true },
		);

		expect(query).toBe('sveltekit "remote functions"');
	});
});

describe('operator names and dates', () => {
	it('reads operator names case-insensitively', () => {
		const parsed = parse_search_operators(
			'needle Site:Example.com -SITE:spam.test FILETYPE:pdf Before:2024-02-29 LOC:de',
		);
		expect(parsed.base_query).toBe('needle');
		expect(
			parsed.operators.map(({ type, value }) => [type, value]),
		).toEqual([
			['site', 'Example.com'],
			['exclude_site', 'spam.test'],
			['filetype', 'pdf'],
			['before', '2024-02-29'],
			['location', 'de'],
		]);
		// Boolean connectors stay case-sensitive: "or" is a word.
		expect(parse_search_operators('this or that').operators).toEqual(
			[],
		);
	});

	it.each([
		'foo before:2024-13-45',
		'foo after:2023-02-29',
		'foo before:2024-00',
		'foo after:2024-04-31',
		'foo BEFORE:2024-1-1x',
	])('treats an impossible date as an input error: %s', (query) => {
		if (query.endsWith('x')) {
			// Not date-shaped at all, so it is ordinary query text.
			expect(parse_search_operators(query).operators).toEqual([]);
			return;
		}
		expect(() => parse_search_operators(query)).toThrow(
			expect.objectContaining({
				type: 'INVALID_INPUT',
				details: expect.objectContaining({
					retryable: false,
					public: true,
				}),
			}),
		);
	});

	it('accepts real calendar dates at every precision', () => {
		expect(
			parse_search_operators(
				'after:2024 before:2024-02 after:2024-02-29 before:2023-12-31',
			).operators.map(({ value }) => value),
		).toEqual(['2024', '2024-02', '2024-02-29', '2023-12-31']);
	});
});

describe('top-level filters', () => {
	const hoisted = (query: string) =>
		top_level_operators(parse_search_operators(query), [
			'site',
			'exclude_site',
		]).map(({ type, value }) => `${type}=${value}`);

	it.each([
		['cats AND dogs site:example.com', ['site=example.com']],
		[
			'needle site:a.com -site:b.com',
			['site=a.com', 'exclude_site=b.com'],
		],
		['needle (a OR b) site:x.com', ['site=x.com']],
		['cats NOT dogs -site:spam.test', ['exclude_site=spam.test']],
		['needle (site:a.com OR site:b.com)', []],
		['a OR b site:x.com', []],
		['needle site:a.com OR site:b.com', []],
		['needle NOT site:a.com', []],
		['"site:example.com" foo', []],
	])('%s hoists %j', (query, expected) => {
		expect(hoisted(query)).toEqual(expected);
	});

	it('removes hoisted operators and their AND connectors only', () => {
		const strip = (query: string) => {
			const parsed = parse_search_operators(query);
			return without_operators(
				query,
				top_level_operators(parsed, ['site', 'exclude_site']),
			);
		};
		expect(strip('cats AND dogs site:example.com')).toBe(
			'cats AND dogs',
		);
		expect(strip('cats AND site:example.com AND dogs')).toBe(
			'cats AND dogs',
		);
		expect(strip('site:a.com AND cats')).toBe('cats');
		expect(strip('needle -site:spam.com filetype:pdf')).toBe(
			'needle filetype:pdf',
		);
		expect(strip('"a  b"\tsite:x.com (c OR d)')).toBe(
			'"a  b" (c OR d)',
		);
		expect(strip('needle (site:a.com OR site:b.com)')).toBe(
			'needle (site:a.com OR site:b.com)',
		);
	});
});

describe('domain filters', () => {
	it.each([
		['example.com', { host: 'example.com', path: '' }],
		['Example.COM/', { host: 'example.com', path: '' }],
		['example.com/docs/', { host: 'example.com', path: '/docs' }],
		[
			'https://www.example.com/a/b',
			{ host: 'www.example.com', path: '/a/b' },
		],
		['*.example.com', { host: 'example.com', path: '' }],
		['example.com.', { host: 'example.com', path: '' }],
		['', undefined],
		['/docs', undefined],
		['exa mple.com', undefined],
	])('parses %j', (value, expected) => {
		expect(parse_domain_filter(value)).toEqual(expected);
	});

	it('matches hosts, subdomains and path prefixes at segment boundaries', () => {
		const docs = parse_domain_filter('example.com/docs')!;
		const host = parse_domain_filter('example.com')!;
		expect(
			matches_domain_filter('https://example.com/docs', docs),
		).toBe(true);
		expect(
			matches_domain_filter(
				'http://www.example.com/docs/a?x=1',
				docs,
			),
		).toBe(true);
		expect(
			matches_domain_filter('https://example.com/docsearch', docs),
		).toBe(false);
		expect(matches_domain_filter('https://example.com/', docs)).toBe(
			false,
		);
		expect(
			matches_domain_filter('https://EXAMPLE.com./anything', host),
		).toBe(true);
		expect(
			matches_domain_filter('https://notexample.com/docs', host),
		).toBe(false);
		expect(
			matches_domain_filter('https://example.com.evil.test/', host),
		).toBe(false);
		expect(matches_domain_filter('not a url', host)).toBe(false);
	});

	it('keeps results inside the include list and outside the exclude list', () => {
		const results = [
			'https://a.test/docs/1',
			'https://a.test/blog/1',
			'https://b.test/1',
			'https://spam.a.test/docs/2',
		].map((url) => ({ url }));
		const kept = filter_by_domains(
			results,
			[
				parse_domain_filter('a.test/docs')!,
				parse_domain_filter('b.test')!,
			],
			[parse_domain_filter('spam.a.test')!],
		);
		expect(kept.map(({ url }) => url)).toEqual([
			'https://a.test/docs/1',
			'https://b.test/1',
		]);
		expect(filter_by_domains(results, [], [])).toBe(results);
	});
});

describe('domain_plan', () => {
	it('lifts top-level site filters into bare hosts', () => {
		expect(
			domain_plan(
				'needle site:docs.test/api -site:spam.test -site:docs.test/old',
				['https://Example.com/a/'],
				['blocked.test/path', 'other.test'],
			),
		).toEqual({
			query: 'needle',
			include_domains: ['example.com', 'docs.test'],
			exclude_domains: ['other.test', 'spam.test'],
			include: [
				{ host: 'example.com', path: '/a' },
				{ host: 'docs.test', path: '/api' },
			],
			exclude: [
				{ host: 'blocked.test', path: '/path' },
				{ host: 'other.test', path: '' },
				{ host: 'spam.test', path: '' },
				{ host: 'docs.test', path: '/old' },
			],
		});
	});

	it('leaves the query alone without lift', () => {
		expect(
			domain_plan('needle site:docs.test', ['docs.test/api'], [], {
				lift: false,
			}),
		).toEqual({
			query: 'needle site:docs.test',
			include_domains: ['docs.test'],
			exclude_domains: [],
			include: [{ host: 'docs.test', path: '/api' }],
			exclude: [],
		});
	});

	it('passes unreadable values on and skips an unreadable include check', () => {
		expect(
			domain_plan('needle', ['docs.test', 'docs.test:8443'], ['x:1']),
		).toEqual({
			query: 'needle',
			include_domains: ['docs.test', 'docs.test:8443'],
			exclude_domains: ['x:1'],
			include: [],
			exclude: [],
		});
	});

	it('sends a query of nothing but filters as written', () => {
		expect(domain_plan('site:docs.test').query).toBe(
			'site:docs.test',
		);
	});
});
