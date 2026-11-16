import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	build_info,
	resolve_build_info,
	startup_line,
} from './build_info.js';
import { build_identity } from './build_identity.js';

const fixture_root = (version: string) => {
	const directory = mkdtempSync(join(tmpdir(), 'retriever-build-'));
	writeFileSync(
		join(directory, 'package.json'),
		JSON.stringify({ name: 'mcp-retriever', version }),
	);
	return directory;
};

describe('B23: build identity', () => {
	it('prefers the identity embedded at build time over package.json', () => {
		let read = false;
		const info = resolve_build_info(
			{ name: 'mcp-retriever', version: '0.0.24', commit: 'abc1234' },
			() => {
				read = true;
				return '{"name":"mcp-retriever","version":"0.0.25"}';
			},
		);
		expect(info).toEqual({
			name: 'mcp-retriever',
			version: '0.0.24',
			commit: 'abc1234',
		});
		expect(read).toBe(false);
	});

	it('falls back to package.json when running from source', () => {
		const info = resolve_build_info(
			undefined,
			() => '{"name":"mcp-retriever","version":"0.0.25"}',
		);
		expect(info).toEqual({
			name: 'mcp-retriever',
			version: '0.0.25',
			commit: null,
		});
		expect(build_info.name).toBe('mcp-retriever');
		expect(build_info.version).toMatch(/^\d+\.\d+\.\d+/);
	});

	it('records the package version and short commit for the bundle', () => {
		const root = fixture_root('1.2.3');
		const calls: string[][] = [];
		try {
			const git = (args: string[]) => {
				calls.push(args);
				return args[0] === 'rev-parse' ? 'abc1234\n' : '';
			};
			expect(build_identity(pathToFileURL(`${root}/`), git)).toEqual({
				name: 'mcp-retriever',
				version: '1.2.3',
				commit: 'abc1234',
			});
			expect(calls[0]).toEqual(['rev-parse', '--short', 'HEAD']);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('marks a build from modified tracked files and copes without git', () => {
		const root = fixture_root('1.2.3');
		try {
			const dirty = (args: string[]) =>
				args[0] === 'rev-parse' ? 'abc1234' : ' M src/index.ts\n';
			expect(
				build_identity(pathToFileURL(`${root}/`), dirty).commit,
			).toBe('abc1234-dirty');
			const missing = () => {
				throw new Error('git: not a repository');
			};
			expect(
				build_identity(pathToFileURL(`${root}/`), missing).commit,
			).toBeNull();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('prints name, version, commit and Node.js version in one line', () => {
		expect(
			startup_line(
				{
					name: 'mcp-retriever',
					version: '0.0.25',
					commit: 'abc1234',
				},
				'v26.13.0',
			),
		).toBe(
			'mcp-retriever 0.0.25 (commit abc1234) on Node.js v26.13.0',
		);
		expect(
			startup_line(
				{ name: 'mcp-retriever', version: '0.0.25', commit: null },
				'v22.23.3',
			),
		).toBe(
			'mcp-retriever 0.0.25 (commit unknown) on Node.js v22.23.3',
		);
	});
});
