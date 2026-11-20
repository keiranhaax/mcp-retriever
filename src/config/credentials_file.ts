import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/**
 * A private, user-level credentials file written by `mcp-retriever
 * setup` and `mcp-retriever keys`. The server reads it at startup so
 * MCP client configurations never need to carry provider keys.
 *
 * Real environment variables always win over the file. Only the
 * settings below are ever loaded; anything else in the file is kept
 * on rewrite but ignored. A file readable by group or others is
 * refused, as SSH does for private keys.
 */
export const LOADABLE_SETTINGS = [
	'TAVILY_API_KEY',
	'BRAVE_API_KEY',
	'BRAVE_ANSWERS_API_KEY',
	'GITHUB_API_KEY',
	'EXA_API_KEY',
	'YOU_API_KEY',
	'LINKUP_API_KEY',
	'CONTEXT_DEV_API_KEY',
	'FIRECRAWL_API_KEY',
	'FIRECRAWL_BASE_URL',
	'FIRECRAWL_AGENT_URL',
	'SEARXNG_URL',
	'RETRIEVER_SPEND_CAPS',
	'RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS',
	'RETRIEVER_TOOL_GROUPS',
] as const;

export type LoadableSetting = (typeof LOADABLE_SETTINGS)[number];

const NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const HEADER = [
	'# mcp-retriever credentials',
	'# Written by `mcp-retriever setup` / `mcp-retriever keys`.',
	'# Keep this file private (mode 0600). Environment variables',
	'# with the same name take precedence over these values.',
];

type Env = Record<string, string | undefined>;

export const credentials_path = (env: Env = process.env): string => {
	const explicit = env.RETRIEVER_CREDENTIALS_FILE;
	if (explicit && explicit !== 'none') return explicit;
	const base =
		env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.startsWith('/')
			? env.XDG_CONFIG_HOME
			: join(env.HOME || homedir(), '.config');
	return join(base, 'mcp-retriever', 'credentials.env');
};

type Line =
	| { kind: 'note' }
	| { kind: 'skipped' }
	| {
			kind: 'setting';
			name: string;
			value: string;
			exported: boolean;
	  };

/**
 * A quoted value runs to its closing quote and may be followed by a
 * comment; without that closing quote, or with anything else after
 * it, the value is unreadable (undefined) and the line is skipped.
 * In an unquoted value, whitespace followed by `#` starts a comment,
 * as in a shell; a `#` inside a word is kept.
 */
