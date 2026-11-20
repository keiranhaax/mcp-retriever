import { once } from 'node:events';
import {
	Agent,
	createServer,
	request,
	type IncomingHttpHeaders,
	type Server,
} from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
	create_guard_server,
	default_guard_config,
	type GuardConfig,
} from './http_guard.js';

// Edge regressions from the 2026-11-15 audit. Loopback, port 0 only.

const listen = async (server: Server) => {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return (server.address() as AddressInfo).port;
};
const stop = async (server: Server) => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
};
const sleep = (ms: number) =>
	new Promise((resolve) => setTimeout(resolve, ms));
const connections = (server: Server) =>
	new Promise<number>((resolve) =>
		server.getConnections((_error, count) => resolve(count ?? -1)),
	);
const guard_for = (overrides: Partial<GuardConfig>) =>
	create_guard_server(
		default_guard_config({
			allowed_hosts: ['fixture.test'],
			api_key: 'fixture-key',
			...overrides,
		}),
	);

// A hostile peer: sends a partial request (or nothing), reads whatever
// the server says, and never closes its own side.
const hostile = (port: number, bytes?: string) => {
	const socket = connect({
		port,
		host: '127.0.0.1',
		allowHalfOpen: true,
	});
	let received = '';
	let ended = false;
	socket.on('data', (data) => (received += data));
	socket.on('error', () => {});
	socket.on('end', () => (ended = true));
	socket.on('connect', () => {
		if (bytes) socket.write(bytes);
	});
	return {
		socket,
		received: () => received,
		ended: () => ended,
	};
};

interface Reply {
	status: number;
	headers: IncomingHttpHeaders;
	body: string;
}
const send = (
	port: number,
	options: {
		path?: string;
		method?: string;
		body?: string;
		headers?: Record<string, string | number>;
		agent?: Agent;
	} = {},
) =>
	new Promise<Reply>((resolve, reject) => {
		const method = options.method ?? 'POST';
		const body = options.body ?? '';
		const req = request(
			{
				host: '127.0.0.1',
				port,
				path: options.path ?? '/mcp',
				method,
				agent: options.agent ?? false,
				headers: {
					host: 'fixture.test',
					'x-api-key': 'fixture-key',
					...(method === 'POST'
						? { 'content-length': Buffer.byteLength(body) }
						: {}),
					...options.headers,
				},
			},
			(res) => {
				let text = '';
				res.on('data', (data) => (text += data));
				res.on('end', () =>
					resolve({
						status: res.statusCode!,
						headers: res.headers,
						body: text,
					}),
				);
			},
		);
		req.on('error', reject);
		req.end(method === 'POST' ? body : undefined);
	});

describe('B22: connection reaping', () => {
	it('uses a deliberate header timeout and no total request timeout', () => {
		const guard = guard_for({});
		expect(guard.headersTimeout).toBe(15_000);
		expect(guard.requestTimeout).toBe(0);
	});

	it('frees the slots of silent and slow-header peers that never close', async () => {
		const guard = guard_for({
			max_connections: 5,
			headers_timeout_ms: 300,
		});
		const port = await listen(guard);
		const peers = [
			hostile(port),
			hostile(port, 'POST /mcp HTTP/1.1\r\nhost: fixture.test\r\n'),
		];
		try {
			await sleep(1200);
			expect(await connections(guard)).toBe(0);
			for (const peer of peers) {
				expect(peer.received()).toMatch(/^HTTP\/1\.1 408 /);
				expect(peer.ended()).toBe(true);
			}
		} finally {
			for (const peer of peers) peer.socket.destroy();
			await stop(guard);
		}
	});

	it('destroys a malformed-request peer after the 400', async () => {
		const guard = guard_for({});
		const port = await listen(guard);
		const peer = hostile(port, 'NOT HTTP AT ALL\r\n\r\n');
		try {
			await sleep(300);
			expect(peer.received()).toMatch(/^HTTP\/1\.1 400 /);
			expect(peer.ended()).toBe(true);
			expect(await connections(guard)).toBe(0);
		} finally {
			peer.socket.destroy();
			await stop(guard);
		}
	});

	it('still streams a response that outlasts the header timeout', async () => {
		const upstream = createServer((req, res) => {
			req.resume();
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			let sent = 0;
			const timer = setInterval(() => {
				res.write(`data: ${sent}\n\n`);
				if (++sent === 6) {
					clearInterval(timer);
					res.end();
				}
			}, 150);
		});
		const upstream_port = await listen(upstream);
		const guard = guard_for({
			upstream_port,
			headers_timeout_ms: 200,
		});
		const port = await listen(guard);
		try {
			const reply = await send(port, {
				body: '{"jsonrpc":"2.0","id":1,"method":"tools/call"}',
			});
			expect(reply.status).toBe(200);
			expect(reply.body.match(/^data: /gm)).toHaveLength(6);
		} finally {
			await stop(guard);
			await stop(upstream);
		}
	});
});

