import { isIP } from 'node:net';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	is_public_address,
	parse_public_url,
} from './public_address.js';
import { ProviderError } from './types.js';

// The IPv4 exclusions transcribed independently as integer ranges
// from the IANA special-purpose registry (the code under test keeps
// them in a BlockList): first address, prefix length.
const EXCLUDED_V4: [string, number][] = [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10],
	['127.0.0.0', 8],
	['168.63.129.16', 32],
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.0.0.0', 24],
	['192.0.2.0', 24],
	['192.31.196.0', 24],
	['192.52.193.0', 24],
	['192.88.99.0', 24],
	['192.168.0.0', 16],
	['192.175.48.0', 24],
	['198.18.0.0', 15],
	['198.51.100.0', 24],
	['203.0.113.0', 24],
	['224.0.0.0', 4],
	['240.0.0.0', 4],
];
const to_int = (address: string) =>
	address
		.split('.')
		.reduce((sum, octet) => sum * 256 + Number(octet), 0);
const to_dotted = (value: number) =>
	[24, 16, 8, 0]
		.map((shift) => Math.floor(value / 2 ** shift) % 256)
		.join('.');
const RANGES = EXCLUDED_V4.map(([address, length]) => {
	const first = to_int(address);
	return [first, first + 2 ** (32 - length) - 1] as const;
});
const oracle_public_v4 = (value: number) =>
	!RANGES.some(([first, last]) => value >= first && value <= last);

describe('is_public_address, IPv4', () => {
	// PROVED over the abstraction "addresses of one /16 behave alike
	// except at the edges of the exclusion blocks": all 65536 /16
	// prefixes, each probed at its first, its last and a middle
	// address (196608 addresses), plus the first, the last and both
	// neighbours of every exclusion block (76 addresses), against the
	// integer-range oracle above. No address of a block that the
	// policy excludes is public and no other address is refused.
	it('matches the IANA ranges on every /16 and at every block edge', () => {
		for (let prefix = 0; prefix < 65_536; prefix++) {
			for (const low of [0, 0x8007, 0xffff]) {
				const value = prefix * 65_536 + low;
				if (
					is_public_address(to_dotted(value)) !==
					oracle_public_v4(value)
				)
					expect.fail('address ' + to_dotted(value));
			}
		}
		for (const [first, last] of RANGES)
			for (const value of [first - 1, first, last, last + 1]) {
				if (value < 0 || value > 0xffffffff) continue;
				expect(
					is_public_address(to_dotted(value)),
					to_dotted(value),
				).toBe(oracle_public_v4(value));
			}
	});

	// TESTED over random 32-bit addresses.
	it('matches the oracle on random addresses', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 0xffffffff }),
				(value) => {
					expect(is_public_address(to_dotted(value))).toBe(
						oracle_public_v4(value),
					);
				},
			),
			{ numRuns: 5000 },
		);
	});

	// TESTED over the enumerated inputs (22): only a bare address is
	// ever public. Names, ranges, scoped, bracketed, padded, short,
	// octal, hex and empty forms are refused, and any text at all is
	// answered without throwing, public only when it is an IP.
	it('refuses everything that is not a bare address', () => {
		for (const text of [
			'',
			' ',
			' 8.8.8.8',
			'8.8.8.8 ',
			'8.8.8.8/32',
			'8.8.8.8:80',
			'8.8.8',
			'8.8.8.8.8',
			'08.8.8.8',
			'0x8.8.8.8',
			'8.8.8.256',
			'example.com',
			'localhost',
			'[2606:4700:4700::1111]',
			'2606:4700:4700::1111%eth0',
			'2606:4700:4700::1111/64',
			'fe80::1%25eth0',
			'٨.٨.٨.٨',
			'８.８.８.８',
			'8.8.8.8\n',
			'8.8.8.8\x00',
			'null',
		])
			expect(is_public_address(text), JSON.stringify(text)).toBe(
				false,
			);
		fc.assert(
			fc.property(fc.string({ maxLength: 40 }), (text) => {
				const answer = is_public_address(text);
				if (answer) expect(isIP(text)).not.toBe(0);
			}),
			{ numRuns: 1000 },
		);
	});
});

