import { existsSync, readFileSync } from 'node:fs';
import {
	credentials_path,
	credentials_refusal,
	env_wins,
	LOADABLE_SETTINGS,
	read_credentials,
	skipped_lines,
	write_credentials,
} from '../config/credentials_file.js';
import { parse_spend_caps } from '../server/spend_caps.js';
import { banner } from './brand.js';
import {
	detect_clients,
	inline_controls,
	inline_credentials_file,
	inline_settings,
	launch_command,
	replaces_entry,
	snippet,
	write_json_config,
} from './clients.js';
import {
	find_provider,
	mask,
	normalize_origin,
	PROVIDERS,
	run_check,
	type CheckResult,
	type ProviderSpec,
} from './providers.js';
import {
	c,
	Cancelled,
	confirm,
	default_io,
	is_interactive,
	multiselect,
	note,
	outro,
	select,
	spin,
	step,
	text,
	type Io,
} from './ui.js';

export interface CliContext {
	io: Io;
	env: Record<string, string | undefined>;
	fetcher: typeof fetch;
	/** Reads a secret piped on stdin (`keys set x --stdin`). */
	read_stdin: () => string;
	/** Results a script may capture, such as `keys path`. */
	print: (line: string) => void;
	/** The running entry file; client entries launch this build. */
	entry: string;
	version: string;
}

export const default_context = (
	overrides: Partial<CliContext> = {},
): CliContext => ({
	io: default_io(),
	env: process.env,
	fetcher: fetch,
	read_stdin: () => readFileSync(0, 'utf8'),
	print: (line) => process.stdout.write(`${line}\n`),
	entry: process.argv[1] ?? '',
	version: 'unknown',
	...overrides,
});

// Prompts and progress go to the terminal on stderr; `ctx.print`
// carries results on stdout. Commands never run beside the server.
const say = (ctx: CliContext, line = '') =>
	ctx.io.output.write(`${line}\n`);

const failed = (result: CheckResult) =>
	result.status === 'invalid' ||
	result.status === 'unreachable' ||
	result.status === 'no_credits' ||
	result.status === 'error';

const status_icon = (result: CheckResult): 'ok' | 'warn' | 'fail' =>
	result.status === 'ok' ? 'ok' : failed(result) ? 'fail' : 'warn';

const report_check = (
	ctx: CliContext,
	provider: ProviderSpec,
	result: CheckResult,
) => {
	step(
		ctx.io,
		status_icon(result),
		`${provider.name}: ${result.detail}`,
	);
	if (result.warning) step(ctx.io, 'warn', result.warning);
};

const source_of = (
	ctx: CliContext,
	provider: ProviderSpec,
	stored: ReadonlyMap<string, string>,
): { value?: string; source?: 'env' | 'file' } => {
	const env_value = ctx.env[provider.env];
	if (env_value) return { value: env_value, source: 'env' };
	const file_value = stored.get(provider.env);
	if (file_value) return { value: file_value, source: 'file' };
	return {};
};

/**
 * Why the server will not load the credentials file, if it will
 * not. The commands still show what the file holds, never values.
 */
const ignored_notice = (
	ctx: CliContext,
	path: string,
): string | undefined => {
	const refusal = credentials_refusal(ctx.env);
	if (refusal === 'disabled')
		return `The credentials file is switched off (RETRIEVER_CREDENTIALS_FILE=none): the server loads nothing from ${path}`;
	if (refusal === 'permissions')
		return `The server ignores ${path}: readable by other users. Run: chmod 600 "${path}"`;
	return undefined;
};

const validate_value = (
	provider: ProviderSpec,
	value: string,
): string | undefined => {
	if (provider.kind === 'url') {
		try {
			normalize_origin(value);
		} catch (error) {
			return (error as Error).message;
		}
		return undefined;
	}
	if (/\s/.test(value)) return 'keys cannot contain spaces';
	if (value.length < 8) return 'that looks too short for an API key';
	return undefined;
};

