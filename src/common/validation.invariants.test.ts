import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { ErrorType, ProviderError } from './types.js';
import { is_public_address } from './public_address.js';
import {
	is_api_key_valid,
	is_valid_url,
	PROCESSING_URL_LIMIT,
	validate_api_key,
	validate_processing_domain,
	validate_processing_urls,
} from './validation.js';

// Invariants of the syntactic public-target policy and key checks. Each
// property runs a fixed number of cases from a fixed seed; set
// INVARIANT_SEED and INVARIANT_SCALE to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);
const config = { numRuns: 400 * scale, seed };

beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
});

// The IPv4 policy as the source documents it, written as integer
// intervals so the reference shares no code with the implementation.
const cidr = (
	a: number,
	b: number,
	c: number,
	d: number,
	bits: number,
) => {
	const start = ((a * 256 + b) * 256 + c) * 256 + d;
	return [start, start + 2 ** (32 - bits) - 1] as const;
};
const non_public = [
	cidr(0, 0, 0, 0, 8),
	cidr(10, 0, 0, 0, 8),
	cidr(127, 0, 0, 0, 8),
	cidr(100, 64, 0, 0, 10),
	cidr(169, 254, 0, 0, 16),
	cidr(172, 16, 0, 0, 12),
	cidr(192, 168, 0, 0, 16),
	cidr(192, 0, 0, 0, 24),
	cidr(192, 0, 2, 0, 24),
	cidr(198, 18, 0, 0, 15),
	cidr(198, 51, 100, 0, 24),
	cidr(203, 0, 113, 0, 24),
	cidr(224, 0, 0, 0, 3),
];
const model_public = (n: number) =>
	!non_public.some(([low, high]) => n >= low && n <= high);
