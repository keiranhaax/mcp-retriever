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
	cache_get,
	cache_key,
	cache_set,
	cache_settings,
	commit_cached_response,
	get_http_cache_snapshot,
	hold_cache_candidate,
	mark_served_from_cache,
	reset_http_cache,
	was_served_from_cache,
} from './http_cache.js';

const CAPACITY = 60;
const TTL = 1_000;

beforeEach(() => {
	vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', String(CAPACITY));
	vi.stubEnv('RETRIEVER_HTTP_CACHE_TTL_MS', String(TTL));
	reset_http_cache();
});

afterEach(() => {
	reset_http_cache();
	vi.unstubAllEnvs();
});

const bytes_of = (text: string) => Buffer.byteLength(text, 'utf8');

type Operation =
	| { kind: 'set'; key: string; raw: string; advance: number }
	| { kind: 'get'; key: string; advance: number };

describe('http cache storage', () => {
	const key = fc.constantFrom('a', 'b', 'c', 'd', 'e');
	// Mixed-width text: UTF-16 length and UTF-8 byte length differ.
	const raw = fc.string({
		unit: fc.constantFrom('x', 'é', '日', '😀'),
		maxLength: 20,
	});
	const advance = fc.constantFrom(0, 1, 10, 400, 999, 1_000, 5_000);
	const operation = fc.oneof(
		fc.record({
			kind: fc.constant<'set'>('set'),
			key,
			raw,
			advance,
		}),
		fc.record({ kind: fc.constant<'get'>('get'), key, advance }),
	);

	// TESTED against a reference model (an ordered map, least recently
	// used first, with expiry) over random sequences of up to 40
	// operations on 5 keys, a 60-byte capacity and a 1 s lifetime,
	// with bodies of up to 80 UTF-8 bytes (so some never fit).
	// Invariants:
	//  1. what is stored is measured in UTF-8 bytes, not code units;
	//  2. stored bytes equal the sum over the entries and never exceed
	//     the capacity;
	//  3. a read returns exactly the latest stored body, never one
	//     whose lifetime has ended (an entry ends at stored + 1 s);
	//  4. hits plus misses equal the reads made;
	//  5. when space is needed the least recently used entries leave
	//     first, and a read counts as a use.
	it('matches a bounded least-recently-used model', () => {
		fc.assert(
			fc.property(
				fc.array(operation, { maxLength: 40 }),
				(operations: Operation[]) => {
					reset_http_cache();
					const model = new Map<
						string,
						{ raw: string; bytes: number; expires_at: number }
					>();
					let stored = 0;
					let hits = 0;
					let misses = 0;
					let now = 1_000_000;
					for (const op of operations) {
						now += op.advance;
						if (op.kind === 'set') {
							cache_set(op.key, op.raw, now);
							const bytes = bytes_of(op.raw);
							if (bytes > CAPACITY) {
								// Too big to keep: nothing changes, not even the old body.
							} else {
								const old = model.get(op.key);
								if (old) {
									model.delete(op.key);
									stored -= old.bytes;
								}
								for (const oldest of model.keys()) {
									if (stored + bytes <= CAPACITY) break;
									stored -= model.get(oldest)!.bytes;
									model.delete(oldest);
								}
								model.set(op.key, {
									raw: op.raw,
									bytes,
									expires_at: now + TTL,
								});
								stored += bytes;
							}
						} else {
							const actual = cache_get(op.key, now);
							const entry = model.get(op.key);
							let expected: string | undefined;
							if (entry && entry.expires_at <= now) {
								model.delete(op.key);
								stored -= entry.bytes;
							} else if (entry) {
								model.delete(op.key);
								model.set(op.key, entry);
								expected = entry.raw;
							}
							expect(actual).toBe(expected);
							if (expected === undefined) misses++;
							else hits++;
						}
						const snapshot = get_http_cache_snapshot();
						expect(snapshot.stored_bytes).toBe(stored);
						expect(snapshot.stored_bytes).toBeLessThanOrEqual(
							CAPACITY,
						);
						expect(snapshot.entries).toBe(model.size);
						expect(snapshot.hits).toBe(hits);
						expect(snapshot.misses).toBe(misses);
					}
				},
			),
			{ numRuns: 200 },
		);
	});

	// TESTED: only a body that was held and then committed is stored,
	// and committing the same body twice stores it once.
	it('stores a body only after it was held and committed', () => {
		const body = { answer: 1 };
		commit_cached_response(body);
		expect(get_http_cache_snapshot().entries).toBe(0);
		hold_cache_candidate(body, 'k', '{"answer":1}');
		expect(get_http_cache_snapshot().entries).toBe(0);
		commit_cached_response(body);
		commit_cached_response(body);
		expect(get_http_cache_snapshot().entries).toBe(1);
		expect(cache_get('k')).toBe('{"answer":1}');
		for (const other of [null, undefined, 'text', 3])
			commit_cached_response(other);
		expect(get_http_cache_snapshot().entries).toBe(1);
	});
});

