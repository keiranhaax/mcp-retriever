import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	detect_clients,
	inline_credentials_file,
	inline_settings,
	launch_command,
	merge_json_config,
	replaces_entry,
	snippet,
	write_json_config,
	type Client,
	type Launch,
} from './clients.js';

const LAUNCH: Launch = {
	command: 'node',
	args: ['/opt/app/dist/index.js'],
};

let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), 'retriever-clients-test-'));
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

const client = (kind: Client['kind']): Client => ({
	id: 'test',
	name: 'Test',
	kind,
	detected: true,
});

describe('launch_command', () => {
	it.each([
		'/home/me/.npm/_npx/1a2b3c/node_modules/mcp-retriever/dist/index.js',
		'/usr/lib/node_modules/mcp-retriever/dist/index.js',
	])('uses npx for the installed package at %s', (entry) => {
		expect(launch_command(entry)).toEqual({
			command: 'npx',
			args: ['-y', 'mcp-retriever'],
		});
	});

	it('launches a local build by its own entry file', () => {
		expect(launch_command('/opt/app/dist/index.js')).toEqual(LAUNCH);
	});
});

describe('snippet', () => {
	it('builds a quoted claude mcp add command', () => {
		expect(
			snippet(client('command'), {
				command: 'node',
				args: ["/opt/my app/it's/index.js"],
			}),
		).toBe(
			`claude mcp add --scope user mcp-retriever -- node '/opt/my app/it'\\''s/index.js'`,
		);
	});

	it('builds a Codex TOML table', () => {
		expect(snippet(client('toml'), LAUNCH)).toBe(
			[
				'[mcp_servers.mcp_retriever]',
				'command = "node"',
				'args = ["/opt/app/dist/index.js"]',
			].join('\n'),
		);
	});

	it('builds a JSON entry that carries no keys', () => {
		expect(JSON.parse(snippet(client('json'), LAUNCH))).toEqual({
			mcpServers: { 'mcp-retriever': LAUNCH },
		});
	});
});

describe('merge_json_config', () => {
	it('adds the entry to an empty or missing config', () => {
		for (const existing of [undefined, '', '  \n']) {
			const result = merge_json_config(existing, LAUNCH);
			expect(result.status).toBe('added');
			expect(JSON.parse(result.text)).toEqual({
				mcpServers: { 'mcp-retriever': LAUNCH },
			});
		}
	});

	it('keeps other servers and unrelated top-level settings', () => {
		const result = merge_json_config(
			JSON.stringify({
				theme: 'dark',
				mcpServers: { other: { command: 'other-server' } },
			}),
			LAUNCH,
		);
		expect(JSON.parse(result.text)).toEqual({
			theme: 'dark',
			mcpServers: {
				other: { command: 'other-server' },
				'mcp-retriever': LAUNCH,
			},
		});
	});

	it('moves provider settings out but keeps controls and other env', () => {
		const result = merge_json_config(
			JSON.stringify({
				mcpServers: {
					'mcp-retriever': {
						command: 'npx',
						args: ['-y', 'mcp-omnisearch'],
						disabled: false,
						env: {
							TAVILY_API_KEY: 'tvly-inline',
							SEARXNG_URL: 'http://127.0.0.1:8080',
							RETRIEVER_TOOL_GROUPS: 'search',
							HTTPS_PROXY: 'http://proxy:3128',
						},
					},
				},
			}),
			LAUNCH,
		);
		expect(result.status).toBe('updated');
		expect(
			JSON.parse(result.text).mcpServers['mcp-retriever'],
		).toEqual({
			...LAUNCH,
			disabled: false,
			env: {
				RETRIEVER_TOOL_GROUPS: 'search',
				HTTPS_PROXY: 'http://proxy:3128',
			},
		});
		expect(result.text).not.toContain('tvly-inline');
	});

	it('drops an env block that only held provider settings', () => {
		const result = merge_json_config(
			JSON.stringify({
				mcpServers: {
					'mcp-retriever': {
						...LAUNCH,
						env: { EXA_API_KEY: 'exa-inline' },
					},
				},
			}),
			LAUNCH,
		);
		expect(
			JSON.parse(result.text).mcpServers['mcp-retriever'],
		).toEqual(LAUNCH);
	});

	it('reports an entry that already matches as unchanged', () => {
		const existing = merge_json_config(undefined, LAUNCH).text;
		expect(merge_json_config(existing, LAUNCH).status).toBe(
			'unchanged',
		);
	});

	it.each([
		['[]', 'not a JSON object'],
		['"text"', 'not a JSON object'],
		['{"mcpServers": []}', 'mcpServers is not an object'],
	])('refuses to rewrite %s', (existing, message) => {
		expect(() => merge_json_config(existing, LAUNCH)).toThrow(
			message,
		);
	});

	it('refuses to rewrite a config that is not valid JSON', () => {
		expect(() => merge_json_config('{ // comment', LAUNCH)).toThrow();
	});

	it.each([
		[
			'{"env": {"K": "tvly-SECRET-1234",}}',
			'config file is not valid JSON (line 1, column 34)',
		],
		[
			'{"env": {"K": tvly-SECRET-1234}}',
			'config file is not valid JSON',
		],
	])(
		'names only the position of a syntax error in %s',
		(text, message) => {
			let error: unknown;
			try {
				merge_json_config(text, LAUNCH);
			} catch (caught) {
				error = caught;
			}
			expect((error as Error).message).toBe(message);
		},
	);
});