const clean_value = (provider: ProviderSpec, value: string) =>
	provider.kind === 'url' ? normalize_origin(value) : value.trim();

/**
 * The settings a key check reads, resolved as the server resolves
 * them (see `load_credentials_file`): the environment wins over the
 * credentials file under the same rule.
 */
export const effective_settings = (
	env: CliContext['env'],
	stored: ReadonlyMap<string, string>,
): Map<string, string> => {
	const settings = new Map(stored);
	for (const name of LOADABLE_SETTINGS)
		if (env_wins(name, env)) settings.set(name, env[name] ?? '');
	return settings;
};

/** Free checks run automatically; paid checks need consent. */
const maybe_check = async (
	ctx: CliContext,
	provider: ProviderSpec,
	value: string,
	values: ReadonlyMap<string, string>,
	paid: boolean | 'ask',
): Promise<CheckResult | undefined> => {
	if (!provider.check) {
		step(
			ctx.io,
			'info',
			`${provider.name}: saved without testing (no free check)`,
		);
		return undefined;
	}
	if (provider.check_cost !== 'free') {
		const allowed =
			paid === 'ask'
				? await confirm(
						ctx.io,
						`Test ${provider.name}? This uses ${provider.check_cost}.`,
						false,
					)
				: paid;
		if (!allowed) {
			step(ctx.io, 'info', `${provider.name}: not tested`);
			return undefined;
		}
	}
	const result = await spin(
		ctx.io,
		`Checking ${provider.name}…`,
		() =>
			run_check(
				provider,
				value,
				effective_settings(ctx.env, values),
				ctx.fetcher,
			),
	);
	report_check(ctx, provider, result);
	return result;
};

/** Prompts until the user has a value they want, or skips. */
const collect_value = async (
	ctx: CliContext,
	provider: ProviderSpec,
	values: Map<string, string>,
): Promise<string | undefined> => {
	const current = values.get(provider.env);
	for (;;) {
		const entered = await text(
			ctx.io,
			provider.kind === 'url'
				? `${provider.name} URL`
				: `${provider.name} key`,
			{
				secret: provider.kind === 'key',
				placeholder: current
					? `enter keeps ${mask(current, provider.kind)}`
					: provider.kind === 'url'
						? 'http://127.0.0.1:8080'
						: `from ${provider.signup}`,
				validate: (value) => validate_value(provider, value),
			},
		);
		if (!entered) return current;
		const value = clean_value(provider, entered);
		const result = await maybe_check(
			ctx,
			provider,
			value,
			values,
			'ask',
		);
		if (
			!result ||
			result.status === 'ok' ||
			result.status === 'rate_limited' ||
			result.status === 'unchecked'
		)
			return value;
		const next = await select(ctx.io, 'What now?', [
			{ value: 'retry', label: 'Enter it again' },
			{
				value: 'keep',
				label: 'Save it anyway',
				hint: 'useful when offline',
			},
			{
				value: 'skip',
				label: current
					? 'Keep the previous value'
					: 'Skip this provider',
			},
		]);
		if (next === 'keep') return value;
		if (next === 'skip') return current;
	}
};

const SPEND_DEFAULTS: Record<string, string> = {
	exa: 'exa:monthly:usd=5',
	tavily: 'tavily:monthly:credits=1000',
	firecrawl: 'firecrawl:monthly:credits=500',
};

