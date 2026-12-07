import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	is_valid_url,
	PROCESSING_URL_LIMIT,
	validate_processing_domain,
	validate_processing_urls,
} from './validation.js';
import { ErrorType, ProviderError } from './types.js';

// Property tests for the URL policy hardened in 3ca94a9, 3bf71aa and
// 4eb4245: only public http(s) targets without credentials pass, in
// whatever notation the address is written, and a refusal never echoes
// the rejected input.

const ip4 = (cidr: string) => {
	const [address, bits] = cidr.split('/');
	const base = address
		.split('.')
		.reduce((sum, part) => sum * 256 + Number(part), 0);
	const size = 2 ** (32 - Number(bits));
	return { first: base, last: base + size - 1 };
};
// IANA special-purpose and non-global IPv4 ranges, as CIDR blocks.
const blocked4 = [
	'0.0.0.0/8',
	'10.0.0.0/8',
	'100.64.0.0/10',
	'127.0.0.0/8',
	'169.254.0.0/16',
	'172.16.0.0/12',
	'192.0.0.0/24',
	'192.0.2.0/24',
	'192.168.0.0/16',
	'198.18.0.0/15',
	'198.51.100.0/24',
	'203.0.113.0/24',
	'224.0.0.0/3',
].map(ip4);
const is_blocked4 = (value: number) =>
	blocked4.some(({ first, last }) => value >= first && value <= last);
