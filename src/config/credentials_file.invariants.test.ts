import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	credentials_path,
	credentials_refusal,
	LOADABLE_SETTINGS,
	load_credentials_file,
	parse_credentials,
	serialize_credentials,
	skipped_lines,
	too_open,
	update_credentials,
	write_credentials,
} from './credentials_file.js';

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-cred-inv-'));
});
afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

// Characters that make a value hard to write and read back: quotes of
// both kinds, comment markers, blanks of several kinds, an equals
// sign, a backslash, and a word that looks like a keyword.
const tricky_unit = fc.constantFrom(
	'a',
	'Z',
	'0',
	'_',
	'-',
	' ',
	'\t',
	' ',
	'#',
	'"',
	"'",
	'=',
	'\\',
	'$',
	'é',
	'日',
	'😀',
	'export ',
);
const value = fc.string({ unit: tricky_unit, maxLength: 14 });
const NAMES = [
	'TAVILY_API_KEY',
	'BRAVE_API_KEY',
	'EXA_API_KEY',
	'RETRIEVER_SPEND_CAPS',
	'OTHER_SETTING',
];
const settings = fc.dictionary(fc.constantFrom(...NAMES), value);
const as_map = (record: Record<string, string>) =>
	new Map(Object.entries(record));
const non_empty = (map: ReadonlyMap<string, string>) =>
	new Map([...map].filter(([, text]) => text !== ''));

describe('reading and writing values', () => {
	// TESTED over random maps of up to 5 settings whose values are
	// built from quotes, comment markers, blanks and keywords: a map
	// either cannot be written intact (the writer says so with an
	// Error; this happens only for a value holding both kinds of
	// quote and starting with one) or reads back exactly as written,
	// apart from empty values, which set nothing by design.
	it('reads back what it writes, or refuses to write it', () => {
		fc.assert(
			fc.property(settings, (record) => {
				const map = as_map(record);
				let text: string;
				try {
					text = serialize_credentials(map);
				} catch (error) {
					expect(error).toBeInstanceOf(Error);
					expect(String((error as Error).message)).toMatch(
						/cannot be written so it reads back intact/,
					);
					return;
				}
				expect(parse_credentials(text)).toEqual(non_empty(map));
			}),
			{ numRuns: 500 },
		);
	});

	const name = fc.constantFrom(...NAMES);
	const spaces = fc.constantFrom('', ' ', '\t');
	const written_value = fc.oneof(
		fc.constantFrom('abc', 'a#b', 'a=b', '', 'x y'),
		fc
			.string({ unit: fc.constantFrom('a', 'b', '1'), maxLength: 5 })
			.map((s) => '"' + s + '"'),
		fc
			.string({ unit: fc.constantFrom('a', 'b', '1'), maxLength: 5 })
			.map((s) => "'" + s + "'"),
		fc.constantFrom(
			'abc # comment',
			'"abc" # comment',
			'abc#nocomment',
		),
		fc.constantFrom('"unterminated', "'", 'a"b\'c'),
	);
	const line = fc.oneof(
		fc.constantFrom(
			'',
			'   ',
			'# a comment',
			'#TAVILY_API_KEY=ignored',
			'# x',
		),
		fc.constantFrom(
			'garbage',
			'lower=case',
			'=novalue',
			'A B=C',
			'TAVILY_API_KEY',
		),
		fc
			.tuple(fc.boolean(), name, spaces, spaces, written_value)
			.map(
				([exported, setting, before, after, text]) =>
					(exported ? 'export ' : '') +
					setting +
					before +
					'=' +
					after +
					text,
			),
	);
	const existing = fc
		.tuple(
			fc.array(line, { maxLength: 12 }),
			fc.constantFrom('\n', '\r\n'),
			fc.boolean(),
		)
		.map(
			([lines, eol, final]) => lines.join(eol) + (final ? eol : ''),
		);

	// TESTED over random existing files (up to 12 lines: comments,
	// blanks, junk, duplicated and differently quoted settings, with
	// either line ending) and random new values. Invariants of a
	// rewrite:
	//  1. it holds exactly the new values (no setting survives that was
	//     not asked for, none is lost or shadowed by an older
	//     duplicate), or the writer refuses with an Error;
	//  2. every comment, blank and unreadable line of the old file is
	//     still there, in the same order;
	//  3. rewriting again with the same values changes nothing, unless
	//     the first rewrite left only blank text (see the cosmetic
	//     KNOWN BUG test below).
	it('rewrites a hand-edited file to hold exactly the new values', () => {
		fc.assert(
			fc.property(existing, settings, (old, record) => {
				const map = as_map(record);
				let next: string;
				try {
					next = update_credentials(old, map);
				} catch (error) {
					// Only the writer's own refusal is acceptable here.
					expect(String((error as Error).message)).toMatch(
						/cannot be written so it reads back intact/,
					);
					return;
				}
				expect(parse_credentials(next)).toEqual(non_empty(map));
				if (next.trim() !== '')
					expect(update_credentials(next, map)).toBe(next);
				// Comments, blanks and unreadable lines of a real file stay.
				// A file of blanks only counts as empty and is started afresh.
				const unreadable = new Set(skipped_lines(old));
				const old_lines = old
					.split(/\r?\n/)
					.filter(
						(raw, index) =>
							raw.trim().startsWith('#') ||
							unreadable.has(index + 1) ||
							(raw.trim() === '' && old.trim() !== ''),
					);
				const new_lines = next.split(/\r?\n/);
				let cursor = 0;
				for (const raw of old_lines) {
					const found = new_lines.indexOf(raw, cursor);
					if (raw === '' && found < 0 && old.endsWith('\n')) continue;
					expect(
						found,
						'lost line ' + JSON.stringify(raw),
					).toBeGreaterThanOrEqual(0);
					cursor = found + 1;
				}
			}),
			{ numRuns: 500 },
		);
	});
});

