import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { BuildInfo } from './build_info.js';

type GitRunner = (args: string[]) => string;

const run_git =
	(root: URL): GitRunner =>
	(args) =>
		execFileSync('git', args, {
			cwd: fileURLToPath(root),
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 5_000,
		});

/**
 * Build-time only (vite.config.ts): the package version and, when the
 * checkout is a Git work tree, its short commit. Untracked files such
 * as dist.bak-* do not mark a build dirty.
 */
export const build_identity = (
	root: URL,
	git: GitRunner = run_git(root),
): BuildInfo => {
	const { name, version } = JSON.parse(
		readFileSync(new URL('package.json', root), 'utf8'),
	) as { name: string; version: string };
	let commit: string | null = null;
	try {
		commit = git(['rev-parse', '--short', 'HEAD']).trim() || null;
		if (
			commit &&
			git(['status', '--porcelain', '--untracked-files=no']).trim()
		)
			commit += '-dirty';
	} catch {
		commit = null;
	}
	return { name, version, commit };
};