describe('write_json_config', () => {
	it('creates a missing config without a backup', () => {
		const path = join(home, '.cursor', 'mcp.json');
		const result = write_json_config(path, LAUNCH);
		expect(result.status).toBe('added');
		expect(result.backup).toBeUndefined();
		expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
			mcpServers: { 'mcp-retriever': LAUNCH },
		});
		expect(readdirSync(dirname(path))).toEqual(['mcp.json']);
	});

	it('backs up the previous config before replacing it', () => {
		const path = join(home, 'mcp.json');
		const before = JSON.stringify({
			mcpServers: { other: { command: 'other-server' } },
		});
		writeFileSync(path, before);
		const result = write_json_config(path, LAUNCH);
		expect(result).toMatchObject({
			status: 'added',
			backup: `${path}.bak`,
		});
		expect(readFileSync(`${path}.bak`, 'utf8')).toBe(before);
		expect(readdirSync(home).sort()).toEqual([
			'mcp.json',
			'mcp.json.bak',
		]);
		if (process.platform !== 'win32')
			expect(statSync(path).mode & 0o777).toBe(0o600);
	});

	it.runIf(process.platform !== 'win32')(
		'keeps a private backup and names the keys it still holds',
		() => {
			const path = join(home, 'mcp.json');
			writeFileSync(
				path,
				JSON.stringify({
					mcpServers: {
						'mcp-retriever': {
							...LAUNCH,
							env: {
								TAVILY_API_KEY: 'tvly-backup-secret-1234',
								SEARXNG_URL: 'http://127.0.0.1:8080',
							},
						},
					},
				}),
			);
			chmodSync(path, 0o644);
			const result = write_json_config(path, LAUNCH);
			expect(result.backup).toBe(`${path}.bak`);
			expect(result.moved).toEqual(['TAVILY_API_KEY', 'SEARXNG_URL']);
			expect(readFileSync(`${path}.bak`, 'utf8')).toContain(
				'tvly-backup-secret-1234',
			);
			expect(statSync(`${path}.bak`).mode & 0o777).toBe(0o600);
			expect(readFileSync(path, 'utf8')).not.toContain(
				'tvly-backup-secret-1234',
			);
		},
	);

	it('never overwrites an earlier backup', () => {
		const path = join(home, 'mcp.json');
		const original = JSON.stringify({
			mcpServers: { a: { command: 'a' } },
		});
		writeFileSync(path, original);
		expect(write_json_config(path, LAUNCH).backup).toBe(
			`${path}.bak`,
		);
		const second = readFileSync(path, 'utf8');
		expect(
			write_json_config(path, {
				command: 'node',
				args: ['/other/index.js'],
			}).backup,
		).toBe(`${path}.bak.1`);
		expect(readFileSync(`${path}.bak`, 'utf8')).toBe(original);
		expect(readFileSync(`${path}.bak.1`, 'utf8')).toBe(second);
	});

	it.runIf(process.platform !== 'win32')(
		'writes through a symlinked config to its target',
		() => {
			const target = join(home, 'dotfiles-mcp.json');
			const link = join(home, 'mcp.json');
			writeFileSync(target, JSON.stringify({ mcpServers: {} }));
			symlinkSync(target, link);
			const result = write_json_config(link, LAUNCH);
			expect(lstatSync(link).isSymbolicLink()).toBe(true);
			expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({
				mcpServers: { 'mcp-retriever': LAUNCH },
			});
			expect(result.backup).toBe(`${link}.bak`);
			expect(readdirSync(home).sort()).toEqual([
				'dotfiles-mcp.json',
				'mcp.json',
				'mcp.json.bak',
			]);
		},
	);

	it.runIf(process.platform !== 'win32')(
		'never writes through a file planted at a predictable temporary name',
		() => {
			const path = join(home, 'mcp.json');
			const victim = join(home, 'victim.txt');
			writeFileSync(victim, 'untouched');
			symlinkSync(victim, `${path}.mcp-retriever.tmp`);
			write_json_config(path, LAUNCH);
			expect(readFileSync(victim, 'utf8')).toBe('untouched');
			expect(lstatSync(path).isSymbolicLink()).toBe(false);
			expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
				mcpServers: { 'mcp-retriever': LAUNCH },
			});
			expect(statSync(path).mode & 0o777).toBe(0o600);
			expect(readdirSync(home).sort()).toEqual([
				'mcp.json',
				'mcp.json.mcp-retriever.tmp',
				'victim.txt',
			]);
		},
	);

	it('writes nothing when the entry is already current', () => {
		const path = join(home, 'mcp.json');
		write_json_config(path, LAUNCH);
		const result = write_json_config(path, LAUNCH);
		expect(result.status).toBe('unchanged');
		expect(existsSync(`${path}.bak`)).toBe(false);
	});

	it('leaves a config it cannot parse untouched', () => {
		const path = join(home, 'mcp.json');
		writeFileSync(path, '{ broken');
		expect(() => write_json_config(path, LAUNCH)).toThrow();
		expect(readFileSync(path, 'utf8')).toBe('{ broken');
		expect(readdirSync(home)).toEqual(['mcp.json']);
	});
});

