#!/usr/bin/env node

import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	default_work_limit,
	ensure_port_free,
	parse_guard_integer,
} from './server/guard_preflight.js';
import {
	flush_error_reports,
	report_error,
	start_error_reports,
} from './error_reports.js';
import { proxy_environment } from './guard_env.js';
import {
	parse_tree_rss_limit,
	start_tree_memory_watchdog,
} from './guard_memory.js';

/**
 * Production entrypoint for the Path A topology:
 *
 *   client -> http_guard (Tailscale IP) -> mcp-proxy (loopback)
 *          -> node dist/index.js (stdio)
 *
 * The guard owns the public socket and the strict edge checks; the
 * pinned proxy owns authentication and protocol translation. PM2 keeps
 * managing a single foreground process.
 */

const require_env = (name: string): string => {
	const value = process.env[name];
	if (!value) {
		console.error(`guard: missing required env ${name}`);
		process.exit(1);
	}
	return value;
};

const optional_port = (name: string, fallback: number): number => {
	const raw = process.env[name];
	if (!raw) return fallback;
	const port = Number(raw);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		console.error(`guard: ${name} must be an integer port`);
		process.exit(1);
	}
	return port;
};

const listen_host = require_env('GUARD_LISTEN_HOST');
require_env('GUARD_LISTEN_PORT');
const listen_port = optional_port('GUARD_LISTEN_PORT', 0);
const upstream_host = process.env.GUARD_UPSTREAM_HOST ?? '127.0.0.1';
const upstream_port = optional_port('GUARD_UPSTREAM_PORT', 8002);
const allowed_hosts = require_env('GUARD_ALLOWED_HOSTS')
	.split(',')
	.map((host) => host.trim().toLowerCase())
	.filter((host) => host.length > 0);
if (allowed_hosts.length === 0) {
	console.error(
		'guard: GUARD_ALLOWED_HOSTS must list at least one host',
	);
	process.exit(1);
}
const max_body_bytes = parse_guard_integer(
	process.env.GUARD_MAX_BODY_BYTES,
	4 * 1024 * 1024,
	'GUARD_MAX_BODY_BYTES',
);
const resource_settings = Object.fromEntries(
	[
		['max_connections', 'GUARD_MAX_CONNECTIONS', 256],
		[
			'max_inflight_requests',
			'GUARD_MAX_INFLIGHT_REQUESTS',
			default_work_limit(process.env),
		],
		['max_listen_streams', 'GUARD_MAX_LISTEN_STREAMS', 4],
		['rate_limit_requests', 'GUARD_RATE_LIMIT_REQUESTS', 600],
		['rate_limit_window_ms', 'GUARD_RATE_LIMIT_WINDOW_MS', 60_000],
		['body_read_timeout_ms', 'GUARD_BODY_READ_TIMEOUT_MS', 30_000],
	].map(([key, name, fallback]) => [
		key,
		parse_guard_integer(
			process.env[String(name)],
			Number(fallback),
			String(name),
			2_147_483_647,
		),
	]),
);
const api_key = require_env('MCP_API_KEY');
const tree_rss_limit = parse_tree_rss_limit(
	process.env.GUARD_MAX_TREE_RSS_MB,
);

// Resolve the proxy's real entry point through its package.json bin
// field; node_modules/.bin holds a shell shim under pnpm, which cannot
// be spawned through process.execPath.
const proxy_pkg_path = fileURLToPath(
	new URL('../node_modules/mcp-proxy/package.json', import.meta.url),
);
const proxy_pkg = JSON.parse(readFileSync(proxy_pkg_path, 'utf8'));
const proxy_bin = join(
	dirname(proxy_pkg_path),
	proxy_pkg.bin['mcp-proxy'],
);
const server_entry = fileURLToPath(
	new URL('./index.js', import.meta.url),
);

// A second proxy would fail to bind while an orphaned one (or another
// service) answered for it; refuse before spawning anything.
try {
	await ensure_port_free(upstream_host, upstream_port);
} catch (error) {
	console.error(`guard: ${(error as Error).message}`);
	// Nothing is running yet, so loading the SDK delays nothing.
	await start_error_reports();
	report_error(error);
	await flush_error_reports();
	process.exit(1);
}

const child: ChildProcess = spawn(
	process.execPath,
	[
		proxy_bin,
		'--host',
		upstream_host,
		'--port',
		String(upstream_port),
		'--stateless',
		'--server',
		'stream',
		'--no-eventStore',
		'--maxBodySize',
		String(max_body_bytes),
		'--',
		process.execPath,
		server_entry,
	],
	{
		stdio: ['ignore', 'inherit', 'inherit'],
		// The key travels via yargs' env prefix (MCP_PROXY_API_KEY ->
		// --apiKey) so it never appears in /proc/*/cmdline listings.
		env: proxy_environment(process.env, api_key),
	},
);

// Off unless SENTRY_DSN is set. Started after the spawn: the SDK takes
// about 200 ms to load, which then overlaps the proxy's start-up. The
// proxy and the stdio server start their own reports from the
// environment the guard hands them.
const error_reports = start_error_reports();

let child_exited = false;
// Set when the guard stops the tree itself; otherwise it exits with
// the proxy's code.
let exit_code: number | undefined;
child.on('exit', (code, signal) => {
	child_exited = true;
	console.error(
		`guard: mcp-proxy exited (code=${code}, signal=${signal}); shutting down`,
	);
	process.exit(exit_code ?? code ?? 1);
});

const shutdown = (signal: NodeJS.Signals) => {
	if (!child_exited) child.kill(signal);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('exit', () => {
	if (!child_exited) child.kill('SIGTERM');
});

// The HTTP edge is loaded only now: node:http alone takes about 35 ms
// to load and nothing needs it before the proxy is up, so its load
// overlaps the proxy's own start-up instead of delaying the spawn.
// Ready means the proxy answers /ready, which pings the stdio server.
import('./server/http_guard.js')
	.then(async (edge) => {
		await edge.wait_for_ready(
			upstream_host,
			upstream_port,
			'/ready',
			15_000,
		);
		return edge;
	})
	.then(({ create_guard_server, default_guard_config }) => {
		const server = create_guard_server(
			default_guard_config({
				upstream_host,
				upstream_port,
				allowed_hosts,
				max_body_bytes,
				api_key,
				...resource_settings,
			}),
		);
		server.listen(listen_port, listen_host, () => {
			console.error(
				`guard listening on ${listen_host}:${listen_port}, ` +
					`forwarding to ${upstream_host}:${upstream_port}`,
			);
		});
		const close_server = () => server.close();
		process.on('SIGINT', close_server);
		process.on('SIGTERM', close_server);
		start_tree_memory_watchdog({
			limit_bytes: tree_rss_limit,
			on_exceeded: (total_bytes) => {
				console.error(
					`guard: process tree resident memory ${Math.round(total_bytes / 1024 / 1024)} MiB exceeds GUARD_MAX_TREE_RSS_MB; shutting down for a restart`,
				);
				exit_code = 1;
				close_server();
				shutdown('SIGTERM');
				// A proxy that ignores SIGTERM must not hold the tree up.
				setTimeout(() => {
					if (!child_exited) child.kill('SIGKILL');
					process.exit(1);
				}, 10_000).unref();
			},
		});
	})
	.catch(async (error) => {
		console.error(`guard: ${error.message}`);
		await error_reports;
		report_error(error);
		await flush_error_reports();
		shutdown('SIGTERM');
		process.exit(1);
	});
