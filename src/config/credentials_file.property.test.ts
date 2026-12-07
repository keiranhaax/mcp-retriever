import {
	chmodSync,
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
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	credentials_path,
	env_wins,
	load_credentials_file,
	LOADABLE_SETTINGS,
	parse_credentials,
	serialize_credentials,
	skipped_lines,
	too_open,
	update_credentials,
	write_credentials,
} from './credentials_file.js';

// Property tests for the credentials file (the setup and keys work in
// 2684dc0, 70d3f50 and the unclosed-quote and symlink fixes): what is
// written reads back exactly or is refused, hand edits survive an
// update, a line that cannot be read is skipped by number and never
// quoted, and the file can only fill settings the server lists.

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-cred-prop-'));
});
afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

const names = fc.oneof(
	fc.constantFrom(
		'TAVILY_API_KEY',
		'BRAVE_API_KEY',
		'EXA_API_KEY',
		'RETRIEVER_TOOL_GROUPS',
		'CUSTOM_X',
	),
	fc.stringMatching(/^[A-Z][A-Z0-9_]{0,12}$/),
);
const quote_heavy = fc.stringMatching(/^[a-z #="'\\\t]{0,14}$/);
const value = fc
	.oneof(
		quote_heavy,
		fc.string({ unit: 'grapheme', maxLength: 20 }),
		fc.string({ unit: 'binary', maxLength: 16 }),
		fc.constantFrom(
			'',
			' ',
			'  x  ',
			'"',
			"'",
			'""',
			"''",
			'a #b',
			'a#b',
			'#x',
			'"a" b',
			"it's",
			'say "hi"',
			'both \' and "',
			'\u{a0}x\u{a0}',
			'=',
			'='.repeat(3),
		),
		// U+2028 and U+2029 are left out here: see the KNOWN BUG test.
	)
	.filter((text) => !/[\r\n\u{2028}\u{2029}]/u.test(text));
const values_map = fc
	.uniqueArray(fc.tuple(names, value), {
		selector: ([name]) => name,
		maxLength: 8,
	})
	.map((pairs) => new Map<string, string>(pairs));

const writable = (values: Map<string, string>) => {
	try {
		return serialize_credentials(values);
	} catch {
		return undefined;
	}
};
const non_empty = (values: ReadonlyMap<string, string>) =>
	new Map([...values].filter(([, text]) => text !== ''));

describe('serialize_credentials', () => {
	it('reads back exactly what it wrote, or refuses to write it', () => {
		fc.assert(
			fc.property(values_map, (values) => {
				const text = writable(values);
				if (text === undefined) {
					// Only a value with both kinds of quote that bare reading
					// would change can be refused.
					expect(
						[...values.values()].some(
							(entry) => entry.includes('"') && entry.includes("'"),
						),
					).toBe(true);
					return;
				}
				expect(parse_credentials(text)).toEqual(non_empty(values));
				expect(skipped_lines(text)).toEqual([]);
				expect(text.endsWith('\n')).toBe(true);
			}),
			{ numRuns: 600 },
		);
	});

	it('refuses a name that is not a setting name and a value that is not one line', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constantFrom(
						'lower',
						'1A',
						'A-B',
						'A B',
						'A=B',
						'',
						' A',
						'a_b',
						'É',
					),
					fc.string({ unit: 'binary', maxLength: 8 }),
				),
				fc.string({ maxLength: 8 }),
				fc.constantFrom('\n', '\r', 'a\nb', 'a\r\nb'),
				(name, text, newline) => {
					fc.pre(!/^[A-Z][A-Z0-9_]*$/.test(name));
					expect(() =>
						serialize_credentials(new Map([[name, text]])),
					).toThrow('Invalid setting name');
					expect(() =>
						serialize_credentials(
							new Map([['GOOD_NAME', text + newline]]),
						),
					).toThrow('must be a single line');
				},
			),
			{ numRuns: 200 },
		);
	});
});

