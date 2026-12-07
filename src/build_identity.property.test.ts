import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { build_identity } from './build_identity.js';
import { resolve_build_info, startup_line } from './build_info.js';

// Property tests for the identity a build carries (2684dc0): the name
// and version come from package.json, the commit is short and exact,
// "-dirty" means a tracked file changed and never an untracked one,
// and a checkout without Git, or a failing Git, gives no commit rather
// than a wrong one.

let directory: string;
let root: URL;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-build-prop-'));
	root = pathToFileURL(directory + '/');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const write_package = (name: string, version: string) =>
	writeFileSync(
		join(directory, 'package.json'),
		JSON.stringify({ name, version, other: { nested: [1] } }),
	);
const name = fc.stringMatching(
	/^(@[a-z]{1,6}\/)?[a-z][a-z0-9-]{0,12}$/,
);
const version = fc
	.tuple(
		fc.nat(99),
		fc.nat(99),
		fc.nat(99),
		fc.constantFrom('', '-beta.1', '-rc.2'),
	)
	.map(([a, b, c, tag]) => a + '.' + b + '.' + c + tag);
const short_sha = fc.stringMatching(/^[0-9a-f]{7,12}$/);
const status_lines = fc.array(
	fc.stringMatching(
		/^( M|M |A |D |R |\?\?) [a-z][a-z0-9_./-]{0,14}$/,
	),
	{ maxLength: 6 },
);

// What real git prints: untracked files appear in porcelain status unless asked not to.
const fake_git =
	(
		sha: string,
		tracked: string[],
		untracked: string[],
		seen: string[][] = [],
	) =>
	(args: string[]) => {
		seen.push(args);
		if (args[0] === 'rev-parse') return sha + '\n';
		if (args[0] === 'status')
			return [
				...tracked,
				...(args.includes('--untracked-files=no') ? [] : untracked),
			]
				.map((line) => line + '\n')
				.join('');
		throw new Error('unexpected git ' + args.join(' '));
	};

describe('build_identity', () => {
	it('takes the name and version from package.json and a trimmed short commit from git', () => {
		fc.assert(
			fc.property(
				name,
				version,
				short_sha,
				fc.constantFrom('', '\n', '  \n'),
				(package_name, package_version, sha, pad) => {
					write_package(package_name, package_version);
					const identity = build_identity(root, (args) =>
						args[0] === 'rev-parse' ? pad + sha + pad : pad,
					);
					expect(identity).toEqual({
						name: package_name,
						version: package_version,
						commit: sha,
					});
				},
			),
			{ numRuns: 60 },
		);
	});

	it('marks a build dirty exactly when a tracked file changed, whatever is untracked', () => {
		write_package('x', '1.0.0');
		fc.assert(
			fc.property(
				short_sha,
				status_lines,
				fc.array(
					fc.stringMatching(/^\?\? [a-z][a-z0-9_./-]{0,14}$/),
					{ maxLength: 6 },
				),
				(sha, tracked, untracked) => {
					const seen: string[][] = [];
					const identity = build_identity(
						root,
						fake_git(sha, tracked, untracked, seen),
					);
					expect(identity.commit).toBe(
						tracked.length ? sha + '-dirty' : sha,
					);
					// The status question excludes untracked files, so dist.bak-* cannot dirty a build.
					const status = seen.find((args) => args[0] === 'status')!;
					expect(status).toEqual([
						'status',
						'--porcelain',
						'--untracked-files=no',
					]);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('gives no commit, never a partial one, when git is missing or fails at either step', () => {
		write_package('x', '1.0.0');
		fc.assert(
			fc.property(
				short_sha,
				fc.constantFrom('rev-parse', 'status', 'both'),
				fc.constantFrom('', ' ', '\n'),
				(sha, failing, blank) => {
					const git = (args: string[]) => {
						if (failing === 'both' || args[0] === failing)
							throw new Error('git broke: ' + args[0]);
						if (args[0] === 'rev-parse') return sha;
						return blank;
					};
					expect(build_identity(root, git).commit).toBeNull();
					// An empty answer is no commit either, and does not reach the status step.
					const seen: string[][] = [];
					expect(
						build_identity(root, (args) => (seen.push(args), blank))
							.commit,
					).toBeNull();
					expect(seen.map((args) => args[0])).toEqual(['rev-parse']);
				},
			),
			{ numRuns: 60 },
		);
	});

	it('refuses a package.json it cannot read', () => {
		expect(() => build_identity(root, () => 'abc')).toThrow();
		writeFileSync(join(directory, 'package.json'), '{');
		expect(() => build_identity(root, () => 'abc')).toThrow();
	});
});

describe('resolve_build_info and startup_line', () => {
	it('prefers the embedded identity and falls back to package.json with no commit', () => {
		fc.assert(
			fc.property(
				name,
				version,
				fc.option(short_sha, { nil: null }),
				name,
				version,
				(
					embedded_name,
					embedded_version,
					commit,
					package_name,
					package_version,
				) => {
					const embedded = {
						name: embedded_name,
						version: embedded_version,
						commit,
					};
					let read = 0;
					const read_package = () => (
						read++,
						JSON.stringify({
							name: package_name,
							version: package_version,
							extra: 1,
						})
					);
					expect(resolve_build_info(embedded, read_package)).toBe(
						embedded,
					);
					expect(read).toBe(0);
					expect(resolve_build_info(undefined, read_package)).toEqual(
						{
							name: package_name,
							version: package_version,
							commit: null,
						},
					);
				},
			),
			{ numRuns: 60 },
		);
	});

	it('says the same three things on the startup line, with unknown when there is no commit', () => {
		fc.assert(
			fc.property(
				name,
				version,
				fc.option(short_sha, { nil: null }),
				fc.stringMatching(/^v[0-9]{1,2}\.[0-9]{1,2}\.[0-9]{1,2}$/),
				(package_name, package_version, commit, node_version) => {
					const line = startup_line(
						{ name: package_name, version: package_version, commit },
						node_version,
					);
					expect(line).toBe(
						package_name +
							' ' +
							package_version +
							' (commit ' +
							(commit ?? 'unknown') +
							') on Node.js ' +
							node_version,
					);
					expect(line).not.toContain('\n');
					expect(line).not.toContain('null');
					expect(line).not.toContain('undefined');
				},
			),
			{ numRuns: 60 },
		);
	});
});
