import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	check_host,
	check_origin,
	classify_body,
	create_guard_server,
	default_guard_config,
	default_work_limit,
	modern_protocol_version_key,
	parse_guard_integer,
} from './http_guard.js';

// Property tests for the HTTP edge in front of mcp-proxy (SDK issues
// #2589 and #2489, 2684dc0, 70d3f50): nothing reaches the proxy unless
// the Host, Origin, route, method, key and body all pass; Host and
// Origin values are judged on what a URL parser makes of them, so no
// spelling slips userinfo or a path through; envelopes are read by
// their own properties only.

const label = fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/);
const hostname = fc
	.array(label, { minLength: 1, maxLength: 3 })
	.map((parts) => parts.join('.'))
	.filter((name) => !name.includes('xn'));
const port = fc
	.integer({ min: 1, max: 65535 })
	.filter((value) => value !== 80);
const allowed_host = fc
	.tuple(hostname, fc.option(port, { nil: undefined }))
	.map(([name, number]) =>
		number === undefined ? name : name + ':' + number,
	);
const shout = (text: string, flips: boolean[]) =>
	Array.from(text)
		.map((char, index) =>
			flips[index % Math.max(flips.length, 1)]
				? char.toUpperCase()
				: char,
		)
		.join('');

describe('parse_guard_integer and default_work_limit', () => {
	const raw = fc.oneof(
		fc.constant(undefined),
		fc.nat(2_000).map(String),
		fc.constantFrom(
			'',
			' 1',
			'1 ',
			'+1',
			'-1',
			'0',
			'00',
			'1.0',
			'1e2',
			'0x10',
			'256',
			'257',
			'9007199254740993',
			'１',
		),
		fc.string({ unit: 'binary', maxLength: 8 }),
	);

	it('reads a positive plain integer within the maximum, and nothing else', () => {
		fc.assert(
			fc.property(
				raw,
				fc.integer({ min: 1, max: 1000 }),
				fc.integer({ min: 1, max: 999 }),
				(text, maximum, fallback) => {
					if (text === undefined) {
						expect(
							parse_guard_integer(text, fallback, 'X', maximum),
						).toBe(fallback);
						return;
					}
					const valid =
						/^[0-9]+$/.test(text) &&
						Number.isSafeInteger(Number(text)) &&
						Number(text) >= 1 &&
						Number(text) <= maximum;
					if (valid)
						expect(
							parse_guard_integer(text, fallback, 'X', maximum),
						).toBe(Number(text));
					else
						expect(() =>
							parse_guard_integer(text, fallback, 'X', maximum),
						).toThrow(
							'guard: X must be a positive integer no greater than ' +
								maximum,
						);
				},
			),
			{ numRuns: 500 },
		);
	});

	it('sizes the work lane from RETRIEVER_MAX_INFLIGHT, 16 when unset, at most 256', () => {
		fc.assert(
			fc.property(raw, (text) => {
				const env =
					text === undefined ? {} : { RETRIEVER_MAX_INFLIGHT: text };
				const valid =
					text !== undefined &&
					/^[0-9]+$/.test(text) &&
					Number.isSafeInteger(Number(text)) &&
					Number(text) >= 1 &&
					Number(text) <= 256;
				if (text === undefined)
					expect(default_work_limit(env)).toBe(16);
				else if (valid)
					expect(default_work_limit(env)).toBe(Number(text));
				else
					expect(() => default_work_limit(env)).toThrow(
						'RETRIEVER_MAX_INFLIGHT',
					);
			}),
			{ numRuns: 300 },
		);
	});
});

const intruder = fc.constantFrom(
	'\t',
	' ',
	'\n',
	'\r',
	'\0',
	'\u{a0}',
	'\u{2028}',
	'\u{200b}',
	'@',
	'/',
	'?',
	'#',
	'\\',
	'%40',
	'%2f',
	'..',
	'[',
	']',
	':',
	'.',
	'%00',
);