const parse_value = (raw: string): string | undefined => {
	const text = raw.trim();
	const quote = text[0];
	if (quote === '"' || quote === "'") {
		const end = text.indexOf(quote, 1);
		if (end < 0) return undefined;
		const rest = text.slice(end + 1).trim();
		return !rest || rest.startsWith('#')
			? text.slice(1, end)
			: undefined;
	}
	const comment = raw.search(/\s#/);
	return (comment >= 0 ? raw.slice(0, comment) : raw).trim();
};

const parse_line = (raw: string): Line => {
	const line = raw.trim();
	if (!line || line.startsWith('#')) return { kind: 'note' };
	const match = /^(export\s+)?([^=\s]+)\s*=(.*)$/.exec(line);
	const value = match ? parse_value(match[3]) : undefined;
	if (!match || !NAME_PATTERN.test(match[2]) || value === undefined)
		return { kind: 'skipped' };
	return {
		kind: 'setting',
		name: match[2],
		value,
		exported: Boolean(match[1]),
	};
};

const split_lines = (text: string) => text.split(/\r?\n/);

/**
 * Parses `NAME=value` lines, with an optional leading `export`.
 * Comments, blanks and junk are skipped; an empty value sets nothing.
 */
export const parse_credentials = (
	text: string,
): Map<string, string> => {
	const values = new Map<string, string>();
	for (const raw of split_lines(text)) {
		const line = parse_line(raw);
		if (line.kind === 'setting' && line.value)
			values.set(line.name, line.value);
	}
	return values;
};

/** 1-based numbers of the lines that are neither notes nor settings. */
export const skipped_lines = (text: string): number[] =>
	split_lines(text).flatMap((raw, index) =>
		parse_line(raw).kind === 'skipped' ? [index + 1] : [],
	);

/**
 * `NAME=value` as written: the value is quoted when reading it bare
 * would change or reject it (outer spaces, a ` #`, a leading quote).
 */
const setting_line = (name: string, value: string): string => {
	if (parse_value(value) === value) return `${name}=${value}`;
	if (!value.includes('"')) return `${name}="${value}"`;
	if (!value.includes("'")) return `${name}='${value}'`;
	throw new Error(
		`${name} cannot be written so it reads back intact`,
	);
};

const check_values = (values: ReadonlyMap<string, string>) => {
	for (const [name, value] of values) {
		if (!NAME_PATTERN.test(name))
			throw new Error(`Invalid setting name: ${name}`);
		if (/[\r\n]/.test(value))
			throw new Error(`${name} must be a single line`);
		setting_line(name, value);
	}
};

export const serialize_credentials = (
	values: ReadonlyMap<string, string>,
): string => {
	check_values(values);
	const lines = [...HEADER, ''];
	for (const [name, value] of values)
		lines.push(setting_line(name, value));
	return `${lines.join('\n')}\n`;
};

/**
 * Rewrites `existing` to hold exactly `values`. Comments, blank and
 * unparsed lines stay where they are, and so does a setting whose
 * value did not change. A changed setting is rewritten in place
 * (still exported if it was), later duplicates of it are dropped so
 * they cannot shadow it, a removed one is dropped, and new names go
 * at the end. An empty assignment sets nothing and is kept.
 */
export const update_credentials = (
	existing: string | undefined,
	values: ReadonlyMap<string, string>,
): string => {
	if (!existing?.trim()) return serialize_credentials(values);
	check_values(values);
	const eol = existing.includes('\r\n') ? '\r\n' : '\n';
	const lines = split_lines(existing);
	if (lines.at(-1) === '') lines.pop();
	const written = new Set<string>();
	const output: string[] = [];
	for (const raw of lines) {
		const line = parse_line(raw);
		if (line.kind !== 'setting') {
			output.push(raw);
			continue;
		}
		const value = values.get(line.name);
		if (value === undefined) {
			if (!line.value) output.push(raw);
			continue;
		}
		if (written.has(line.name)) continue;
		written.add(line.name);
		output.push(
			line.value === value
				? raw
				: `${line.exported ? 'export ' : ''}${setting_line(line.name, value)}`,
		);
	}
	for (const [name, value] of values)
		if (!written.has(name)) output.push(setting_line(name, value));
	return `${output.join(eol)}${eol}`;
};

export const too_open = (mode: number): boolean =>
	(mode & 0o077) !== 0;

/**
 * The file a rewrite of `path` replaces. A symlink (a dotfiles
 * checkout, say) is written through to its target, so the atomic
 * rename never turns the link into a regular file.
 */
export const write_target = (path: string): string => {
	try {
		if (!lstatSync(path).isSymbolicLink()) return path;
	} catch {
		return path;
	}
	try {
		return realpathSync(path);
	} catch {
		// A dangling link: create the file it points at.
		return resolve(dirname(path), readlinkSync(path));
	}
};

export const read_credentials = (
	path: string,
): Map<string, string> => {
	if (!existsSync(path)) return new Map();
	return parse_credentials(readFileSync(path, 'utf8'));
};

/**
 * Atomic private write: 0700 directory, 0600 file, rename into
 * place. Hand edits survive (see `update_credentials`), and a
 * symlink is written through to its target.
 */
export const write_credentials = (
	path: string,
	values: ReadonlyMap<string, string>,
): void => {
	const target = write_target(path);
	const directory = dirname(target);
	if (!existsSync(directory)) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		chmodSync(directory, 0o700);
	}
	const text = update_credentials(
		existsSync(target) ? readFileSync(target, 'utf8') : undefined,
		values,
	);
	const temporary = join(
		directory,
		`.credentials.${randomBytes(6).toString('hex')}.tmp`,
	);
	try {
		writeFileSync(temporary, text, {
			mode: 0o600,
			flag: 'wx',
		});
		renameSync(temporary, target);
		chmodSync(target, 0o600);
	} catch (error) {
		try {
			unlinkSync(temporary);
		} catch {
			// The temporary file may never have been created.
		}
		throw error;
	}
};

