import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	check_host,
	check_origin,
	classify_body,
	default_work_limit,
	modern_protocol_version_key,
	parse_guard_integer,
	read_bounded_body,
	type BodyRead,
} from './http_guard.js';

const ALLOWED = [
	'a.example:8000',
	'b.example',
	'[::1]:8000',
	'127.0.0.1:8000',
];

// Pieces of a Host or Origin header, biased toward the ones that
// have fooled allowlists: userinfo, paths, queries, fragments,
// backslashes, blanks, brackets, dots, ports and non-ASCII.
const piece = fc.constantFrom(
	'a.example',
	'b.example',
	'evil.example',
	':8000',
	':80',
	':443',
	':',
	'@',
	'/',
	'\\',
	'?',
	'#',
	' ',
	'\t',
	'.',
	'[::1]',
	'127.0.0.1',
	'%2e',
	'%40',
	'é',
	'A.EXAMPLE',
	'http://',
	'https://',
	'ftp://',
	'null',
);
const header_text = fc.oneof(
	fc.array(piece, { maxLength: 6 }).map((pieces) => pieces.join('')),
	fc.string({ maxLength: 30 }),
	fc.constantFrom(
		...ALLOWED,
		...ALLOWED.map((host) => 'http://' + host),
		...ALLOWED.map((host) => 'https://' + host),
	),
);