describe('check_host', () => {
	it('accepts an allowed host in any case with surrounding blanks, and returns it normalised', () => {
		fc.assert(
			fc.property(
				allowed_host,
				fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
				fc.constantFrom('', ' ', '\t'),
				(allowed, flips, blank) => {
					const result = check_host(
						blank + shout(allowed, flips) + blank,
						[allowed],
					);
					expect(result).toEqual({ ok: true, host: allowed });
				},
			),
			{ numRuns: 300 },
		);
	});

	it('never accepts a host that carries more than a host: userinfo, a path, a blank, a control', () => {
		fc.assert(
			fc.property(
				allowed_host,
				intruder,
				fc.nat(60),
				(allowed, extra, where) => {
					const at = where % (allowed.length + 1);
					const header =
						allowed.slice(0, at) + extra + allowed.slice(at);
					const result = check_host(header, [allowed]);
					if (!result.ok) return;
					// Accepted: only if the parser reads it as the allowed host
					// and the text has none of what could smuggle one in.
					const trimmed = header.trim();
					expect(trimmed).toMatch(/^[^\s/?#\\@]+$/);
					expect(new URL('http://' + trimmed).host).toBe(result.host);
					expect([allowed]).toContain(result.host);
				},
			),
			{ numRuns: 600 },
		);
	});

	it('names userinfo when an @ is the only fault, and never throws', () => {
		fc.assert(
			fc.property(
				allowed_host,
				fc.stringMatching(/^[a-z0-9:]{0,10}$/),
				fc.boolean(),
				(allowed, user, before) => {
					const header = before
						? user + '@' + allowed
						: allowed + '@' + user;
					expect(check_host(header, [allowed])).toEqual({
						ok: false,
						reason: 'userinfo',
					});
				},
			),
			{ numRuns: 200 },
		);
		fc.assert(
			fc.property(
				fc.option(fc.string({ unit: 'binary', maxLength: 300 }), {
					nil: undefined,
				}),
				(header) => {
					expect(() =>
						check_host(header, ['fixture.test']),
					).not.toThrow();
					if (header === undefined)
						expect(check_host(header, ['fixture.test'])).toEqual({
							ok: false,
							reason: 'missing',
						});
				},
			),
			{ numRuns: 300 },
		);
	});

	it('takes 255 characters and refuses 256', () => {
		const exact = 'a'.repeat(255);
		expect(check_host(exact, [exact])).toEqual({
			ok: true,
			host: exact,
		});
		expect(
			check_origin('http://' + 'a'.repeat(248), ['a'.repeat(248)]),
		).toEqual({ ok: true });
		expect(
			check_origin('http://' + 'a'.repeat(249), ['a'.repeat(249)]),
		).toEqual({ ok: false, reason: 'malformed' });
	});

	it('refuses anything over 255 characters or empty, allowed or not', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 256, max: 400 }),
				fc.constantFrom('', ' ', '\t  '),
				(length, blank) => {
					const long = 'a'.repeat(length);
					expect(check_host(long, [long])).toEqual({
						ok: false,
						reason: 'malformed',
					});
					expect(check_host(blank, ['fixture.test'])).toEqual({
						ok: false,
						reason: 'malformed',
					});
				},
			),
		);
	});
});

