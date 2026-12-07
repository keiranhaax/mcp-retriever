import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	cache_get,
	cache_key,
	cache_set,
	cache_settings,
	get_http_cache_snapshot,
	reset_http_cache,
} from './http_cache.js';

// Property tests for the optional response cache (4eb4245, fa05cd4,
// 2684dc0): a key never depends on credentials, the store never grows
// past its byte budget, and an entry is replayed only inside its TTL.

beforeEach(() => {
	reset_http_cache();
});
afterEach(() => {
	delete process.env.RETRIEVER_HTTP_CACHE_BYTES;
	delete process.env.RETRIEVER_HTTP_CACHE_TTL_MS;
	reset_http_cache();
});

const header_name = fc.stringMatching(/^[A-Za-z][A-Za-z0-9-]{0,15}$/);
const header_value = fc.string({
	unit: 'grapheme-ascii',
	maxLength: 20,
});
const plain_headers = fc.dictionary(header_name, header_value, {
	maxKeys: 4,
});
const credential_names = [
	'Authorization',
	'authorization',
	'Proxy-Authorization',
	'Cookie',
	'X-API-Key',
	'x-subscription-token',
	'X-Custom-Token',
	'api-key',
	'X-Client-Secret',
	'apikey',
];
const is_credential = (name: string) =>
	/^(authorization|proxy-authorization|cookie|x-api-key|x-subscription-token)$|key|token|secret/i.test(
		name,
	);
const method = fc.constantFrom('GET', 'POST', 'get', 'post');
const url = fc.webUrl({ withQueryParameters: true });
// A body or header holding a raw line break can alias another request;
// see the known-bug case below. Real bodies are JSON.stringify output.
const single_line = fc.string({
	unit: 'grapheme-ascii',
	maxLength: 30,
});

describe('cache_key', () => {
	it('does not depend on any credential header, in any case', () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z]{1,8}$/),
				method,
				url,
				fc.option(single_line, { nil: undefined }),
				plain_headers,
				fc.array(
					fc.tuple(
						fc.constantFrom(...credential_names),
						header_value,
					),
					{ maxLength: 4 },
				),
				(provider, verb, target, body, headers, credentials) => {
					fc.pre(!Object.keys(headers).some(is_credential));
					const with_credentials = {
						...headers,
						...Object.fromEntries(credentials),
					};
					expect(
						cache_key(provider, verb, target, body, with_credentials),
					).toBe(cache_key(provider, verb, target, body, headers));
				},
			),
			{ numRuns: 300 },
		);
	});

	it('depends on the provider, method, URL, body and every other header', () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z]{1,8}$/),
				fc.constantFrom('GET', 'POST'),
				url,
				single_line,
				plain_headers,
				single_line,
				(provider, verb, target, body, headers, other) => {
					fc.pre(!Object.keys(headers).some(is_credential));
					fc.pre(
						other !== body &&
							other !== body + '!' &&
							!target.includes(other),
					);
					const base = cache_key(
						provider,
						verb,
						target,
						body,
						headers,
					);
					expect(
						cache_key(provider + 'x', verb, target, body, headers),
					).not.toBe(base);
					expect(
						cache_key(
							provider,
							verb === 'GET' ? 'POST' : 'GET',
							target,
							body,
							headers,
						),
					).not.toBe(base);
					expect(
						cache_key(provider, verb, target + '#', body, headers),
					).not.toBe(base);
					expect(
						cache_key(provider, verb, target, other, headers),
					).not.toBe(base);
					expect(
						cache_key(provider, verb, target, body, {
							...headers,
							'x-region': other,
						}),
					).not.toBe(
						cache_key(provider, verb, target, body, {
							...headers,
							'x-region': body + '!',
						}),
					);
				},
			),
			{ numRuns: 200 },
		);
	});

	it('treats the method and header names case-insensitively', () => {
		fc.assert(
			fc.property(url, plain_headers, (target, headers) => {
				fc.pre(!Object.keys(headers).some(is_credential));
				const upper = Object.fromEntries(
					Object.entries(headers).map(([name, value]) => [
						name.toUpperCase(),
						value,
					]),
				);
				fc.pre(
					Object.keys(upper).length === Object.keys(headers).length,
				);
				expect(cache_key('p', 'get', target, undefined, upper)).toBe(
					cache_key('p', 'GET', target, undefined, headers),
				);
			}),
		);
	});

	// KNOWN BUG (low severity, not reachable with JSON bodies): the key
	// joins its parts with a line break, so a raw line break in a body
	// can alias another request that carries the matching header.
	// Counterexample: body "a\nx-h=v" with no header, and body "a" with
	// header x-h: v, give the same key.
	it.fails('KNOWN BUG: a line break in a body can alias a header', () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z]{1,6}$/),
				fc.stringMatching(/^[a-z]{1,6}$/),
				fc.stringMatching(/^[a-z]{1,6}$/),
				(body, name, value) => {
					const aliased = cache_key(
						'p',
						'POST',
						'https://x.test/',
						body + '\n' + name + '=' + value,
						{},
					);
					const plain = cache_key(
						'p',
						'POST',
						'https://x.test/',
						body,
						{
							[name]: value,
						},
					);
					expect(aliased).not.toBe(plain);
				},
			),
		);
	});
});