describe('check_host', () => {
	const allowed_subset = fc.subarray(ALLOWED);

	// TESTED over random header texts built from allowlist-fooling
	// pieces (userinfo, path, query, fragment, backslash, blanks,
	// brackets, ports, percent escapes, non-ASCII) and random
	// allowlists:
	//  1. it never throws;
	//  2. an accepted Host is exactly an entry of the allowlist, and
	//     the header holds none of the characters that could split it
	//     (blank, slash, backslash, question mark, hash, at sign);
	//  3. an empty allowlist accepts nothing;
	//  4. adding entries to the allowlist never turns an acceptance
	//     into a refusal, and never changes the host that was accepted.
	it('accepts only an exact allowlist entry and never throws', () => {
		fc.assert(
			fc.property(
				fc.option(header_text, { nil: undefined }),
				allowed_subset,
				(header, allowed) => {
					const result = check_host(header, allowed);
					if (result.ok) {
						expect(allowed).toContain(result.host);
						expect(header).toBeDefined();
						expect(header!.trim()).not.toMatch(/[\s/?#\\@]/);
					}
					expect(check_host(header, [])).toMatchObject({ ok: false });
					const more = check_host(header, ALLOWED);
					if (result.ok) expect(more).toEqual(result);
				},
			),
			{ numRuns: 2000 },
		);
	});

	// TESTED: every allowlist entry is accepted as sent, with blanks
	// around it and in any letter case, and is reported lowercase, so
	// that an upper-case Host header cannot be refused or confused
	// with another host.
	it('accepts each entry as sent, with blanks and in any case', () => {
		for (const host of ALLOWED)
			for (const variant of [
				host,
				' ' + host + '\t',
				host.toUpperCase(),
			])
				expect(check_host(variant, ALLOWED), variant).toEqual({
					ok: true,
					host,
				});
	});

	// TESTED over 4 refusal reasons, each reached by its own header:
	// missing, malformed, userinfo and not allowed are told apart.
	it('names why a header was refused', () => {
		expect(check_host(undefined, ALLOWED)).toEqual({
			ok: false,
			reason: 'missing',
		});
		expect(check_host('', ALLOWED)).toEqual({
			ok: false,
			reason: 'malformed',
		});
		expect(check_host('a.example/x', ALLOWED)).toEqual({
			ok: false,
			reason: 'malformed',
		});
		expect(
			check_host('a.example:8000@evil.example', ALLOWED),
		).toEqual({ ok: false, reason: 'userinfo' });
		expect(check_host('evil.example', ALLOWED)).toEqual({
			ok: false,
			reason: 'not_allowed',
		});
		expect(check_host('x'.repeat(256), ALLOWED)).toEqual({
			ok: false,
			reason: 'malformed',
		});
	});

	it('accepts an explicit HTTP port 80 in Host only when allowed', () => {
		expect(check_host('a.example:80', ['a.example:80'])).toEqual({
			ok: true,
			host: 'a.example:80',
		});
		expect(check_host('a.example', ['a.example:80']).ok).toBe(false);
		expect(check_host('a.example:80', ['a.example']).ok).toBe(true);
	});
});

describe('check_origin', () => {
	it.each([
		['https', 'a.example', '443'],
		['http', '[::1]', '80'],
	])(
		'matches an explicit default port in %s origins',
		(scheme, host, port) => {
			const origin = scheme + '://' + host;
			const address = host + ':' + port;
			expect(
				check_origin(origin.toUpperCase() + ':' + port + '/', [
					address,
				]),
			).toEqual({ ok: true });
			expect(check_origin(origin + ':' + port, [host])).toEqual({
				ok: true,
			});
			expect(check_origin(origin, [address]).ok).toBe(false);
			expect(check_origin(origin + ':8443', [address]).ok).toBe(
				false,
			);
		},
	);

	// TESTED over the same random texts:
	//  1. it never throws;
	//  2. an absent Origin is accepted whatever the allowlist (clients
	//     that are not browsers send none), and no present Origin is
	//     accepted by an empty allowlist;
	//  3. an accepted Origin is an http or https origin with no path,
	//     query, fragment or credentials, whose host is on the
	//     allowlist (a host:port the URL parser normalises counts as
	//     listed under its normalised form);
	//  4. adding allowlist entries never turns an acceptance into a
	//     refusal.
	it('accepts only a bare http(s) origin on the allowlist', () => {
		fc.assert(
			fc.property(
				header_text,
				fc.subarray(ALLOWED),
				(origin, allowed) => {
					const result = check_origin(origin, allowed);
					if (result.ok) {
						const url = new URL(origin.trim());
						expect(['http:', 'https:']).toContain(url.protocol);
						expect(allowed).toContain(url.host);
						expect(
							url.username + url.password + url.search + url.hash,
						).toBe('');
						expect(url.pathname).toBe('/');
						expect(origin.trim()).not.toMatch(/[\s@]/);
						expect(check_origin(origin, ALLOWED)).toEqual({
							ok: true,
						});
					}
					expect(check_origin(origin, [])).toMatchObject({
						ok: false,
					});
					expect(check_origin(undefined, allowed)).toEqual({
						ok: true,
					});
				},
			),
			{ numRuns: 2000 },
		);
	});

	// TESTED over the enumerated origin forms (4 allowlist entries x
	// 2 schemes accepted, plus the browser's "null" origin, other
	// schemes, userinfo, a path and a query, all refused).
	it('accepts each listed origin and refuses the look-alikes', () => {
		for (const host of ALLOWED)
			for (const scheme of ['http://', 'https://'])
				expect(
					check_origin(scheme + host, ALLOWED),
					scheme + host,
				).toEqual({ ok: true });
		for (const origin of [
			'null',
			'ftp://a.example:8000',
			'http://a.example:8000@evil.example',
			'http://evil.example@a.example:8000',
			'http://a.example:8000/path',
			'http://a.example:8000?x=1',
			'http://a.example:8000#x',
			'http://evil.example',
			'http://a.example:8001',
			'',
			'   ',
		])
			expect(check_origin(origin, ALLOWED), origin).toMatchObject({
				ok: false,
			});
	});
});

describe('classify_body', () => {
	const json_scalar = fc.oneof(
		fc.string({ maxLength: 8 }),
		fc.integer(),
		fc.boolean(),
		fc.constant(null),
	);
	const meta_key = fc.constantFrom(
		modern_protocol_version_key,
		'__proto__',
		'constructor',
		'toString',
		'hasOwnProperty',
		'io.modelcontextprotocol/other',
		'protocolVersion',
	);
	const identifier = fc.oneof(
		fc.string({ maxLength: 8 }),
		fc.integer(),
		fc.double({ noNaN: true, noDefaultInfinity: true }),
		fc.boolean(),
		fc.constant(null),
		fc.constant({}),
	);

	// TESTED over random bodies:
	//  1. any byte sequence at all is classified without throwing, as
	//     not modern and with a null id when it is not JSON;
	//  2. an array (a batch) is flagged and never modern;
	//  3. an envelope with params._meta holding the protocol-version key
	//     as an own property is modern, with its string or number id
	//     reported and any other id (boolean, null, object) as null;
	//  4. one without that own key is not modern, including with
	//     look-alike keys (__proto__, constructor, toString) and
	//     including with the key one level too high or too low.
	it('never throws and finds the modern key only where it counts', () => {
		fc.assert(
			fc.property(fc.uint8Array({ maxLength: 60 }), (bytes) => {
				const result = classify_body(Buffer.from(bytes));
				expect(typeof result.modern_envelope).toBe('boolean');
				expect(['string', 'number', 'object']).toContain(
					typeof result.id,
				);
			}),
			{ numRuns: 300 },
		);
		fc.assert(
			fc.property(
				identifier,
				fc.array(meta_key, { maxLength: 4 }),
				fc.boolean(),
				fc.boolean(),
				json_scalar,
				(id, keys, with_key, hide_one_level, value) => {
					const meta: Record<string, unknown> = {};
					for (const key of keys)
						Object.defineProperty(meta, key, {
							value,
							enumerable: true,
							configurable: true,
							writable: true,
						});
					if (with_key) meta[modern_protocol_version_key] = value;
					else delete meta[modern_protocol_version_key];
					const envelope = hide_one_level
						? { id, params: { nested: { _meta: meta } } }
						: { id, params: { _meta: meta } };
					const text = JSON.stringify(envelope);
					const result = classify_body(Buffer.from(text));
					expect(result.modern_envelope).toBe(
						with_key && !hide_one_level,
					);
					expect(result.batch).toBeUndefined();
					const expected_id =
						typeof id === 'string' || typeof id === 'number'
							? JSON.parse(text).id
							: null;
					expect(result.id).toEqual(expected_id);
					expect(
						classify_body(Buffer.from('[' + text + ']')),
					).toEqual({
						modern_envelope: false,
						id: null,
						batch: true,
					});
				},
			),
			{ numRuns: 1000 },
		);
	});

	// TESTED over the enumerated shapes (12 bodies): the way the key is
	// written matters only as an own property of an object _meta.
	it('treats every non-object shape on the way to the key as not modern', () => {
		const key = JSON.stringify(modern_protocol_version_key);
		const shapes = [
			'{"id":1,"params":{"_meta":{' + key + ':"2026-07-28"}}}',
			'{"id":1,"params":{"_meta":[' + key + ']}}',
			'{"id":1,"params":{"_meta":null}}',
			'{"id":1,"params":{"_meta":' + key + '}}',
			'{"id":1,"params":[{"_meta":{' + key + ':1}}]}',
			'{"id":1,"params":null}',
			'{"id":1,"params":' + key + '}',
			'{"id":1,"_meta":{' + key + ':1}}',
			'{"id":1}',
			'null',
			'"text"',
			'12',
		];
		const modern = shapes.map(
			(text) => classify_body(Buffer.from(text)).modern_envelope,
		);
		expect(modern).toEqual([true, ...Array(11).fill(false)]);
	});
});

describe('read_bounded_body', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	type Ending = 'end' | 'aborted' | 'error' | 'never';
	const fake_request = (headers: Record<string, string>) => {
		const emitter = new EventEmitter() as EventEmitter & {
			headers: Record<string, string>;
			pause: ReturnType<typeof vi.fn>;
		};
		emitter.headers = headers;
		emitter.pause = vi.fn();
		return emitter;
	};

	const declared = fc.constantFrom(
		undefined,
		'',
		'abc',
		'0',
		'5',
		'40',
		'1000',
		'-3',
		'1e2',
	);
	const chunk = fc.uint8Array({ maxLength: 30 });
	const ending = fc.constantFrom<Ending>(
		'end',
		'aborted',
		'error',
		'never',
	);

	// TESTED against a model over random limits (0 to 60), chunk lists
	// (up to 8 chunks of 0 to 30 bytes), declared lengths (absent,
	// empty, junk, small, large, negative) and endings (end, aborted,
	// error, never):
	//  1. a declared length above the limit is refused as too large at
	//     once, whatever follows; a smaller or junk declaration is
	//     never trusted, only the bytes that arrive count;
	//  2. the bytes are accepted exactly when their total is within the
	//     limit and the body ends, and then they come back unchanged;
	//  3. the first byte over the limit ends the read as too large,
	//     and the stream is paused;
	//  4. an abort or an error before the end is "aborted", and a
	//     stream that never ends is a "timeout" after the deadline,
	//     paused;
	//  5. whatever happens, the result stays the first one (later
	//     events change nothing) and the deadline timer is gone the
	//     moment the read settles.
	it('matches the size, ending and timeout model', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 60 }),
				fc.array(chunk, { maxLength: 8 }),
				declared,
				ending,
				async (limit, chunks, header, how) => {
					const request = fake_request(
						header === undefined ? {} : { 'content-length': header },
					);
					const result = read_bounded_body(
						request as unknown as IncomingMessage,
						limit,
						1000,
					);
					let settled: BodyRead | undefined;
					void result.then((value) => (settled = value));

					const claimed = Number(header);
					let expected: BodyRead | 'timeout';
					const sent: Buffer[] = [];
					if (
						header !== undefined &&
						Number.isFinite(claimed) &&
						claimed > limit
					) {
						expected = { status: 'too_large' };
					} else {
						let total = 0;
						let over = false;
						for (const bytes of chunks) {
							const buffer = Buffer.from(bytes);
							request.emit('data', buffer);
							if (over) continue;
							total += buffer.length;
							if (total > limit) over = true;
							else sent.push(buffer);
						}
						if (over) expected = { status: 'too_large' };
						else if (how === 'end') {
							request.emit('end');
							expected = { status: 'ok', body: Buffer.concat(sent) };
						} else if (how === 'aborted') {
							request.emit('aborted');
							expected = { status: 'aborted' };
						} else if (how === 'error') {
							request.emit('error', new Error('socket'));
							expected = { status: 'aborted' };
						} else {
							await vi.advanceTimersByTimeAsync(1000);
							expected = { status: 'timeout' };
						}
					}
					const actual = await result;
					expect(actual).toEqual(expected);
					// The deadline timer is gone as soon as the read settles.
					expect(vi.getTimerCount()).toBe(0);
					// Anything that happens afterwards changes nothing.
					request.emit('data', Buffer.alloc(100));
					request.emit('end');
					request.emit('aborted');
					await vi.advanceTimersByTimeAsync(5000);
					expect(settled).toEqual(expected);
					expect(vi.getTimerCount()).toBe(0);
					if (actual.status === 'too_large' && header === undefined)
						expect(request.pause).toHaveBeenCalled();
					if (actual.status === 'timeout')
						expect(request.pause).toHaveBeenCalled();
				},
			),
			{ numRuns: 400 },
		);
	});
});