describe('reading one line', () => {
	const NAME = 'TAVILY_API_KEY';
	// TESTED over the enumerated forms of one line (26): plain,
	// spaced and exported settings; a comment after a value (and a #
	// inside a word, which is kept); quoted values with comments and
	// blanks inside; values that cannot be read (text after the closing
	// quote, no closing quote), which are skipped; empty values, which
	// set nothing; and lines that are not settings (comments, junk,
	// lower-case names, no name) - each in the shape the file has when
	// it is written by hand, with either line ending. A "#" that starts
	// a word is a comment after "=", whatever blanks precede it.
	it('reads each form of a line as a shell would', () => {
		const cases: [string, string | undefined][] = [
			[NAME + '=abc', 'abc'],
			[NAME + ' = abc', 'abc'],
			['export ' + NAME + '=abc', 'abc'],
			['export   ' + NAME + ' = abc  ', 'abc'],
			[NAME + '=abc # note', 'abc'],
			[NAME + '=abc#kept', 'abc#kept'],
			[NAME + '=#kept', '#kept'],
			[NAME + '= # only a comment', undefined],
			[NAME + '=	# only a comment', undefined],
			[NAME + '="a # b"', 'a # b'],
			[NAME + "='a b' # note", 'a b'],
			[NAME + '="a"   ', 'a'],
			[NAME + '="a" b', undefined],
			[NAME + '="open', undefined],
			[NAME + '=""', undefined],
			[NAME + '=', undefined],
			[NAME.toLowerCase() + '=abc', undefined],
			['1' + NAME + '=abc', undefined],
			['=abc', undefined],
			['garbage', undefined],
			['A B=c', undefined],
			['# ' + NAME + '=abc', undefined],
			['', undefined],
			[NAME + '=abc\r', 'abc'],
			[NAME + '=a=b', 'a=b'],
			[NAME + '=a"b', 'a"b'],
		];
		for (const [line, expected] of cases)
			for (const eol of ['\n', '\r\n'])
				expect(
					parse_credentials(line + eol).get(NAME),
					JSON.stringify(line),
				).toBe(expected);
	});
});

describe('lines that cannot be read', () => {
	// TESTED over one enumerated file of 11 lines: the lines reported
	// as unreadable (by 1-based number) are exactly the junk, the
	// unquoted-looking names in lower case, a missing name, a quoted
	// value with text after it and one never closed. Comments, blanks
	// and settings, including those with an empty value, are not.
	it('reports exactly the lines that are neither settings nor notes', () => {
		const text = [
			'TAVILY_API_KEY=abc',
			'TAVILY_API_KEY="a" b',
			'TAVILY_API_KEY="open',
			'garbage',
			'tavily_api_key=abc',
			'# comment',
			'',
			'TAVILY_API_KEY=',
			'TAVILY_API_KEY= # c',
			'=abc',
			'export EXA_API_KEY = x',
		].join('\n');
		expect([...skipped_lines(text)]).toEqual([2, 3, 4, 5, 10]);
	});
});