const dotted = (n: number) =>
	[n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

// Addresses on and next to every boundary, plus uniform ones.
const boundary_numbers = non_public.flatMap(([low, high]) => [
	low - 1,
	low,
	low + 1,
	high - 1,
	high,
	high + 1,
]);
const ipv4_number = fc.oneof(
	fc.integer({ min: 0, max: 0xffffffff }),
	fc
		.constantFrom(...boundary_numbers)
		.map((n) => Math.min(0xffffffff, Math.max(0, n))),
);
const spellings = (n: number) => {
	const octets = [
		n >>> 24,
		(n >>> 16) & 255,
		(n >>> 8) & 255,
		n & 255,
	];
	return [
		dotted(n),
		`${dotted(n)}.`,
		String(n),
		`0x${n.toString(16)}`,
		`0X${n.toString(16).toUpperCase()}`,
		octets.map((o) => `0${o.toString(8)}`).join('.'),
		octets.map((o) => `0x${o.toString(16)}`).join('.'),
		`${octets[0]}.${octets[1]}.${octets[2] * 256 + octets[3]}`,
		`${octets[0]}.${octets[1] * 65536 + octets[2] * 256 + octets[3]}`,
	];
};

describe('is_valid_url invariants', () => {
	// TESTED: 400 random addresses plus every range boundary, in nine
	// spellings each, against an independent interval model. The WHATWG
	// parser normalises every spelling before the policy reads it.
	it('classifies every spelling of an IPv4 address as the dotted form is classified', () => {
		fc.assert(
			fc.property(ipv4_number, (n) => {
				const expected = model_public(n);
				for (const spelling of spellings(n)) {
					expect(
						is_valid_url(`http://${spelling}/path`),
						`${spelling} (${dotted(n)})`,
					).toBe(expected);
				}
			}),
			config,
		);
	});

	// TESTED, stratified: the first two octets exhaustively (65536) are
	// too slow for the default suite, so the first octet is exhaustive
	// and the second and third are drawn from the values every
	// non-public range starts or ends at.
	it('matches the interval model across every first octet and each range edge', () => {
		const seconds = [
			0, 1, 15, 16, 17, 18, 19, 20, 31, 32, 63, 64, 100, 127, 128,
			168, 169, 192, 253, 254, 255,
		];
		const thirds = [0, 1, 2, 3, 99, 100, 101, 112, 113, 114, 255];
		for (let a = 0; a < 256; a++)
			for (const b of seconds)
				for (const c of thirds)
					for (const d of [0, 1, 255]) {
						const n = ((a * 256 + b) * 256 + c) * 256 + d;
						if (
							is_valid_url(`https://${dotted(n)}/`) !==
							model_public(n)
						)
							expect.fail(`${dotted(n)} disagrees with the model`);
					}
	});

	// TESTED: the stricter local-fetch policy never admits an address
	// this one rejects, so tool input validation is the weaker gate.
	// The only addresses valid here but not public there are exactly
	// the five ranges public_address.ts adds (a cloud endpoint and four
	// special-purpose blocks); that difference is by design.
	it('accepts every IPv4 address the local-fetch policy accepts, and differs only on five added ranges', () => {
		const added = [
			cidr(168, 63, 129, 16, 32),
			cidr(192, 31, 196, 0, 24),
			cidr(192, 52, 193, 0, 24),
			cidr(192, 88, 99, 0, 24),
			cidr(192, 175, 48, 0, 24),
		];
		fc.assert(
			fc.property(
				ipv4_number,
				fc.constantFrom(
					...added.flatMap(([low, high]) => [low, high]),
				),
				fc.boolean(),
				(n, edge, use_edge) => {
					const value = use_edge ? edge : n;
					const valid = is_valid_url(`http://${dotted(value)}/`);
					const local = is_public_address(dotted(value));
					if (local) expect(valid).toBe(true);
					if (valid && !local)
						expect(
							added.some(
								([low, high]) => value >= low && value <= high,
							),
						).toBe(true);
				},
			),
			config,
		);
	});

	// TESTED, stratified over (first, second) hextets: 14 first values
	// at every threshold the policy compares against and 9 second
	// values. The reference restates the documented global-unicast
	// rule: 2000::/3 less 2001::/23, 2001:db8::/32, 2002::/16 and
	// 3fff::/20.
	it('only admits global-unicast IPv6 literals outside the special-purpose blocks', () => {
		const firsts = [
			0, 1, 0x64, 0x1fff, 0x2000, 0x2001, 0x2002, 0x2003, 0x2a00,
			0x3ffe, 0x3fff, 0x4000, 0xfe80, 0xffff,
		];
		const seconds = [
			0, 1, 0x1ff, 0x200, 0xdb8, 0xdb9, 0xfff, 0x1000, 0xffff,
		];
		const hex = (n: number) => n.toString(16);
		for (const h0 of firsts)
			for (const h1 of seconds) {
				const expected =
					h0 >= 0x2000 &&
					h0 <= 0x3fff &&
					!(h0 === 0x2001 && (h1 < 0x200 || h1 === 0xdb8)) &&
					h0 !== 0x2002 &&
					!(h0 === 0x3fff && h1 < 0x1000);
				const literal = `${hex(h0)}:${hex(h1)}::1`;
				if (is_valid_url(`http://[${literal}]/`) !== expected)
					expect.fail(`[${literal}] disagrees with the model`);
			}
	});

	// TESTED: every IPv6 form that embeds an IPv4 address, whatever the
	// embedded address, is non-public here.
	it('rejects IPv4-mapped, compatible, NAT64, 6to4, Teredo and ISATAP-style embeddings', () => {
		fc.assert(
			fc.property(ipv4_number, (n) => {
				const hi = (n >>> 16).toString(16);
				const lo = (n & 0xffff).toString(16);
				for (const literal of [
					`::ffff:${dotted(n)}`,
					`::ffff:${hi}:${lo}`,
					`::${hi}:${lo}`,
					`64:ff9b::${dotted(n)}`,
					`2002:${hi}:${lo}::1`,
					`2001:0:${hi}:${lo}::1`,
				])
					expect(is_valid_url(`http://[${literal}]/`), literal).toBe(
						false,
					);
			}),
			config,
		);
	});

	// TESTED: hostnames the policy names as local stay local in every
	// spelling of case and trailing dot.
	it('rejects local and single-label names however they are cased or dotted', () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/),
				fc.constantFrom(
					'localhost',
					'local',
					'internal',
					'home.arpa',
				),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				(label, suffix, upper, dot, with_label) => {
					// The bare apex home.arpa is a known gap, see below.
					let host =
						with_label || suffix === 'home.arpa'
							? `${label}.${suffix}`
							: suffix;
					if (upper) host = host.toUpperCase();
					if (dot) host += '.';
					expect(is_valid_url(`https://${host}/`), host).toBe(false);
				},
			),
			config,
		);
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/),
				(label) => {
					expect(is_valid_url(`https://${label}/`)).toBe(false);
					expect(is_valid_url(`https://${label}./`)).toBe(false);
				},
			),
			config,
		);
	});

	// REFUTED: the policy lists .home.arpa among the local suffixes
	// (src/common/validation.ts:77) but compares with endsWith('.home.arpa'),
	// so the apex name itself, which RFC 8375 reserves for home
	// networks, is accepted while every name under it is refused. Public
	// DNS does not resolve it, so the impact is a policy inconsistency,
	// not a reachable target.
	it.fails('KNOWN BUG: https://home.arpa/ is refused like every name under it', () => {
		expect(is_valid_url('https://home.arpa/')).toBe(false);
	});

	// TESTED: credentials of any shape make a URL invalid; so do
	// non-http schemes.
	it('rejects userinfo and non-http schemes for otherwise public hosts', () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z0-9]{1,8}$/),
				fc.stringMatching(/^[a-z0-9]{0,8}$/),
				(user, password) => {
					expect(
						is_valid_url(`https://${user}:${password}@example.com/`),
					).toBe(false);
					expect(is_valid_url(`https://${user}@example.com/`)).toBe(
						false,
					);
				},
			),
			config,
		);
		for (const scheme of [
			'ftp',
			'file',
			'ws',
			'gopher',
			'data',
			'javascript',
		])
			expect(is_valid_url(`${scheme}://example.com/`)).toBe(false);
	});

	// TESTED: total on arbitrary text; any accepted value is a parseable
	// http(s) URL with a public-looking host and no credentials.
	it('never throws and only accepts parseable credential-free http(s) URLs', () => {
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', maxLength: 60 }),
				(value) => {
					if (!is_valid_url(value)) return;
					const url = new URL(value);
					expect(['http:', 'https:']).toContain(url.protocol);
					expect(url.username + url.password).toBe('');
					expect(url.hostname).not.toBe('');
					expect(url.hostname).not.toBe('localhost');
				},
			),
			{ ...config, numRuns: 2000 * scale },
		);
		fc.assert(
			fc.property(fc.webUrl(), (value) => {
				expect(typeof is_valid_url(value)).toBe('boolean');
			}),
			config,
		);
	});
});