// One raw HTTP/1.1 exchange that leaves the socket open afterwards.
const exchange = (
	socket: ReturnType<typeof connect>,
	bytes: string,
) =>
	new Promise<string>((resolve) => {
		let text = '';
		const on_data = (data: Buffer) => {
			text += data;
			if (/\r\n\r\n[\s\S]*pong$/.test(text)) {
				socket.off('data', on_data);
				resolve(text);
			}
		};
		socket.on('data', on_data);
		socket.write(bytes);
	});

describe('L1: hop-by-hop headers and keep-alive', () => {
	const upstream_with_hop_headers = () =>
		createServer((req, res) => {
			req.resume();
			res.writeHead(200, {
				'content-type': 'text/plain',
				'content-length': 4,
				connection: 'keep-alive, x-upstream-hop',
				'keep-alive': 'timeout=300',
				'x-upstream-hop': 'internal',
				'proxy-authenticate': 'Basic realm="upstream"',
				upgrade: 'h2c',
			});
			res.end('pong');
		});

	it('keeps idle connections longer than the two-minute Caddy pool', () => {
		expect(guard_for({}).keepAliveTimeout).toBeGreaterThan(120_000);
	});

	it('strips upstream hop-by-hop headers and advertises its own window', async () => {
		const upstream = upstream_with_hop_headers();
		upstream.keepAliveTimeout = 300_000;
		const upstream_port = await listen(upstream);
		const guard = guard_for({ upstream_port });
		const port = await listen(guard);
		const agent = new Agent({ keepAlive: true });
		try {
			const reply = await send(port, { body: '{}', agent });
			expect(reply.status).toBe(200);
			expect(reply.body).toBe('pong');
			expect(reply.headers['keep-alive']).toBe('timeout=125');
			expect(reply.headers['connection']).toBe('keep-alive');
			expect(reply.headers['x-upstream-hop']).toBeUndefined();
			expect(reply.headers['proxy-authenticate']).toBeUndefined();
			expect(reply.headers['upgrade']).toBeUndefined();
		} finally {
			agent.destroy();
			await stop(guard);
			await stop(upstream);
		}
	});

	it('holds an idle authenticated connection for the keep-alive window only', async () => {
		const upstream = upstream_with_hop_headers();
		const upstream_port = await listen(upstream);
		const guard = guard_for({
			upstream_port,
			keep_alive_timeout_ms: 600,
		});
		const port = await listen(guard);
		const socket = connect({ port, host: '127.0.0.1' });
		let ended = false;
		socket.on('end', () => (ended = true));
		socket.on('error', () => {});
		try {
			await once(socket, 'connect');
			const request_bytes =
				'POST /mcp HTTP/1.1\r\nhost: fixture.test\r\n' +
				'x-api-key: fixture-key\r\ncontent-length: 2\r\n\r\n{}';
			await exchange(socket, request_bytes);
			await sleep(350);
			expect(ended).toBe(false);
			// Reusing the idle socket before the window ends still works.
			expect(await exchange(socket, request_bytes)).toMatch(
				/^HTTP\/1\.1 200 /,
			);
			// Node closes idle sockets about a second after the window.
			for (let waited = 0; !ended && waited < 3000; waited += 50)
				await sleep(50);
			expect(ended).toBe(true);
			expect(await connections(guard)).toBe(0);
		} finally {
			socket.destroy();
			await stop(guard);
			await stop(upstream);
		}
	});

	it('closes health probe connections so unauthenticated peers hold no idle slots', async () => {
		const upstream = upstream_with_hop_headers();
		const upstream_port = await listen(upstream);
		const guard = guard_for({ upstream_port });
		const port = await listen(guard);
		try {
			const agent = new Agent({ keepAlive: true });
			const reply = await send(port, {
				method: 'GET',
				path: '/ping',
				agent,
			});
			agent.destroy();
			expect(reply.status).toBe(200);
			expect(reply.headers['connection']).toBe('close');
			expect(reply.headers['keep-alive']).toBeUndefined();
		} finally {
			await stop(guard);
			await stop(upstream);
		}
	});
});