describe('serialize_credentials, known defect', () => {
	// Counterexample: serialize_credentials(new Map([['TAVILY_API_KEY',
	// 'x' + U+2028 + 'y']])) returns the line and does not throw, yet
	// parse_credentials of it is empty and skipped_lines names the line.
	// Only U+2028 and U+2029 do this (every other BMP character round-
	// trips): parse_line matches the value with (.*)$, and . stops at
	// those two line terminators. check_values refuses only CR and LF, so
	// setting_line never reaches its "cannot be written so it reads back
	// intact" refusal. Source: credentials_file.ts, the /^(export\s+)?
	// ([^=\s]+)\s*=(.*)$/ match in parse_line, and check_values.
	// write_credentials and update_credentials share the path, so a pasted
	// key with one of them is saved as an unreadable line, silently.
	it.fails('KNOWN BUG: a value with U+2028 or U+2029 is written but cannot be read back', () => {
		fc.assert(
			fc.property(
				fc.constantFrom('\u{2028}', '\u{2029}'),
				fc.constantFrom('x', '', ' '),
				fc.constantFrom('', 'y'),
				(separator, left, right) => {
					const values = new Map([
						['TAVILY_API_KEY', left + separator + right],
					]);
					// The contract: it reads back intact, or the write is refused.
					let text: string | undefined;
					try {
						text = serialize_credentials(values);
					} catch {
						return;
					}
					expect(parse_credentials(text)).toEqual(values);
				},
			),
			{ numRuns: 20 },
		);
	});
});

