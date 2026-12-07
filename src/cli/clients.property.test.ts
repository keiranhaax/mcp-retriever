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
import { join, resolve } from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	inline_settings,
	launch_command,
	merge_json_config,
	SERVER_NAME,
	snippet,
	write_json_config,
	type Client,
	type Launch,
} from './clients.js';

// Property tests for the client registration in the setup TUI: a merge
// touches only this server's entry, keys leave the client config for
// the private credentials file and never reach the new text, no write
// loses the old file, and what the snippet tells a shell to run is
// what was meant.

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-clients-prop-'));
});
afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

const launch: Launch = {
	command: 'npx',
	args: ['-y', 'mcp-retriever'],
};
const key = fc
	.stringMatching(/^[a-zA-Z][a-zA-Z0-9_-]{0,10}$/)
	.filter((name) => name !== SERVER_NAME && name !== '__proto__');
const loadable_keys = [
	'TAVILY_API_KEY',
	'BRAVE_API_KEY',
	'EXA_API_KEY',
	'FIRECRAWL_API_KEY',
	'FIRECRAWL_BASE_URL',
	'SEARXNG_URL',
	'RETRIEVER_SPEND_CAPS',
	'RETRIEVER_TOOL_GROUPS',
];
const env_names = fc.constantFrom(
	...loadable_keys,
	'RETRIEVER_CREDENTIALS_FILE',
	'PATH',
	'CUSTOM_FLAG',
	'NODE_ENV',
);

// Every value carries its own marker, so a leak can be found by text.
type EnvEntry = {
	name: string;
	kind:
		| 'secret'
		| 'padded'
		| 'empty'
		| 'blank'
		| 'multiline'
		| 'number'
		| 'null'
		| 'bool';
};
const env_entries = fc.uniqueArray(
	fc.record({
		name: env_names,
		kind: fc.constantFrom(
			'secret',
			'padded',
			'empty',
			'blank',
			'multiline',
			'number',
			'null',
			'bool',
		) as fc.Arbitrary<EnvEntry['kind']>,
	}),
	{ selector: (entry) => entry.name, maxLength: 7 },
);
const env_of = (entries: EnvEntry[]) =>
	Object.fromEntries(
		entries.map(({ name, kind }, index) => {
			const marker = 'SEC' + index + 'MARK';
			const value =
				kind === 'secret'
					? marker
					: kind === 'padded'
						? '  ' + marker + '  '
						: kind === 'empty'
							? ''
							: kind === 'blank'
								? '   '
								: kind === 'multiline'
									? marker + '\nsecond'
									: kind === 'number'
										? 12345
										: kind === 'null'
											? null
											: true;
			return [name, value];
		}),
	);
const expected_moved = (env: Record<string, unknown>) =>
	Object.entries(env)
		.filter(
			([name, value]) =>
				loadable_keys.includes(name) &&
				!name.startsWith('RETRIEVER_') &&
				typeof value === 'string' &&
				value.trim() !== '' &&
				!/[\r\n]/.test(value),
		)
		.map(([name]) => name);

const remote_fields = fc.constantFrom(
	{ url: 'https://x.example/mcp' },
	{ serverUrl: 'https://x.example/mcp' },
	{ httpUrl: 'https://x.example/mcp' },
	{ type: 'http' },
	{ type: 'sse', url: 'https://x' },
);
const own_entry = fc.oneof(
	fc.constant(undefined),
	fc.record(
		{
			command: fc.constantFrom('node', 'old'),
			args: fc.constant(['x']),
			timeout: fc.integer({ min: 1, max: 99 }),
			disabled: fc.boolean(),
		},
		{ requiredKeys: ['command'] },
	),
	fc.record({
		type: fc.constant('stdio'),
		command: fc.constant('old'),
	}),
	remote_fields,
	fc.constantFrom('text', 7, null, [], true),
);

