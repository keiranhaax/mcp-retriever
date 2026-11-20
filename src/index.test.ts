import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// Runs src/index.ts itself with its .js imports resolved to the .ts
// sources. The server module is replaced by a probe that prints the
// environment names visible when it is imported, then exits.
const probe = [
	"import { writeSync } from 'node:fs';",
	'const names = Object.keys(process.env).sort();',
	"writeSync(2, 'SERVER_ENV ' + JSON.stringify(names) + '\\n');",
	'process.exit(0);',
].join('\n');
const hooks = `
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) {
      if (!specifier.startsWith('.') || !specifier.endsWith('.js')) throw error;
      return next(specifier.slice(0, -3) + '.ts', context);
    }
  },
  load(url, context, next) {
    if (!url.endsWith('/server/create_server.ts')) return next(url, context);
    return { format: 'module', shortCircuit: true, source: ${JSON.stringify(probe)} };
  },
});`;

it('drops both edge keys before the server module is imported', async () => {
	const home = mkdtempSync(join(tmpdir(), 'retriever-index-env-'));
	try {
		const child = spawn(
			process.execPath,
			[
				'--disable-warning=ExperimentalWarning',
				'--import',
				`data:text/javascript,${encodeURIComponent(hooks)}`,
				fileURLToPath(new URL('./index.ts', import.meta.url)),
			],
			{
				env: {
					PATH: process.env.PATH,
					HOME: home,
					RETRIEVER_CREDENTIALS_FILE: 'none',
					// What the proxy hands the stdio server.
					MCP_PROXY_API_KEY: 'proxy-fixture-key',
					// Should an older guard or a hand-run start pass it on.
					MCP_API_KEY: 'edge-fixture-key',
					TAVILY_API_KEY: 'tavily-fixture-key',
				},
				stdio: ['ignore', 'pipe', 'pipe'],
			},
		);
		let stderr = '';
		child.stderr.on('data', (data) => (stderr += data));
		const [code] = (await once(child, 'exit')) as [number | null];
		expect(code, stderr).toBe(0);
		const line = stderr
			.split('\n')
			.find((text) => text.startsWith('SERVER_ENV '));
		expect(line, stderr).toBeDefined();
		const names = JSON.parse(line!.slice('SERVER_ENV '.length));
		expect(names).toContain('TAVILY_API_KEY');
		expect(names).not.toContain('MCP_PROXY_API_KEY');
		expect(names).not.toContain('MCP_API_KEY');
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}, 15_000);