describe('check_origin', () => {
	it('lets a client without an Origin through and judges every other', () => {
		expect(check_origin(undefined, ['fixture.test'])).toEqual({
			ok: true,
		});
		fc.assert(
			fc.property(
				allowed_host,
				fc.constantFrom('http', 'https'),
				fc.constantFrom('', '/'),
				fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
				(allowed, scheme, slash, flips) => {
					expect(
						check_origin(
							shout(scheme + '://' + allowed, flips) + slash,
							[allowed],
						),
					).toEqual({ ok: true });
				},
			),
			{ numRuns: 300 },
		);
	});

	it('refuses a wrong scheme, userinfo, a path, a query, a fragment or another host', () => {
		fc.assert(
			fc.property(
				allowed_host,
				fc.constantFrom(
					'ftp://',
					'ws://',
					'file://',
					'chrome-extension://',
					'javascript:',
					'data:',
				),
				fc.constantFrom('', 'u@', 'u:p@'),
				fc.constantFrom('', '/x', '?q=1', '#f', '/?q', '/#f'),
				fc.constantFrom('http://', 'https://'),
				(allowed, odd_scheme, user, tail, scheme) => {
					const origin = (text: string) =>
						check_origin(text, [allowed]);
					expect(origin(odd_scheme + allowed).ok).toBe(false);
					if (user)
						expect(origin(scheme + user + allowed)).toEqual({
							ok: false,
							reason: 'userinfo',
						});
					if (tail)
						expect(origin(scheme + allowed + tail).ok).toBe(false);
					expect(origin(scheme + 'other.test').ok).toBe(false);
					expect(origin('null').ok).toBe(false);
					expect(origin('').ok).toBe(false);
				},
			),
			{ numRuns: 300 },
		);
	});

	it('does not let a blank or other character inside the origin hide what it names', () => {
		// The characters an HTTP header value can carry: Node's parser
		// refuses NUL and the other C0 controls before the guard sees them
		// (the gate test below sends two to prove it).
		const in_a_header = fc.constantFrom(
			'\t',
			' ',
			'\u{a0}',
			'\u{200b}',
			'@',
			'/',
			'?',
			'#',
			'\\',
			'%40',
			'%2f',
			'..',
			'[',
			']',
			':',
			'.',
			'%00',
		);
		fc.assert(
			fc.property(
				fc.constantFrom('http', 'https'),
				allowed_host,
				in_a_header,
				fc.nat(80),
				(scheme, allowed, extra, where) => {
					const clean = scheme + '://' + allowed;
					const at = where % (clean.length + 1);
					const origin = clean.slice(0, at) + extra + clean.slice(at);
					const result = check_origin(origin, [allowed]);
					if (!result.ok) return;
					// Odd slashes may still name the allowed host (http:///a is
					// http://a); nothing else may ride along.
					// (An empty '?' or '#' carries nothing and parses to the same origin.)
					expect(origin.trim()).not.toMatch(/[\s@]/);
					const url = new URL(origin.trim());
					expect([
						url.host,
						url.pathname,
						url.username,
						url.password,
						url.search,
						url.hash,
					]).toEqual([allowed, '/', '', '', '', '']);
				},
			),
			{ numRuns: 600 },
		);
	});

	it('accepts only an http(s) origin whose host is allowed, whatever it is sent', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ unit: 'binary', maxLength: 80 }),
					fc
						.tuple(
							fc.constantFrom(
								'http://',
								'https://',
								'HTTP://',
								' http://',
							),
							fc.string({ unit: 'binary', maxLength: 12 }),
							fc.constantFrom('', ':8000', '/x', '\t', '@x'),
						)
						.map(([a, b, c]) => a + 'fixture.test' + b + c),
				),
				(origin) => {
					const result = check_origin(origin, [
						'fixture.test',
						'fixture.test:8000',
					]);
					if (!result.ok) return;
					const trimmed = origin.trim();
					expect(trimmed).toMatch(/^https?:\/\/[^\s/?#@\\]+\/?$/i);
					const url = new URL(trimmed);
					expect(['fixture.test', 'fixture.test:8000']).toContain(
						url.host,
					);
				},
			),
			{ numRuns: 500 },
		);
	});
});

