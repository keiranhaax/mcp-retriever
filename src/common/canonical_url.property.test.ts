import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonical_key, canonical_url } from './canonical_url.js';

// Property tests for the bugs fixed by 2684dc0 ("one comparison key
// for URLs"): presentation-only differences must not split one page
// into two keys, distinct pages must not merge, and neither function
// may throw on hostile input.

const label = fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/);
const host = fc
	.tuple(label, fc.constantFrom('com', 'org', 'io', 'dev'))
	.map(([name, tld]) => `${name}.${tld}`);
// Dot segments are resolved by the URL parser, so none is all dots.
const segment = fc.stringMatching(
	/^[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,7}$/,
);
const path = fc
	.array(segment, { maxLength: 4 })
	.map((parts) => parts.map((part) => `/${part}`).join(''));
// Parameter names that are never tracking parameters and never repeat.
const param_name = fc.stringMatching(/^q[a-z0-9]{1,6}$/);
const param_value = fc.stringMatching(/^[A-Za-z0-9._~+-]{0,6}$/);
const pairs = fc
	.uniqueArray(fc.tuple(param_name, param_value), {
		selector: ([name]) => name,
		maxLength: 4,
	})
	.map((list) => list.map(([name, value]) => `${name}=${value}`));
const tracking = fc.constantFrom(
	'utm_source=x',
	'utm_medium=y',
	'UTM_CAMPAIGN=z',
	'fbclid=abc',
	'gclid=1',
	'msclkid=2',
	'_ga=3',
	'ref_src=twsrc',
	'srsltid=4',
);

const build = (
	scheme: string,
	host_text: string,
	path_text: string,
	query: string[],
	fragment = '',
) =>
	`${scheme}://${host_text}${path_text}${query.length ? `?${query.join('&')}` : ''}${fragment}`;

