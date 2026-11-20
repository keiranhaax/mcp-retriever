import { spawnSync } from 'node:child_process';
import {
	mkdtempSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// A fake node: answers --version, records what it was started with,
// prints the group setting, and fails if a private variable leaked.
const fake_node = (version: string, record: string) =>
	[
		'#!/bin/bash',
		'set -euo pipefail',
		`if [[ "\${1:-}" == "--version" ]]; then printf '%s\\n' '${version}'; exit 0; fi`,
		`tr '\\0' '\\n' < /proc/$$/environ > '${record}.env'`,
		`printf '%s\\n' "$0" "$@" > '${record}.args'`,
		'if [[ -v RETRIEVER_TOOL_GROUPS ]]; then printf "set:%s\\n" "$RETRIEVER_TOOL_GROUPS"; else printf "unset\\n"; fi',
		'if [[ -v PRIVATE_TEST_SECRET ]]; then exit 9; fi',
		'',
	].join('\n');

interface Launch {
	status: number | null;
	stdout: string;
	stderr: string;
	/** Environment the exec'd node started with, by name. */
	child_env?: Record<string, string>;
	child_args?: string[];
	/** Arguments any env(1) call received; secrets must never get there. */
	env_argv?: string;
}

const launch = (
	extra: Record<string, string>,
	dotenv?: string,
	options: {
		node_version?: string;
		home?: string;
		other_node?: { name: string; version: string };
		/** Body of the `ip` stub after its shebang line. */
		ip?: string;
		/** A `sleep` that returns at once, so a wait loop ends fast. */
		no_wait?: boolean;
		/** Extra files in the launch directory, by relative name. */
		files?: Record<string, string>;
	} = {},
): Launch => {
	const directory = mkdtempSync(
		join(tmpdir(), 'retriever-launcher-'),
	);
	try {
		const bin = join(directory, 'bin');
		mkdirSync(bin);
		const original = readFileSync(
			new URL('../../start-server.sh', import.meta.url),
			'utf8',
		);
		// Redirect only the default shared credential source in this
		// isolated test copy. Never read the real shared environment.
		const script = original.replaceAll(
			'/home/ubuntu/copilot-api/.env',
			join(directory, 'default-github.env'),
		);
		writeFileSync(join(directory, 'start-server.sh'), script);
		writeFileSync(
			join(directory, 'brave-key-rotation.sh'),
			readFileSync(
				new URL('../../brave-key-rotation.sh', import.meta.url),
			),
		);
		// '@DIR@' in settings stands for this temporary directory.
		const here = (value: string) =>
			value.replaceAll('@DIR@', directory);
		if (dotenv !== undefined) {
			writeFileSync(join(directory, '.env'), here(dotenv));
		}
		for (const [name, text] of Object.entries(options.files ?? {}))
			writeFileSync(join(directory, name), here(text));
		writeFileSync(
			join(bin, 'ip'),
			'#!/bin/bash\n' +
				(options.ip ??
					'set -euo pipefail\nprintf "%s\\n" "1: lo inet 127.0.0.1/8 scope host lo"\n'),
			{ mode: 0o700 },
		);
		if (options.no_wait)
			writeFileSync(join(bin, 'sleep'), '#!/bin/bash\nexit 0\n', {
				mode: 0o700,
			});
		const record = join(directory, 'child');
		writeFileSync(
			join(bin, 'node'),
			fake_node(options.node_version ?? 'v26.13.0', record),
			{ mode: 0o700 },
		);
		if (options.other_node) {
			const other = join(directory, 'runtimes');
			mkdirSync(other);
			writeFileSync(
				join(other, options.other_node.name),
				fake_node(options.other_node.version, record),
				{ mode: 0o700 },
			);
		}
		writeFileSync(
			join(bin, 'env'),
			`#!/bin/bash\nprintf '%s\\n' "$*" >> '${directory}/env.argv'\nexec /usr/bin/env "$@"\n`,
			{ mode: 0o700 },
		);
		const run = spawnSync('/bin/bash', ['start-server.sh'], {
			cwd: directory,
			env: {
				PATH: `${bin}:/usr/bin:/bin`,
				HOME: options.home ?? directory,
				BIND_HOST: '127.0.0.1',
				PORT: '8123',
				MCP_API_KEY: 'launcher-fixture-key',
				PRIVATE_TEST_SECRET: 'private-fixture',
				...Object.fromEntries(
					Object.entries(extra).map(([name, value]) => [
						name,
						here(value),
					]),
				),
			},
			encoding: 'utf8',
			timeout: 5000,
		});
		const read = (path: string) => {
			try {
				return readFileSync(path, 'utf8');
			} catch {
				return undefined;
			}
		};
		const env_text = read(`${record}.env`);
		return {
			status: run.status,
			stdout: run.stdout,
			stderr: run.stderr,
			child_env:
				env_text === undefined
					? undefined
					: Object.fromEntries(
							env_text
								.split('\n')
								.filter((line) => line.includes('='))
								.map((line) => [
									line.slice(0, line.indexOf('=')),
									line.slice(line.indexOf('=') + 1),
								]),
						),
			child_args: read(`${record}.args`)?.trimEnd().split('\n'),
			env_argv: read(join(directory, 'env.argv')),
		};
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
};

it.each([undefined, '', 'none', 'research,media'])(
	'passes group configuration through the clean launcher exactly: %j',
	(groups) => {
		const run = launch(
			groups === undefined ? {} : { RETRIEVER_TOOL_GROUPS: groups },
		);
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout.trimEnd()).toBe(
			groups === undefined ? 'unset' : `set:${groups}`,
		);
	},
);

it.each(['environment', '.env'])(
	'refuses a legacy OMNISEARCH_ setting from the %s and names it without its value',
	(source) => {
		const name = 'OMNISEARCH_SPEND_CAPS';
		const value = 'exa:daily:usd=legacy-fixture-value';
		const run =
			source === '.env'
				? launch({}, `${name}=${value}\n`)
				: launch({ [name]: value });
		expect(run.status).toBe(1);
		expect(run.stdout).toBe('');
		expect(run.stderr).toContain(name);
		expect(run.stderr).not.toContain(value);
	},
);

it('resolves node from PATH and names the runtime on stderr', () => {
	const run = launch({});
	expect(run.status, run.stderr).toBe(0);
	expect(run.child_args?.[0]).toMatch(/\/bin\/node$/);
	expect(run.stderr).toMatch(
		/^start-server: Node\.js v26\.13\.0 at \/.*\/bin\/node$/m,
	);
	expect(run.stdout.trimEnd()).toBe('unset');
});

it.each(['environment', '.env'])(
	'runs the node binary RETRIEVER_NODE_BIN names, set from the %s',
	(source) => {
		const pin = '@DIR@/runtimes/node26';
		const other_node = { name: 'node26', version: 'v26.13.0' };
		const run =
			source === '.env'
				? launch({}, `RETRIEVER_NODE_BIN=${pin}\n`, { other_node })
				: launch({ RETRIEVER_NODE_BIN: pin }, undefined, {
						other_node,
					});
		expect(run.status, run.stderr).toBe(0);
		expect(run.child_args?.[0]).toMatch(/\/runtimes\/node26$/);
		expect(run.stderr).toMatch(
			/Node\.js v26\.13\.0 at \/.*\/runtimes\/node26/,
		);
		expect(run.child_env).not.toHaveProperty('RETRIEVER_NODE_BIN');
	},
);

it.each(['v20.11.1', 'v21.7.3', 'not-a-version'])(
	'refuses a runtime older than Node.js 22: %s',
	(node_version) => {
		const run = launch({}, undefined, { node_version });
		expect(run.status).toBe(1);
		expect(run.stderr).toContain('Node.js 22 or newer is required');
		expect(run.child_env).toBeUndefined();
	},
);

it('refuses a RETRIEVER_NODE_BIN that cannot run', () => {
	const run = launch({ RETRIEVER_NODE_BIN: '@DIR@/missing/node' });
	expect(run.status).toBe(1);
	expect(run.stderr).toContain('RETRIEVER_NODE_BIN');
	expect(run.child_env).toBeUndefined();
});

const base_child_env = [
	'GUARD_ALLOWED_HOSTS',
	'GUARD_LISTEN_HOST',
	'GUARD_LISTEN_PORT',
	'GUARD_MAX_TREE_RSS_MB',
	'GUARD_UPSTREAM_PORT',
	'HOME',
	'LANG',
	'MCP_API_KEY',
	'NODE_ENV',
	'PATH',
	'RETRIEVER_CREDENTIALS_FILE',
	'USER',
];
// bash itself sets SHLVL for the program it execs; it carries no value
// from the environment.
const child_names = (run: Launch) =>
	Object.keys(run.child_env ?? {})
		.filter((name) => name !== 'SHLVL')
		.sort();

it('hands the server exactly the allowlisted variables', () => {
	const run = launch(
		{
			UNRELATED_MODEL_SECRET: 'model-fixture',
			PWD: '/elsewhere',
			// An exported bash function travels as an environment entry.
			'BASH_FUNC_leak%%': '() { echo function-fixture; }',
		},
		'TAVILY_API_KEY=tavily-fixture\nANOTHER_DOTENV_SECRET=dotenv-fixture\nEXA_API_KEY=\n',
	);
	expect(run.status, run.stderr).toBe(0);
	expect(child_names(run)).toEqual(
		[...base_child_env, 'TAVILY_API_KEY'].sort(),
	);
	expect(run.child_env).toMatchObject({
		NODE_ENV: 'production',
		RETRIEVER_CREDENTIALS_FILE: 'none',
		MCP_API_KEY: 'launcher-fixture-key',
		TAVILY_API_KEY: 'tavily-fixture',
	});
});

it('never puts a setting value on any command line', () => {
	const value = `quote"d $dollar spaced\\back`;
	const run = launch(
		{ FIRECRAWL_API_KEY: value },
		`EXA_API_KEY='exa fixture value'\n`,
	);
	expect(run.status, run.stderr).toBe(0);
	// No env(1), and node's own argv is just the guard entry point.
	expect(run.env_argv).toBeUndefined();
	expect(run.child_args?.slice(1)).toEqual(['./dist/guard.js']);
	expect(run.child_env?.FIRECRAWL_API_KEY).toBe(value);
	expect(run.child_env?.EXA_API_KEY).toBe('exa fixture value');
});

const with_home = (body: (home: string) => void) => {
	const home = mkdtempSync(
		join(tmpdir(), 'retriever-launcher-home-'),
	);
	try {
		body(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
};
const mode = (path: string) => statSync(path).mode & 0o777;

it('leaves the Brave key alone and writes no state without a pool', () => {
	with_home((home) => {
		const scratch = join(home, 'tmp');
		mkdirSync(scratch);
		const run = launch(
			{ BRAVE_SEARCH_API_KEY: 'single-fixture', TMPDIR: scratch },
			undefined,
			{ home },
		);
		expect(run.status, run.stderr).toBe(0);
		expect(run.child_env?.BRAVE_API_KEY).toBe('single-fixture');
		expect(readdirSync(home).sort()).toEqual(['tmp']);
		expect(readdirSync(scratch)).toEqual([]);
	});
});

it.each(['BRAVE_API_KEYS', 'BRAVE_SEARCH_API_KEYS'])(
	'rotates the key the server receives through a %s pool',
	(pool) => {
		with_home((home) => {
			const seen = [1, 2, 3].map(
				() =>
					launch(
						{
							[pool]: ' pool-one , pool-two ',
							BRAVE_SEARCH_API_KEY: 'static-fixture',
						},
						undefined,
						{ home },
					).child_env,
			);
			expect(seen.map((env) => env?.BRAVE_API_KEY)).toEqual([
				'pool-one',
				'pool-two',
				'pool-one',
			]);
			for (const env of seen) {
				expect(env).not.toHaveProperty(pool);
				expect(env).not.toHaveProperty('BRAVE_SEARCH_API_KEY');
			}
			const state = join(home, '.local/state/mcp-retriever');
			expect(mode(state)).toBe(0o700);
			expect(mode(join(state, 'brave-key.index'))).toBe(0o600);
		});
	},
);

it('reads a pool file and keeps its state under XDG_STATE_HOME', () => {
	with_home((home) => {
		const file = join(home, 'brave-keys');
		writeFileSync(file, '# primary\nfile-one\n\n  file-two  \n', {
			mode: 0o600,
		});
		const xdg = join(home, 'xdg-state');
		const keys = [1, 2].map(
			() =>
				launch(
					{ BRAVE_SEARCH_API_KEYS_FILE: file, XDG_STATE_HOME: xdg },
					undefined,
					{ home },
				).child_env?.BRAVE_API_KEY,
		);
		expect(keys).toEqual(['file-one', 'file-two']);
		expect(mode(join(xdg, 'mcp-retriever'))).toBe(0o700);
	});
});

it('refuses to start when a configured pool file is missing', () => {
	with_home((home) => {
		const run = launch(
			{ BRAVE_API_KEYS_FILE: join(home, 'absent') },
			undefined,
			{ home },
		);
		expect(run.status).toBe(1);
		expect(run.stderr).toContain('BRAVE_API_KEYS_FILE');
		expect(run.child_env).toBeUndefined();
	});
});

it.each([
	['unset', {}, undefined, '1024'],
	['the environment', { GUARD_MAX_TREE_RSS_MB: '0' }, undefined, '0'],
	['.env', {}, 'GUARD_MAX_TREE_RSS_MB=2048\n', '2048'],
] as const)(
	'hands the guard a tree memory limit (%s)',
	(_source, extra, dotenv, expected) => {
		const run = launch({ ...extra }, dotenv);
		expect(run.status, run.stderr).toBe(0);
		expect(run.child_env?.GUARD_MAX_TREE_RSS_MB).toBe(expected);
	},
);

it('finds BIND_HOST even when ip dies of SIGPIPE after the match', () => {
	// The match comes first and far more than a pipe buffer follows, so
	// a reader that stops at the first match makes ip fail.
	const run = launch({}, undefined, {
		no_wait: true,
		ip: [
			'printf "%s\\n" "1: lo inet 127.0.0.1/8 scope host lo"',
			'for index in $(seq 1 20000); do',
			'  printf "%s\\n" "$index: eth0 inet 10.9.$((index % 250)).1/24 scope global eth0"',
			'done',
			'',
		].join('\n'),
	});
	expect(run.status, run.stderr).toBe(0);
	expect(run.stderr).not.toContain('BIND_HOST is not assigned');
});

it('still refuses a BIND_HOST that no interface carries', () => {
	const run = launch({ BIND_HOST: '127.0.0.9' }, undefined, {
		no_wait: true,
	});
	expect(run.status).toBe(1);
	expect(run.stderr).toContain('BIND_HOST is not assigned');
	expect(run.child_env).toBeUndefined();
});

it('reads the GitHub token from the default shared file', () => {
	const run = launch(
		{ GITHUB_API_KEY: 'environment-fixture' },
		undefined,
		{
			files: {
				'default-github.env':
					'GH_TOKEN=default-file-fixture\nOTHER_SHARED_SECRET=x\n',
			},
		},
	);
	expect(run.status, run.stderr).toBe(0);
	expect(run.child_env?.GITHUB_API_KEY).toBe('default-file-fixture');
	expect(run.child_env).not.toHaveProperty('OTHER_SHARED_SECRET');
	expect(run.child_env).not.toHaveProperty('GH_TOKEN');
});

it('reads the GitHub token from RETRIEVER_GITHUB_ENV_FILE first', () => {
	const run = launch(
		{
			RETRIEVER_GITHUB_ENV_FILE: '@DIR@/github.env',
			GITHUB_API_KEY: 'environment-fixture',
		},
		'GH_TOKEN=dotenv-fixture\n',
		{
			files: {
				'github.env':
					'GITHUB_TOKEN=named-file-fixture\nOTHER_SHARED_SECRET=x\n',
				'default-github.env': 'GH_TOKEN=default-file-fixture\n',
			},
		},
	);
	expect(run.status, run.stderr).toBe(0);
	expect(run.child_env?.GITHUB_API_KEY).toBe('named-file-fixture');
	expect(run.child_env).not.toHaveProperty('OTHER_SHARED_SECRET');
	expect(run.child_env).not.toHaveProperty(
		'RETRIEVER_GITHUB_ENV_FILE',
	);
});

it('refuses a RETRIEVER_GITHUB_ENV_FILE that does not exist', () => {
	const run = launch({
		RETRIEVER_GITHUB_ENV_FILE: '@DIR@/missing-github.env',
	});
	expect(run.status).toBe(1);
	expect(run.stderr).toContain('RETRIEVER_GITHUB_ENV_FILE');
	expect(run.child_env).toBeUndefined();
});
