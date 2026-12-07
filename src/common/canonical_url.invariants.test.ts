import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonical_key, canonical_url } from './canonical_url.js';

// Invariants of the two URL normal forms. Every property runs a fixed
// number of cases from a fixed seed, so the suite is deterministic;
// set INVARIANT_SEED and INVARIANT_SCALE to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);
const config = { numRuns: 400 * scale, seed };

const tracking_names = [
	'utm_source',
	'UTM_Medium',
	'fbclid',
	'gclid',
	'msclkid',
	'_ga',
	'hsa_net',
	'srsltid',
	'ref_src',
];
const plain_names = ['q', 'page', 'id', 'a', 'b', 'Q', 'x-y', 'v'];
const escapes = ['%41', '%7e', '%2f', '%3d', '%e2%82%ac', '%20', '+'];

const text = fc.stringMatching(/^[A-Za-z0-9._~-]{0,6}$/);
const piece = fc.oneof(text, fc.constantFrom(...escapes));
const chunk = fc
	.array(piece, { minLength: 0, maxLength: 4 })
	.map((parts) => parts.join(''));
const host = fc
	.array(fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,5}$/), {
		minLength: 2,
		maxLength: 4,
	})
	.chain((labels) =>
		fc.boolean().map((www) => (www ? ['www', ...labels] : labels)),
	)
	.map((labels) => labels.join('.'));
const pair = fc.oneof(
	fc.tuple(fc.constantFrom(...tracking_names), chunk),
	fc.tuple(fc.constantFrom(...plain_names), chunk),
);
const query_pairs = fc
	.array(pair, { minLength: 0, maxLength: 5 })
	.map((pairs) => pairs.map(([name, value]) => `${name}=${value}`));

interface Parts {
	scheme: string;
	userinfo: string;
	host: string;
	port: string;
	path: string;
	pairs: string[];
	fragment: string;
}
const parts: fc.Arbitrary<Parts> = fc.record({
	scheme: fc.constantFrom('http', 'https', 'HTTP', 'Https'),
	userinfo: fc.constantFrom('', 'user:pw@', 'u@'),
	host,
	port: fc.constantFrom('', ':80', ':443', ':8080'),
	path: fc
		.array(chunk, { minLength: 0, maxLength: 3 })
		.chain((segments) =>
			fc
				.constantFrom('', '/', '//')
				.map(
					(tail) =>
						segments.map((segment) => `/${segment}`).join('') + tail,
				),
		),
	pairs: query_pairs,
	fragment: fc.constantFrom(
		'',
		'#',
		'#top',
		'#/route',
		'#!/bang',
		'#/a?b=1',
	),
});
const render = (p: Parts, pairs = p.pairs) =>
	`${p.scheme}://${p.userinfo}${p.host}${p.port}${p.path}${
		pairs.length ? `?${pairs.join('&')}` : ''
	}${p.fragment}`;
const url = parts.map((p) => render(p));

const tracking =
	/^(utm_[a-z0-9_]+|fbclid|gclid|gclsrc|dclid|msclkid|mc_cid|mc_eid|igshid|yclid|twclid|ttclid|_ga|_gl|_hsenc|_hsmi|hsa_[a-z0-9_]+|s_kwcid|ref_src|ref_url|srsltid)$/i;

