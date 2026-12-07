import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	is_public_address,
	parse_public_url,
} from './public_address.js';
import { ErrorType, ProviderError } from './types.js';

// Invariants of the local-fetch address policy. Each property runs a
// fixed number of cases from a fixed seed; set INVARIANT_SEED and
// INVARIANT_SCALE to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);
const config = { numRuns: 400 * scale, seed };

// ---- Independent reference models, written from the source comments.
const v4 = (
	a: number,
	b: number,
	c: number,
	d: number,
	bits: number,
) => {
	const start = BigInt(((a * 256 + b) * 256 + c) * 256 + d);
	return [start, start + 2n ** BigInt(32 - bits) - 1n] as const;
};
const v4_excluded = [
	v4(0, 0, 0, 0, 8),
	v4(10, 0, 0, 0, 8),
	v4(100, 64, 0, 0, 10),
	v4(127, 0, 0, 0, 8),
	v4(168, 63, 129, 16, 32),
	v4(169, 254, 0, 0, 16),
	v4(172, 16, 0, 0, 12),
	v4(192, 0, 0, 0, 24),
	v4(192, 0, 2, 0, 24),
	v4(192, 31, 196, 0, 24),
	v4(192, 52, 193, 0, 24),
	v4(192, 88, 99, 0, 24),
	v4(192, 168, 0, 0, 16),
	v4(192, 175, 48, 0, 24),
	v4(198, 18, 0, 0, 15),
	v4(198, 51, 100, 0, 24),
	v4(203, 0, 113, 0, 24),
	v4(224, 0, 0, 0, 4),
	v4(240, 0, 0, 0, 4),
];
const model_v4 = (n: bigint) =>
	!v4_excluded.some(([low, high]) => n >= low && n <= high);
const dotted = (n: bigint) =>
	[24n, 16n, 8n, 0n].map((shift) => (n >> shift) & 255n).join('.');

type Cidr = readonly [string, number];
const allocated: Cidr[] = [
	['2001:200::', 23],
	['2001:400::', 23],
	['2001:600::', 23],
	['2001:800::', 22],
	['2001:c00::', 23],
	['2001:e00::', 23],
	['2001:1200::', 23],
	['2001:1400::', 22],
	['2001:1800::', 23],
	['2001:1a00::', 23],
	['2001:1c00::', 22],
	['2001:2000::', 19],
	['2001:4000::', 23],
	['2001:4200::', 23],
	['2001:4400::', 23],
	['2001:4600::', 23],
	['2001:4800::', 23],
	['2001:4a00::', 23],
	['2001:4c00::', 23],
	['2001:5000::', 20],
	['2001:8000::', 19],
	['2001:a000::', 20],
	['2001:b000::', 20],
	['2003::', 18],
	['2400::', 12],
	['2410::', 12],
	['2600::', 12],
	['2610::', 23],
	['2620::', 23],
	['2630::', 12],
	['2800::', 12],
	['2a00::', 12],
	['2a10::', 12],
	['2c00::', 12],
];
const excluded_v6: Cidr[] = [
	['2001:db8::', 32],
	['2620:4f:8000::', 48],
];
// Full 8-hextet value of a canonical address, without the library.
const v6_value = (address: string): bigint => {
	const [head, tail] = address.split('::');
	const left = head ? head.split(':') : [];
	const right = tail ? tail.split(':') : [];
	const words = [
		...left,
		...Array(8 - left.length - right.length).fill('0'),
		...right,
	];
	return words.reduce(
		(acc, word) => (acc << 16n) | BigInt(parseInt(word, 16)),
		0n,
	);
};
const in_cidr = (value: bigint, [base, bits]: Cidr) =>
	value >> BigInt(128 - bits) ===
	v6_value(base) >> BigInt(128 - bits);
const words_of = (value: bigint) =>
	Array.from({ length: 8 }, (_, i) =>
		Number((value >> BigInt(16 * (7 - i))) & 0xffffn),
	);