const config_of = (
	servers: Record<string, unknown>,
	top: Record<string, unknown>,
	entry: unknown,
	env: Record<string, unknown> | undefined,
) => {
	const own =
		entry !== undefined &&
		typeof entry === 'object' &&
		entry !== null &&
		!Array.isArray(entry) &&
		env !== undefined
			? { ...entry, env }
			: entry;
	return {
		...top,
		mcpServers: {
			...servers,
			...(entry === undefined ? {} : { [SERVER_NAME]: own }),
		},
	};
};
const other_servers = fc.dictionary(
	key,
	fc.record({
		command: fc.string({ maxLength: 8 }),
		env: fc.dictionary(key, fc.string({ maxLength: 6 }), {
			maxKeys: 2,
		}),
	}),
	{ maxKeys: 3 },
);
const top_level = fc.dictionary(
	key.filter((name) => name !== 'mcpServers'),
	fc.jsonValue({ depthSize: 'small' }),
	{ maxKeys: 3 },
);

describe('merge_json_config', () => {
	it('changes only the entry of this server, whatever else the config holds', () => {
		fc.assert(
			fc.property(
				other_servers,
				top_level,
				own_entry,
				fc.option(env_entries, { nil: undefined }),
				(servers, top, entry, entries) => {
					const env =
						entries === undefined ? undefined : env_of(entries);
					// The config is read from JSON text, so compare with what
					// that text holds (JSON writes -0 as 0).
					const existing = JSON.parse(
						JSON.stringify(config_of(servers, top, entry, env)),
					);
					const result = merge_json_config(
						JSON.stringify(existing),
						launch,
					);
					const after = JSON.parse(result.text);
					const { mcpServers: before_servers, ...before_top } =
						existing;
					const { mcpServers: after_servers, ...after_top } = after;
					expect(after_top).toEqual(before_top);
					const { [SERVER_NAME]: _kept, ...rest } = after_servers;
					expect(rest).toEqual(
						before_servers &&
							Object.fromEntries(
								Object.entries(before_servers).filter(
									([name]) => name !== SERVER_NAME,
								),
							),
					);
					expect(after_servers[SERVER_NAME]).toMatchObject(launch);
					expect(result.text.endsWith('\n')).toBe(true);
					expect(result.status).toBe(
						entry === undefined ? 'added' : result.status,
					);
				},
			),
			{ numRuns: 400 },
		);
	});

	it('keeps the fields of an existing local entry and replaces one of another kind whole', () => {
		fc.assert(
			fc.property(
				own_entry.filter((entry) => entry !== undefined),
				(entry) => {
					const result = merge_json_config(
						JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }),
						launch,
					);
					const written = JSON.parse(result.text).mcpServers[
						SERVER_NAME
					];
					const is_object =
						typeof entry === 'object' &&
						entry !== null &&
						!Array.isArray(entry);
					const remote =
						is_object &&
						(('type' in entry && entry.type !== 'stdio') ||
							'url' in entry ||
							'serverUrl' in entry ||
							'httpUrl' in entry);
					if (!is_object) {
						expect(written).toEqual(launch);
						expect(result.status).toBe('updated');
					} else if (remote) {
						// No hybrid of a URL and a command.
						expect(written).toEqual(launch);
						expect(result.status).toBe('replaced');
					} else {
						expect(written).toEqual({
							...(entry as Record<string, unknown>),
							...launch,
						});
					}
				},
			),
			{ numRuns: 200 },
		);
	});

	it('moves provider keys out of the entry, names only, and never writes their values', () => {
		fc.assert(
			fc.property(
				env_entries,
				own_entry.filter(
					(entry) =>
						typeof entry === 'object' &&
						entry !== null &&
						!Array.isArray(entry),
				),
				(entries, entry) => {
					const env = env_of(entries);
					const existing = {
						mcpServers: {
							[SERVER_NAME]: { ...(entry as object), env },
						},
					};
					const result = merge_json_config(
						JSON.stringify(existing),
						launch,
					);
					const moved = expected_moved(env);
					expect(result.moved).toEqual(moved);
					const written = JSON.parse(result.text).mcpServers[
						SERVER_NAME
					];
					for (const name of moved)
						expect(written.env ?? {}).not.toHaveProperty(name);
					for (const [name, value] of Object.entries(env)) {
						if (typeof value === 'string' && moved.includes(name))
							expect(result.text).not.toContain(value.trim());
					}
					// Everything that did not move is still there, unless the entry was replaced.
					if (result.status !== 'replaced') {
						const stayed = Object.fromEntries(
							Object.entries(env).filter(
								([name]) => !moved.includes(name),
							),
						);
						if (Object.keys(stayed).length)
							expect(written.env).toEqual(stayed);
						else expect(written).not.toHaveProperty('env');
					} else expect(written).toEqual(launch);
				},
			),
			{ numRuns: 400 },
		);
	});

	it('is stable: merging its own output changes nothing', () => {
		fc.assert(
			fc.property(
				other_servers,
				top_level,
				own_entry,
				env_entries,
				(servers, top, entry, entries) => {
					const first = merge_json_config(
						JSON.stringify(
							config_of(servers, top, entry, env_of(entries)),
						),
						launch,
					);
					const second = merge_json_config(first.text, launch);
					expect(second.status).toBe('unchanged');
					expect(second.text).toBe(first.text);
					expect(second.moved).toEqual([]);
				},
			),
			{ numRuns: 300 },
		);
	});

	it('starts a new config from nothing, and refuses a config of the wrong shape', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(undefined, '', ' ', '\n\t '),
				(existing) => {
					const result = merge_json_config(existing, launch);
					expect(result.status).toBe('added');
					expect(JSON.parse(result.text)).toEqual({
						mcpServers: { [SERVER_NAME]: launch },
					});
				},
			),
		);
		fc.assert(
			fc.property(
				fc.constantFrom('[]', '[1]', '"x"', '7', 'true', 'null'),
				(text) => {
					expect(() => merge_json_config(text, launch)).toThrow(
						'config file is not a JSON object',
					);
				},
			),
		);
		fc.assert(
			fc.property(
				fc.constantFrom('[]', '"x"', '7', 'true'),
				(servers) => {
					expect(() =>
						merge_json_config(
							'{"mcpServers":' + servers + '}',
							launch,
						),
					).toThrow('mcpServers is not an object');
				},
			),
		);
	});

	it('says where invalid JSON fails and none of what it says', () => {
		const marker = 'SECRETKEYTEXT';
		fc.assert(
			fc.property(
				fc.constantFrom(
					'{"mcpServers":{"mcp-retriever":{"env":{"TAVILY_API_KEY":"' +
						marker +
						'"',
					'{"a":"' + marker + '",}',
					"{'a':'" + marker + "'}",
					'{"a" "' + marker + '"}',
					'{"a":' + marker + '}',
					marker,
					'{"a":"' + marker + '"} trailing',
				),
				fc.constantFrom('', '\n', '\n\n  '),
				(text, pad) => {
					let message = '';
					try {
						merge_json_config(pad + text, launch);
					} catch (error) {
						message = (error as Error).message;
					}
					expect(message).toMatch(
						/^config file is not valid JSON( \((line \d+, column \d+|position \d+)\))?$/,
					);
					expect(message).not.toContain(marker);
				},
			),
			{ numRuns: 100 },
		);
	});
});