describe('inline_settings', () => {
	it('finds the provider settings an entry carries inline', () => {
		const path = join(home, 'mcp.json');
		writeFileSync(
			path,
			JSON.stringify({
				mcpServers: {
					other: { env: { EXA_API_KEY: 'not-ours' } },
					'mcp-retriever': {
						env: {
							TAVILY_API_KEY: ' tvly-inline ',
							FIRECRAWL_BASE_URL: 'http://10.0.0.5:3002',
							RETRIEVER_TOOL_GROUPS: 'search',
							HTTPS_PROXY: 'http://proxy:3128',
							BRAVE_API_KEY: '',
							YOU_API_KEY: 42,
						},
					},
				},
			}),
		);
		expect([...inline_settings(path)]).toEqual([
			['TAVILY_API_KEY', 'tvly-inline'],
			['FIRECRAWL_BASE_URL', 'http://10.0.0.5:3002'],
		]);
	});

	it('finds nothing in a missing or broken config', () => {
		expect(inline_settings(join(home, 'absent.json')).size).toBe(0);
		const path = join(home, 'mcp.json');
		writeFileSync(path, '{ broken');
		expect(inline_settings(path).size).toBe(0);
	});
});

describe('detect_clients', () => {
	it('detects clients by their configuration directories', () => {
		expect(
			detect_clients(home).filter((entry) => entry.detected),
		).toEqual([]);
		mkdirSync(join(home, '.claude'));
		mkdirSync(join(home, '.cursor'));
		const detected = detect_clients(home)
			.filter((entry) => entry.detected)
			.map((entry) => entry.id);
		expect(detected).toEqual(['claude-code', 'cursor']);
		expect(
			detect_clients(home).find((entry) => entry.id === 'cursor'),
		).toMatchObject({
			kind: 'json',
			path: join(home, '.cursor/mcp.json'),
		});
	});
});