describe('is_public_address, IPv6', () => {
	const words = fc.array(
		fc.oneof(
			fc.constantFrom(
				0,
				1,
				0xffff,
				0x2001,
				0x2600,
				0x2a00,
				0x2400,
				0x0db8,
				0x5efe,
				0x0200,
				0xfe80,
				0xfc00,
				0xfd00,
				0x2002,
				0x0064,
				0xff9b,
				0x0a00,
				0x7f00,
			),
			fc.integer({ min: 0, max: 0xffff }),
		),
		{ minLength: 8, maxLength: 8 },
	);

	const compress = (parts: string[], longest_only: boolean) => {
		let best_start = -1;
		let best_length = 0;
		for (let start = 0; start < 8; start++) {
			if (parts[start] !== '0') continue;
			let length = 0;
			while (start + length < 8 && parts[start + length] === '0')
				length++;
			if (length > best_length) {
				best_start = start;
				best_length = length;
			}
			if (!longest_only) break;
		}
		if (best_length < (longest_only ? 2 : 1)) return parts.join(':');
		const head = parts.slice(0, best_start).join(':');
		const tail = parts.slice(best_start + best_length).join(':');
		return head + '::' + tail;
	};

	// TESTED over random addresses built from the prefixes that matter
	// (allocated unicast, documentation, ISATAP interface ids,
	// mapped, NAT64, 6to4, link-local, unique-local): every textual
	// form of the same address gets the same answer. The forms are
	// full lowercase, full uppercase, zero-padded, compressed by
	// RFC 5952, compressed at the first run of zeros, and with a
	// dotted-quad tail.
	it('gives one answer whatever way the address is written', () => {
		fc.assert(
			fc.property(words, (ws) => {
				const parts = ws.map((word) => word.toString(16));
				const forms = new Set<string>([
					parts.join(':'),
					parts.join(':').toUpperCase(),
					ws
						.map((word) => word.toString(16).padStart(4, '0'))
						.join(':'),
					compress(parts, true),
					compress(parts, false),
					parts.slice(0, 6).join(':') +
						':' +
						[ws[6] >> 8, ws[6] & 255, ws[7] >> 8, ws[7] & 255].join(
							'.',
						),
				]);
				const answers = new Set<boolean>();
				for (const form of forms) {
					expect(isIP(form), form).toBe(6);
					answers.add(is_public_address(form));
				}
				expect(answers.size, [...forms].join(' | ')).toBe(1);
			}),
			{ numRuns: 3000 },
		);
	});

	// TESTED over random tails: no address of an embedding or
	// special-purpose prefix is public, whatever it embeds: mapped
	// ::ffff:0:0/96 (also with a public IPv4 inside), compatible
	// ::/96, NAT64 64:ff9b::/96 and 64:ff9b:1::/48, 6to4 2002::/16,
	// Teredo 2001::/32, documentation 2001:db8::/32, link-local
	// fe80::/10, unique-local fc00::/7, multicast ff00::/8, and ISATAP
	// (::5efe or ::200:5efe) under an allocated global prefix.
	it('never treats an embedding or special prefix as public', () => {
		const tail = fc.integer({ min: 0, max: 0xffff });
		const word = (value: number) => value.toString(16);
		fc.assert(
			fc.property(
				fc.array(tail, { minLength: 8, maxLength: 8 }),
				(t) => {
					const prefixes: number[][] = [
						[0, 0, 0, 0, 0, 0xffff],
						[0, 0, 0, 0, 0, 0],
						[0x64, 0xff9b, 0, 0, 0, 0],
						[0x64, 0xff9b, 1],
						[0x2002],
						[0x2001, 0],
						[0x2001, 0xdb8],
						[0xfe80],
						[0xfc00],
						[0xfd00],
						[0xff02],
						[0x2606, 0x4700, t[0], t[1], 0, 0x5efe],
						[0x2606, 0x4700, t[0], t[1], 0x200, 0x5efe],
						[0x2a00, t[2], t[3], t[1], 0, 0x5efe],
					];
					for (const prefix of prefixes) {
						const address = [
							...prefix,
							...t.slice(0, 8 - prefix.length),
						]
							.map(word)
							.join(':');
						if (isIP(address) !== 6) continue;
						expect(is_public_address(address), address).toBe(false);
					}
				},
			),
			{ numRuns: 2000 },
		);
		expect(is_public_address('::1')).toBe(false);
		expect(is_public_address('::')).toBe(false);
		expect(is_public_address('2606:4700:4700::1111')).toBe(true);
	});
});