describe('inline_settings', () => {
	it('offers the credentials file exactly the keys the merge takes out, trimmed', () => {
		fc.assert(
			fc.property(env_entries, (entries) => {
				const env = env_of(entries);
				const path = join(directory, 'config.json');
				const text = JSON.stringify({
					mcpServers: { [SERVER_NAME]: { command: 'node', env } },
				});
				writeFileSync(path, text);
				const offered = inline_settings(path);
				const merged = merge_json_config(text, launch);
				expect([...offered.keys()]).toEqual(merged.moved);
				for (const [name, value] of offered)
					expect(value).toBe((env[name] as string).trim());
			}),
			{ numRuns: 150 },
		);
	});

	it('finds nothing in a file that is missing, unreadable as JSON or of the wrong shape', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(
					'{',
					'[]',
					'null',
					'{"mcpServers":[]}',
					'{"mcpServers":{"mcp-retriever":7}}',
					'{"mcpServers":{"mcp-retriever":{"env":[1]}}}',
				),
				(text) => {
					const path = join(directory, 'config.json');
					writeFileSync(path, text);
					expect(inline_settings(path).size).toBe(0);
					expect(
						inline_settings(join(directory, 'absent.json')).size,
					).toBe(0);
				},
			),
		);
	});
});

describe('write_json_config', () => {
	it('keeps every earlier config in a private backup that nothing overwrites', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 6 }),
				fc.boolean(),
				(rounds, preexisting_backup) => {
					const path = join(directory, 'sub', 'config.json');
					rmSync(join(directory, 'sub'), {
						recursive: true,
						force: true,
					});
					mkdirSync(join(directory, 'sub'), { recursive: true });
					const originals: string[] = [];
					if (preexisting_backup)
						writeFileSync(path + '.bak', 'someone else, hands off');
					for (let round = 0; round < rounds; round++) {
						// Each round starts from a different config of the person's.
						const original = JSON.stringify(
							{
								round,
								mcpServers: {
									other: { command: 'o' + round },
									[SERVER_NAME]: {
										command: 'old',
										env: { TAVILY_API_KEY: 'SEC' + round },
									},
								},
							},
							null,
							2,
						);
						writeFileSync(path, original);
						originals.push(original);
						const result = write_json_config(path, launch);
						expect(result.status).toBe('updated');
						expect(readFileSync(result.backup!, 'utf8')).toBe(
							original,
						);
						expect(statSync(result.backup!).mode & 0o777).toBe(0o600);
					}
					const backups = readdirSync(join(directory, 'sub'))
						.filter((name) => name.startsWith('config.json.bak'))
						.sort();
					expect(backups).toHaveLength(
						rounds + (preexisting_backup ? 1 : 0),
					);
					if (preexisting_backup)
						expect(readFileSync(path + '.bak', 'utf8')).toBe(
							'someone else, hands off',
						);
					// Nothing is left over but the config and its backups.
					expect(
						readdirSync(join(directory, 'sub')).filter(
							(name) => !name.startsWith('config.json'),
						),
					).toEqual([]);
					expect(statSync(path).mode & 0o777).toBe(0o600);
					expect(
						JSON.parse(readFileSync(path, 'utf8')).mcpServers[
							SERVER_NAME
						],
					).toEqual(launch);
				},
			),
			{ numRuns: 25 },
		);
	});

	it('writes nothing and makes no backup when the entry is already right', () => {
		const path = join(directory, 'config.json');
		writeFileSync(path, merge_json_config(undefined, launch).text);
		const before = readFileSync(path, 'utf8');
		const result = write_json_config(path, launch);
		expect(result.status).toBe('unchanged');
		expect(result.backup).toBeUndefined();
		expect(readFileSync(path, 'utf8')).toBe(before);
		expect(readdirSync(directory)).toEqual(['config.json']);
	});

	it('leaves a config it cannot merge exactly as it found it, with no backup', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(
					'{',
					'[]',
					'{"mcpServers":[]}',
					'not json SECRETKEYTEXT',
					'"x"',
				),
				(text) => {
					const path = join(directory, 'config.json');
					rmSync(directory, { recursive: true, force: true });
					mkdirSync(directory, { recursive: true });
					writeFileSync(path, text);
					expect(() => write_json_config(path, launch)).toThrow();
					expect(readFileSync(path, 'utf8')).toBe(text);
					expect(readdirSync(directory)).toEqual(['config.json']);
				},
			),
			{ numRuns: 30 },
		);
	});

	it('creates a missing config privately, with no backup to make', () => {
		fc.assert(
			fc.property(fc.stringMatching(/^[a-z]{1,6}$/), (folder) => {
				const path = join(directory, folder, 'deep', 'config.json');
				rmSync(join(directory, folder), {
					recursive: true,
					force: true,
				});
				const result = write_json_config(path, launch);
				expect(result.status).toBe('added');
				expect(result.backup).toBeUndefined();
				expect(statSync(path).mode & 0o777).toBe(0o600);
				expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
					mcpServers: { [SERVER_NAME]: launch },
				});
			}),
			{ numRuns: 20 },
		);
	});

	it('writes through a symlinked config, which stays a link, backup beside the link', () => {
		fc.assert(
			fc.property(fc.boolean(), (with_key) => {
				rmSync(directory, { recursive: true, force: true });
				mkdirSync(join(directory, 'dotfiles'), { recursive: true });
				mkdirSync(join(directory, 'home'), { recursive: true });
				const target = join(directory, 'dotfiles', 'mcp.json');
				const link = join(directory, 'home', 'mcp.json');
				const original = JSON.stringify({
					mcpServers: {
						other: { command: 'o' },
						...(with_key
							? {
									[SERVER_NAME]: {
										command: 'old',
										env: { EXA_API_KEY: 'SEC' },
									},
								}
							: {}),
					},
				});
				writeFileSync(target, original);
				symlinkSync(target, link);
				const result = write_json_config(link, launch);
				expect(lstatSync(link).isSymbolicLink()).toBe(true);
				expect(
					JSON.parse(readFileSync(target, 'utf8')).mcpServers[
						SERVER_NAME
					],
				).toMatchObject(launch);
				expect(readFileSync(link + '.bak', 'utf8')).toBe(original);
				expect(result.backup).toBe(link + '.bak');
				expect(existsSync(target + '.bak')).toBe(false);
			}),
			{ numRuns: 20 },
		);
		void chmodSync;
	});
});