const model_v6 = (value: bigint) => {
	const words = words_of(value);
	return (
		allocated.some((range) => in_cidr(value, range)) &&
		!excluded_v6.some((range) => in_cidr(value, range)) &&
		!((words[4] === 0 || words[4] === 0x200) && words[5] === 0x5efe)
	);
};
const full = (value: bigint) =>
	words_of(value)
		.map((word) => word.toString(16))
		.join(':');

// ---- Generators.
const boundary = v4_excluded.flatMap(([low, high]) => [
	low - 1n,
	low,
	low + 1n,
	high - 1n,
	high,
	high + 1n,
]);
const ipv4_value = fc.oneof(
	fc.bigInt({ min: 0n, max: 0xffffffffn }),
	fc
		.constantFrom(...boundary)
		.map((n) => (n < 0n ? 0n : n > 0xffffffffn ? 0xffffffffn : n)),
);
const v6_value_arb = fc.oneof(
	fc.bigInt({ min: 0n, max: (1n << 128n) - 1n }),
	// Inside an allocated block, random below the prefix; some with an
	// ISATAP-shaped interface identifier.
	fc
		.tuple(
			fc.constantFrom(...allocated, ...excluded_v6),
			fc.bigInt({ min: 0n, max: (1n << 128n) - 1n }),
			fc.constantFrom(
				'random',
				'isatap0',
				'isatap200',
				'near_isatap',
			),
		)
		.map(([[base, bits], noise, shape]) => {
			const host_bits = BigInt(128 - bits);
			let value =
				((v6_value(base) >> host_bits) << host_bits) |
				(noise & ((1n << host_bits) - 1n));
			if (shape.startsWith('isatap') || shape === 'near_isatap') {
				const w4 =
					shape === 'isatap200'
						? 0x200n
						: shape === 'near_isatap'
							? 0x100n
							: 0n;
				value =
					(value & ~(0xffffffffn << 32n)) |
					(w4 << 48n) |
					(0x5efen << 32n);
			}
			return value;
		}),
);

describe('is_public_address invariants', () => {
	// TESTED: 2000 random plus boundary addresses against an interval
	// model of the 19 excluded IPv4 blocks.
	it('classifies IPv4 as the excluded-block model does', () => {
		fc.assert(
			fc.property(ipv4_value, (n) => {
				expect(is_public_address(dotted(n)), dotted(n)).toBe(
					model_v4(n),
				);
			}),
			{ ...config, numRuns: 2000 * scale },
		);
	});

	// TESTED, stratified: the first octet exhaustively, the others at
	// every block edge, as the interval model does.
	it('matches the model for every first octet and each block edge', () => {
		const seconds = [
			0, 1, 15, 16, 17, 18, 19, 20, 31, 32, 51, 52, 63, 64, 88, 100,
			127, 128, 168, 169, 175, 192, 254, 255,
		];
		const thirds = [
			0, 1, 2, 3, 48, 49, 99, 100, 101, 113, 114, 129, 193, 194, 196,
			197, 255,
		];
		for (let a = 0; a < 256; a++)
			for (const b of seconds)
				for (const c of thirds)
					for (const d of [0, 1, 16, 255]) {
						const n = BigInt(((a * 256 + b) * 256 + c) * 256 + d);
						if (is_public_address(dotted(n)) !== model_v4(n))
							expect.fail(`${dotted(n)} disagrees with the model`);
					}
	});

	// TESTED: random 128-bit addresses, half drawn inside the allocated
	// and excluded blocks and some with ISATAP-shaped identifiers,
	// against a BigInt model of the allocated-blocks policy.
	it('classifies IPv6 as the allocated-blocks model does, in every textual form', () => {
		fc.assert(
			fc.property(v6_value_arb, (value) => {
				const expected = model_v6(value);
				const canonical = new URL(
					`http://[${full(value)}]/`,
				).hostname.slice(1, -1);
				expect(is_public_address(full(value)), full(value)).toBe(
					expected,
				);
				expect(is_public_address(canonical), canonical).toBe(
					expected,
				);
				expect(is_public_address(full(value).toUpperCase())).toBe(
					expected,
				);
			}),
			{ ...config, numRuns: 1500 * scale },
		);
	});

	// TESTED: an IPv4 tail in the low 32 bits spells the same address.
	it('reads a dotted IPv4 tail as the same address as two hextets', () => {
		fc.assert(
			fc.property(v6_value_arb, (value) => {
				const words = words_of(value);
				const tail = `${words[6] >> 8}.${words[6] & 255}.${words[7] >> 8}.${words[7] & 255}`;
				const mixed = `${words
					.slice(0, 6)
					.map((w) => w.toString(16))
					.join(':')}:${tail}`;
				expect(is_public_address(mixed), mixed).toBe(
					is_public_address(full(value)),
				);
			}),
			config,
		);
	});

	// TESTED: only bare literals are classified; everything else is false.
	it('answers false for anything that is not a bare IP literal', () => {
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', maxLength: 50 }),
				(value) => {
					const out = is_public_address(value);
					expect(typeof out).toBe('boolean');
					if (out) expect(value).toMatch(/^[0-9a-fA-F:.]+$/);
				},
			),
			{ ...config, numRuns: 1500 * scale },
		);
		for (const value of [
			'example.com',
			'fe80::1%eth0',
			'8.8.8.8%1',
			'[2606:4700::1111]',
			'8.8.8',
			'08.8.8.8',
		])
			expect(is_public_address(value), value).toBe(false);
		for (const value of [undefined, null, 8, {}, []])
			expect(is_public_address(value as never)).toBe(false);
	});
});