/**
 * Whether the environment's value of `name` wins over the file. An
 * empty key is no key, so the file may supply it. An empty
 * RETRIEVER_* control is a deliberate setting (an empty tool group
 * list fails closed) and always stands.
 */
export const env_wins = (name: string, env: Env): boolean =>
	name.startsWith('RETRIEVER_')
		? env[name] !== undefined
		: Boolean(env[name]);

export interface LoadReport {
	path: string;
	loaded: LoadableSetting[];
	skipped_by_env: LoadableSetting[];
	/** Line numbers that are not `NAME=value`; present when any. */
	skipped_lines?: number[];
	refused?: 'permissions' | 'unreadable';
}

/** A file group or others can read is refused, except on Windows. */
const refused_for_mode = (path: string): boolean =>
	process.platform !== 'win32' && too_open(statSync(path).mode);

/**
 * Why the server will not load the credentials file, judged as
 * `load_credentials_file` judges it: RETRIEVER_CREDENTIALS_FILE=none
 * switches it off, and a file group or others can read is refused.
 * The CLI reports this beside what the file holds.
 */
export const credentials_refusal = (
	env: Env = process.env,
): 'disabled' | 'permissions' | undefined => {
	if (env.RETRIEVER_CREDENTIALS_FILE === 'none') return 'disabled';
	try {
		if (refused_for_mode(credentials_path(env))) return 'permissions';
	} catch {
		// A file that is missing holds nothing to refuse.
	}
	return undefined;
};

/**
 * Fills unset loadable settings in `env` from the credentials file.
 * Set RETRIEVER_CREDENTIALS_FILE=none to disable. Never logs values.
 */
export const load_credentials_file = (
	env: Env = process.env,
	log: (message: string) => void = (message) =>
		console.error(message),
): LoadReport | undefined => {
	if (env.RETRIEVER_CREDENTIALS_FILE === 'none') return undefined;
	const path = credentials_path(env);
	if (!existsSync(path)) return undefined;
	const report: LoadReport = {
		path,
		loaded: [],
		skipped_by_env: [],
	};
	// A broken file must not stop the server: providers configured
	// through the environment still work without it.
	let text: string;
	try {
		if (refused_for_mode(path)) {
			log(
				`Ignoring ${path}: readable by other users. Run: chmod 600 "${path}"`,
			);
			report.refused = 'permissions';
			return report;
		}
		text = readFileSync(path, 'utf8');
	} catch {
		log(`Ignoring ${path}: it could not be read`);
		report.refused = 'unreadable';
		return report;
	}
	const values = parse_credentials(text);
	// Line numbers only: a skipped line may be a pasted key.
	const skipped = skipped_lines(text);
	if (skipped.length) {
		report.skipped_lines = skipped;
		log(
			`Ignoring line(s) ${skipped.join(', ')} of ${path}: not NAME=value`,
		);
	}
	for (const name of LOADABLE_SETTINGS) {
		const value = values.get(name);
		if (!value) continue;
		if (env_wins(name, env)) {
			report.skipped_by_env.push(name);
			continue;
		}
		env[name] = value;
		report.loaded.push(name);
	}
	if (report.loaded.length > 0)
		log(`Loaded ${report.loaded.length} setting(s) from ${path}`);
	return report;
};