describe('rewriting twice', () => {
	// REFUTED, cosmetic. Removing the last setting from a file that
	// held nothing else leaves just "\n", and the next rewrite treats
	// a blank file as new and writes the header comment into it, so
	// two rewrites with the same values differ. No setting is lost or
	// added either way.
	it.fails('KNOWN BUG: a rewrite that empties the file is not idempotent', () => {
		const once = update_credentials('TAVILY_API_KEY=a\n', new Map());
		expect(update_credentials(once, new Map())).toBe(once);
	});
});

describe('permissions', () => {
	// PROVED by enumeration of every 12-bit mode (4096 values): a mode
	// is too open exactly when group or others have any bit.
	it('treats a mode as too open exactly when group or others hold a bit', () => {
		for (let mode = 0; mode <= 0o7777; mode++)
			if (
				too_open(mode) !==
				((mode & 0o070) !== 0 || (mode & 0o007) !== 0)
			)
				expect.fail('mode ' + mode.toString(8));
	});

	// PROVED by enumeration of every permission mode the owner can
	// read through (256 modes: all combinations of the other eight
	// bits with the owner-read bit set), each on a real file: the file
	// is loaded exactly when neither group nor others hold a bit; any
	// other mode leaves the environment untouched, is reported as
	// refused for its permissions and tells the operator to chmod.
	it('loads a file exactly when only its owner can use it', () => {
		const path = join(directory, 'credentials.env');
		writeFileSync(path, 'TAVILY_API_KEY=file-value\n');
		for (let rest = 0; rest < 256; rest++) {
			const mode = 0o400 | (rest & 0o377);
			// Bit 8 (0o400) is always set; vary the lower eight bits.
			chmodSync(path, mode);
			const env: Record<string, string | undefined> = {
				RETRIEVER_CREDENTIALS_FILE: path,
			};
			const messages: string[] = [];
			const report = load_credentials_file(env, (m) =>
				messages.push(m),
			);
			const open = (mode & 0o077) !== 0;
			expect(credentials_refusal(env), mode.toString(8)).toBe(
				open ? 'permissions' : undefined,
			);
			if (open) {
				expect(report?.refused, mode.toString(8)).toBe('permissions');
				expect(env.TAVILY_API_KEY).toBeUndefined();
				expect(messages.join('\n')).toContain('chmod 600');
			} else {
				expect(report?.refused).toBeUndefined();
				expect(env.TAVILY_API_KEY).toBe('file-value');
			}
		}
	});

	// TESTED: a write leaves the file private (0600) and the new
	// directory private (0700), whatever the old file's mode was,
	// leaves no temporary file, and keeps a symlink a symlink while
	// writing through to its target.
	it('writes privately, atomically and through a symlink', () => {
		const target = join(directory, 'real', 'credentials.env');
		mkdirSync(join(directory, 'real'));
		writeFileSync(target, 'OLD=1\n', { mode: 0o644 });
		chmodSync(target, 0o644);
		const link = join(directory, 'link.env');
		symlinkSync(target, link);
		write_credentials(link, new Map([['TAVILY_API_KEY', 'abc']]));
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(lstatSync(target).mode & 0o777).toBe(0o600);
		expect(
			parse_credentials(readFileSync(link, 'utf8')).get(
				'TAVILY_API_KEY',
			),
		).toBe('abc');
		expect(readdirSync(join(directory, 'real'))).toEqual([
			'credentials.env',
		]);

		const fresh = join(directory, 'new', 'deeper', 'credentials.env');
		write_credentials(fresh, new Map([['EXA_API_KEY', 'k']]));
		expect(lstatSync(fresh).mode & 0o777).toBe(0o600);
		expect(
			lstatSync(join(directory, 'new', 'deeper')).mode & 0o777,
		).toBe(0o700);
	});

	// TESTED: a write that fails (the target is a directory) throws,
	// leaves no temporary file behind and leaves the target as it was.
	it('cleans up after a failed write', () => {
		const target = join(directory, 'credentials.env');
		mkdirSync(target);
		writeFileSync(join(target, 'keep'), 'x');
		expect(() =>
			write_credentials(target, new Map([['TAVILY_API_KEY', 'abc']])),
		).toThrow();
		expect(readdirSync(directory)).toEqual(['credentials.env']);
		expect(readdirSync(target)).toEqual(['keep']);
	});
});