const configure_spend_caps = async (
	ctx: CliContext,
	values: Map<string, string>,
) => {
	const families = Object.keys(SPEND_DEFAULTS).filter((family) =>
		values.has(`${family.toUpperCase()}_API_KEY`),
	);
	if (!families.length) return;
	const existing = values.get('RETRIEVER_SPEND_CAPS');
	const wanted = await confirm(
		ctx.io,
		existing
			? `Edit spending caps? (now: ${existing})`
			: 'Add monthly spending caps for paid providers?',
		!existing,
	);
	if (!wanted) return;
	const suggested =
		existing ??
		families.map((family) => SPEND_DEFAULTS[family]).join(',');
	const caps = await text(ctx.io, 'Spending caps', {
		initial: suggested,
		validate: (value) => {
			try {
				parse_spend_caps(value);
				return undefined;
			} catch (error) {
				return (error as Error).message;
			}
		},
	});
	if (caps) values.set('RETRIEVER_SPEND_CAPS', caps);
	else values.delete('RETRIEVER_SPEND_CAPS');
};

/**
 * Settles the provider settings a client entry carries inline before
 * the rewrite takes them out. A name the credentials file lacks
 * moves there. When the file holds a different value the user picks
 * one; without a terminal the saved value stays. Updates `values`
 * and returns names only, never values.
 */
export const reconcile_inline = async (
	ctx: CliContext,
	client: string,
	inline: ReadonlyMap<string, string>,
	values: Map<string, string>,
): Promise<{ moved: string[]; discarded: string[] }> => {
	const moved: string[] = [];
	const discarded: string[] = [];
	for (const [name, value] of inline) {
		const saved = values.get(name);
		if (saved === value) continue;
		const use_inline =
			saved === undefined ||
			(is_interactive(ctx.io) &&
				(await select(
					ctx.io,
					`${name} in ${client} differs from the saved value. Which one do you keep?`,
					[
						{
							value: false,
							label: 'Keep the saved value',
							hint: mask(saved, 'key'),
						},
						{
							value: true,
							label: `Use the value from ${client}`,
							hint: mask(value, 'key'),
						},
					],
				)));
		if (use_inline) {
			values.set(name, value);
			moved.push(name);
		} else discarded.push(name);
	}
	return { moved, discarded };
};

const report_client_write = (
	ctx: CliContext,
	client: string,
	result: { backup?: string; moved: string[] },
	discarded: string[],
) => {
	if (discarded.length)
		step(
			ctx.io,
			'warn',
			`${client}: kept the saved ${discarded.join(', ')}; the inline value was discarded${
				result.backup ? ` and remains in ${result.backup}` : ''
			}`,
		);
	const keys = result.moved.filter((name) => name.endsWith('_KEY'));
	if (result.backup && keys.length)
		step(
			ctx.io,
			'warn',
			`${client}: ${result.backup} still holds ${keys.join(', ')} in plain text (mode 0600); delete it once the new entry works`,
		);
};