// Upstream that never answers: the first request keeps the only slot.
const saturate = async (overrides: Partial<GuardConfig> = {}) => {
	let started: () => void = () => {};
	const active = new Promise<void>((resolve) => (started = resolve));
	const upstream = createServer((req, res) => {
		let body = '';
		req.on('data', (data) => (body += data));
		req.on('end', () => {
			if (body.includes('notifications/cancelled'))
				res.writeHead(202).end();
			else started();
		});
	});
	const upstream_port = await listen(upstream);
	const guard = guard_for({
		upstream_port,
		max_inflight_requests: 1,
		...overrides,
	});
	const port = await listen(guard);
	const body = '{"jsonrpc":"2.0","id":1,"method":"tools/call"}';
	const busy = request({
		host: '127.0.0.1',
		port,
		method: 'POST',
		path: '/mcp',
		headers: {
			host: 'fixture.test',
			'x-api-key': 'fixture-key',
			'content-length': Buffer.byteLength(body),
		},
	});
	busy.on('error', () => {});
	busy.end(body);
	await active;
	return {
		port,
		close: async () => {
			busy.destroy();
			await stop(guard);
			await stop(upstream);
		},
	};
};

describe('L3: a saturated guard answers 429', () => {
	it('throttles a large tool call instead of answering 413', async () => {
		const { port, close } = await saturate();
		try {
			const big = JSON.stringify({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: {
					name: 'web_extract',
					arguments: { pad: 'u'.repeat(9000) },
				},
			});
			const reply = await send(port, { body: big });
			expect(reply.status).toBe(429);
			expect(reply.headers['retry-after']).toBe('1');
		} finally {
			await close();
		}
	});

	it('decides on the declared length before reading any body', async () => {
		const { port, close } = await saturate();
		const peer = hostile(
			port,
			'POST /mcp HTTP/1.1\r\nhost: fixture.test\r\n' +
				'x-api-key: fixture-key\r\ncontent-length: 9000\r\n\r\n',
		);
		try {
			await sleep(200);
			expect(peer.received()).toMatch(/^HTTP\/1\.1 429 /);
			expect(peer.received()).toMatch(/retry-after: 1/i);
		} finally {
			peer.socket.destroy();
			await close();
		}
	});

	it('throttles a slow chunked upload instead of answering 408', async () => {
		const { port, close } = await saturate();
		const peer = hostile(
			port,
			'POST /mcp HTTP/1.1\r\nhost: fixture.test\r\n' +
				'x-api-key: fixture-key\r\ntransfer-encoding: chunked\r\n\r\n' +
				'5\r\n{"jso\r\n',
		);
		try {
			await sleep(1500);
			expect(peer.received()).toMatch(/^HTTP\/1\.1 429 /);
		} finally {
			peer.socket.destroy();
			await close();
		}
	});

	it('still forwards a small cancellation while saturated', async () => {
		const { port, close } = await saturate();
		try {
			const reply = await send(port, {
				body: JSON.stringify({
					jsonrpc: '2.0',
					method: 'notifications/cancelled',
					params: { requestId: 1 },
				}),
			});
			expect(reply.status).toBe(202);
		} finally {
			await close();
		}
	});
});

