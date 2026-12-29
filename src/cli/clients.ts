import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
	LOADABLE_SETTINGS,
	write_target,
} from '../config/credentials_file.js';

/**
 * Client registration for the setup TUI. Every entry launches the
 * server without keys; the server reads the private credentials
 * file. JSON clients can be updated in place (with a private
 * backup); others get a snippet or command to run.
 */

export interface Launch {
	command: string;
	args: string[];
}

export const SERVER_NAME = 'mcp-retriever';

/**
 * `npx` when `entry` (the running entry file) sits in a package
 * cache or an installed package, else that build's own path.
 */
export const launch_command = (entry: string): Launch => {
	if (/[\\/](_npx|node_modules)[\\/]/.test(entry))
		return { command: 'npx', args: ['-y', 'mcp-retriever'] };
	return { command: 'node', args: [resolve(entry)] };
};

export interface Client {
	id: string;
	name: string;
	kind: 'json' | 'command' | 'toml';
	path?: string;
	detected: boolean;
}

export const detect_clients = (home = homedir()): Client[] => {
	const desktop =
		process.platform === 'darwin'
			? join(
					home,
					'Library/Application Support/Claude/claude_desktop_config.json',
				)
			: process.platform === 'win32'
				? join(
						process.env.APPDATA ?? join(home, 'AppData/Roaming'),
						'Claude/claude_desktop_config.json',
					)
				: join(home, '.config/Claude/claude_desktop_config.json');
	const cursor = join(home, '.cursor/mcp.json');
	const codex = join(home, '.codex/config.toml');
	const has_dir = (path: string) => existsSync(dirname(path));
	return [
		{
			id: 'claude-code',
			name: 'Claude Code',
			kind: 'command',
			detected: existsSync(join(home, '.claude')),
		},
		{
			id: 'claude-desktop',
			name: 'Claude Desktop',
			kind: 'json',
			path: desktop,
			detected: has_dir(desktop),
		},
		{
			id: 'cursor',
			name: 'Cursor',
			kind: 'json',
			path: cursor,
			detected: has_dir(cursor),
		},
		{
			id: 'codex',
			name: 'Codex',
			kind: 'toml',
			path: codex,
			detected: existsSync(codex),
		},
	];
};