describe('validate_processing_urls invariants', () => {
	const good = fc.constantFrom(
		'https://example.com/a',
		'http://docs.example.org/x?y=1',
		'https://8.8.8.8/',
	);
	const bad = fc.constantFrom(
		'',
		'not a url',
		'http://localhost/',
		'http://127.0.0.1/',
		'https://user@example.com/',
		'ftp://example.com/',
	);
	const code = (fn: () => unknown) => {
		try {
			fn();
		} catch (error) {
			return error instanceof ProviderError ? error.type : 'other';
		}
		return 'none';
	};

	// TESTED: 400 mixed batches. A batch passes exactly when it holds 1
	// to 20 URLs that each pass, and it passes unchanged and in order.
	it('accepts a batch exactly when it has 1..20 URLs and every one is valid, unchanged', () => {
		expect(PROCESSING_URL_LIMIT).toBe(20);
		fc.assert(
			fc.property(
				fc.array(
					fc.oneof(
						{ weight: 5, arbitrary: good },
						{ weight: 1, arbitrary: bad },
					),
					{
						maxLength: 24,
					},
				),
				(urls) => {
					const ok =
						urls.length >= 1 &&
						urls.length <= 20 &&
						urls.every(is_valid_url);
					if (ok) {
						expect(validate_processing_urls(urls, 'p')).toEqual(urls);
						expect(validate_processing_urls(urls, 'p')).toBe(urls);
					} else {
						expect(
							code(() => validate_processing_urls(urls, 'p')),
						).toBe(ErrorType.INVALID_INPUT);
					}
				},
			),
			config,
		);
	});

	// TESTED: a lone string is a batch of one.
	it('treats a string as a one-element batch', () => {
		fc.assert(
			fc.property(fc.oneof(good, bad), (url) => {
				const ok = is_valid_url(url);
				if (ok)
					expect(validate_processing_urls(url, 'p')).toEqual([url]);
				else
					expect(code(() => validate_processing_urls(url, 'p'))).toBe(
						ErrorType.INVALID_INPUT,
					);
			}),
			config,
		);
	});

	// TESTED, bounded to two batches of 21 (all valid, all invalid):
	// the size error is reported before any URL is looked at, so both
	// fail alike.
	it('reports the batch size before it looks at the URLs', () => {
		const message = (urls: string[]) => {
			try {
				validate_processing_urls(urls, 'p');
			} catch (error) {
				return (error as Error).message;
			}
			return '';
		};
		const many_bad = Array(21).fill('http://localhost/');
		const many_good = Array(21).fill('https://example.com/');
		expect(message(many_bad)).toBe(message(many_good));
		expect(message(many_bad)).toMatch(/maximum of 20/);
		expect(message([])).toBe('At least one URL is required');
	});
});