describe('update_credentials', () => {
	// Each template carries what it is, so the model needs no parser.
	type Template = {
		text: string;
		kind: 'note' | 'skipped' | 'setting';
		name?: string;
		shown?: string;
	};
	const template = fc.oneof(
		fc.constantFrom<Template>(
			{ text: '# a comment', kind: 'note' },
			{ text: '#TAVILY_API_KEY=commented', kind: 'note' },
			{ text: '', kind: 'note' },
			{ text: '   ', kind: 'note' },
			{ text: 'garbage line', kind: 'skipped' },
			{ text: 'lower=1', kind: 'skipped' },
			{ text: 'NAME="unclosed', kind: 'skipped' },
			{ text: "TAVILY_API_KEY='unclosed", kind: 'skipped' },
			{ text: 'EXA_API_KEY="a" b', kind: 'skipped' },
			{ text: '=novalue', kind: 'skipped' },
			{ text: 'export =x', kind: 'skipped' },
		),
		fc
			.tuple(
				fc.constantFrom(
					'TAVILY_API_KEY',
					'BRAVE_API_KEY',
					'EXA_API_KEY',
					'CUSTOM_X',
				),
				fc.constantFrom(
					['=plain', 'plain'],
					['= spaced  ', 'spaced'],
					['=word # comment', 'word'],
					['=a#b', 'a#b'],
					['="quoted value"', 'quoted value'],
					['="q" # why', 'q'],
					["='single'", 'single'],
					['=', ''],
					['=""', ''],
				),
				fc.boolean(),
			)
			.map(
				([name, [rest, shown], exported]): Template => ({
					text: (exported ? 'export ' : '') + name + rest,
					kind: 'setting',
					name,
					shown,
				}),
			),
	);
	const file_of = fc.tuple(
		fc.array(template, { maxLength: 14 }),
		fc.constantFrom('\n', '\r\n'),
		fc.boolean(),
	);

	it('names the lines it cannot read, by number, and nothing else', () => {
		fc.assert(
			fc.property(file_of, ([lines, eol, final]) => {
				const text =
					lines.map((line) => line.text).join(eol) +
					(final ? eol : '');
				const expected = lines.flatMap((line, index) =>
					line.kind === 'skipped' ? [index + 1] : [],
				);
				expect(skipped_lines(text)).toEqual(expected);
				// A setting is the last one of its name that has a value.
				const shown = new Map<string, string>();
				for (const line of lines)
					if (line.kind === 'setting' && line.shown)
						shown.set(line.name!, line.shown);
				expect(parse_credentials(text)).toEqual(shown);
			}),
			{ numRuns: 400 },
		);
	});

	it('holds exactly the new values, keeps what a person wrote, and settles after one pass', () => {
		fc.assert(
			fc.property(
				file_of,
				values_map,
				([lines, eol, final], values) => {
					fc.pre(writable(values) !== undefined);
					const existing =
						lines.map((line) => line.text).join(eol) +
						(final ? eol : '');
					const updated = update_credentials(existing, values);
					// What it holds is what was asked for.
					expect(parse_credentials(updated)).toEqual(
						non_empty(values),
					);
					if (existing.trim() === '') {
						// A file with nothing in it is written afresh.
						expect(updated).toBe(serialize_credentials(values));
						return;
					}
					// Notes and unreadable lines stay, in order, as written.
					const after = updated.split(/\r?\n/);
					if (after.at(-1) === '') after.pop();
					let cursor = 0;
					// A last blank line with no newline after it is the file's own
					// line ending, not a line of text.
					const text_lines =
						!final && lines.at(-1)?.text === ''
							? lines.slice(0, -1)
							: lines;
					for (const line of text_lines) {
						if (line.kind === 'setting') continue;
						const found = after.indexOf(line.text, cursor);
						expect(found).toBeGreaterThanOrEqual(cursor);
						cursor = found + 1;
					}
					// The file keeps the line ending it already used.
					if (existing.includes('\r\n'))
						expect(/(^|[^\r])\n/.test(updated)).toBe(false);
					else expect(updated.includes('\r')).toBe(false);
					// A second pass changes nothing. (A file emptied of every
					// setting is the one case it does: it becomes a bare newline,
					// and the next pass writes the header again.)
					if (updated.trim() !== '')
						expect(update_credentials(updated, values)).toBe(updated);
				},
			),
			{ numRuns: 500 },
		);
	});

	it('leaves a setting that already has the right value exactly as written', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(
					'TAVILY_API_KEY=abc # my key',
					'export TAVILY_API_KEY="abc"   # quoted',
					"TAVILY_API_KEY='abc'",
					'TAVILY_API_KEY =  abc',
				),
				fc.array(fc.constantFrom('# note', '', 'junk'), {
					maxLength: 3,
				}),
				(line, around) => {
					const existing =
						[...around, line, ...around].join('\n') + '\n';
					expect(
						update_credentials(
							existing,
							new Map([['TAVILY_API_KEY', 'abc']]),
						),
					).toBe(existing);
				},
			),
		);
	});

	it('rewrites a changed setting where it stood, still exported if it was', () => {
		fc.assert(
			fc.property(
				fc.boolean(),
				fc.array(
					fc.constantFrom('# note', '', 'junk', '  # indented'),
					{ maxLength: 3 },
				),
				fc.array(
					fc.constantFrom('# note', '', 'junk', '  # indented'),
					{ maxLength: 3 },
				),
				value.filter((text) => text !== '' && text !== 'old'),
				(exported, above, below, replacement) => {
					fc.pre(
						writable(new Map([['EXA_API_KEY', replacement]])) !==
							undefined,
					);
					const line =
						(exported ? 'export ' : '') + 'EXA_API_KEY=old';
					const existing =
						[...above, line, ...below].join('\n') + '\n';
					const updated = update_credentials(
						existing,
						new Map([['EXA_API_KEY', replacement]]),
					);
					const rows = updated.split('\n');
					const at = above.length;
					expect(rows.slice(0, at)).toEqual(above);
					expect(rows[at].startsWith('export ')).toBe(exported);
					expect(parse_credentials(rows[at]).get('EXA_API_KEY')).toBe(
						replacement,
					);
				},
			),
			{ numRuns: 200 },
		);
	});

	it('drops later duplicates of a changed setting so none can shadow it', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 2, max: 5 }),
				value,
				(copies, replacement) => {
					fc.pre(
						replacement !== '' &&
							writable(new Map([['EXA_API_KEY', replacement]])) !==
								undefined,
					);
					const existing =
						Array.from(
							{ length: copies },
							(_, index) => 'EXA_API_KEY=old' + index,
						).join('\n') + '\n';
					const updated = update_credentials(
						existing,
						new Map([['EXA_API_KEY', replacement]]),
					);
					expect(parse_credentials(updated).get('EXA_API_KEY')).toBe(
						replacement,
					);
					expect(
						updated
							.split('\n')
							.filter((raw) => raw.includes('EXA_API_KEY')),
					).toHaveLength(1);
				},
			),
			{ numRuns: 200 },
		);
	});
});

describe('env_wins', () => {
	it('lets a defined RETRIEVER_ control stand even when empty, and a key only when it is non-empty', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constantFrom(
						'RETRIEVER_TOOL_GROUPS',
						'RETRIEVER_SPEND_CAPS',
						'RETRIEVER_X',
					),
					fc.constantFrom(
						'TAVILY_API_KEY',
						'EXA_API_KEY',
						'SEARXNG_URL',
						'retriever_lower',
						'XRETRIEVER_Y',
					),
				),
				fc.constantFrom(undefined, '', ' ', '0', 'value'),
				(name, setting) => {
					const env =
						setting === undefined ? {} : { [name]: setting };
					const expected = name.startsWith('RETRIEVER_')
						? setting !== undefined
						: Boolean(setting);
					expect(env_wins(name, env)).toBe(expected);
				},
			),
		);
	});
});