describe('parse_public_url', () => {
	// Repeated entries are weights: most inputs are plausible web
	// URLs, so that the invariants are checked on many accepted ones.
	const scheme = fc.constantFrom(
		'http://',
		'https://',
		'http://',
		'https://',
		'http://',
		'https://',
		'HTTPS://',
		'ftp://',
		'//',
		'',
		'javascript:',
		'data:',
		'file://',
	);
	const userinfo = fc.constantFrom(
		'',
		'',
		'',
		'',
		'',
		'',
		'',
		'',
		'',
		'',
		'u@',
		'u:p@',
		'@',
		':@',
		'%40@',
	);
	const host = fc.constantFrom(
		'example.com',
		'www.example.com',
		'EXAMPLE.COM',
		'a.b.co',
		'xn--mnchen-3ya.de',
		'münchen.de',
		'example.com.',
		'localhost',
		'localhost.',
		'x.localhost',
		'foo.local',
		'foo.internal',
		'x.test',
		'x.example',
		'1.0.0.127.in-addr.arpa',
		'x.onion',
		'x.invalid',
		'x.lan',
		'x.home',
		'x.corp',
		'x.alt',
		'x.localdomain',
		'a_b.com',
		'-a.com',
		'a-.com',
		'single',
		'a.b.c.123',
		'8.8.8.8',
		'93.184.216.34',
		'127.0.0.1',
		'127.0.0.1.',
		'0177.0.0.1',
		'0x7f.0.0.1',
		'2130706433',
		'127.1',
		'10.0.0.1',
		'169.254.169.254',
		'168.63.129.16',
		'１２７.0.0.1',
		'127。0。0。1',
		'%31%32%37.0.0.1',
		'[::1]',
		'[::]',
		'[::ffff:127.0.0.1]',
		'[::ffff:7f00:1]',
		'[2606:4700:4700::1111]',
		'[2606:4700:4700::5efe:a00:1]',
		'[fe80::1%25eth0]',
		'[fd00::1]',
		'[64:ff9b::7f00:1]',
		'[2002:7f00:1::]',
	);
	const port = fc.constantFrom(
		'',
		'',
		'',
		'',
		'',
		'',
		':80',
		':443',
		':8080',
		':',
		':0',
		':65536',
		':080',
	);
	const tail = fc.constantFrom(
		'',
		'',
		'/',
		'/',
		'/x?y#z',
		'?a',
		'#f',
		'/%41',
		'\\x',
		' x',
		'/%zz',
		'/\x00',
	);
	const input = fc
		.tuple(scheme, userinfo, host, port, tail)
		.map((parts) => parts.join(''));

	// TESTED over 5000 random combinations of scheme, userinfo, host
	// (names, special-use names, numeric and Unicode forms of
	// loopback and private IPv4, IPv6 literals incl. mapped, NAT64,
	// 6to4, scoped), port and tail. Invariants of the parser the
	// SSRF defence relies on:
	//  1. it either returns a URL or throws the one "unsafe_url" error;
	//     it never throws anything else;
	//  2. an accepted URL is http(s), has no credentials and no port
	//     except 80 or 443, and its input holds no blank, control or
	//     backslash character and no malformed percent escape;
	//  3. an accepted IP-literal host is a public address in canonical
	//     form, never a number the URL parser rewrote (octal, hex,
	//     integer, short, Unicode digits);
	//  4. an accepted name has at least two labels, an alphabetic or
	//     punycode last label and none of the special-use or local
	//     suffixes, so it cannot be read as an IPv4 address;
	//  5. what the URL parser makes of an accepted input is accepted
	//     again and unchanged (a redirect target resolved against its
	//     base is checked in this normalised form).
	it('accepts only public, canonical, credential-free web URLs', () => {
		let accepted = 0;
		fc.assert(
			fc.property(input, (text) => {
				let url: URL;
				try {
					url = parse_public_url(text);
				} catch (error) {
					expect(error).toBeInstanceOf(ProviderError);
					expect((error as ProviderError).details).toEqual({
						retryable: false,
						cause: 'unsafe_url',
					});
					return;
				}
				accepted++;
				expect(['http:', 'https:']).toContain(url.protocol);
				expect(url.username + url.password).toBe('');
				expect(['', '80', '443']).toContain(url.port);
				expect(text).not.toMatch(/[\s\p{Cc}\\]/u);
				expect(text).not.toMatch(/%(?![a-f0-9]{2})/i);
				const bare = url.hostname.replace(/^\[|\]$/g, '');
				if (isIP(bare)) {
					expect(is_public_address(bare), url.href).toBe(true);
					if (isIP(bare) === 4)
						expect(bare).toBe(
							/^https?:\/\/([^/?#:]+)/i.exec(text)![1],
						);
				} else {
					const name = bare.replace(/\.$/, '');
					const labels = name.split('.');
					expect(labels.length).toBeGreaterThanOrEqual(2);
					expect(labels.at(-1)).toMatch(
						/^(?:[a-z]+|xn--[a-z0-9-]+)$/,
					);
					expect(name).not.toMatch(
						/(?:^|\.)(?:localhost|local|localdomain|internal|lan|home|corp|arpa|onion|alt|invalid|test|example)$/,
					);
				}
				expect(parse_public_url(url.href).href).toBe(url.href);
			}),
			{ numRuns: 5000 },
		);
		// The property is not vacuous: many inputs are accepted.
		expect(accepted).toBeGreaterThan(60);
	});

	// TESTED over the enumerated spellings of the loopback address
	// and of the cloud metadata address (17 spellings, 2 schemes): none
	// is accepted.
	it('refuses every spelling of loopback and of the metadata address', () => {
		const spellings = [
			'127.0.0.1',
			'127.1',
			'127.0.1',
			'0177.0.0.1',
			'0x7f.0.0.1',
			'0x7f000001',
			'2130706433',
			'017700000001',
			'[::1]',
			'[::ffff:127.0.0.1]',
			'[0:0:0:0:0:0:0:1]',
			'169.254.169.254',
			'2852039166',
			'0xa9fea9fe',
			'[::ffff:169.254.169.254]',
			'[fd00:ec2::254]',
			'0251.0376.0251.0376',
		];
		for (const spelling of spellings)
			for (const prefix of ['http://', 'https://'])
				expect(
					() => parse_public_url(prefix + spelling + '/'),
					prefix + spelling,
				).toThrow(ProviderError);
	});
});