describe('validate_processing_domain invariants', () => {
	// TESTED: a domain passes only when "https://<domain>" is itself a
	// valid public URL, and then it comes back unchanged.
	it('accepts a domain only when its https URL is valid, and returns it unchanged', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.stringMatching(/^[A-Za-z0-9.-]{1,30}$/),
					fc.string({ maxLength: 20 }),
					fc.constantFrom(
						'example.com',
						'EXAMPLE.com',
						'a.b.c.example.org',
						'127.1',
						'2130706433',
						'0x7f.1',
						'localhost',
						'a..b',
						'::1',
						'[::1]',
						'2001:4860:4860::8888',
						'x/y',
						'user@example.com',
						'example.com:80',
					),
				),
				(domain) => {
					let accepted: string | undefined;
					try {
						accepted = validate_processing_domain(domain, 'p');
					} catch (error) {
						expect(error).toBeInstanceOf(ProviderError);
						expect((error as ProviderError).type).toBe(
							ErrorType.INVALID_INPUT,
						);
						return;
					}
					expect(accepted).toBe(domain);
					expect(domain).not.toMatch(/[/@?#\s]/);
					const host = domain.includes(':') ? `[${domain}]` : domain;
					expect(is_valid_url(`https://${host}`)).toBe(true);
				},
			),
			config,
		);
	});

	// TESTED: no spelling of a non-public IPv4 address gets in as a domain.
	it('rejects every IPv4 spelling the URL policy rejects', () => {
		fc.assert(
			fc.property(ipv4_number, (n) => {
				for (const spelling of spellings(n)) {
					let accepted = true;
					try {
						validate_processing_domain(spelling, 'p');
					} catch {
						accepted = false;
					}
					if (!model_public(n))
						expect(accepted, spelling).toBe(false);
				}
			}),
			config,
		);
	});
});

describe('API key invariants', () => {
	// TESTED: blank means missing; anything else normalises to its
	// trimmed text with one pair of matching outer quotes removed.
	it('validate_api_key trims and strips exactly one outer quote pair', () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^[A-Za-z0-9_-]{1,20}$/),
				fc.constantFrom('', ' ', '\t', '\n '),
				fc.constantFrom(['', ''], ['"', '"'], ["'", "'"]),
				(core, pad, [open, close]) => {
					const raw = `${pad}${open}${core}${close}${pad}`;
					expect(validate_api_key(raw, 'p')).toBe(core);
					expect(is_api_key_valid(raw, 'p')).toBe(true);
				},
			),
			config,
		);
		for (const missing of [undefined, '']) {
			expect(() => validate_api_key(missing, 'p')).toThrow(
				ProviderError,
			);
			expect(is_api_key_valid(missing, 'p')).toBe(false);
		}
		for (const blank of [' ', '\t\n', '   '])
			expect(is_api_key_valid(blank, 'p')).toBe(false);
	});

	// REFUTED: providers are registered when is_api_key_valid is true
	// (src/server/tools/web_search.ts:120-128 and its siblings) and
	// then call validate_api_key at request time. A value that is only
	// a pair of quotes passes the first and normalises to the empty
	// string in the second, so the provider registers with no key and
	// sends an empty credential.
	it.fails('KNOWN BUG: a key that registers a provider normalises to a non-empty key', () => {
		for (const raw of ['""', "''", ' "" ', '" "'])
			if (is_api_key_valid(raw, 'p'))
				expect(validate_api_key(raw, 'p')).not.toBe('');
	});
});