describe('cache_key', () => {
	const text = fc.string({ maxLength: 12 });
	const header_name = fc.constantFrom(
		'Accept',
		'X-Loc-Lat',
		'x-region',
	);
	const headers = fc.dictionary(header_name, text, { maxKeys: 3 });

	// TESTED: the key ignores the order and case of header names,
	// ignores every credential header whatever its value, and ignores
	// the case of the method.
	it('ignores header order, name case and credentials', () => {
		fc.assert(
			fc.property(
				text,
				text,
				fc.option(text, { nil: undefined }),
				headers,
				text,
				(provider, url, body, extra, secret) => {
					const base = cache_key(provider, 'POST', url, body, extra);
					const reordered = Object.fromEntries(
						Object.entries(extra).reverse(),
					);
					expect(
						cache_key(provider, 'POST', url, body, reordered),
					).toBe(base);
					const recased = Object.fromEntries(
						Object.entries(extra).map(([name, value]) => [
							name.toUpperCase(),
							value,
						]),
					);
					expect(
						cache_key(provider, 'POST', url, body, recased),
					).toBe(base);
					expect(cache_key(provider, 'post', url, body, extra)).toBe(
						base,
					);
					expect(
						cache_key(provider, 'POST', url, body, {
							...extra,
							Authorization: 'Bearer ' + secret,
							'X-API-Key': secret,
							'x-subscription-token': secret,
						}),
					).toBe(base);
				},
			),
			{ numRuns: 200 },
		);
	});

	// TESTED: requests that differ in provider, method, URL, body or a
	// non-credential header get different keys, for texts without a
	// line break (the field separator).
	it('separates requests that differ in any field', () => {
		const field = fc
			.string({ maxLength: 8 })
			.filter((s) => !s.includes('\n'));
		const request = fc.record({
			provider: field,
			method: fc.constantFrom('GET', 'POST'),
			url: field,
			body: fc.option(field, { nil: undefined }),
			header: fc.option(field, { nil: undefined }),
		});
		const key_of = (r: {
			provider: string;
			method: string;
			url: string;
			body: string | undefined;
			header: string | undefined;
		}) =>
			cache_key(
				r.provider,
				r.method,
				r.url,
				r.body,
				r.header === undefined ? undefined : { 'X-Region': r.header },
			);
		fc.assert(
			fc.property(request, request, (left, right) => {
				// An absent body and an empty one are the same request.
				const norm = (r: typeof left) => ({
					...r,
					body: r.body ?? '',
				});
				const same =
					JSON.stringify(norm(left)) === JSON.stringify(norm(right));
				expect(key_of(left) === key_of(right)).toBe(same);
			}),
			{ numRuns: 500 },
		);
	});

	// REFUTED, latent. The key joins its fields with a line break and
	// does not escape one, so a body that contains a line break and a
	// header line can equal a different request. Not reachable today:
	// every caller sends compact JSON.stringify output (no raw line
	// break) and header values that cannot hold one, so this is a gap
	// in the function's contract rather than a live fault.
	it.fails('KNOWN BUG: a body with a line break can collide with a header', () => {
		const as_body = cache_key(
			'p',
			'POST',
			'https://x/y',
			'x\ny=z',
			undefined,
		);
		const as_header = cache_key('p', 'POST', 'https://x/y', 'x', {
			y: 'z',
		});
		expect(as_body).not.toBe(as_header);
	});
});

