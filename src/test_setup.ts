import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach } from 'vitest';

// Vitest setup (vite.config.ts): unless the run or a test names its own
// RETRIEVER_RESULT_DIR, every test file gets a private temporary one, so
// no test reaches the live store under ~/.cache/mcp-retriever. Several
// tests delete the variable when they finish, so it is restored around
// every test as well.
const directory = mkdtempSync(
	join(tmpdir(), 'retriever-test-results-'),
);
const ensure_result_dir = () => {
	if (!process.env.RETRIEVER_RESULT_DIR)
		process.env.RETRIEVER_RESULT_DIR = directory;
};

ensure_result_dir();
beforeEach(ensure_result_dir);
afterEach(ensure_result_dir);
afterAll(() => {
	if (process.env.RETRIEVER_RESULT_DIR === directory)
		delete process.env.RETRIEVER_RESULT_DIR;
	rmSync(directory, { recursive: true, force: true });
});