const connect_clients = async (
	ctx: CliContext,
	path: string,
	values: Map<string, string>,
	updated: string[],
) => {
	const launch = launch_command(ctx.entry);
	const clients = detect_clients(ctx.env.HOME);
	const chosen = await multiselect(
		ctx.io,
		'Connect to which MCP clients?',
		clients.map((client) => ({
			value: client.id,
			label: client.name,
			hint: client.detected ? 'detected' : 'not found',
		})),
		new Set(
			clients
				.filter((client) => client.detected)
				.map((client) => client.id),
		),
	);
	for (const client of clients) {
		if (!chosen.includes(client.id)) continue;
		if (client.kind === 'json' && client.path) {
			note(
				ctx.io,
				snippet(client, launch).split('\n'),
				`${client.name}: ${client.path}`,
			);
			// Settings leave the entry only for a file its client loads. A
			// replaced entry loses its own choice of file, so it loads path.
			const own_file = inline_credentials_file(client.path);
			const keep_inline =
				own_file !== undefined &&
				own_file !== path &&
				!replaces_entry(client.path);
			const carried = inline_settings(client.path);
			const inline = keep_inline
				? new Map<string, string>()
				: carried;
			if (keep_inline && carried.size)
				step(
					ctx.io,
					'info',
					`${client.name}: ${[...carried.keys()].join(', ')} stays inline, because this client does not load ${path}`,
				);
			const differing = [...inline]
				.filter(
					([name, value]) =>
						values.has(name) && values.get(name) !== value,
				)
				.map(([name]) => name);
			if (inline.size)
				step(
					ctx.io,
					'info',
					`${client.name}: this entry carries ${[...inline.keys()].join(', ')} inline; writing it moves them into the credentials file${
						differing.length
							? `, which already holds a different ${differing.join(', ')}`
							: ''
					}`,
				);
			if (replaces_entry(client.path))
				step(
					ctx.io,
					'info',
					`${client.name}: the current entry connects by URL or another transport; writing replaces it with the command above`,
				);
			const ok = await confirm(
				ctx.io,
				`Write this entry to ${client.name}? Other servers are kept and a private backup is made.`,
			);
			if (!ok) continue;
			const { moved, discarded } = await reconcile_inline(
				ctx,
				client.name,
				inline,
				values,
			);
			try {
				// Save moved settings before they leave the client config,
				// so a failed write cannot drop a key.
				if (moved.length) write_credentials(path, values);
				const result = write_json_config(
					client.path,
					launch,
					keep_inline,
				);
				if (result.status !== 'unchanged') updated.push(client.name);
				step(
					ctx.io,
					'ok',
					`${client.name}: entry ${result.status}${
						result.backup ? ` (backup ${result.backup})` : ''
					}`,
				);
				if (moved.length)
					step(
						ctx.io,
						'ok',
						`Moved ${moved.join(', ')} into ${path}`,
					);
				report_client_write(ctx, client.name, result, discarded);
				const overriding = inline_controls(client.path).filter(
					(name) => values.has(name),
				);
				if (overriding.length)
					step(
						ctx.io,
						'warn',
						`${client.name}: the entry sets ${overriding.join(', ')} inline, which overrides the credentials file for this client`,
					);
				const file_setting = inline_credentials_file(client.path);
				if (file_setting && file_setting !== path)
					step(
						ctx.io,
						'warn',
						file_setting === 'none'
							? `${client.name}: the entry sets RETRIEVER_CREDENTIALS_FILE=none inline, so this client loads nothing from ${path}`
							: `${client.name}: the entry sets RETRIEVER_CREDENTIALS_FILE inline, so this client reads ${file_setting}, not ${path}`,
					);
			} catch (error) {
				step(
					ctx.io,
					'fail',
					`${client.name}: ${(error as Error).message}; add the entry above by hand`,
				);
			}
			continue;
		}
		note(
			ctx.io,
			snippet(client, launch).split('\n'),
			client.kind === 'command'
				? `${client.name}: run this command`
				: `${client.name}: add to ${client.path}`,
		);
	}
};

