import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	create_guard_server,
	default_guard_config,
	type GuardConfig,
} from './http_guard.js';

// The guard in front of the real patched mcp-proxy, loopback only.

const require_proxy = createRequire(import.meta.resolve('mcp-proxy'));
const proxy_root = dirname(
	dirname(require_proxy.resolve('mcp-proxy')),
);
const proxy_cli = join(proxy_root, 'dist/bin/mcp-proxy.mjs');
const key = 'fixture-key';

const line_fixture = `
import {createInterface} from 'node:readline';
createInterface({input: process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  let result = {};
  if (m.method === 'initialize') result = {protocolVersion: '2025-11-25', serverInfo: {name: 'fx', version: '1'}, capabilities: {tools: {}, resources: {}}};
  if (m.method === 'tools/list') result = {tools: []};
  process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: m.id, result}) + '\\n');
});`;

// Same stdio stack as production: tmcp McpServer + patched transport.
const tmcp_fixture = `
import { McpServer } from 'tmcp';
import { StdioTransport } from '@tmcp/transport-stdio';
const server = new McpServer({name:'fx',version:'1'}, {capabilities:{tools:{}}});
server.tool({name:'echo',description:'fx'}, () => ({content:[{type:'text',text:'ok'}]}));
new StdioTransport(server).listen();
`;

const free_port = async () => {
	const probe = createServer();
	probe.listen(0, '127.0.0.1');
	await once(probe, 'listening');
	const port = (probe.address() as AddressInfo).port;
	await new Promise<void>((resolve) => probe.close(() => resolve()));
	return port;
};

const start_proxy = async (fixture: string, extra: string[] = []) => {
	const port = await free_port();
	const child = spawn(
		process.execPath,
		[
			proxy_cli,
			'--host',
			'127.0.0.1',
			'--port',
			String(port),
			'--stateless',
			'--server',
			'stream',
			'--no-eventStore',
			...extra,
			'--',
			process.execPath,
			'--input-type=module',
			'-e',
			fixture,
		],
		{
			cwd: process.cwd(),
			env: { PATH: process.env.PATH, MCP_PROXY_API_KEY: key },
			stdio: 'ignore',
		},
	);
	for (let i = 0; i < 80; i++) {
		const ready = await fetch(`http://127.0.0.1:${port}/ready`, {
			signal: AbortSignal.timeout(500),
		})
			.then((response) => response.ok)
			.catch(() => false);
		if (ready) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return { port, child };
};

const start_guard = async (
	upstream_port: number,
	overrides: Partial<GuardConfig> = {},
) => {
	// fetch() cannot set Host, so allow the guard's own loopback address.
	const port = await free_port();
	const guard = create_guard_server(
		default_guard_config({
			allowed_hosts: ['fixture.test', `127.0.0.1:${port}`],
			api_key: key,
			upstream_port,
			...overrides,
		}),
	);
	guard.listen(port, '127.0.0.1');
	await once(guard, 'listening');
	return { guard, port };
};

const stop = async (
	guard: Server | undefined,
	child?: ChildProcess,
) => {
	guard?.closeAllConnections();
	await new Promise<void>((resolve) =>
		guard ? guard.close(() => resolve()) : resolve(),
	);
	child?.kill('SIGKILL');
};

const get = (port: number, path: string) =>
	new Promise<number>((resolve, reject) => {
		const req = request(
			{
				host: '127.0.0.1',
				port,
				path,
				headers: { host: 'fixture.test' },
			},
			(res) => {
				res.resume();
				res.on('end', () => resolve(res.statusCode!));
			},
		);
		req.on('error', reject);
		req.end();
	});

const meta = {
	'io.modelcontextprotocol/protocolVersion': '2026-07-28',
	'io.modelcontextprotocol/clientInfo': {
		name: 'edge',
		version: '1',
	},
	'io.modelcontextprotocol/clientCapabilities': {},
};
const modern = (
	port: number,
	id: number,
	method: string,
	params: Record<string, unknown>,
	signal?: AbortSignal,
) =>
	fetch(`http://127.0.0.1:${port}/mcp`, {
		method: 'POST',
		signal,
		headers: {
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
			'x-api-key': key,
			'mcp-method': method,
			'mcp-protocol-version': '2026-07-28',
		},
		body: JSON.stringify({
			jsonrpc: '2.0',
			id,
			method,
			params: { ...params, _meta: meta },
		}),
	});

describe('guard and the real proxy', () => {
	let proxy: Awaited<ReturnType<typeof start_proxy>>;
	beforeAll(async () => {
		proxy = await start_proxy(line_fixture);
	}, 20_000);
	afterAll(() => {
		proxy?.child.kill('SIGKILL');
	});

	it('answers /ping and /ready with a query string (L4)', async () => {
		const { guard, port } = await start_guard(proxy.port);
		try {
			for (const path of [
				'/ping',
				'/ping?x=1',
				'/ready',
				'/ready?x=1',
			])
				expect(await get(port, path), path).toBe(200);
		} finally {
			await stop(guard);
		}
	});

	it('keeps work capacity while a listen stream is open (L2)', async () => {
		const { guard, port } = await start_guard(proxy.port, {
			max_inflight_requests: 1,
		});
		const controller = new AbortController();
		try {
			const listen = await modern(
				port,
				1,
				'subscriptions/listen',
				{ notifications: { toolsListChanged: true } },
				controller.signal,
			);
			expect(listen.status).toBe(200);
			const reader = listen.body!.getReader();
			await reader.read();
			// The only work slot is still free while the stream is open.
			const list = await modern(port, 2, 'tools/list', {});
			expect(list.status).toBe(200);
			expect((await list.json()).result).toMatchObject({ tools: [] });
		} finally {
			controller.abort();
			await stop(guard);
		}
	}, 20_000);
});

describe('4 MiB body cap versus the stdio frame cap', () => {
	it('a body at the guard limit does not take the chain down', async () => {
		const limit = 4 * 1024 * 1024;
		const { port: upstream_port, child } = await start_proxy(
			tmcp_fixture,
			['--maxBodySize', String(limit)],
		);
		let guard: Server | undefined;
		try {
			const started = await start_guard(upstream_port);
			guard = started.guard;
			const head =
				'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","arguments":{"pad":"';
			const tail = '"}}}';
			const body =
				head + 'x'.repeat(limit - head.length - tail.length) + tail;
			expect(Buffer.byteLength(body)).toBe(limit);
			const response = await fetch(
				`http://127.0.0.1:${started.port}/mcp`,
				{
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						accept: 'application/json, text/event-stream',
						'x-api-key': key,
						'mcp-protocol-version': '2025-11-25',
					},
					body,
					signal: AbortSignal.timeout(10_000),
				},
			);
			await response.text();
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(child.exitCode).toBe(null);
		} finally {
			await stop(guard, child);
		}
	}, 40_000);
});