describe('snippet', () => {
	const client = (kind: Client['kind']): Client => ({
		id: 'x',
		name: 'X',
		kind,
		detected: true,
	});
	// Reads one shell command line the way sh does, for quoting only.
	const words_of = (line: string) => {
		const words: string[] = [];
		let current: string | undefined;
		for (let index = 0; index < line.length; index++) {
			const char = line[index];
			if (char === "'") {
				const end = line.indexOf("'", index + 1);
				if (end < 0) throw new Error('unterminated quote');
				current = (current ?? '') + line.slice(index + 1, end);
				index = end;
			} else if (char === '\\') {
				current = (current ?? '') + line[++index];
			} else if (char === ' ') {
				if (current !== undefined) words.push(current);
				current = undefined;
			} else if (/[\w@%+=:,./-]/.test(char)) {
				current = (current ?? '') + char;
			} else throw new Error('unquoted ' + JSON.stringify(char));
		}
		if (current !== undefined) words.push(current);
		return words;
	};

	it('gives a shell command that runs exactly the launch it was given', () => {
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', minLength: 1, maxLength: 20 }),
				fc.array(
					fc.oneof(
						fc.string({ unit: 'binary', maxLength: 16 }),
						fc.constantFrom(
							'',
							"it's",
							"'",
							"''",
							'a b',
							'$(x)',
							'`x`',
							'*',
							';',
							'\\',
							'"',
							'-y',
							'--flag=a b',
							'~',
							'#',
							'!',
						),
					),
					{ maxLength: 5 },
				),
				(command, args) => {
					const text = snippet(client('command'), { command, args });
					expect(words_of(text)).toEqual([
						'claude',
						'mcp',
						'add',
						'--scope',
						'user',
						SERVER_NAME,
						'--',
						command,
						...args,
					]);
				},
			),
			{ numRuns: 500 },
		);
	});

	it('gives a JSON entry that parses back to the launch', () => {
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', maxLength: 20 }),
				fc.array(fc.string({ unit: 'binary', maxLength: 12 }), {
					maxLength: 4,
				}),
				(command, args) => {
					expect(
						JSON.parse(snippet(client('json'), { command, args })),
					).toEqual({
						mcpServers: { [SERVER_NAME]: { command, args } },
					});
				},
			),
			{ numRuns: 200 },
		);
	});
});

describe('launch_command', () => {
	it('uses npx only for an entry that sits in a package cache or an installed package', () => {
		const sep = fc.constantFrom('/', '\\');
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z]{0,6}$/),
				sep,
				fc.constantFrom('_npx', 'node_modules'),
				sep,
				fc.stringMatching(/^[a-z]{1,6}$/),
				(prefix, before, directory_name, after, file) => {
					const entry =
						prefix +
						before +
						directory_name +
						after +
						file +
						'/dist/index.js';
					expect(launch_command(entry)).toEqual({
						command: 'npx',
						args: ['-y', 'mcp-retriever'],
					});
				},
			),
			{ numRuns: 200 },
		);
		fc.assert(
			fc.property(
				fc.constantFrom(
					'/srv/app/dist/index.js',
					'/home/u/my_node_modules/x/index.js',
					'/a/node_modules2/x.js',
					'/a/_npxx/x.js',
					'node_modules/x.js',
					'/a/xnode_modules/b.js',
					'dist/index.js',
					'/a/_npx',
				),
				(entry) => {
					expect(launch_command(entry)).toEqual({
						command: 'node',
						args: [resolve(entry)],
					});
				},
			),
		);
	});
});