describe('canonical_key (2684dc0: one comparison key for URLs)', () => {
	it('is the same for URLs that differ only in presentation', () => {
		fc.assert(
			fc.property(
				host,
				path,
				pairs,
				fc.array(tracking, { maxLength: 3 }),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.stringMatching(/^[a-z0-9]{0,6}$/),
				fc.nat(),
				(
					host_text,
					path_text,
					query,
					noise,
					upper_host,
					www,
					slash,
					fragment,
					seed,
				) => {
					const plain = build('https', host_text, path_text, query);
					// Insert tracking parameters at a pseudo-random spot and
					// reverse the order of the real ones.
					const mixed = [...query].reverse();
					mixed.splice(seed % (mixed.length + 1), 0, ...noise);
					const variant = build(
						'http',
						`${www ? 'www.' : ''}${upper_host ? host_text.toUpperCase() : host_text}`,
						`${path_text}${slash ? '/' : ''}`,
						mixed,
						fragment ? `#${fragment}` : '',
					);
					expect(canonical_key(variant)).toBe(canonical_key(plain));
				},
			),
		);
	});

	it('does not merge pages that differ in path case or in the order of a repeated parameter', () => {
		fc.assert(
			fc.property(
				host,
				fc.stringMatching(/^[a-z]{1,6}$/),
				fc
					.tuple(param_value, param_value)
					.filter(([a, b]) => a !== b),
				(host_text, word, [first, second]) => {
					const lower = `https://${host_text}/${word}`;
					const upper = `https://${host_text}/${word.toUpperCase()}`;
					expect(canonical_key(lower)).not.toBe(canonical_key(upper));
					const forward = `${lower}?qa=${first}&qa=${second}`;
					const backward = `${lower}?qa=${second}&qa=${first}`;
					expect(canonical_key(forward)).not.toBe(
						canonical_key(backward),
					);
				},
			),
		);
	});

	it('keeps different pages apart: different paths or parameter values give different keys', () => {
		fc.assert(
			fc.property(
				host,
				path,
				pairs.filter((list) => list.length > 0),
				segment,
				(host_text, path_text, query, extra) => {
					const base = build('https', host_text, path_text, query);
					const deeper = build(
						'https',
						host_text,
						`${path_text}/${extra}`,
						query,
					);
					expect(canonical_key(deeper)).not.toBe(canonical_key(base));
					const changed = [`${query[0]}Z`, ...query.slice(1)];
					expect(
						canonical_key(
							build('https', host_text, path_text, changed),
						),
					).not.toBe(canonical_key(base));
				},
			),
		);
	});

	it('never throws and yields undefined for anything that is not an http(s) URL', () => {
		fc.assert(
			fc.property(fc.anything(), (value) => {
				const key = canonical_key(value);
				const url = canonical_url(value);
				expect(key === undefined).toBe(url === undefined);
				if (typeof value !== 'string') expect(key).toBeUndefined();
			}),
			{ numRuns: 300 },
		);
		fc.assert(
			fc.property(
				fc.constantFrom('ftp', 'file', 'javascript', 'mailto', 'ws'),
				fc.string(),
				(scheme, rest) => {
					expect(canonical_key(`${scheme}:${rest}`)).toBeUndefined();
					expect(
						canonical_url(`${scheme}://${rest}`),
					).toBeUndefined();
				},
			),
		);
	});

	it('never throws on malformed percent escapes or odd query text', () => {
		const odd = fc.string({ unit: 'binary', maxLength: 24 });
		fc.assert(
			fc.property(odd, odd, odd, (name, value, tail) => {
				for (const text of [
					`https://example.com/p?${name}=${value}&${tail}`,
					`https://example.com/${name}?%${value}=1`,
					`https://example.com/p?%zz=1&${tail}#${name}`,
					`https://example.com/p#/${name}`,
				]) {
					expect(() => canonical_key(text)).not.toThrow();
					expect(() => canonical_url(text)).not.toThrow();
				}
			}),
		);
		// A malformed escape in a parameter name is not a tracking name.
		expect(canonical_key('https://example.com/p?%zz=1')).toBe(
			'example.com/p?%zz=1',
		);
	});
});

describe('canonical_url (2684dc0: tracking removal does not re-encode)', () => {
	it('keeps the other query pairs byte for byte when it drops tracking parameters', () => {
		const raw_value = fc.stringMatching(
			/^([A-Za-z0-9._~+-]|%[0-9A-F]{2})*$/,
		);
		const real_pair = fc
			.tuple(param_name, raw_value)
			.filter(
				([, value]) => !/%(2[0-9A-F]|[3-7][0-9A-F])/.test(value),
			)
			.map(([name, value]) => `${name}=${value}`);
		fc.assert(
			fc.property(
				host,
				path,
				fc.array(real_pair, { maxLength: 4 }),
				fc.array(tracking, { maxLength: 3 }),
				fc.nat(),
				(host_text, path_text, query, noise, seed) => {
					const mixed = [...query];
					mixed.splice(seed % (mixed.length + 1), 0, ...noise);
					const result = canonical_url(
						build('https', host_text, path_text, mixed),
					)!;
					const expected = build(
						'https',
						host_text,
						path_text,
						query,
					);
					expect(result).toBe(expected);
				},
			),
		);
	});

	it('is idempotent and a fixed point for its own output', () => {
		fc.assert(
			fc.property(
				host,
				path,
				pairs,
				fc.array(tracking, { maxLength: 2 }),
				fc.boolean(),
				(host_text, path_text, query, noise, slash) => {
					const raw = build(
						'HTTPS',
						host_text.toUpperCase(),
						`${path_text}${slash ? '/' : ''}`,
						[...noise, ...query],
						'#section',
					);
					const once = canonical_url(raw)!;
					expect(canonical_url(once)).toBe(once);
					expect(canonical_key(once)).toBe(canonical_key(raw));
				},
			),
		);
	});
});