describe('entries of another kind', () => {
	const others = {
		'a URL and headers': {
			type: 'http',
			url: 'http://100.64.0.1:8000/mcp',
			headers: { 'X-Fixture-Header': 'fixture-header-value' },
		},
		'a serverUrl': { serverUrl: 'https://mcp.example.test/mcp' },
		'an SSE transport': {
			type: 'sse',
			url: 'https://mcp.example.test/sse',
		},
	};

	it.each(Object.entries(others))(
		'replaces an entry that connects by %s instead of merging',
		(_kind, entry) => {
			const result = merge_json_config(
				JSON.stringify({
					mcpServers: {
						other: { command: 'other-server' },
						'mcp-retriever': entry,
					},
				}),
				LAUNCH,
			);
			expect(result.status).toBe('replaced');
			expect(JSON.parse(result.text).mcpServers).toEqual({
				other: { command: 'other-server' },
				'mcp-retriever': LAUNCH,
			});
			expect(result.text).not.toContain('fixture-header-value');
		},
	);

	it('names the provider settings a replaced entry carried', () => {
		const result = merge_json_config(
			JSON.stringify({
				mcpServers: {
					'mcp-retriever': {
						...others['a URL and headers'],
						env: {
							TAVILY_API_KEY: 'tvly-inline',
							RETRIEVER_CREDENTIALS_FILE: 'none',
						},
					},
				},
			}),
			LAUNCH,
		);
		expect(result.moved).toEqual(['TAVILY_API_KEY']);
		expect(
			JSON.parse(result.text).mcpServers['mcp-retriever'],
		).toEqual(LAUNCH);
	});

	it('still merges into a local entry that names the stdio type', () => {
		const result = merge_json_config(
			JSON.stringify({
				mcpServers: {
					'mcp-retriever': {
						type: 'stdio',
						command: 'npx',
						args: ['-y', 'mcp-retriever'],
						env: { RETRIEVER_TOOL_GROUPS: 'search' },
					},
				},
			}),
			LAUNCH,
		);
		expect(result.status).toBe('updated');
		expect(
			JSON.parse(result.text).mcpServers['mcp-retriever'],
		).toEqual({
			type: 'stdio',
			...LAUNCH,
			env: { RETRIEVER_TOOL_GROUPS: 'search' },
		});
	});

	it('tells which existing entries a write replaces', () => {
		const path = join(home, 'mcp.json');
		const config = (entry: unknown) =>
			writeFileSync(
				path,
				JSON.stringify({ mcpServers: { 'mcp-retriever': entry } }),
			);
		expect(replaces_entry(path)).toBe(false);
		config(others['a serverUrl']);
		expect(replaces_entry(path)).toBe(true);
		config({ type: 'stdio', command: 'npx' });
		expect(replaces_entry(path)).toBe(false);
		config({ command: 'npx' });
		expect(replaces_entry(path)).toBe(false);
	});
});

describe('inline_credentials_file', () => {
	it('reads the credentials file an entry names inline', () => {
		const path = join(home, 'mcp.json');
		const config = (env: unknown) =>
			writeFileSync(
				path,
				JSON.stringify({
					mcpServers: { 'mcp-retriever': { command: 'npx', env } },
				}),
			);
		expect(inline_credentials_file(path)).toBeUndefined();
		config({ RETRIEVER_CREDENTIALS_FILE: 'none' });
		expect(inline_credentials_file(path)).toBe('none');
		config({ RETRIEVER_CREDENTIALS_FILE: '/srv/keys.env' });
		expect(inline_credentials_file(path)).toBe('/srv/keys.env');
		config({ RETRIEVER_CREDENTIALS_FILE: '' });
		expect(inline_credentials_file(path)).toBeUndefined();
	});
});