describe('cache settings', () => {
	it('reads a setting only when it is a plain unsigned integer', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constant(undefined),
					fc.string({ unit: 'binary', maxLength: 12 }),
					fc.nat({ max: 2 ** 40 }).map(String),
					fc.nat({ max: 99999 }).map((n) => n + '.5'),
					fc.nat({ max: 99999 }).map((n) => ' ' + n),
					fc.nat({ max: 99999 }).map((n) => '-' + n),
					fc.nat({ max: 99999 }).map((n) => n + 'e3'),
					fc.nat({ max: 99999 }).map((n) => '0x' + n.toString(16)),
					fc.stringMatching(/^\d{16,30}$/),
				),
				(raw) => {
					if (raw === undefined)
						delete process.env.RETRIEVER_HTTP_CACHE_BYTES;
					else process.env.RETRIEVER_HTTP_CACHE_BYTES = raw;
					const expected =
						raw !== undefined &&
						/^\d+$/.test(raw) &&
						Number.isSafeInteger(Number(raw))
							? Math.min(Number(raw), 256 * 1024 * 1024)
							: 0;
					expect(cache_settings().bytes).toBe(expected);
				},
			),
			{ numRuns: 300 },
		);
	});
});

describe('the in-process store', () => {
	type Operation =
		| { op: 'set'; key: number; size: number; at: number }
		| { op: 'get'; key: number; at: number };
	const operation = fc.oneof(
		fc.record({
			op: fc.constant('set' as const),
			key: fc.integer({ min: 0, max: 5 }),
			size: fc.integer({ min: 0, max: 70 }),
			at: fc.integer({ min: 0, max: 40 }),
		}),
		fc.record({
			op: fc.constant('get' as const),
			key: fc.integer({ min: 0, max: 5 }),
			at: fc.integer({ min: 0, max: 40 }),
		}),
	);

	it('stays within its byte budget and replays only live entries', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 120 }),
				fc.integer({ min: 1, max: 15 }),
				fc.array(operation, { maxLength: 40 }),
				(capacity, ttl, operations: Operation[]) => {
					process.env.RETRIEVER_HTTP_CACHE_BYTES = String(capacity);
					process.env.RETRIEVER_HTTP_CACHE_TTL_MS = String(ttl);
					reset_http_cache();
					// Reference: an ordered list, oldest first, of live entries.
					let model: Array<{
						key: string;
						raw: string;
						expires: number;
					}> = [];
					let clock = 0;
					const sum = () =>
						model.reduce((total, e) => total + e.raw.length, 0);
					for (const step of operations) {
						clock = Math.max(clock, step.at);
						const key = 'k' + step.key;
						if (step.op === 'set') {
							const raw = String.fromCharCode(
								97 + (clock % 26),
							).repeat(step.size);
							cache_set(key, raw, clock);
							if (step.size <= capacity) {
								model = model.filter((e) => e.key !== key);
								while (sum() + raw.length > capacity) model.shift();
								model.push({ key, raw, expires: clock + ttl });
							}
						} else {
							const found = model.find((e) => e.key === key);
							const live =
								found && found.expires > clock ? found : undefined;
							if (found && !live)
								model = model.filter((e) => e !== found);
							if (live)
								model = [...model.filter((e) => e !== live), live];
							expect(cache_get(key, clock)).toBe(live?.raw);
						}
						const snapshot = get_http_cache_snapshot();
						expect(snapshot.stored_bytes).toBe(sum());
						expect(snapshot.stored_bytes).toBeLessThanOrEqual(
							capacity,
						);
						expect(snapshot.entries).toBe(model.length);
					}
				},
			),
			{ numRuns: 300 },
		);
	});

	it('stores nothing at all when the cache is switched off', () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.tuple(
						fc.string({ maxLength: 8 }),
						fc.string({ maxLength: 40 }),
					),
					{
						maxLength: 10,
					},
				),
				(entries) => {
					delete process.env.RETRIEVER_HTTP_CACHE_BYTES;
					reset_http_cache();
					for (const [key, raw] of entries) {
						cache_set(key, raw, 0);
						expect(cache_get(key, 0)).toBeUndefined();
					}
					expect(get_http_cache_snapshot().entries).toBe(0);
				},
			),
		);
	});
});