const dotted = (value: number) =>
	[24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');

// IPv6: only global unicast (2000::/3) minus the special ranges inside it.
const ip6 = (hextets: number[]) =>
	hextets.reduce((sum, part) => (sum << 16n) | BigInt(part), 0n);
const in_block6 = (value: bigint, base: number[], bits: number) =>
	value >> BigInt(128 - bits) === ip6(base) >> BigInt(128 - bits);
const is_blocked6 = (hextets: number[]) => {
	const value = ip6(hextets);
	return (
		!in_block6(value, [0x2000, 0, 0, 0, 0, 0, 0, 0], 3) ||
		in_block6(value, [0x2001, 0, 0, 0, 0, 0, 0, 0], 23) ||
		in_block6(value, [0x2001, 0xdb8, 0, 0, 0, 0, 0, 0], 32) ||
		in_block6(value, [0x2002, 0, 0, 0, 0, 0, 0, 0], 16) ||
		in_block6(value, [0x3fff, 0, 0, 0, 0, 0, 0, 0], 20)
	);
};

const edges = blocked4.flatMap(({ first, last }) => [
	first - 1,
	first,
	last,
	last + 1,
]);
const address4 = fc.oneof(
	fc.integer({ min: 0, max: 0xffffffff }),
	fc.constantFrom(...edges).filter((n) => n >= 0 && n <= 0xffffffff),
);
const hextet = fc.oneof(
	fc.integer({ min: 0, max: 0xffff }),
	fc.constantFrom(0, 1, 0x200, 0x1ff, 0xdb8, 0x1000, 0xfff),
);
const address6 = fc
	.tuple(
		fc.oneof(
			fc.integer({ min: 0, max: 0xffff }),
			fc.constantFrom(
				0x1fff,
				0x2000,
				0x2001,
				0x2002,
				0x2003,
				0x3ffe,
				0x3fff,
				0x4000,
			),
		),
		hextet,
		hextet,
		hextet,
		hextet,
		hextet,
		hextet,
		hextet,
	)
	.map((parts) => parts);

const label = fc.stringMatching(/^[a-z][a-z0-9]{0,10}$/);
const public_host = fc
	.tuple(
		fc.array(label, { minLength: 1, maxLength: 3 }),
		fc.constantFrom('com', 'org', 'net', 'io', 'dev', 'co.uk'),
	)
	.map(([labels, tld]) => [...labels, 'example', tld].join('.'));

describe('is_valid_url address policy', () => {
	it('accepts a dotted IPv4 literal exactly when it is not special-purpose', () => {
		fc.assert(
			fc.property(
				address4,
				fc.constantFrom('http', 'https'),
				(n, scheme) => {
					expect(
						is_valid_url(scheme + '://' + dotted(n) + '/path'),
					).toBe(!is_blocked4(n));
				},
			),
			{ numRuns: 400 },
		);
	});

	it('reads every alternative IPv4 notation as the address it names', () => {
		// 3bf71aa: 2130706433, 0x7f000001, 0177.0.0.1 and 127.1 are all
		// loopback and must not slip past a dotted-quad check.
		fc.assert(
			fc.property(address4, (n) => {
				const octets = dotted(n).split('.').map(Number);
				const forms = [
					String(n),
					'0x' + n.toString(16),
					'0' + n.toString(8),
					octets.map((part) => '0x' + part.toString(16)).join('.'),
					octets.map((part) => '0' + part.toString(8)).join('.'),
				];
				for (const form of forms)
					expect(is_valid_url('http://' + form + '/')).toBe(
						!is_blocked4(n),
					);
			}),
			{ numRuns: 300 },
		);
	});

	it('accepts an IPv6 literal only inside global unicast, minus special ranges', () => {
		fc.assert(
			fc.property(address6, (parts) => {
				const literal = parts
					.map((part) => part.toString(16))
					.join(':');
				expect(is_valid_url('https://[' + literal + ']/')).toBe(
					!is_blocked6(parts),
				);
			}),
			{ numRuns: 500 },
		);
	});

	it('refuses an IPv4 address carried inside an IPv6 literal', () => {
		fc.assert(
			fc.property(address4, (n) => {
				expect(
					is_valid_url('http://[::ffff:' + dotted(n) + ']/'),
				).toBe(false);
				expect(
					is_valid_url('http://[64:ff9b::' + dotted(n) + ']/'),
				).toBe(false);
			}),
			{ numRuns: 100 },
		);
	});
});

describe('is_valid_url names, schemes and credentials', () => {
	it('accepts a public domain over http and https', () => {
		fc.assert(
			fc.property(
				public_host,
				fc.constantFrom('http', 'https'),
				fc.constantFrom('', '/', '/a/b?x=1#frag', ':8443/x'),
				(host, scheme, tail) => {
					expect(is_valid_url(scheme + '://' + host + tail)).toBe(
						true,
					);
				},
			),
		);
	});

	it('refuses credentials in any form, on any host', () => {
		fc.assert(
			fc.property(
				public_host,
				fc.stringMatching(/^[a-z0-9]{1,8}$/),
				fc.option(fc.stringMatching(/^[a-z0-9]{0,8}$/), {
					nil: undefined,
				}),
				(host, user, password) => {
					const userinfo =
						password === undefined ? user : user + ':' + password;
					expect(
						is_valid_url('https://' + userinfo + '@' + host + '/'),
					).toBe(false);
				},
			),
		);
	});

	it('refuses every scheme but http and https', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(
					'ftp',
					'file',
					'javascript',
					'data',
					'ws',
					'wss',
					'gopher',
					'mailto',
					'blob',
					'about',
				),
				public_host,
				(scheme, host) => {
					expect(is_valid_url(scheme + '://' + host + '/')).toBe(
						false,
					);
				},
			),
		);
	});

	it('refuses local names however they are cased, suffixed or dotted', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc
						.tuple(
							fc.option(label, { nil: undefined }),
							fc.constantFrom(
								'localhost',
								'local',
								'internal',
								'home.arpa',
							),
						)
						.map(([prefix, suffix]) =>
							prefix === undefined ? suffix : prefix + '.' + suffix,
						)
						.filter(
							(host) =>
								host !== 'local' &&
								host !== 'internal' &&
								host !== 'home.arpa',
						),
					fc.constantFrom(
						'metadata',
						'instance-data',
						'instance-data.ec2.internal',
					),
					label.filter((name) => !name.includes('.')),
				),
				fc.boolean(),
				fc.boolean(),
				(host, upper, trailing_dot) => {
					const named =
						(upper ? host.toUpperCase() : host) +
						(trailing_dot ? '.' : '');
					expect(is_valid_url('https://' + named + '/')).toBe(false);
				},
			),
			{ numRuns: 200 },
		);
	});

	it('never throws, whatever it is given', () => {
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', maxLength: 80 }),
				(text) => {
					expect(typeof is_valid_url(text)).toBe('boolean');
				},
			),
			{ numRuns: 300 },
		);
	});
});