describe('load_credentials_file', () => {
	const hostile_names = [
		'PATH',
		'NODE_OPTIONS',
		'LD_PRELOAD',
		'HOME',
		'RETRIEVER_CREDENTIALS_FILE',
		'MCP_API_KEY',
		'GUARD_MAX_TREE_RSS_MB',
		'NODE_EXTRA_CA_CERTS',
		'RETRIEVER_RESULT_DIR',
	];
	const loadable = fc.constantFrom(...LOADABLE_SETTINGS);

	it('fills only the settings the server lists, only where the environment is silent', () => {
		fc.assert(
			fc.property(
				fc.uniqueArray(
					fc.tuple(
						fc.oneof(
							loadable,
							fc.constantFrom(...hostile_names),
							names,
						),
						fc.stringMatching(/^[a-z0-9]{1,8}$/),
					),
					{
						selector: ([name]) => name,
						maxLength: 10,
					},
				),
				fc.array(fc.tuple(loadable, fc.constantFrom('', 'env')), {
					maxLength: 6,
				}),
				(file_entries, env_entries) => {
					const path = join(directory, 'credentials.env');
					writeFileSync(
						path,
						file_entries
							.map(([name, text]) => name + '=' + text)
							.join('\n') + '\n',
						{ mode: 0o600 },
					);
					const env: Record<string, string | undefined> = {
						RETRIEVER_CREDENTIALS_FILE: path,
					};
					for (const [name, text] of env_entries) env[name] = text;
					const before = { ...env };
					const messages: string[] = [];
					const report = load_credentials_file(env, (message) =>
						messages.push(message),
					);
					const from_file = new Map(file_entries);
					for (const name of Object.keys(env)) {
						if (name === 'RETRIEVER_CREDENTIALS_FILE') continue;
						if (name in before) {
							// Already set: unchanged unless it is an empty key the file may fill.
							const filled =
								!env_wins(name, before) &&
								(LOADABLE_SETTINGS as readonly string[]).includes(
									name,
								) &&
								from_file.has(name);
							expect(env[name]).toBe(
								filled ? from_file.get(name) : before[name],
							);
						} else {
							// New: only a loadable setting the file had.
							expect(
								LOADABLE_SETTINGS as readonly string[],
							).toContain(name);
							expect(env[name]).toBe(from_file.get(name));
						}
					}
					expect(
						report?.loaded.every((name) =>
							(LOADABLE_SETTINGS as readonly string[]).includes(name),
						),
					).toBe(true);
					// A value never reaches the log.
					for (const message of messages)
						for (const [, text] of file_entries)
							expect(message.includes('=' + text)).toBe(false);
				},
			),
			{ numRuns: 300 },
		);
	});

	it('refuses a file that group or others can read, for every such mode', () => {
		fc.assert(
			fc.property(fc.integer({ min: 0, max: 0o777 }), (mode) => {
				const path = join(directory, 'credentials.env');
				writeFileSync(path, 'TAVILY_API_KEY=secretvalue\n');
				chmodSync(path, mode);
				const env: Record<string, string | undefined> = {
					RETRIEVER_CREDENTIALS_FILE: path,
				};
				const messages: string[] = [];
				const report = load_credentials_file(env, (message) =>
					messages.push(message),
				);
				expect(too_open(mode)).toBe((mode & 0o077) !== 0);
				if ((mode & 0o077) !== 0) {
					expect(report?.refused).toBe('permissions');
					expect(env.TAVILY_API_KEY).toBeUndefined();
				} else if ((mode & 0o400) !== 0) {
					expect(report?.refused).toBeUndefined();
					expect(env.TAVILY_API_KEY).toBe('secretvalue');
				}
				for (const message of messages)
					expect(message).not.toContain('secretvalue');
				chmodSync(path, 0o600);
			}),
			{ numRuns: 150 },
		);
	});

	it('does nothing when switched off or when there is no file', () => {
		const env: Record<string, string | undefined> = {
			RETRIEVER_CREDENTIALS_FILE: 'none',
		};
		expect(load_credentials_file(env, () => {})).toBeUndefined();
		const missing: Record<string, string | undefined> = {
			RETRIEVER_CREDENTIALS_FILE: join(directory, 'absent.env'),
		};
		expect(load_credentials_file(missing, () => {})).toBeUndefined();
		expect(Object.keys(missing)).toEqual([
			'RETRIEVER_CREDENTIALS_FILE',
		]);
	});

	it('reports the line numbers it could not read and not their text', () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.constantFrom(
						'# note',
						'TAVILY_API_KEY=ok',
						'PASTED_SECRET_TEXT',
						'NAME="unclosed secret',
						'lower=secret',
					),
					{ maxLength: 8 },
				),
				(lines) => {
					const path = join(directory, 'credentials.env');
					writeFileSync(path, lines.join('\n') + '\n', {
						mode: 0o600,
					});
					const messages: string[] = [];
					const report = load_credentials_file(
						{ RETRIEVER_CREDENTIALS_FILE: path },
						(message) => messages.push(message),
					);
					const expected = lines.flatMap((raw, index) =>
						/SECRET|secret/.test(raw) ? [index + 1] : [],
					);
					expect(report?.skipped_lines ?? []).toEqual(expected);
					for (const message of messages)
						expect(message).not.toMatch(/secret|SECRET/);
				},
			),
			{ numRuns: 100 },
		);
	});
});