describe('loading into the environment', () => {
	const SECRET = 'SECRET-VALUE-';
	const env_value = fc.constantFrom(undefined, '', 'from-env');
	const file_value = fc.option(fc.constantFrom('file-1', 'file-2'), {
		nil: undefined,
	});

	// TESTED over random environments and files that name any subset
	// of the 15 loadable settings, four settings that are not loadable
	// and junk lines, with secret-looking values. Invariants:
	//  1. a setting the environment already has wins (an empty key
	//     counts as unset; an empty RETRIEVER_* control counts as set);
	//  2. otherwise the file's value is loaded; nothing else changes;
	//  3. only the loadable names are ever written;
	//  4. nothing the file holds is ever logged, only line numbers.
	it('lets the environment win and loads only what it may', () => {
		fc.assert(
			fc.property(
				fc.tuple(
					...LOADABLE_SETTINGS.map(() =>
						fc.tuple(env_value, file_value),
					),
				),
				fc.array(
					fc.constantFrom(
						'NOT_LOADABLE',
						'PATH',
						'HOME',
						'OTHER_TOKEN',
					),
					{
						maxLength: 4,
					},
				),
				fc.array(
					fc.constantFrom(
						'junk ' + SECRET + 'x',
						'a b=' + SECRET + 'y',
					),
					{
						maxLength: 2,
					},
				),
				(pairs, extra_names, junk) => {
					const path = join(directory, 'inv.env');
					const lines: string[] = [];
					const env: Record<string, string | undefined> = {
						RETRIEVER_CREDENTIALS_FILE: path,
					};
					LOADABLE_SETTINGS.forEach((name, index) => {
						const [from_env, from_file] = pairs[index];
						if (from_env !== undefined) env[name] = from_env;
						if (from_file !== undefined)
							lines.push(name + '=' + SECRET + from_file);
					});
					for (const extra of extra_names)
						lines.push(extra + '=' + SECRET + 'extra');
					lines.push(...junk);
					writeFileSync(path, lines.join('\n') + '\n', {
						mode: 0o600,
					});
					chmodSync(path, 0o600);
					const before = { ...env };
					const messages: string[] = [];
					load_credentials_file(env, (m) => messages.push(m));
					LOADABLE_SETTINGS.forEach((name, index) => {
						const [from_env, from_file] = pairs[index];
						const env_wins = name.startsWith('RETRIEVER_')
							? from_env !== undefined
							: Boolean(from_env);
						const expected =
							from_file === undefined || env_wins
								? before[name]
								: SECRET + from_file;
						expect(env[name], name).toBe(expected);
					});
					for (const key of Object.keys(env))
						if (
							!(LOADABLE_SETTINGS as readonly string[]).includes(key)
						)
							expect(env[key], key).toBe(before[key]);
					for (const key of Object.keys(env))
						if (!(key in before))
							expect(
								LOADABLE_SETTINGS as readonly string[],
							).toContain(key);
					expect(messages.join('\n')).not.toContain(SECRET);
				},
			),
			{ numRuns: 100 },
		);
	});

	// TESTED: the default path is under the config directory (an
	// absolute XDG_CONFIG_HOME, else HOME/.config), an explicit path
	// wins, and "none" is not a path.
	it('resolves the path from the environment only', () => {
		const home = fc.constantFrom('/home/u', '/root', '/tmp/h h');
		fc.assert(
			fc.property(
				home,
				fc.option(fc.constantFrom('/xdg', 'relative/xdg', ''), {
					nil: undefined,
				}),
				(h, xdg) => {
					const path = credentials_path({
						HOME: h,
						XDG_CONFIG_HOME: xdg,
					});
					const base =
						xdg && xdg.startsWith('/') ? xdg : h + '/.config';
					expect(path).toBe(base + '/mcp-retriever/credentials.env');
					expect(
						credentials_path({
							HOME: h,
							RETRIEVER_CREDENTIALS_FILE: 'none',
						}),
					).toBe(h + '/.config/mcp-retriever/credentials.env');
					expect(
						credentials_path({ RETRIEVER_CREDENTIALS_FILE: '/x/y' }),
					).toBe('/x/y');
				},
			),
			{ numRuns: 50 },
		);
		expect(existsSync(directory)).toBe(true);
	});
});
