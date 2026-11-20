import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import {
	createServer as create_tcp_server,
	type AddressInfo,
} from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	default_guard_config,
	default_work_limit,
	ensure_port_free,
	wait_for_ready,
} from './http_guard.js';
import { proxy_environment } from '../guard_env.js';

// Startup checks for src/guard.ts. Loopback, port 0 only.

const listen = async (
	server: Server | ReturnType<typeof create_tcp_server>,
) => {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return (server.address() as AddressInfo).port;
};
const close = (
	server: Server | ReturnType<typeof create_tcp_server>,
) => new Promise<void>((resolve) => server.close(() => resolve()));

describe('L5: the work lane matches the stdio admission limit', () => {
	it('defaults to the 16 requests the stdio server admits', () => {
		expect(default_guard_config().max_inflight_requests).toBe(16);
		expect(default_work_limit({})).toBe(16);
	});

	it('follows RETRIEVER_MAX_INFLIGHT when that is set', () => {
		expect(default_work_limit({ RETRIEVER_MAX_INFLIGHT: '40' })).toBe(
			40,
		);
		for (const raw of ['0', '257', 'x', '1.5'])
			expect(() =>
				default_work_limit({ RETRIEVER_MAX_INFLIGHT: raw }),
			).toThrow(/RETRIEVER_MAX_INFLIGHT/);
	});
});

describe('L6: upstream port and readiness', () => {
	it('reports a port that is already taken', async () => {
		const foreign = create_tcp_server();
		const port = await listen(foreign);
		try {
			await expect(
				ensure_port_free('127.0.0.1', port),
			).rejects.toThrow(/already in use/);
		} finally {
			await close(foreign);
		}
		await expect(
			ensure_port_free('127.0.0.1', port),
		).resolves.toBeUndefined();
	});

	it('does not take a bare TCP accept for readiness', async () => {
		// Accepts connections but never speaks HTTP.
		const sockets: Array<{ destroy: () => void }> = [];
		const silent = create_tcp_server((socket) => {
			sockets.push(socket);
			socket.on('error', () => {});
		});
		const port = await listen(silent);
		try {
			await expect(
				wait_for_ready('127.0.0.1', port, '/ready', 600),
			).rejects.toThrow(/did not become ready/);
		} finally {
			for (const socket of sockets) socket.destroy();
			await close(silent);
		}
	});

	it('waits for an HTTP 200 from /ready', async () => {
		let answers = 0;
		const seen: string[] = [];
		const proxy = createServer((req, res) => {
			seen.push(req.url ?? '');
			res.writeHead(++answers < 3 ? 503 : 200).end();
		});
		const port = await listen(proxy);
		try {
			await wait_for_ready('127.0.0.1', port, '/ready', 5000);
			expect(answers).toBe(3);
			expect(new Set(seen)).toEqual(new Set(['/ready']));
		} finally {
			proxy.closeAllConnections();
			await close(proxy);
		}
	});

	it('refuses to start the proxy on an occupied upstream port', async () => {
		const foreign = createServer((_req, res) => res.end('foreign'));
		const upstream_port = await listen(foreign);
		const probe = create_tcp_server();
		const listen_port = await listen(probe);
		await close(probe);
		// Run src/guard.ts itself: resolve its .js imports to the .ts sources.
		const hooks = `
import {registerHooks} from 'node:module';
registerHooks({resolve(specifier, context, next) {
  try { return next(specifier, context); }
  catch (error) {
    if (!specifier.startsWith('.') || !specifier.endsWith('.js')) throw error;
    return next(specifier.slice(0, -3) + '.ts', context);
  }
}});`;
		const child = spawn(
			process.execPath,
			[
				'--disable-warning=ExperimentalWarning',
				'--import',
				`data:text/javascript,${encodeURIComponent(hooks)}`,
				fileURLToPath(new URL('../guard.ts', import.meta.url)),
			],
			{
				env: {
					PATH: process.env.PATH,
					GUARD_LISTEN_HOST: '127.0.0.1',
					GUARD_LISTEN_PORT: String(listen_port),
					GUARD_UPSTREAM_PORT: String(upstream_port),
					GUARD_ALLOWED_HOSTS: 'fixture.test',
					MCP_API_KEY: 'fixture-key',
				},
				stdio: ['ignore', 'pipe', 'pipe'],
			},
		);
		let stderr = '';
		child.stderr.on('data', (data) => (stderr += data));
		try {
			const [code] = (await Promise.race([
				once(child, 'exit'),
				new Promise((resolve) =>
					setTimeout(() => resolve(['still running']), 8000),
				),
			])) as [number | string];
			expect(code, stderr).toBe(1);
			expect(stderr).toContain(
				`upstream port 127.0.0.1:${upstream_port} is already in use`,
			);
			expect(stderr).not.toContain('mcp-proxy exited');
			expect(stderr).not.toContain('guard listening');
		} finally {
			child.kill('SIGKILL');
			await close(foreign);
		}
	}, 15_000);
});

describe('C1: the proxy environment', () => {
	it('passes only identifier names, plus the proxy key', () => {
		const env = proxy_environment(
			{
				PATH: '/usr/bin',
				RETRIEVER_RESULT_DIR: '/tmp/results',
				'odd-name.secret': 'passes-through-fixture',
				'1LEADING_DIGIT': 'fixture',
				'with space': 'fixture',
				EMPTY: '',
			},
			'proxy-fixture-key',
		);
		expect(env).toEqual({
			PATH: '/usr/bin',
			RETRIEVER_RESULT_DIR: '/tmp/results',
			EMPTY: '',
			MCP_PROXY_API_KEY: 'proxy-fixture-key',
		});
	});

	it('withholds the edge key and every guard setting', () => {
		// The proxy reads only MCP_PROXY_* names and hands its whole
		// environment to the stdio server; neither needs these.
		const env = proxy_environment(
			{
				PATH: '/usr/bin',
				MCP_API_KEY: 'edge-fixture-key',
				GUARD_ALLOWED_HOSTS: 'fixture.test',
				GUARD_MAX_BODY_BYTES: '4194304',
				GUARD_MAX_TREE_RSS_MB: '1024',
				GUARDIAN: 'not-a-guard-setting',
				RETRIEVER_SPEND_CAPS: 'exa:daily:usd=1',
			},
			'proxy-fixture-key',
		);
		expect(env).toEqual({
			PATH: '/usr/bin',
			GUARDIAN: 'not-a-guard-setting',
			RETRIEVER_SPEND_CAPS: 'exa:daily:usd=1',
			MCP_PROXY_API_KEY: 'proxy-fixture-key',
		});
	});

	it('lets the proxy key win over an inherited one', () => {
		expect(
			proxy_environment(
				{ MCP_PROXY_API_KEY: 'inherited' },
				'proxy-fixture-key',
			),
		).toEqual({ MCP_PROXY_API_KEY: 'proxy-fixture-key' });
	});
});