export const run_setup = async (ctx = default_context()) => {
	if (!is_interactive(ctx.io)) {
		say(
			ctx,
			'setup needs an interactive terminal. In scripts use:\n  mcp-retriever keys set <provider> --from-env VAR\n  mcp-retriever keys set <provider> --stdin',
		);
		return 1;
	}
	const path = credentials_path(ctx.env);
	const values = read_credentials(path);
	await banner(ctx.io, 'setup', { welcome: true });
	note(ctx.io, [
		'Pick the providers you have keys for. Each key is tested',
		'with a free call where the provider offers one, then saved',
		`privately to ${c.cyan(ctx.io, path)}.`,
		c.dim(
			ctx.io,
			'No key yet? SearXNG and GitHub cost nothing. Esc cancels.',
		),
	]);
	const chosen = await multiselect(
		ctx.io,
		'Which providers do you want to use?',
		PROVIDERS.map((provider) => {
			const { value, source } = source_of(ctx, provider, values);
			const state = value
				? `set ${mask(value, provider.kind)}${source === 'env' ? ' via env' : ''}`
				: provider.check_cost === 'free'
					? 'free check'
					: undefined;
			return {
				value: provider.id,
				label: provider.name,
				hint: [provider.unlocks, state].filter(Boolean).join(' · '),
			};
		}),
		new Set(
			PROVIDERS.filter((provider) => values.has(provider.env)).map(
				(provider) => provider.id,
			),
		),
	);
	if (!chosen.length) {
		outro(ctx.io, 'Nothing selected. Nothing saved.');
		return 0;
	}
	for (const id of chosen) {
		const provider = find_provider(id)!;
		if (ctx.env[provider.env])
			step(
				ctx.io,
				'info',
				`${provider.env} is also set in your environment; the environment wins at runtime`,
			);
		const value = await collect_value(ctx, provider, values);
		if (value) values.set(provider.env, value);
	}
	for (const provider of PROVIDERS)
		if (!chosen.includes(provider.id) && values.has(provider.env)) {
			const drop = await confirm(
				ctx.io,
				`Remove the saved ${provider.name} key?`,
				false,
			);
			if (drop) values.delete(provider.env);
		}
	await configure_spend_caps(ctx, values);
	write_credentials(path, values);
	step(
		ctx.io,
		'ok',
		`Saved ${values.size} setting(s) to ${path} (0600)`,
	);
	const updated: string[] = [];
	try {
		await connect_clients(ctx, path, values, updated);
	} catch (error) {
		if (!(error instanceof Cancelled)) throw error;
		say(
			ctx,
			`Cancelled. The credentials file ${path} was already saved${
				updated.length ? ` and ${updated.join(', ')} updated` : ''
			}; nothing else was changed.`,
		);
		return 130;
	}
	outro(
		ctx.io,
		`Done. Restart your MCP client. Edit keys any time with ${c.cyan(ctx.io, 'mcp-retriever keys')}.`,
	);
	return 0;
};

/** The caps the server enforces, by the precedence it starts with. */
const spend_caps_in_effect = (
	ctx: CliContext,
	values: ReadonlyMap<string, string>,
	file_ignored: boolean,
): string | undefined => {
	const name = 'RETRIEVER_SPEND_CAPS';
	const saved = values.get(name);
	const unused = saved ? `saved, not used: ${saved}` : undefined;
	if (env_wins(name, ctx.env)) {
		const override = ctx.env[name]?.trim();
		if (override)
			return `${override}  (environment${unused ? `; ${unused}` : ''})`;
		return `none: ${name} is set to nothing in the environment${unused ? ` (${unused})` : ''}`;
	}
	return unused && file_ignored ? `none  (${unused})` : saved;
};

const print_list = (ctx: CliContext) => {
	const path = credentials_path(ctx.env);
	const values = read_credentials(path);
	ctx.print(`Credentials file: ${path}`);
	const notice = ignored_notice(ctx, path);
	if (notice) ctx.print(`  ${notice}`);
	// Line numbers only: a skipped line may be a pasted key.
	const skipped = existsSync(path)
		? skipped_lines(readFileSync(path, 'utf8'))
		: [];
	if (skipped.length)
		ctx.print(
			`  Ignored line(s) ${skipped.join(', ')} of the file: not NAME=value`,
		);
	for (const provider of PROVIDERS) {
		const { value, source } = source_of(ctx, provider, values);
		const state = value
			? `${mask(value, provider.kind)}${source === 'env' ? '  (environment)' : ''}`
			: c.dim(ctx.io, 'not set');
		ctx.print(`  ${provider.id.padEnd(14)} ${state}`);
	}
	const caps = spend_caps_in_effect(
		ctx,
		values,
		notice !== undefined,
	);
	if (caps) ctx.print(`  ${'spend caps'.padEnd(14)} ${caps}`);
	return 0;
};