describe('cache settings, replay marks and oversize bodies', () => {
	// The limits the module documents: 256 MiB of bodies, a 24 h
	// lifetime, 5 minutes by default, and the cache off by default.
	const MAX_BYTES = 256 * 1024 * 1024;
	const MAX_TTL_MS = 24 * 60 * 60 * 1000;
	const DEFAULT_TTL_MS = 5 * 60 * 1000;
	// Independent of the code: a setting is a plain run of ASCII
	// digits whose value is an exactly representable integer; it is
	// clamped to the ceiling, and anything else is the default.
	const expected = (
		raw: string | undefined,
		fallback: number,
		ceiling: number,
	) => {
		if (raw === undefined || !/^[0-9]+$/.test(raw)) return fallback;
		const value = BigInt(raw);
		if (value > BigInt(Number.MAX_SAFE_INTEGER)) return fallback;
		return Number(value > BigInt(ceiling) ? BigInt(ceiling) : value);
	};
	const read = (raw: string | undefined) => {
		vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', raw);
		vi.stubEnv('RETRIEVER_HTTP_CACHE_TTL_MS', raw);
		return cache_settings();
	};

	// TESTED over 23 enumerated texts and 300 random ones (digits,
	// signs, points, exponents, hex marks and blanks): both settings
	// follow the rule above, and neither reads a sign, a point, an
	// exponent, a blank, a hex or non-ASCII digit, or a number beyond
	// 2^53 - 1.
	it('reads a plain whole number, clamps it, and falls back on anything else', () => {
		const texts: (string | undefined)[] = [
			undefined,
			'',
			'0',
			'7',
			'007',
			'-5',
			'+5',
			'0x10',
			'1e3',
			'1.5',
			' 5',
			'5 ',
			'5\n',
			'abc',
			'\u{661}\u{662}',
			'9007199254740991',
			'9007199254740992',
			'99999999999999999999',
			'268435456',
			'268435457',
			'86400000',
			'86400001',
			'000000000000000000000007',
		];
		for (const raw of texts) {
			const settings = read(raw);
			expect(settings.bytes, String(raw)).toBe(
				expected(raw, 0, MAX_BYTES),
			);
			expect(settings.ttl_ms, String(raw)).toBe(
				expected(raw, DEFAULT_TTL_MS, MAX_TTL_MS),
			);
		}
		fc.assert(
			fc.property(
				fc.string({
					unit: fc.constantFrom(
						'0',
						'1',
						'2',
						'3',
						'4',
						'5',
						'6',
						'7',
						'8',
						'9',
						'0',
						'9',
						'-',
						'+',
						'.',
						'e',
						'x',
						' ',
					),
					maxLength: 22,
				}),
				(raw) => {
					const settings = read(raw);
					expect(settings.bytes).toBe(expected(raw, 0, MAX_BYTES));
					expect(settings.ttl_ms).toBe(
						expected(raw, DEFAULT_TTL_MS, MAX_TTL_MS),
					);
				},
			),
			{ numRuns: 300 },
		);
	});

	// TESTED over 8 enumerated values: only an object can be marked
	// as served from the cache, marking anything else does nothing
	// and does not throw, and a value that is not an object is never
	// reported as replayed. Marking one object leaves another alone.
	it('marks only objects as replayed', () => {
		for (const value of [
			null,
			undefined,
			0,
			1,
			'text',
			true,
			10n,
			Symbol('fixture'),
		]) {
			expect(() => mark_served_from_cache(value)).not.toThrow();
			expect(was_served_from_cache(value), String(value)).toBe(false);
		}
		const marked = { a: 1 };
		const array: unknown[] = [];
		mark_served_from_cache(marked);
		mark_served_from_cache(array);
		expect(was_served_from_cache(marked)).toBe(true);
		expect(was_served_from_cache(array)).toBe(true);
		expect(was_served_from_cache({ a: 1 })).toBe(false);
	});

	// TESTED at the edge: a body larger than the whole cache is not
	// stored and disturbs nothing, not even an older body under the
	// same key; a body of exactly the capacity is stored and pushes
	// the older ones out.
	it('refuses a body larger than the cache without evicting anything', () => {
		const small = 'x'.repeat(10);
		cache_set('a', small);
		cache_set('b', 'y'.repeat(CAPACITY + 1));
		expect(cache_get('b')).toBeUndefined();
		expect(cache_get('a')).toBe(small);
		cache_set('a', 'z'.repeat(CAPACITY + 1));
		expect(cache_get('a')).toBe(small);
		cache_set('c', 'w'.repeat(CAPACITY));
		expect(cache_get('c')).toBe('w'.repeat(CAPACITY));
		expect(cache_get('a')).toBeUndefined();
	});
});

describe('a disabled cache and held candidates', () => {
	// TESTED at the edge of the capacity setting: at 0 bytes the cache
	// is off, says so and keeps nothing, not even an empty body; at 1
	// byte it is on, keeps a body of one byte and refuses one of two.
	it('is off at capacity 0 and on at capacity 1', () => {
		vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '0');
		cache_set('a', '');
		cache_set('b', 'x');
		expect(get_http_cache_snapshot()).toMatchObject({
			enabled: false,
			capacity_bytes: 0,
			entries: 0,
			stored_bytes: 0,
		});
		vi.stubEnv('RETRIEVER_HTTP_CACHE_BYTES', '1');
		cache_set('a', 'x');
		cache_set('b', 'xy');
		expect(get_http_cache_snapshot()).toMatchObject({
			enabled: true,
			capacity_bytes: 1,
			entries: 1,
			stored_bytes: 1,
		});
		expect(cache_get('a')).toBe('x');
		expect(cache_get('b')).toBeUndefined();
	});

	// TESTED over 6 enumerated values that are not objects: holding or
	// committing one does nothing and does not throw, and nothing is
	// stored.
	it('holds a candidate only for an object, without throwing', () => {
		for (const value of [null, undefined, 0, 'text', true, 10n]) {
			expect(() =>
				hold_cache_candidate(value, 'k', 'raw'),
			).not.toThrow();
			expect(() => commit_cached_response(value)).not.toThrow();
		}
		expect(get_http_cache_snapshot().entries).toBe(0);
	});
});