describe('L2: listen streams have their own lane', () => {
	// Holds an SSE stream open for listen requests and answers anything
	// else at once, like the proxy does for subscriptions/listen.
	const listen_upstream = () => {
		let forwarded: string[] = [];
		const server = createServer((req, res) => {
			let body = '';
			req.on('data', (data) => (body += data));
			req.on('end', () => {
				const method = JSON.parse(body).method as string;
				forwarded.push(method);
				if (method === 'subscriptions/listen') {
					res.writeHead(200, { 'content-type': 'text/event-stream' });
					res.write('event: message\ndata: {}\n\n');
					return;
				}
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end('{"jsonrpc":"2.0","id":2,"result":{}}');
			});
		});
		return {
			server,
			forwarded: () => forwarded,
			reset: () => (forwarded = []),
		};
	};
	const open_listen = (
		port: number,
		id: number,
		method = 'subscriptions/listen',
	) =>
		new Promise<{ status: number; close: () => void }>(
			(resolve, reject) => {
				const body = JSON.stringify({
					jsonrpc: '2.0',
					id,
					method,
					params: { notifications: { toolsListChanged: true } },
				});
				const req = request(
					{
						host: '127.0.0.1',
						port,
						method: 'POST',
						path: '/mcp',
						agent: false,
						headers: {
							host: 'fixture.test',
							'x-api-key': 'fixture-key',
							'mcp-method': 'subscriptions/listen',
							'mcp-protocol-version': '2026-07-28',
							'content-length': Buffer.byteLength(body),
						},
					},
					(res) => {
						res.on('data', () => {});
						res.on('error', () => {});
						resolve({
							status: res.statusCode!,
							close: () => req.destroy(),
						});
					},
				);
				req.on('error', reject);
				req.end(body);
			},
		);

	it('does not spend a work slot on an open listen stream', async () => {
		const upstream = listen_upstream();
		const upstream_port = await listen(upstream.server);
		const guard = guard_for({
			upstream_port,
			max_inflight_requests: 1,
			max_listen_streams: 2,
		});
		const port = await listen(guard);
		const streams: Array<{ close: () => void }> = [];
		try {
			const first = await open_listen(port, 1);
			streams.push(first);
			expect(first.status).toBe(200);
			const ping = await send(port, {
				body: '{"jsonrpc":"2.0","id":2,"method":"ping"}',
			});
			expect(ping.status).toBe(200);
			const second = await open_listen(port, 3);
			streams.push(second);
			expect(second.status).toBe(200);
			// The lane itself is bounded.
			const third = await open_listen(port, 4);
			streams.push(third);
			expect(third.status).toBe(429);
			first.close();
			await sleep(100);
			const again = await open_listen(port, 5);
			streams.push(again);
			expect(again.status).toBe(200);
		} finally {
			for (const stream of streams) stream.close();
			await stop(guard);
			upstream.server.closeAllConnections();
			await stop(upstream.server);
		}
	});

	it('refuses a listen header on another method without forwarding it', async () => {
		const upstream = listen_upstream();
		const upstream_port = await listen(upstream.server);
		const guard = guard_for({ upstream_port });
		const port = await listen(guard);
		try {
			const smuggled = await open_listen(port, 6, 'tools/call');
			expect(smuggled.status).toBe(400);
			expect(upstream.forwarded()).toEqual([]);
		} finally {
			await stop(guard);
			await stop(upstream.server);
		}
	});

	const listen_head = (length: number) =>
		'POST /mcp HTTP/1.1\r\nhost: fixture.test\r\n' +
		'x-api-key: fixture-key\r\nmcp-method: subscriptions/listen\r\n' +
		`mcp-protocol-version: 2026-07-28\r\ncontent-length: ${length}\r\n\r\n`;

	it('refuses a listen body above the control bound without forwarding it', async () => {
		const upstream = listen_upstream();
		const upstream_port = await listen(upstream.server);
		const guard = guard_for({ upstream_port });
		const port = await listen(guard);
		try {
			const body = JSON.stringify({
				jsonrpc: '2.0',
				id: 7,
				method: 'subscriptions/listen',
				params: { pad: 'l'.repeat(9000) },
			});
			const peer = hostile(
				port,
				listen_head(Buffer.byteLength(body)) + body,
			);
			try {
				await sleep(300);
				expect(peer.received()).toMatch(/^HTTP\/1\.1 413 /);
				expect(upstream.forwarded()).toEqual([]);
			} finally {
				peer.socket.destroy();
			}
		} finally {
			await stop(guard);
			upstream.server.closeAllConnections();
			await stop(upstream.server);
		}
	});

	it('drops a slow listen body at the control read deadline', async () => {
		const guard = guard_for({});
		const port = await listen(guard);
		// Declares a small body, sends part of it, then stalls.
		const peer = hostile(port, listen_head(64) + '{"jsonrpc"');
		try {
			await sleep(1500);
			expect(peer.received()).toMatch(/^HTTP\/1\.1 408 /);
		} finally {
			peer.socket.destroy();
			await stop(guard);
		}
	});

	it('spends the listen rate before reading any body', async () => {
		const upstream = listen_upstream();
		const upstream_port = await listen(upstream.server);
		const guard = guard_for({
			upstream_port,
			rate_limit_requests: 1,
		});
		const port = await listen(guard);
		const streams: Array<{ close: () => void }> = [];
		// Headers only: a guard that reads first would wait for the body.
		let peer: ReturnType<typeof hostile> | undefined;
		try {
			const first = await open_listen(port, 8);
			streams.push(first);
			expect(first.status).toBe(200);
			peer = hostile(port, listen_head(64));
			await sleep(200);
			expect(peer.received()).toMatch(/^HTTP\/1\.1 429 /);
			expect(peer.received()).toMatch(/retry-after: \d+/i);
			expect(upstream.forwarded()).toEqual(['subscriptions/listen']);
		} finally {
			peer?.socket.destroy();
			for (const stream of streams) stream.close();
			await stop(guard);
			upstream.server.closeAllConnections();
			await stop(upstream.server);
		}
	});
});