describe('classify_body', () => {
	const KEY = modern_protocol_version_key;
	const meta = fc.constantFrom(
		{ json: '{"' + KEY + '":"2026-07-28"}', modern: true },
		{ json: '{"' + KEY + '":null}', modern: true },
		{
			json: '{"' + KEY + '":"2026-07-28","progressToken":1}',
			modern: true,
		},
		{ json: '{}', modern: false },
		{ json: '{"__proto__":{"' + KEY + '":"x"}}', modern: false },
		{ json: '{"' + KEY + 'x":1}', modern: false },
		{ json: '{"x' + KEY + '":1}', modern: false },
		{ json: '{"a":{"' + KEY + '":1}}', modern: false },
		{ json: '[{"' + KEY + '":1}]', modern: false },
		{ json: 'null', modern: false },
		{ json: '"' + KEY + '"', modern: false },
		{ json: '7', modern: false },
	);
	const id = fc.constantFrom(
		{ json: '1', id: 1 },
		{ json: '0', id: 0 },
		{ json: '-5.5', id: -5.5 },
		{ json: '"abc"', id: 'abc' },
		{ json: '""', id: '' },
		{ json: 'null', id: null },
		{ json: 'true', id: null },
		{ json: '{}', id: null },
		{ json: '[1]', id: null },
	);
	const params_kind = fc.constantFrom(
		'object',
		'array',
		'null',
		'string',
		'missing',
		'meta_beside',
		'meta_top',
		'direct',
	);

	it('finds a modern envelope by an own protocolVersion key in params._meta, and by nothing else', () => {
		fc.assert(
			fc.property(
				meta,
				id,
				params_kind,
				fc.boolean(),
				(found, identity, kind, id_first) => {
					const parts: string[] = [];
					const id_part = '"id":' + identity.json;
					let expected = false;
					switch (kind) {
						case 'object':
							parts.push('"params":{"_meta":' + found.json + '}');
							expected = found.modern;
							break;
						case 'array':
							parts.push('"params":[{"_meta":' + found.json + '}]');
							break;
						case 'null':
							parts.push('"params":null');
							break;
						case 'string':
							parts.push('"params":"_meta"');
							break;
						case 'meta_beside':
							parts.push('"params":{"x":' + found.json + '}');
							break;
						case 'meta_top':
							parts.push('"_meta":' + found.json);
							break;
						case 'direct':
							// The key in params itself is not the envelope marker.
							parts.push('"params":' + found.json);
							break;
					}
					const text =
						'{' +
						(id_first
							? [id_part, ...parts]
							: [...parts, id_part]
						).join(',') +
						'}';
					expect(classify_body(Buffer.from(text))).toEqual({
						modern_envelope: expected,
						id: identity.id,
					});
				},
			),
			{ numRuns: 400 },
		);
	});

	it('flags an array as a batch and treats every other non-object as no envelope', () => {
		fc.assert(
			fc.property(fc.jsonValue(), (value) => {
				const result = classify_body(
					Buffer.from(JSON.stringify(value)),
				);
				if (Array.isArray(value))
					expect(result).toEqual({
						modern_envelope: false,
						id: null,
						batch: true,
					});
				else if (value === null || typeof value !== 'object')
					expect(result).toEqual({
						modern_envelope: false,
						id: null,
					});
				else expect(result).not.toHaveProperty('batch');
			}),
			{ numRuns: 300 },
		);
	});

	it('never throws on any bytes, and reads garbage as no envelope', () => {
		fc.assert(
			fc.property(fc.uint8Array({ maxLength: 200 }), (bytes) => {
				const result = classify_body(Buffer.from(bytes));
				let parses = true;
				try {
					JSON.parse(Buffer.from(bytes).toString('utf8'));
				} catch {
					parses = false;
				}
				if (!parses)
					expect(result).toEqual({
						modern_envelope: false,
						id: null,
					});
			}),
			{ numRuns: 400 },
		);
	});
});

