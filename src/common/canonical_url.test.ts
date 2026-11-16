import { describe, expect, it } from 'vitest';
import {
	anchor_hit,
	canonical_key as script_canonical_key,
	canonical_url as script_canonical_url,
} from '../../scripts/eval/scoring.mjs';
import { canonical_key, canonical_url } from './canonical_url.js';

const cases: Array<[unknown, string | undefined]> = [
	['https://Example.COM/Path/', 'https://example.com/Path'],
	['https://example.com:443/a?b=1#frag', 'https://example.com/a?b=1'],
	['http://example.com:80/', 'http://example.com'],
	['http://example.com:8080/x/', 'http://example.com:8080/x'],
	[
		'https://example.com/p?utm_source=a&keep=1&utm_medium=b&fbclid=x&gclid=y',
		'https://example.com/p?keep=1',
	],
	['https://example.com/p?UTM_CAMPAIGN=x', 'https://example.com/p'],
	[
		'https://example.com/p?ref_src=twsrc&id=2',
		'https://example.com/p?id=2',
	],
	['https://example.com/a//b///', 'https://example.com/a//b'],
	['  https://example.com/x  ', 'https://example.com/x'],
	['https://example.com/x?b=2&a=1', 'https://example.com/x?b=2&a=1'],
	['https://user:pw@example.com/x', 'https://example.com/x'],
	// Removing a tracking parameter leaves the other pairs' encoding.
	[
		'https://example.com/s?q=a%20b&utm_source=x',
		'https://example.com/s?q=a%20b',
	],
	[
		'https://example.com/s?q=a+b&utm_source=x&k=v~1',
		'https://example.com/s?q=a+b&k=v~1',
	],
	[
		'https://example.com/s?utm%5Fsource=x&a=1',
		'https://example.com/s?a=1',
	],
	['https://example.com/s?&a=1&&', 'https://example.com/s?a=1'],
	['https://example.com/a?', 'https://example.com/a'],
	// Percent-escapes are upper-cased; escaped unreserved characters are
	// decoded.
	['https://example.com/caf%c3%a9', 'https://example.com/caf%C3%A9'],
	['https://example.com/café', 'https://example.com/caf%C3%A9'],
	[
		'https://example.com/%7Euser?q=%7e',
		'https://example.com/~user?q=~',
	],
	['https://example.com/%zz', 'https://example.com/%zz'],
	// Hash routes name a different page; other fragments do not.
	['https://example.com/app#/one', 'https://example.com/app#/one'],
	['https://example.com/app/#!/two', 'https://example.com/app#!/two'],
	['https://example.com/a#top', 'https://example.com/a'],
	['ftp://example.com/x', undefined],
	['javascript:alert(1)', undefined],
	['/relative', undefined],
	['https://', undefined],
	['not a url', undefined],
	['', undefined],
	[undefined, undefined],
	[7, undefined],
];

describe('canonical_url', () => {
	it.each(cases)('canonicalises %j', (raw, expected) => {
		expect(canonical_url(raw)).toBe(expected);
	});

	it('stays a parseable address', () => {
		for (const [raw] of cases) {
			const value = canonical_url(raw);
			if (value) expect(() => new URL(value)).not.toThrow();
		}
	});

	it("agrees with the scorer's copy on every case", () => {
		for (const [raw] of cases)
			expect(script_canonical_url(raw)).toBe(canonical_url(raw));
	});
});

const same_page: Array<[string, string]> = [
	['http://example.com/a', 'https://example.com/a'],
	['https://www.example.com/a', 'https://example.com/a'],
	['https://WWW.Example.com/a', 'http://example.com/a/'],
	['https://example.com/a?x=1&y=2', 'https://example.com/a?y=2&x=1'],
	[
		'https://example.com/s?q=a%20b&utm_source=news',
		'https://example.com/s?q=a%20b',
	],
	['https://example.com/caf%c3%a9', 'https://example.com/caf%C3%A9'],
	['https://example.com/caf%C3%A9', 'https://example.com/café'],
	['https://example.com:443/a', 'http://example.com:80/a'],
	['https://example.com/a#top', 'https://example.com/a/'],
	['https://example.com/', 'https://example.com'],
	['https://BÜCHER.example/a', 'https://xn--bcher-kva.example/a'],
];

const different_pages: Array<[string, string]> = [
	[
		'https://example.com/#/docs/install',
		'https://example.com/#/docs/api',
	],
	['https://example.com/app#!/one', 'https://example.com/app#!/two'],
	['https://example.com/Page', 'https://example.com/page'],
	[
		'https://en.m.wikipedia.org/wiki/X',
		'https://en.wikipedia.org/wiki/X',
	],
	['https://amp.example.com/a', 'https://example.com/a'],
	['https://example.com:8443/a', 'https://example.com/a'],
	['https://example.com/a?q=a+b', 'https://example.com/a?q=a%20b'],
	['https://example.com/a?x=1&x=2', 'https://example.com/a?x=2&x=1'],
	['https://www.com/a', 'https://com/a'],
];

describe('canonical_key', () => {
	it.each(same_page)('treats %s and %s as one page', (a, b) => {
		expect(canonical_key(a)).toBeDefined();
		expect(canonical_key(a)).toBe(canonical_key(b));
	});

	it.each(different_pages)('keeps %s and %s apart', (a, b) => {
		expect(canonical_key(a)).toBeDefined();
		expect(canonical_key(a)).not.toBe(canonical_key(b));
	});

	it('ignores scheme, www and query order but nothing else', () => {
		expect(
			canonical_key(
				'http://www.Example.com:80/a/b/?z=1&utm_source=x&a=%7e#frag',
			),
		).toBe('example.com/a/b?a=~&z=1');
		expect(canonical_key('https://e.test/app#/one')).toBe(
			'e.test/app#/one',
		);
	});

	it('returns undefined for anything that is not http(s) and never throws', () => {
		for (const raw of [
			'ftp://x/a',
			'mailto:a@example.com',
			'https://',
			'not a url',
			'',
			null,
			{},
			42,
		])
			expect(canonical_key(raw)).toBeUndefined();
		expect(canonical_key('https://e.test/%zz')).toBe('e.test/%zz');
	});

	it("agrees with the scorer's copy", () => {
		for (const raw of [
			...cases.map(([value]) => value),
			...same_page.flat(),
			...different_pages.flat(),
		])
			expect(script_canonical_key(raw)).toBe(canonical_key(raw));
	});
});

describe('eval anchors use the comparison key', () => {
	it('match regardless of scheme, www and query order', () => {
		const anchors = {
			urls: [
				'https://example.com/docs/page?b=2&a=1',
				'https://www.postgresql.org/docs/*/sql-createindex.html',
				'https://app.test/ui',
			],
		};
		for (const url of [
			'http://www.example.com/docs/page?a=1&b=2',
			'https://example.com/docs/page/?utm_source=x&a=1&b=2',
			'https://postgresql.org/docs/17/sql-createindex.html',
			'https://app.test/ui#/settings',
		])
			expect(anchor_hit(url, anchors)).toBe(true);
		for (const url of [
			'https://example.com/docs/pages',
			'https://example.com.evil.test/docs/page?a=1&b=2',
			'https://app.test/uix',
		])
			expect(anchor_hit(url, anchors)).toBe(false);
	});
});