describe('L4: health probes with a query string', () => {
	it('forwards only the path of /ping and /ready', async () => {
		const seen: string[] = [];
		// Like mcp-proxy: exact URL match, anything else needs the API key.
		const upstream = createServer((req, res) => {
			seen.push(req.url ?? '');
			req.resume();
			const health = req.url === '/ping' || req.url === '/ready';
			res.writeHead(health ? 200 : 401).end(health ? 'pong' : '');
		});
		const upstream_port = await listen(upstream);
		const guard = guard_for({ upstream_port });
		const port = await listen(guard);
		try {
			for (const path of ['/ping?x=1', '/ready?probe=caddy&t=1']) {
				const reply = await send(port, {
					method: 'GET',
					path,
					headers: { 'x-api-key': '' },
				});
				expect(reply.status, path).toBe(200);
			}
			expect(seen).toEqual(['/ping', '/ready']);
		} finally {
			await stop(guard);
			await stop(upstream);
		}
	});
});

describe('L1: request headers named in Connection', () => {
	it('still forwards the protocol version header a client names in Connection', async () => {
		const seen: Array<string | undefined> = [];
		const upstream = createServer((req, res) => {
			seen.push(req.headers['mcp-protocol-version'] as string);
			req.resume();
			res.end('{}');
		});
		const upstream_port = await listen(upstream);
		const guard = guard_for({ upstream_port });
		const port = await listen(guard);
		try {
			const reply = await send(port, {
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					method: 'tools/list',
					params: {
						_meta: {
							'io.modelcontextprotocol/protocolVersion': '2026-07-28',
						},
					},
				}),
				headers: {
					connection: 'mcp-protocol-version',
					'mcp-protocol-version': '2026-07-28',
				},
			});
			expect(reply.status).toBe(200);
			expect(seen).toEqual(['2026-07-28']);
		} finally {
			await stop(guard);
			await stop(upstream);
		}
	});
});