describe('integer settings', () => {
	const digits = fc.string({
		unit: fc.constantFrom('0', '1', '7', '9'),
		maxLength: 20,
	});
	const raw = fc.oneof(
		fc.constant(undefined),
		digits,
		fc.constantFrom(
			'',
			' 5',
			'5 ',
			'+5',
			'-1',
			'1.5',
			'1e3',
			'0x10',
			'٣',
			'256',
			'257',
			'0',
			'007',
			'9007199254740991',
			'9007199254740992',
		),
	);

	// TESTED against a BigInt oracle over random digit strings (0 to 20
	// digits, leading zeros), blanks, signs, exponents, hex and
	// non-ASCII digits, fallbacks and maxima (1 to 2^53 - 1): unset
	// gives the fallback unchecked, a string of ASCII digits worth
	// between 1 and the maximum gives exactly that number, and anything
	// else throws an error naming the setting. A value is therefore
	// never zero, negative, fractional, non-finite or unsafe.
	it('returns exactly the valid integer, the fallback, or an error', () => {
		fc.assert(
			fc.property(
				raw,
				fc.integer({ min: 0, max: 1000 }),
				fc.oneof(
					fc.integer({ min: 1, max: 300 }),
					fc.constant(Number.MAX_SAFE_INTEGER),
				),
				(text, fallback, maximum) => {
					if (text === undefined) {
						expect(
							parse_guard_integer(text, fallback, 'SETTING', maximum),
						).toBe(fallback);
						return;
					}
					const valid =
						/^[0-9]+$/.test(text) &&
						BigInt(text) >= 1n &&
						BigInt(text) <= BigInt(maximum);
					if (valid) {
						const value = parse_guard_integer(
							text,
							fallback,
							'SETTING',
							maximum,
						);
						expect(BigInt(value)).toBe(BigInt(text));
						expect(Number.isSafeInteger(value)).toBe(true);
					} else {
						expect(() =>
							parse_guard_integer(text, fallback, 'SETTING', maximum),
						).toThrow(/SETTING/);
					}
				},
			),
			{ numRuns: 1000 },
		);
	});

	// PROVED by enumeration of every value from 1 to 256 and of the 4
	// refused neighbours: the work lane mirrors RETRIEVER_MAX_INFLIGHT,
	// defaults to 16 and is capped at 256 like the stdio server.
	it('sizes the work lane like the stdio server', () => {
		expect(default_work_limit({})).toBe(16);
		for (let value = 1; value <= 256; value++)
			expect(
				default_work_limit({ RETRIEVER_MAX_INFLIGHT: String(value) }),
			).toBe(value);
		for (const bad of ['0', '257', '-1', '16.5'])
			expect(() =>
				default_work_limit({ RETRIEVER_MAX_INFLIGHT: bad }),
			).toThrow(/RETRIEVER_MAX_INFLIGHT/);
	});
});