describe('canonical_url and canonical_key invariants', () => {
	// TESTED: 400 random values of every JSON-like type plus 400 random
	// strings; the contract says neither function throws.
	it('never throws and returns a string or undefined for any value', () => {
		fc.assert(
			fc.property(fc.anything(), (value) => {
				for (const fn of [canonical_url, canonical_key]) {
					const out = fn(value);
					expect(out === undefined || typeof out === 'string').toBe(
						true,
					);
				}
			}),
			config,
		);
		fc.assert(
			fc.property(fc.string({ maxLength: 60 }), (value) => {
				canonical_url(value);
				canonical_key(value);
			}),
			config,
		);
	});

	// TESTED: non-http(s) schemes and non-strings have no normal form.
	it('only http and https strings have a normal form', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(
					'ftp',
					'file',
					'javascript',
					'data',
					'ws',
					'mailto',
				),
				host,
				(scheme, name) => {
					expect(
						canonical_url(`${scheme}://${name}/x`),
					).toBeUndefined();
					expect(
						canonical_key(`${scheme}://${name}/x`),
					).toBeUndefined();
				},
			),
			config,
		);
		fc.assert(
			fc.property(
				fc.oneof(
					fc.integer(),
					fc.boolean(),
					fc.constant(null),
					fc.array(fc.string()),
					fc.object(),
				),
				(value) => {
					expect(canonical_url(value)).toBeUndefined();
					expect(canonical_key(value)).toBeUndefined();
				},
			),
			config,
		);
		fc.assert(
			fc.property(url, (raw) => {
				expect(canonical_url(raw)).toMatch(/^https?:\/\//);
			}),
			config,
		);
	});

	// TESTED: dedupe keys must be stable under their own normalisation.
	it('canonical_url is idempotent', () => {
		fc.assert(
			fc.property(url, (raw) => {
				const once = canonical_url(raw);
				expect(once).toBeDefined();
				expect(canonical_url(once)).toBe(once);
			}),
			config,
		);
	});

	// TESTED: the same holds when everything after the host is arbitrary
	// text, including raw non-ASCII, stray escapes, spaces and controls.
	it('is idempotent and key-preserving for arbitrary suffixes', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(
					'http://h.example',
					'https://WWW.Example.com:443',
					'http://[2001:db8::1]:8080',
					'https://bücher.example',
				),
				fc.string({ unit: 'binary', maxLength: 40 }),
				(base, suffix) => {
					const once = canonical_url(base + suffix);
					if (once === undefined) {
						expect(canonical_key(base + suffix)).toBeUndefined();
						return;
					}
					expect(canonical_url(once)).toBe(once);
					expect(canonical_key(once)).toBe(
						canonical_key(base + suffix),
					);
				},
			),
			config,
		);
	});

	// TESTED: the key of the canonical address is the key of the input.
	it('canonical_key(canonical_url(x)) equals canonical_key(x)', () => {
		fc.assert(
			fc.property(url, (raw) => {
				expect(canonical_key(canonical_url(raw))).toBe(
					canonical_key(raw),
				);
			}),
			config,
		);
	});

	// TESTED: nothing a normal form must hide survives it.
	it('drops credentials, ports that are the default, plain fragments and tracking pairs', () => {
		fc.assert(
			fc.property(parts, (p) => {
				const out = canonical_url(render(p))!;
				const parsed = new URL(out);
				expect(parsed.username).toBe('');
				expect(parsed.password).toBe('');
				expect(out).not.toMatch(/@/);
				if (!/^#[/!]/.test(p.fragment)) expect(parsed.hash).toBe('');
				for (const pair of parsed.search.slice(1).split('&')) {
					const name = decodeURIComponent(
						pair.split('=', 1)[0].replaceAll('+', ' '),
					);
					if (pair) expect(name).not.toMatch(tracking);
				}
				expect(parsed.host).toBe(parsed.host.toLowerCase());
			}),
			config,
		);
	});

	// TESTED: spellings the contract calls equal give one key.
	it('keys ignore scheme, a leading www, fragments, tracking and the order of distinct names', () => {
		fc.assert(
			fc.property(
				parts,
				fc.constantFrom('utm_source=a', 'fbclid=zz', 'gclid=1'),
				fc.nat(),
				(raw, extra, shift) => {
					// A port is part of the page unless it is the scheme's
					// default, so only a port both schemes keep is compared.
					const p = {
						...raw,
						port: raw.port === ':8080' ? ':8080' : '',
					};
					const base = canonical_key(render(p));
					// Scheme, userinfo, default port, fragment and case.
					const swapped = {
						...p,
						scheme:
							p.scheme.toLowerCase() === 'http' ? 'https' : 'HTTP',
						userinfo: '',
						fragment: /^#[/!]/.test(p.fragment)
							? p.fragment
							: '#other',
						host: p.host.toUpperCase(),
					};
					expect(canonical_key(render(swapped))).toBe(base);
					// An added tracking pair.
					expect(canonical_key(render(p, [...p.pairs, extra]))).toBe(
						base,
					);
					// A rotation of the pairs when every name is distinct.
					const names = p.pairs
						.filter((pair) => !tracking.test(pair.split('=', 1)[0]))
						.map((pair) => pair.split('=', 1)[0]);
					if (
						new Set(names).size === names.length &&
						p.pairs.length
					) {
						const k = shift % p.pairs.length;
						const rotated = [
							...p.pairs.slice(k),
							...p.pairs.slice(0, k),
						];
						expect(canonical_key(render(p, rotated))).toBe(base);
					}
				},
			),
			config,
		);
	});

	// TESTED: a port equal to the scheme's default names the same page.
	it('treats a default port as absent and any other port as part of the page', () => {
		fc.assert(
			fc.property(host, chunk, (name, path) => {
				expect(canonical_url(`http://${name}:80/${path}`)).toBe(
					canonical_url(`http://${name}/${path}`),
				);
				expect(canonical_url(`https://${name}:443/${path}`)).toBe(
					canonical_url(`https://${name}/${path}`),
				);
				expect(canonical_key(`https://${name}:80/${path}`)).not.toBe(
					canonical_key(`https://${name}/${path}`),
				);
			}),
			config,
		);
	});

	// TESTED: a leading www. is dropped only before a further dot label.
	it('only drops www. when another label follows it', () => {
		expect(canonical_key('https://www.example.com/a')).toBe(
			canonical_key('http://example.com/a'),
		);
		expect(canonical_key('https://www.com/a')).toBe('www.com/a');
		expect(canonical_key('https://m.example.com/a')).not.toBe(
			canonical_key('https://example.com/a'),
		);
	});
});
