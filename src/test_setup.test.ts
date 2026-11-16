import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const vitest_entry = join(
	dirname(
		createRequire(import.meta.url).resolve('vitest/package.json'),
	),
	'vitest.mjs',
);

describe('L12: tests never reach the live result store', () => {
	it('gives the worker its own result directory', () => {
		const directory = process.env.RETRIEVER_RESULT_DIR;
		expect(directory).toBeTruthy();
		expect(directory).not.toContain(join('.cache', 'mcp-retriever'));
	});

	it('keeps HOME untouched for tests that set no result directory', () => {
		const home = mkdtempSync(join(tmpdir(), 'retriever-empty-home-'));
		try {
			// These two register result_read, which cleans the store up.
			const run = spawnSync(
				process.execPath,
				[
					vitest_entry,
					'run',
					'src/server/capability_groups.test.ts',
					'src/server/tools/context_dev.test.ts',
				],
				{
					cwd: root,
					env: { PATH: process.env.PATH, HOME: home, CI: 'true' },
					encoding: 'utf8',
					timeout: 60_000,
				},
			);
			expect(run.status, run.stdout + run.stderr).toBe(0);
			expect(existsSync(join(home, '.cache', 'mcp-retriever'))).toBe(
				false,
			);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}, 90_000);
});