const test_all = async (
	ctx: CliContext,
	paid: boolean | 'ask',
	only?: ProviderSpec,
	/** Test what the file holds, even where the environment wins. */
	saved_only = false,
) => {
	const path = credentials_path(ctx.env);
	const values = read_credentials(path);
	const source_ctx = saved_only ? { ...ctx, env: {} } : ctx;
	const tested = (only ? [only] : PROVIDERS).flatMap((provider) => {
		const { value, source } = source_of(source_ctx, provider, values);
		return value ? [{ provider, value, source }] : [];
	});
	if (only && !tested.length) {
		step(ctx.io, 'fail', `${only.name}: not set`);
		return 1;
	}
	const notice = ignored_notice(ctx, path);
	if (notice && tested.some(({ source }) => source === 'file'))
		step(ctx.io, 'warn', notice);
	let failures = 0;
	for (const { provider, value } of tested) {
		const result = await maybe_check(
			ctx,
			provider,
			value,
			values,
			paid,
		);
		if (result && failed(result)) failures += 1;
	}
	return failures ? 1 : 0;
};

const keys_menu = async (ctx: CliContext) => {
	const path = credentials_path(ctx.env);
	await banner(ctx.io, 'keys');
	let shown: string | undefined;
	for (;;) {
		const values = read_credentials(path);
		const notice = ignored_notice(ctx, path);
		if (notice && notice !== shown) step(ctx.io, 'warn', notice);
		shown = notice;
		const choice = await select(ctx.io, 'Choose a provider to edit', [
			...PROVIDERS.map((provider) => {
				const { value, source } = source_of(ctx, provider, values);
				return {
					value: provider.id,
					label: `${provider.name.padEnd(30)} ${
						value
							? `${mask(value, provider.kind)}${source === 'env' ? ' (env)' : ''}`
							: '—'
					}`,
					hint: provider.unlocks,
				};
			}),
			{ value: '__test', label: 'Test all saved keys' },
			{ value: '__done', label: 'Done' },
		]);
		if (choice === '__done') break;
		if (choice === '__test') {
			await test_all(ctx, 'ask');
			continue;
		}
		const provider = find_provider(choice)!;
		// Replace and Remove edit the file; Test checks whichever
		// value is in effect, which may come from the environment.
		const has = values.has(provider.env);
		const { value: available } = source_of(ctx, provider, values);
		const action = await select(ctx.io, provider.name, [
			{ value: 'set', label: has ? 'Replace' : 'Add' },
			...(available ? [{ value: 'test', label: 'Test' }] : []),
			...(has ? [{ value: 'remove', label: 'Remove' }] : []),
			{ value: 'back', label: 'Back' },
		]);
		if (action === 'set') {
			const value = await collect_value(ctx, provider, values);
			if (value && value !== values.get(provider.env)) {
				values.set(provider.env, value);
				write_credentials(path, values);
				step(ctx.io, 'ok', `${provider.name} saved`);
			}
		} else if (action === 'test') {
			await test_all(ctx, 'ask', provider);
		} else if (action === 'remove') {
			if (
				await confirm(
					ctx.io,
					`Remove the saved ${provider.name} ${provider.kind}?`,
					false,
				)
			) {
				values.delete(provider.env);
				write_credentials(path, values);
				step(ctx.io, 'ok', `${provider.name} removed`);
			}
		}
	}
	outro(ctx.io, 'Restart your MCP client to pick up changes.');
	return 0;
};

const option_value = (args: string[], flag: string) => {
	const index = args.indexOf(flag);
	return index >= 0 ? args[index + 1] : undefined;
};