describe('write_credentials', () => {
	it('writes an atomic, private file that reads back, leaving no scratch file', () => {
		fc.assert(
			fc.property(values_map, values_map, (first, second) => {
				fc.pre(
					writable(first) !== undefined &&
						writable(second) !== undefined,
				);
				const folder = join(directory, 'a', 'b');
				const path = join(folder, 'credentials.env');
				rmSync(join(directory, 'a'), {
					recursive: true,
					force: true,
				});
				write_credentials(path, first);
				write_credentials(path, second);
				expect(parse_credentials(readFileSync(path, 'utf8'))).toEqual(
					non_empty(second),
				);
				expect(statSync(path).mode & 0o777).toBe(0o600);
				expect(statSync(folder).mode & 0o777).toBe(0o700);
				expect(readdirSync(folder)).toEqual(['credentials.env']);
			}),
			{ numRuns: 60 },
		);
	});

	it('writes through a symlink to its target and leaves the link a link', () => {
		fc.assert(
			fc.property(values_map, fc.boolean(), (values, dangling) => {
				fc.pre(writable(values) !== undefined);
				const store = join(directory, 'dotfiles');
				mkdirSync(store, { recursive: true });
				const target = join(store, 'credentials.env');
				rmSync(target, { force: true });
				if (!dangling)
					writeFileSync(target, '# mine\nTAVILY_API_KEY=old\n', {
						mode: 0o600,
					});
				const config = join(directory, 'config');
				mkdirSync(config, { recursive: true });
				const link = join(config, 'credentials.env');
				rmSync(link, { force: true });
				symlinkSync(target, link);
				write_credentials(link, values);
				expect(lstatSync(link).isSymbolicLink()).toBe(true);
				expect(
					parse_credentials(readFileSync(target, 'utf8')),
				).toEqual(non_empty(values));
				if (!dangling)
					expect(
						readFileSync(target, 'utf8').startsWith('# mine\n'),
					).toBe(true);
			}),
			{ numRuns: 60 },
		);
	});
});

describe('credentials_path', () => {
	it('uses an explicit path, then an absolute XDG_CONFIG_HOME, then HOME', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(undefined, '', 'none', '/x/custom.env'),
				fc.constantFrom(undefined, '', 'relative/dir', '/xdg'),
				fc.constantFrom('/home/u', '/root'),
				(explicit, xdg, home) => {
					const path = credentials_path({
						RETRIEVER_CREDENTIALS_FILE: explicit,
						XDG_CONFIG_HOME: xdg,
						HOME: home,
					});
					if (explicit && explicit !== 'none')
						expect(path).toBe(explicit);
					else if (xdg && xdg.startsWith('/'))
						expect(path).toBe(xdg + '/mcp-retriever/credentials.env');
					else
						expect(path).toBe(
							home + '/.config/mcp-retriever/credentials.env',
						);
				},
			),
		);
	});
});