// A real guard over loopback in front of a counting stand-in for the
// proxy: whatever the client sends, the proxy sees it only when every
// check passed.
describe('the guard as a gate', () => {
	const MAX_BODY = 2000;
	const KEY = 'fixture-key';
	let upstream: Server;
	let guard: Server;
	let guard_port: number;
	let hits = 0;
	let last_path = '';

	beforeAll(async () => {
		upstream = createServer((req, res) => {
			hits++;
			last_path = req.url ?? '';
			req.resume();
			req.on('end', () => {
				res.writeHead(200, {
					'content-type': 'application/json',
					connection: 'close',
				});
				res.end('{}');
			});
		});
		upstream.listen(0, '127.0.0.1');
		await once(upstream, 'listening');
		guard = create_guard_server(
			default_guard_config({
				// Mixed case on purpose: the guard compares lowercase.
				allowed_hosts: ['Fixture.Test', 'FIXTURE.test:8000'],
				api_key: KEY,
				upstream_port: (upstream.address() as AddressInfo).port,
				max_body_bytes: MAX_BODY,
				rate_limit_requests: 1_000_000,
				max_inflight_requests: 1000,
				body_read_timeout_ms: 3000,
			}),
		);
		guard.listen(0, '127.0.0.1');
		await once(guard, 'listening');
		guard_port = (guard.address() as AddressInfo).port;
	});
	afterAll(async () => {
		for (const server of [guard, upstream]) {
			server.closeAllConnections();
			await new Promise<void>((resolve) =>
				server.close(() => resolve()),
			);
		}
	});

	const exchange = (raw: string | Buffer) =>
		new Promise<number>((resolve) => {
			const socket = connect({ port: guard_port, host: '127.0.0.1' });
			let text = '';
			socket.on('data', (data) => (text += data));
			socket.on('error', () => {});
			socket.on('close', () =>
				resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0)),
			);
			socket.on('connect', () => socket.write(raw));
			setTimeout(() => socket.destroy(), 4000).unref();
		});

	const padded = (length: number, extra = '') => {
		const shell =
			'{"jsonrpc":"2.0","id":1,"method":"tools/list"' +
			extra +
			',"params":{"p":""}}';
		return shell.replace(
			'"p":""',
			'"p":"' + 'a'.repeat(Math.max(0, length - shell.length)) + '"',
		);
	};
	const modern =
		'"params":{"_meta":{"' +
		modern_protocol_version_key +
		'":"2026-07-28"}}';
	const bodies = {
		single: () => padded(80),
		at_cap: () => padded(MAX_BODY),
		over_cap: () => padded(MAX_BODY + 1),
		batch: () => '[' + padded(60) + ']',
		invalid_json: () => '{"jsonrpc"',
		empty: () => '',
		modern: () =>
			'{"jsonrpc":"2.0","id":2,"method":"tools/list",' + modern + '}',
	} as const;
	type BodyKind = keyof typeof bodies;

	// Mostly valid requests with a fault or two, so that the forwarded
	// ones are common enough to mean something.
	const mostly = <T>(good: readonly T[], any: readonly T[]) =>
		fc.oneof(
			{ weight: 7, arbitrary: fc.constantFrom(...good) },
			{ weight: 3, arbitrary: fc.constantFrom(...any) },
		);
	const hosts = [
		'fixture.test',
		'FIXTURE.TEST',
		'fixture.test:8000',
		'fixture.test:9',
		'evil.test',
		'fixture.test@evil.test',
		'evil.test@fixture.test',
		'fixture.test\t:8000',
		'fixture.test:8000/x',
	];
	const origins = [
		undefined,
		'http://fixture.test',
		'https://fixture.test:8000',
		'HTTP://FIXTURE.TEST',
		'http://fixture.test:9',
		'http://evil.test',
		'null',
		'http://fixture.test@evil.test',
		'http://fixture.test/x',
		'ftp://fixture.test',
		'\u{1}http://fixture.test',
		'http://fixture.test\u{1}',
	];
	const routes: Array<[string, string]> = [];
	for (const method of ['POST', 'GET', 'PUT', 'DELETE'])
		for (const path of [
			'/mcp',
			'/MCP',
			'/mcp/',
			'/mcp?x=1',
			'/mcp/../mcp',
			'/ping',
			'/ready',
			'/ping?x=1',
			'/sse',
			'/',
			'//mcp',
		])
			routes.push([method, path]);
	const good_routes: Array<[string, string]> = [
		['POST', '/mcp'],
		['POST', '/mcp?x=1'],
		['GET', '/ping'],
		['GET', '/ready'],
		['GET', '/ping?x=1'],
	];
	const keys = [
		KEY,
		'fixture-ke',
		'fixture-key2',
		'FIXTURE-KEY',
		'fixture-kez',
		'',
		undefined,
	];
	const body_kinds = Object.keys(bodies) as BodyKind[];

	it('forwards exactly when host, origin, route, method, key and body all pass', async () => {
		const seen = { forwarded: 0, refused: 0 };
		await fc.assert(
			fc.asyncProperty(
				mostly(
					['fixture.test', 'FIXTURE.TEST', 'fixture.test:8000'],
					hosts,
				),
				mostly(
					[
						undefined,
						'http://fixture.test',
						'https://fixture.test:8000',
						'HTTP://FIXTURE.TEST',
					],
					origins,
				),
				mostly(good_routes, routes),
				mostly([KEY], keys),
				mostly(['single', 'at_cap'] as BodyKind[], body_kinds),
				fc.oneof(
					{ weight: 3, arbitrary: fc.constant(true) },
					{ weight: 1, arbitrary: fc.constant(false) },
				),
				async (
					host,
					origin,
					[method, path],
					key,
					body_kind,
					with_version,
				) => {
					const body = method === 'POST' ? bodies[body_kind]() : '';
					const pathname = new URL(path, 'http://guard.local')
						.pathname;
					const host_ok = [
						'fixture.test',
						'fixture.test:8000',
					].includes(host.toLowerCase());
					const origin_ok =
						origin === undefined ||
						[
							'http://fixture.test',
							'https://fixture.test:8000',
							'HTTP://FIXTURE.TEST',
						].includes(origin);
					const health =
						(pathname === '/ping' || pathname === '/ready') &&
						method === 'GET';
					const is_batch = body_kind === 'batch';
					const is_modern = body_kind === 'modern';
					const mcp =
						pathname === '/mcp' &&
						method === 'POST' &&
						key === KEY &&
						body_kind !== 'over_cap' &&
						!is_batch &&
						!(is_modern && !with_version);
					const forwarded = host_ok && origin_ok && (health || mcp);
					const raw =
						method +
						' ' +
						path +
						' HTTP/1.1\r\nhost: ' +
						host +
						'\r\n' +
						(origin === undefined
							? ''
							: 'origin: ' + origin + '\r\n') +
						(key === undefined ? '' : 'x-api-key: ' + key + '\r\n') +
						(with_version
							? 'mcp-protocol-version: 2026-07-28\r\n'
							: '') +
						(method === 'POST'
							? 'content-type: application/json\r\ncontent-length: ' +
								Buffer.byteLength(body) +
								'\r\n'
							: '') +
						'connection: close\r\n\r\n' +
						body;
					const before = hits;
					const status = await exchange(raw);
					expect(hits - before).toBe(forwarded ? 1 : 0);
					if (forwarded) {
						seen.forwarded++;
						expect(status).toBe(200);
						// The proxy matches health routes exactly: no query goes on.
						if (health) expect(last_path).toBe(pathname);
					} else {
						seen.refused++;
						expect(status).toBeGreaterThanOrEqual(400);
						expect(status).toBeLessThan(500);
					}
				},
			),
			{ numRuns: 150 },
		);
		// Neither side may be empty, or the property says nothing.
		expect(seen.forwarded).toBeGreaterThan(10);
		expect(seen.refused).toBeGreaterThan(10);
	}, 60_000);

	it('forwards a body only if it is one message, and a modern one only with its version header', async () => {
		// SDK issue #2589 and the batch rule: judged on the body itself.
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(...body_kinds),
				fc.boolean(),
				async (kind, with_version) => {
					const body = bodies[kind]();
					const raw =
						'POST /mcp HTTP/1.1\r\nhost: fixture.test\r\nx-api-key: ' +
						KEY +
						'\r\n' +
						(with_version
							? 'mcp-protocol-version: 2026-07-28\r\n'
							: '') +
						'content-type: application/json\r\ncontent-length: ' +
						Buffer.byteLength(body) +
						'\r\nconnection: close\r\n\r\n' +
						body;
					const before = hits;
					const status = await exchange(raw);
					const passes =
						kind !== 'batch' &&
						kind !== 'over_cap' &&
						!(kind === 'modern' && !with_version);
					expect(hits - before).toBe(passes ? 1 : 0);
					expect(status).toBe(
						passes ? 200 : kind === 'over_cap' ? 413 : 400,
					);
				},
			),
			{ numRuns: 80 },
		);
	}, 60_000);

	it('answers a health probe only if it carries no body', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom('/ping', '/ready'),
				fc.constantFrom('none', 'length', 'chunked'),
				fc.integer({ min: 1, max: 40 }),
				async (path, framing, size) => {
					const body = 'x'.repeat(size);
					const raw =
						'GET ' +
						path +
						' HTTP/1.1\r\nhost: fixture.test\r\nconnection: close\r\n' +
						(framing === 'length'
							? 'content-length: ' + size + '\r\n\r\n' + body
							: framing === 'chunked'
								? 'transfer-encoding: chunked\r\n\r\n' +
									size.toString(16) +
									'\r\n' +
									body +
									'\r\n0\r\n\r\n'
								: '\r\n');
					const before = hits;
					const status = await exchange(raw);
					expect(hits - before).toBe(framing === 'none' ? 1 : 0);
					expect(status).toBe(framing === 'none' ? 200 : 400);
				},
			),
			{ numRuns: 40 },
		);
	}, 60_000);

	it('lets nothing through to the proxy when the guard has no key, even with an empty one sent', async () => {
		const keyless = create_guard_server(
			default_guard_config({
				allowed_hosts: ['fixture.test'],
				api_key: '',
				upstream_port: (upstream.address() as AddressInfo).port,
			}),
		);
		keyless.listen(0, '127.0.0.1');
		await once(keyless, 'listening');
		const keyless_port = (keyless.address() as AddressInfo).port;
		try {
			await fc.assert(
				fc.asyncProperty(
					fc.constantFrom(
						'',
						'x-api-key: \r\n',
						'x-api-key: guess\r\n',
					),
					async (key_line) => {
						const body = bodies.single();
						const raw =
							'POST /mcp HTTP/1.1\r\nhost: fixture.test\r\n' +
							key_line +
							'content-length: ' +
							Buffer.byteLength(body) +
							'\r\nconnection: close\r\n\r\n' +
							body;
						const status = await new Promise<number>((resolve) => {
							const socket = connect({
								port: keyless_port,
								host: '127.0.0.1',
							});
							let text = '';
							socket.on('data', (data) => (text += data));
							socket.on('error', () => {});
							socket.on('close', () =>
								resolve(
									Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0),
								),
							);
							socket.on('connect', () => socket.write(raw));
						});
						expect(status).toBe(401);
					},
				),
				{ numRuns: 15 },
			);
		} finally {
			keyless.closeAllConnections();
			await new Promise<void>((resolve) =>
				keyless.close(() => resolve()),
			);
		}
	}, 60_000);

	it('refuses a body of any size over the cap, however it is framed, and never reads on', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: MAX_BODY - 3, max: MAX_BODY + 400 }),
				fc.constantFrom('length', 'chunked'),
				async (size, framing) => {
					const body = padded(size);
					const head =
						'POST /mcp HTTP/1.1\r\nhost: fixture.test\r\nx-api-key: ' +
						KEY +
						'\r\ncontent-type: application/json\r\nconnection: close\r\n';
					const raw =
						framing === 'length'
							? head +
								'content-length: ' +
								Buffer.byteLength(body) +
								'\r\n\r\n' +
								body
							: head +
								'transfer-encoding: chunked\r\n\r\n' +
								Buffer.byteLength(body).toString(16) +
								'\r\n' +
								body +
								'\r\n0\r\n\r\n';
					const before = hits;
					const status = await exchange(raw);
					const fits = Buffer.byteLength(body) <= MAX_BODY;
					expect(hits - before).toBe(fits ? 1 : 0);
					expect(status).toBe(fits ? 200 : 413);
				},
			),
			{ numRuns: 60 },
		);
	}, 60_000);
});