describe('validate_processing_urls', () => {
	const failure = (run: () => unknown) => {
		try {
			run();
		} catch (error) {
			return error as ProviderError;
		}
		throw new Error('expected a failure');
	};

	it('admits one to twenty public URLs unchanged and nothing else', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.integer({ min: 0, max: PROCESSING_URL_LIMIT + 6 }),
					fc.constantFrom(
						0,
						1,
						PROCESSING_URL_LIMIT - 1,
						PROCESSING_URL_LIMIT,
						PROCESSING_URL_LIMIT + 1,
					),
				),
				(count) => {
					const urls = Array.from(
						{ length: count },
						(_, index) => 'https://h' + index + '.example.com/',
					);
					if (
						urls.length === 0 ||
						urls.length > PROCESSING_URL_LIMIT
					) {
						const error = failure(() =>
							validate_processing_urls(urls, 'p'),
						);
						expect(error.type).toBe(ErrorType.INVALID_INPUT);
					} else {
						expect(validate_processing_urls(urls, 'p')).toEqual(urls);
					}
				},
			),
			{ numRuns: 100 },
		);
	});

	it('refuses a list with one bad URL without echoing it', () => {
		// 3bf71aa: the message used to quote the rejected URL.
		fc.assert(
			fc.property(
				fc.array(public_host, { minLength: 0, maxLength: 4 }),
				fc.stringMatching(/^[A-Za-z0-9]{12,20}$/),
				fc.constantFrom(
					'http://user:SECRET@x.test/',
					'ftp://x.test/',
					'http://127.0.0.1/',
					'https://localhost/',
					'not a url',
				),
				fc.nat(),
				(hosts, marker, bad_form, position) => {
					const bad =
						bad_form.replace('SECRET', marker) + '?q=' + marker;
					const urls = hosts.map((host) => 'https://' + host + '/');
					urls.splice(position % (urls.length + 1), 0, bad);
					const error = failure(() =>
						validate_processing_urls(urls, 'p'),
					);
					expect(error.type).toBe(ErrorType.INVALID_INPUT);
					expect(error.message).not.toContain(marker);
				},
			),
			{ numRuns: 150 },
		);
	});
});

describe('validate_processing_domain', () => {
	it('refuses anything that is not a bare public host name', () => {
		fc.assert(
			fc.property(
				public_host,
				fc.constantFrom(
					'/',
					'?',
					'#',
					'@',
					':',
					' ',
					'\\',
					'\n',
					'%2e',
					'é',
					'[',
					']',
				),
				fc.nat(),
				(host, bad, position) => {
					const at = position % (host.length + 1);
					const domain = host.slice(0, at) + bad + host.slice(at);
					expect(() =>
						validate_processing_domain(domain, 'p'),
					).toThrow(
						expect.objectContaining({
							type: ErrorType.INVALID_INPUT,
							message: 'Invalid public domain provided',
						}),
					);
				},
			),
			{ numRuns: 300 },
		);
	});

	it('agrees with the URL policy for every plain host name', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					public_host,
					address4.map(dotted),
					label,
					fc.constantFrom('localhost', 'a.local', 'b.internal'),
				),
				(domain) => {
					const allowed = is_valid_url('https://' + domain);
					if (allowed)
						expect(validate_processing_domain(domain, 'p')).toBe(
							domain,
						);
					else
						expect(() =>
							validate_processing_domain(domain, 'p'),
						).toThrow('Invalid public domain provided');
				},
			),
			{ numRuns: 300 },
		);
	});
});