describe('parse_public_url invariants', () => {
	const refusal = (input: string) => {
		try {
			return parse_public_url(input);
		} catch (error) {
			return error;
		}
	};

	// TESTED: 2000 arbitrary strings. The result is a URL or the one
	// fixed refusal, never another error type or a crash.
	it('returns a URL or throws the single unsafe_url refusal', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ unit: 'binary', maxLength: 60 }),
					fc.string({ maxLength: 40 }).map((s) => `https://${s}`),
					fc.webUrl(),
				),
				(input) => {
					const out = refusal(input);
					if (out instanceof URL) return;
					expect(out).toBeInstanceOf(ProviderError);
					const error = out as ProviderError;
					expect(error.type).toBe(ErrorType.INVALID_INPUT);
					expect(error.details).toEqual({
						retryable: false,
						cause: 'unsafe_url',
					});
					expect(error.message).toBe(
						'Invalid URL provided; use a public HTTP(S) URL without credentials',
					);
				},
			),
			{ ...config, numRuns: 2000 * scale },
		);
	});

	// TESTED: every accepted URL satisfies the whole policy at once and
	// is a fixed point of it.
	it('accepts only canonical credential-free public targets, and accepts its own output', () => {
		const names = [
			'example.com',
			'Sub.Example.CO.UK',
			'bücher.example',
			'xn--bcher-kva.example',
			'a-b.c9.org',
			'host.local',
			'x.test',
			'x.example',
			'a.b',
			'1.2.3',
			'a.b.c.123',
			'a_b.example.com',
		];
		fc.assert(
			fc.property(
				fc.constantFrom('http', 'https', 'HTTPS'),
				fc.oneof(
					fc.constantFrom(...names),
					ipv4_value.map(dotted),
					fc.constantFrom(
						'[2606:4700::1111]',
						'[2001:db8::1]',
						'[::1]',
						'[::ffff:8.8.8.8]',
					),
				),
				fc.constantFrom(
					'',
					':80',
					':443',
					':8080',
					':',
					':0',
					':65536',
				),
				fc.constantFrom(
					'',
					'/',
					'/a/b?c=d#e',
					'/%41',
					'/%zz',
					'/a b',
					'/\\x',
				),
				fc.constantFrom('', 'u@', ':p@', '@'),
				(scheme, host, port, tail, userinfo) => {
					const out = refusal(
						`${scheme}://${userinfo}${host}${port}${tail}`,
					);
					if (!(out instanceof URL)) return;
					expect(['http:', 'https:']).toContain(out.protocol);
					expect(out.username + out.password).toBe('');
					expect(out.href.length).toBeLessThanOrEqual(4096);
					const bare = out.hostname.replace(/^\[|\]$/g, '');
					if (out.hostname.startsWith('[')) {
						expect(is_public_address(bare)).toBe(true);
					} else if (
						/^[0-9.]+$/.test(bare) &&
						bare.split('.').length === 4
					) {
						expect(is_public_address(bare)).toBe(true);
					} else {
						const labels = bare.replace(/\.$/, '').split('.');
						expect(labels.length).toBeGreaterThanOrEqual(2);
						expect(labels.at(-1)).toMatch(
							/^(?:[a-z]+|xn--[a-z0-9-]+)$/,
						);
						expect(bare).not.toMatch(
							/(?:^|\.)(?:localhost|local|localdomain|internal|lan|home|corp|arpa|onion|alt|invalid|test|example)$/,
						);
					}
					// The output is itself acceptable and unchanged by a second pass.
					const again = parse_public_url(out.href);
					expect(again.href).toBe(out.href);
				},
			),
			{ ...config, numRuns: 3000 * scale },
		);
	});

	// TESTED: for every address, public or not, only the canonical
	// dotted spelling can be accepted, and it is accepted exactly when
	// the address is public.
	it('accepts an IPv4 literal only in canonical dotted form and only when public', () => {
		fc.assert(
			fc.property(ipv4_value, (n) => {
				const spellings = [
					dotted(n),
					`${dotted(n)}.`,
					String(n),
					`0x${n.toString(16)}`,
					[24n, 16n, 8n, 0n]
						.map((s) => `0${((n >> s) & 255n).toString(8)}`)
						.join('.'),
					[24n, 16n, 8n, 0n]
						.map((s) => `0x${((n >> s) & 255n).toString(16)}`)
						.join('.'),
					`${n >> 24n}.${n & 0xffffffn}`,
				];
				spellings.forEach((spelling, index) => {
					const out = refusal(`http://${spelling}/x`);
					const accepted = out instanceof URL;
					expect(accepted, spelling).toBe(index === 0 && model_v4(n));
				});
			}),
			{ ...config, numRuns: 1000 * scale },
		);
	});

	// TESTED: size, whitespace, control and delimiter limits.
	it('refuses long inputs, whitespace, controls, backslashes, bad escapes and odd ports', () => {
		fc.assert(
			fc.property(fc.integer({ min: 4090, max: 4110 }), (length) => {
				const url = `https://example.com/${'a'.repeat(Math.max(0, length - 20))}`;
				const out = refusal(url);
				expect(out instanceof URL).toBe(
					url.length <= 4096 && new URL(url).href.length <= 4096,
				);
			}),
			config,
		);
		fc.assert(
			fc.property(
				fc.constantFrom(
					' ',
					'\t',
					'\n',
					'\r',
					'\x00',
					'\x1f',
					'\x7f',
					'\x85',
					'\\',
					'%',
					'%4',
					'%g1',
					'\xa0',
				),
				fc.constantFrom('host', 'path', 'query'),
				(bad, where) => {
					const url =
						where === 'host'
							? `https://exa${bad}mple.com/`
							: where === 'path'
								? `https://example.com/a${bad}z`
								: `https://example.com/?a=${bad}z`;
					expect(
						refusal(url) instanceof URL,
						JSON.stringify(url),
					).toBe(false);
				},
			),
			config,
		);
		fc.assert(
			fc.property(
				fc
					.integer({ min: 0, max: 70000 })
					.filter((p) => p !== 80 && p !== 443),
				(port) => {
					expect(
						refusal(`https://example.com:${port}/`) instanceof URL,
					).toBe(false);
				},
			),
			config,
		);
	});
});
