import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { write_json_config } from './clients.js';

// Pass-through, so a test can make one rename fail.
vi.mock('node:fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs')>();
	return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), 'retriever-clients-write-test-'));
});

afterEach(() => {
	vi.mocked(renameSync).mockClear();
	rmSync(home, { recursive: true, force: true });
});

describe('write_json_config when the rename fails', () => {
	it('keeps the old config and removes its temporary file', () => {
		const path = join(home, 'mcp.json');
		const before = JSON.stringify({ mcpServers: {} });
		writeFileSync(path, before);
		vi.mocked(renameSync).mockImplementationOnce(() => {
			throw new Error('rename failed');
		});
		expect(() =>
			write_json_config(path, {
				command: 'node',
				args: ['/opt/app/dist/index.js'],
			}),
		).toThrow('rename failed');
		expect(vi.mocked(renameSync)).toHaveBeenCalledTimes(1);
		expect(readFileSync(path, 'utf8')).toBe(before);
		expect(readdirSync(home).sort()).toEqual([
			'mcp.json',
			'mcp.json.bak',
		]);
	});
});
