import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { wait_for_ready } from './http_guard.js';

// Cold-start regressions for src/guard.ts: the guard becomes ready
// soon after the proxy does, and it spawns the proxy before it loads
// node:http. Loopback, port 0 only.

describe('wait_for_ready probe pause', () => {
	it('notices a proxy that turns ready after eight refusals within 600 ms', async () => {
		let answers = 0;
		const proxy = createServer((_req, res) => {
			res.writeHead(++answers <= 8 ? 503 : 200).end();
		});
		proxy.listen(0, '127.0.0.1');
		await once(proxy, 'listening');
		const port = (proxy.address() as AddressInfo).port;
		try {
			const started = performance.now();
			await wait_for_ready('127.0.0.1', port, '/ready', 5000);
			const elapsed = performance.now() - started;
			expect(answers).toBe(9);
			// Eight pauses of the former 100 ms alone take 800 ms; the
			// short pause takes about 160 ms plus the probes.
			expect(elapsed).toBeLessThan(600);
		} finally {
			proxy.closeAllConnections();
			await new Promise<void>((resolve) =>
				proxy.close(() => resolve()),
			);
		}
	});
});

describe('guard start-up load order', () => {
	it('loads nothing from node:http before the proxy is spawned', () => {
		// The modules guard.ts imports statically are the ones that run
		// before the spawn. node:http (with http2 and crypto behind
		// it) takes about 35 ms to load, so it belongs after the spawn.
		const hooks = `
import {registerHooks} from 'node:module';
registerHooks({resolve(specifier, context, next) {
  try { return next(specifier, context); }
  catch (error) {
    if (!specifier.startsWith('.') || !specifier.endsWith('.js')) throw error;
    return next(specifier.slice(0, -3) + '.ts', context);
  }
}});`;
		const before_spawn = [
			'./guard_preflight.ts',
			'../guard_env.ts',
			'../guard_memory.ts',
			'../error_reports.ts',
		].map((path) => fileURLToPath(new URL(path, import.meta.url)));
		const script =
			'await Promise.all(process.argv.slice(1).map((p) => import(p)));' +
			'console.log(JSON.stringify(process.moduleLoadList.filter((name) => /^NativeModule (http|https|http2|_http_server|crypto)$/.test(name))));';
		const result = spawnSync(
			process.execPath,
			[
				'--disable-warning=ExperimentalWarning',
				'--import',
				`data:text/javascript,${encodeURIComponent(hooks)}`,
				'--input-type=module',
				'-e',
				script,
				...before_spawn,
			],
			{ encoding: 'utf8' },
		);
		expect(result.stderr).toBe('');
		expect(result.status).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual([]);
	});

	it('imports only those modules statically in guard.ts', () => {
		// The test above loads the modules guard.ts imports statically;
		// this one keeps that list honest, so a static import of
		// http_guard.js (which loads node:http) fails here.
		const source = readFileSync(
			fileURLToPath(new URL('../guard.ts', import.meta.url)),
			'utf8',
		);
		const statics = [
			...source.matchAll(
				/^import\s[^;]*?from\s+'([^']+)'|^import\s+'([^']+)'/gm,
			),
		].map((match) => match[1] ?? match[2]);
		expect(statics.length).toBeGreaterThan(0);
		for (const specifier of statics) {
			expect(specifier).not.toMatch(/^node:(https?|http2|crypto)$/);
			if (specifier.startsWith('.')) {
				expect([
					'./server/guard_preflight.js',
					'./guard_env.js',
					'./guard_memory.js',
					'./error_reports.js',
				]).toContain(specifier);
			}
		}
	});
});