const quote_shell = (value: string) =>
	/^[\w@%+=:,./-]+$/.test(value)
		? value
		: `'${value.replace(/'/g, `'\\''`)}'`;

export const snippet = (client: Client, launch: Launch): string => {
	if (client.kind === 'command')
		return [
			'claude',
			'mcp',
			'add',
			'--scope',
			'user',
			SERVER_NAME,
			'--',
			launch.command,
			...launch.args,
		]
			.map(quote_shell)
			.join(' ');
	if (client.kind === 'toml')
		return [
			`[mcp_servers.${SERVER_NAME.replace(/-/g, '_')}]`,
			`command = ${JSON.stringify(launch.command)}`,
			`args = ${JSON.stringify(launch.args)}`,
		].join('\n');
	return JSON.stringify(
		{ mcpServers: { [SERVER_NAME]: launch } },
		null,
		2,
	);
};

export interface MergeResult {
	text: string;
	status: 'added' | 'updated' | 'replaced' | 'unchanged';
	/** Settings taken out of this server's entry, names only. */
	moved: string[];
}

const is_record = (
	value: unknown,
): value is Record<string, unknown> =>
	Boolean(value) &&
	typeof value === 'object' &&
	!Array.isArray(value);

const LOADABLE = new Set<string>(LOADABLE_SETTINGS);

const REMOTE_FIELDS = ['url', 'serverUrl', 'httpUrl'];

/**
 * Whether an entry reaches the server some other way than by a
 * local command: a URL, or a transport type other than stdio. The
 * launch command is not merged into such an entry, which would
 * leave a hybrid each client resolves its own way.
 */
const other_kind = (entry: Record<string, unknown>): boolean =>
	(entry.type !== undefined && entry.type !== 'stdio') ||
	REMOTE_FIELDS.some((field) => field in entry);

/**
 * Provider keys and URLs move from a client entry into the
 * credentials file. RETRIEVER_* controls stay inline: they can
 * differ per client, and the environment wins over the file.
 */
const moves_to_file = (
	name: string,
	value: unknown,
): value is string =>
	LOADABLE.has(name) &&
	!name.startsWith('RETRIEVER_') &&
	typeof value === 'string' &&
	value.trim() !== '' &&
	!/[\r\n]/.test(value);

/**
 * JSON.parse, but a syntax error names only where it is. V8 quotes
 * the text around the error, which can hold part of an inline key.
 */
const parse_config = (text: string): unknown => {
	try {
		return JSON.parse(text);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		const at =
			/\bposition (\d+)(?: \(line (\d+) column (\d+)\))?/.exec(
				error.message,
			);
		const where = at?.[2]
			? ` (line ${at[2]}, column ${at[3]})`
			: at
				? ` (position ${at[1]})`
				: '';
		throw new Error(`config file is not valid JSON${where}`);
	}
};

/**
 * Adds or replaces only this server's entry; keeps everything else.
 * `keep_inline` leaves provider settings in an entry whose client
 * would not load them from the credentials file.
 */
export const merge_json_config = (
	existing: string | undefined,
	launch: Launch,
	keep_inline = false,
): MergeResult => {
	const parsed: unknown =
		existing && existing.trim() ? parse_config(existing) : {};
	if (!is_record(parsed))
		throw new Error('config file is not a JSON object');
	const servers = parsed.mcpServers ?? {};
	if (!is_record(servers))
		throw new Error('mcpServers is not an object');
	const before = servers[SERVER_NAME];
	// An entry of another kind is replaced whole; the backup keeps it.
	const replace = is_record(before) && other_kind(before);
	const entry: Record<string, unknown> =
		is_record(before) && !replace
			? { ...before, ...launch }
			: { ...launch };
	const moved: string[] = [];
	const env = is_record(before) ? before.env : undefined;
	if (is_record(env)) {
		const kept = Object.entries(env).filter(([name, value]) => {
			if (keep_inline || !moves_to_file(name, value)) return true;
			moved.push(name);
			return false;
		});
		if (kept.length && !replace) entry.env = Object.fromEntries(kept);
		else delete entry.env;
	}
	const status =
		before === undefined
			? 'added'
			: replace
				? 'replaced'
				: JSON.stringify(before) === JSON.stringify(entry)
					? 'unchanged'
					: 'updated';
	servers[SERVER_NAME] = entry;
	parsed.mcpServers = servers;
	return {
		text: `${JSON.stringify(parsed, null, 2)}\n`,
		status,
		moved,
	};
};

const MAX_BACKUPS = 100;

/**
 * Saves `bytes` as `<path>.bak`, or `.bak.1`, `.bak.2` and so on: an
 * existing backup is never replaced. The copy is private (0600)
 * because it can still hold the inline keys the rewrite removed.
 */
const write_backup = (path: string, bytes: Buffer): string => {
	for (let index = 0; index < MAX_BACKUPS; index += 1) {
		const backup = index ? `${path}.bak.${index}` : `${path}.bak`;
		try {
			writeFileSync(backup, bytes, { mode: 0o600, flag: 'wx' });
			return backup;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
				throw error;
		}
	}
	throw new Error(
		`${MAX_BACKUPS} backups of this config already exist; remove old ones`,
	);
};

/**
 * Writes a merged JSON client config after saving a private backup
 * of the old one. A symlinked config is written through to its
 * target; the backup sits beside the path the client uses. The new
 * text goes to a fresh private file with an unpredictable name,
 * renamed into place, and removed when that fails.
 */
export const write_json_config = (
	path: string,
	launch: Launch,
	keep_inline = false,
): MergeResult & { backup?: string } => {
	const bytes = existsSync(path) ? readFileSync(path) : undefined;
	const result = merge_json_config(
		bytes?.toString('utf8'),
		launch,
		keep_inline,
	);
	if (result.status === 'unchanged') return result;
	const target = write_target(path);
	mkdirSync(dirname(target), { recursive: true });
	const backup = bytes ? write_backup(path, bytes) : undefined;
	const temporary = `${target}.mcp-retriever.${randomBytes(6).toString('hex')}.tmp`;
	try {
		writeFileSync(temporary, result.text, {
			mode: 0o600,
			flag: 'wx',
		});
		renameSync(temporary, target);
	} catch (error) {
		try {
			unlinkSync(temporary);
		} catch {
			// The temporary file may never have been created.
		}
		throw error;
	}
	return { ...result, backup };
};

/** This server's entry in a JSON client config, if any. */
const read_entry = (
	path: string,
): Record<string, unknown> | undefined => {
	try {
		const config: unknown = JSON.parse(readFileSync(path, 'utf8'));
		const servers = is_record(config) ? config.mcpServers : undefined;
		const entry = is_record(servers)
			? servers[SERVER_NAME]
			: undefined;
		if (is_record(entry)) return entry;
	} catch {
		// A missing or unreadable config has no entry.
	}
	return undefined;
};

/** This server's `env` block in a JSON client config, if any. */
const entry_env = (path: string): Record<string, unknown> => {
	const env = read_entry(path)?.env;
	return is_record(env) ? env : {};
};

/** Whether writing the entry replaces one of another kind. */
export const replaces_entry = (path: string): boolean => {
	const entry = read_entry(path);
	return entry !== undefined && other_kind(entry);
};

/**
 * The credentials file an entry names inline. It stays in the
 * entry and decides which file, if any, that client's server reads.
 */
export const inline_credentials_file = (
	path: string,
): string | undefined => {
	const value = entry_env(path).RETRIEVER_CREDENTIALS_FILE;
	return typeof value === 'string' && value ? value : undefined;
};

/** Provider settings an existing client entry still carries inline. */
export const inline_settings = (
	path: string,
): Map<string, string> => {
	const found = new Map<string, string>();
	for (const [name, value] of Object.entries(entry_env(path)))
		if (moves_to_file(name, value)) found.set(name, value.trim());
	return found;
};

/**
 * Loadable RETRIEVER_* controls an entry sets inline. They stay in
 * the entry and, like any environment variable, win over the
 * credentials file for that client, even when empty.
 */
export const inline_controls = (path: string): string[] =>
	Object.entries(entry_env(path))
		.filter(
			([name, value]) =>
				LOADABLE.has(name) &&
				name.startsWith('RETRIEVER_') &&
				typeof value === 'string',
		)
		.map(([name]) => name);