export const run_keys = async (
	args: string[],
	ctx = default_context(),
) => {
	const [action, target] = args;
	const path = credentials_path(ctx.env);
	if (!action)
		return is_interactive(ctx.io) ? keys_menu(ctx) : print_list(ctx);
	if (action === 'list') return print_list(ctx);
	if (action === 'path') {
		ctx.print(path);
		return 0;
	}
	if (action === 'test') {
		const named = args.slice(1).filter((arg) => arg !== '--paid');
		// Not echoed: a stray argument may be a pasted key.
		if (named.length > 1 || named[0]?.startsWith('--')) {
			say(ctx, 'Usage: mcp-retriever keys test [provider] [--paid]');
			return 2;
		}
		const only = named[0] ? find_provider(named[0]) : undefined;
		if (named[0] && !only) {
			say(ctx, `Unknown provider: ${named[0]}`);
			return 2;
		}
		return test_all(ctx, args.includes('--paid'), only);
	}
	const provider = target ? find_provider(target) : undefined;
	if (!provider) {
		say(
			ctx,
			`Unknown provider: ${target ?? '(none)'}. Known: ${PROVIDERS.map((p) => p.id).join(', ')}`,
		);
		return 2;
	}
	const values = read_credentials(path);
	if (action === 'remove') {
		const had = values.delete(provider.env);
		if (had) write_credentials(path, values);
		say(
			ctx,
			had ? `Removed ${provider.env}` : `${provider.env} was not set`,
		);
		return 0;
	}
	if (action === 'set') {
		const from_env = option_value(args, '--from-env');
		let raw: string | undefined;
		if (from_env) raw = ctx.env[from_env];
		else if (args.includes('--stdin')) raw = ctx.read_stdin();
		else if (is_interactive(ctx.io)) {
			const value = await collect_value(ctx, provider, values);
			if (value) {
				values.set(provider.env, value);
				write_credentials(path, values);
			}
			return 0;
		} else {
			say(
				ctx,
				'Pass --from-env VAR or --stdin. Keys are never accepted as arguments, so they stay out of shell history.',
			);
			return 2;
		}
		const value = raw?.trim();
		if (!value) {
			say(ctx, 'No value received; nothing saved.');
			return 2;
		}
		const problem = validate_value(provider, value);
		if (problem) {
			say(ctx, `${provider.name}: ${problem}`);
			return 2;
		}
		const clean = clean_value(provider, value);
		values.set(provider.env, clean);
		write_credentials(path, values);
		say(
			ctx,
			`Saved ${provider.env} (${mask(clean, provider.kind)}) to ${path}`,
		);
		if (args.includes('--test'))
			return test_all(ctx, args.includes('--paid'), provider, true);
		return 0;
	}
	say(ctx, `Unknown keys action: ${action}`);
	return 2;
};

export const HELP = `mcp-retriever: multi-provider search and retrieval over MCP

Usage:
  mcp-retriever                 start the MCP server on stdio
  mcp-retriever setup           guided setup: pick providers, add and
                                test keys, connect your MCP clients
  mcp-retriever keys            add, replace, test or remove keys
  mcp-retriever keys list       show configured providers (masked)
  mcp-retriever keys test [provider] [--paid]
  mcp-retriever keys set <provider> --from-env VAR | --stdin [--test]
  mcp-retriever keys remove <provider>
  mcp-retriever keys path       print the credentials file location
  mcp-retriever --version       print the version

Keys are stored in a private file (0600) that the server reads at
startup; environment variables with the same name take precedence.
Set RETRIEVER_CREDENTIALS_FILE to move it, or to "none" to disable.
`;

/** Runs one command and returns its exit code. */
export const run_cli = async (
	argv: string[],
	ctx = default_context(),
): Promise<number> => {
	const [command = 'help', ...rest] = argv;
	try {
		if (command === 'setup') return await run_setup(ctx);
		if (command === 'keys') return await run_keys(rest, ctx);
		if (['help', '--help', '-h'].includes(command)) {
			ctx.print(HELP);
			return 0;
		}
		if (['version', '--version', '-v'].includes(command)) {
			ctx.print(ctx.version);
			return 0;
		}
	} catch (error) {
		if (error instanceof Cancelled) {
			say(ctx, 'Cancelled. Nothing else was changed.');
			return 130;
		}
		throw error;
	}
	say(ctx, `Unknown command: ${command}\n\n${HELP}`);
	return 2;
};
