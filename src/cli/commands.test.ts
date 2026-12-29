import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	credentials_path,
	read_credentials,
	write_credentials,
} from '../config/credentials_file.js';
import {
	effective_settings,
	HELP,
	reconcile_inline,
	run_cli,
	type CliContext,
} from './commands.js';
import { fake_terminal, KEY, request_url } from './test_terminal.js';

const GITHUB_KEY = 'ghp_0123456789abcdefWXYZ';
const TAVILY_KEY = 'tvly-0123456789abcdefQRST';
const BRAVE_KEY = 'BSA0123456789abcdefMNOP';
const ENTRY = '/opt/app/dist/index.js';

let home: string;
let path: string;

beforeEach(() => {
	vi.stubEnv('NO_COLOR', '');
	home = mkdtempSync(join(tmpdir(), 'retriever-cli-test-'));
	path = credentials_path({ HOME: home });
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

interface Options {
	tty?: boolean;
	env?: Record<string, string>;
	status?: number;
	stdin?: string;
}

const cli = (options: Options = {}) => {
	// Wide enough that messages with temporary paths stay on one row.
	const terminal = fake_terminal({
		tty: options.tty ?? false,
		columns: 2000,
	});
	const printed: string[] = [];
	const fetcher = vi.fn<typeof fetch>(
		async () => new Response('', { status: options.status ?? 200 }),
	);
	const ctx: CliContext = {
		io: terminal.io,
		env: { HOME: home, ...options.env },
		fetcher,
		read_stdin: () => options.stdin ?? '',
		print: (line) => printed.push(line),
		entry: ENTRY,
		version: '9.9.9',
	};
	return {
		terminal,
		printed,
		fetcher,
		ctx,
		run: (...argv: string[]) => run_cli(argv, ctx),
	};
};

const save = (...entries: [string, string][]) =>
	write_credentials(path, new Map(entries));

const requested = (fetcher: ReturnType<typeof cli>['fetcher']) =>
	fetcher.mock.calls.map(([input]) => request_url(input));

describe('run_cli', () => {
	it('prints the version and the usage on stdout', async () => {
		const version = cli();
		expect(await version.run('--version')).toBe(0);
		expect(version.printed).toEqual(['9.9.9']);
		for (const argv of [['help'], ['--help'], ['-h'], []]) {
			const help = cli();
			expect(await help.run(...argv)).toBe(0);
			expect(help.printed).toEqual([HELP]);
			expect(help.terminal.raw()).toBe('');
		}
	});

	it('rejects an unknown command with the usage on the terminal', async () => {
		const { run, printed, terminal } = cli();
		expect(await run('serve')).toBe(2);
		expect(printed).toEqual([]);
		expect(terminal.text()).toContain('Unknown command: serve');
		expect(terminal.text()).toContain('Usage:');
	});
});

describe('keys commands in scripts', () => {
	it('prints the credentials path on stdout alone', async () => {
		const { run, printed, terminal } = cli();
		expect(await run('keys', 'path')).toBe(0);
		expect(printed).toEqual([path]);
		expect(terminal.raw()).toBe('');
	});

	it('honors RETRIEVER_CREDENTIALS_FILE', async () => {
		const elsewhere = join(home, 'keys.env');
		const { run, printed } = cli({
			env: {
				RETRIEVER_CREDENTIALS_FILE: elsewhere,
				NEW_KEY: GITHUB_KEY,
			},
		});
		expect(await run('keys', 'path')).toBe(0);
		expect(
			await run('keys', 'set', 'github', '--from-env', 'NEW_KEY'),
		).toBe(0);
		expect(printed[0]).toBe(elsewhere);
		expect(read_credentials(elsewhere).get('GITHUB_API_KEY')).toBe(
			GITHUB_KEY,
		);
		expect(existsSync(path)).toBe(false);
	});

	it('lists masked keys and marks ones the environment supplies', async () => {
		save(
			['GITHUB_API_KEY', GITHUB_KEY],
			['RETRIEVER_SPEND_CAPS', 'exa:monthly:usd=5'],
		);
		const { run, printed } = cli({
			env: { TAVILY_API_KEY: TAVILY_KEY },
		});
		expect(await run('keys', 'list')).toBe(0);
		const report = printed.join('\n');
		expect(report).toContain(`Credentials file: ${path}`);
		expect(report).toMatch(/github\s+••••WXYZ\n/);
		expect(report).toMatch(/tavily\s+••••QRST {2}\(environment\)/);
		expect(report).toMatch(/exa\s+not set/);
		expect(report).toMatch(/spend caps\s+exa:monthly:usd=5/);
		expect(report).not.toContain(GITHUB_KEY);
		expect(report).not.toContain(TAVILY_KEY);
	});

	it('names lines the credentials file skips, by number only', async () => {
		save(['GITHUB_API_KEY', GITHUB_KEY]);
		writeFileSync(
			path,
			`${readFileSync(path, 'utf8')}pasted-without-a-name\n`,
		);
		const { run, printed } = cli();
		expect(await run('keys', 'list')).toBe(0);
		const report = printed.join('\n');
		expect(report).toContain(
			'  Ignored line(s) 7 of the file: not NAME=value',
		);
		expect(report).not.toContain('pasted');
	});

	it('prints the list when run without a terminal or an action', async () => {
		const { run, printed } = cli();
		expect(await run('keys')).toBe(0);
		expect(printed[0]).toBe(`Credentials file: ${path}`);
	});

	it('saves a key from an environment variable without showing it', async () => {
		const { run, terminal, printed, fetcher } = cli({
			env: { NEW_KEY: `  ${GITHUB_KEY}\n` },
		});
		expect(
			await run('keys', 'set', 'github', '--from-env', 'NEW_KEY'),
		).toBe(0);
		expect(read_credentials(path).get('GITHUB_API_KEY')).toBe(
			GITHUB_KEY,
		);
		if (process.platform !== 'win32')
			expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(terminal.text()).toContain(
			`Saved GITHUB_API_KEY (••••WXYZ) to ${path}`,
		);
		expect(terminal.raw() + printed.join('')).not.toContain(
			GITHUB_KEY,
		);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it('saves a normalized URL read from stdin', async () => {
		const { run } = cli({ stdin: 'http://127.0.0.1:8080/\n' });
		expect(await run('keys', 'set', 'searxng', '--stdin')).toBe(0);
		expect(read_credentials(path).get('SEARXNG_URL')).toBe(
			'http://127.0.0.1:8080',
		);
	});

	it.each([
		[['--from-env', 'UNSET_VARIABLE'], '', 'No value received'],
		[['--stdin'], '   \n', 'No value received'],
		[['--stdin'], 'short', 'too short'],
		[['--stdin'], 'has a space in it', 'cannot contain spaces'],
	])('saves nothing for %j', async (flags, stdin, message) => {
		const { run, terminal } = cli({ stdin });
		expect(await run('keys', 'set', 'github', ...flags)).toBe(2);
		expect(terminal.text()).toContain(message);
		expect(existsSync(path)).toBe(false);
	});

	it('never takes a key from the command line', async () => {
		const { run, terminal } = cli();
		expect(await run('keys', 'set', 'github', GITHUB_KEY)).toBe(2);
		expect(terminal.text()).toContain('--from-env VAR or --stdin');
		expect(existsSync(path)).toBe(false);
	});

	it('tests a new key on request and fails when it is rejected', async () => {
		const { run, terminal, fetcher } = cli({
			stdin: TAVILY_KEY,
			status: 401,
		});
		expect(
			await run('keys', 'set', 'tavily', '--stdin', '--test'),
		).toBe(1);
		expect(requested(fetcher)).toEqual([
			'https://api.tavily.com/usage',
		]);
		expect(terminal.text()).toContain('Tavily: key rejected (401)');
		expect(read_credentials(path).get('TAVILY_API_KEY')).toBe(
			TAVILY_KEY,
		);
	});

	it('runs free checks only, unless paid checks are allowed', async () => {
		save(
			['GITHUB_API_KEY', GITHUB_KEY],
			['BRAVE_API_KEY', BRAVE_KEY],
		);
		const free = cli();
		expect(await free.run('keys', 'test')).toBe(0);
		expect(requested(free.fetcher)).toEqual([
			'https://api.github.com/rate_limit',
		]);
		expect(free.terminal.text()).toContain(
			'Brave Search: not tested',
		);
		const paid = cli();
		expect(await paid.run('keys', 'test', '--paid')).toBe(0);
		expect(requested(paid.fetcher)).toHaveLength(2);
		expect(requested(paid.fetcher)[1]).toContain(
			'api.search.brave.com',
		);
	});

	it('tests one provider and reports a rejected key', async () => {
		save(
			['GITHUB_API_KEY', GITHUB_KEY],
			['TAVILY_API_KEY', TAVILY_KEY],
		);
		const { run, fetcher } = cli({ status: 401 });
		expect(await run('keys', 'test', 'tavily')).toBe(1);
		expect(requested(fetcher)).toEqual([
			'https://api.tavily.com/usage',
		]);
		expect(await cli().run('keys', 'test', 'nope')).toBe(2);
	});

	it.each([[['exa', '--paid']], [['--paid', 'exa']]])(
		'tests only the named provider for keys test %j',
		async (args) => {
			save(
				['BRAVE_API_KEY', BRAVE_KEY],
				['EXA_API_KEY', 'exa-0123456789abcdef'],
				['YOU_API_KEY', 'you-0123456789abcdef'],
			);
			const { run, fetcher } = cli();
			expect(await run('keys', 'test', ...args)).toBe(0);
			expect(requested(fetcher)).toEqual([
				'https://api.exa.ai/search',
			]);
		},
	);

	it.each([
		[['--piad', 'exa']],
		[['--all']],
		[['exa', TAVILY_KEY, '--paid']],
	])('refuses keys test %j before any request', async (args) => {
		save(
			['BRAVE_API_KEY', BRAVE_KEY],
			['EXA_API_KEY', 'exa-0123456789abcdef'],
		);
		const { run, terminal, fetcher } = cli();
		expect(await run('keys', 'test', ...args)).toBe(2);
		expect(terminal.text()).toContain(
			'Usage: mcp-retriever keys test [provider] [--paid]',
		);
		expect(terminal.raw()).not.toContain(TAVILY_KEY);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it('tests the key it just saved, not the one the environment supplies', async () => {
		const OLD_KEY = 'tvly-OLD-0123456789abcd';
		const { run, terminal, fetcher } = cli({
			env: { TAVILY_API_KEY: OLD_KEY },
			stdin: TAVILY_KEY,
		});
		fetcher.mockImplementation(async (_input, init) => {
			const sent = new Headers(init?.headers).get('Authorization');
			return new Response('', {
				status: sent === `Bearer ${OLD_KEY}` ? 200 : 401,
			});
		});
		expect(
			await run('keys', 'set', 'tavily', '--stdin', '--test'),
		).toBe(1);
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(terminal.text()).toContain('Tavily: key rejected (401)');
		// An ordinary test still checks the value the server will use.
		expect(await run('keys', 'test', 'tavily')).toBe(0);
	});

	it('fails when the key it was asked to test is missing', async () => {
		const { run, terminal, fetcher } = cli();
		expect(await run('keys', 'test', 'tavily')).toBe(1);
		expect(terminal.text()).toContain('Tavily: not set');
		expect(fetcher).not.toHaveBeenCalled();
		// Testing whatever is set has nothing to miss.
		expect(await run('keys', 'test')).toBe(0);
	});

	it.each([
		['searxng', 403, 'instance refused JSON output', 1],
		['searxng', 500, 'provider error (500)', 1],
		['firecrawl', 200, 'FIRECRAWL_BASE_URL', 1],
		['searxng', 429, 'rate limited (429)', 0],
		['context_dev', 200, 'saved without testing', 0],
		['exa', 200, 'not tested', 0],
	])(
		'exits by what the %s check found (HTTP %i, %s)',
		async (provider, status, message, code) => {
			save(
				['SEARXNG_URL', 'http://127.0.0.1:8080'],
				['FIRECRAWL_API_KEY', 'fc-0123456789abcdef'],
				['FIRECRAWL_BASE_URL', 'ftp://fc.example'],
				['CONTEXT_DEV_API_KEY', 'ctx-0123456789abcdef'],
				['EXA_API_KEY', 'exa-0123456789abcdef'],
			);
			const { run, terminal } = cli({ status });
			expect(await run('keys', 'test', provider)).toBe(code);
			expect(terminal.text()).toContain(message);
		},
	);

	it.each<[string, Record<string, string>, string]>([
		[
			'an empty override',
			{ RETRIEVER_SPEND_CAPS: '' },
			'none: RETRIEVER_SPEND_CAPS is set to nothing in the environment (saved, not used: exa:monthly:usd=5)',
		],
		[
			'another override',
			{ RETRIEVER_SPEND_CAPS: 'exa:daily:usd=1' },
			'exa:daily:usd=1  (environment; saved, not used: exa:monthly:usd=5)',
		],
		[
			'a switched-off file',
			{ RETRIEVER_CREDENTIALS_FILE: 'none' },
			'none  (saved, not used: exa:monthly:usd=5)',
		],
		['no override', {}, 'exa:monthly:usd=5'],
	])(
		'lists the spend caps in effect with %s',
		async (_, env, shown) => {
			save(['RETRIEVER_SPEND_CAPS', 'exa:monthly:usd=5']);
			const { run, printed } = cli({ env });
			expect(await run('keys', 'list')).toBe(0);
			expect(printed.at(-1)).toBe(`  spend caps     ${shown}`);
		},
	);

	it('lists spend caps only the environment sets', async () => {
		const { run, printed } = cli({
			env: { RETRIEVER_SPEND_CAPS: 'exa:daily:usd=1' },
		});
		expect(await run('keys', 'list')).toBe(0);
		expect(printed.at(-1)).toBe(
			'  spend caps     exa:daily:usd=1  (environment)',
		);
	});

	it('removes a saved key', async () => {
		save(
			['GITHUB_API_KEY', GITHUB_KEY],
			['TAVILY_API_KEY', TAVILY_KEY],
		);
		const { run, terminal } = cli();
		expect(await run('keys', 'remove', 'github')).toBe(0);
		expect([...read_credentials(path).keys()]).toEqual([
			'TAVILY_API_KEY',
		]);
		expect(await run('keys', 'remove', 'github')).toBe(0);
		expect(terminal.text()).toContain('GITHUB_API_KEY was not set');
	});

	it('rejects unknown providers and actions', async () => {
		const { run, terminal } = cli();
		expect(await run('keys', 'remove', 'nope')).toBe(2);
		expect(terminal.text()).toContain('Unknown provider: nope');
		expect(await run('keys', 'rotate', 'github')).toBe(2);
		expect(terminal.text()).toContain('Unknown keys action: rotate');
	});
});

describe('setup', () => {
	it('refuses to run without an interactive terminal', async () => {
		const { run, terminal } = cli();
		expect(await run('setup')).toBe(1);
		expect(terminal.text()).toContain('keys set <provider> --stdin');
		expect(existsSync(path)).toBe(false);
	});

	it('collects a key, checks it for free and saves it privately', async () => {
		const { run, terminal, fetcher } = cli({ tty: true });
		terminal.keys(
			// Providers: move to GitHub, select it, confirm.
			KEY.down,
			KEY.space,
			KEY.enter,
			GITHUB_KEY,
			KEY.enter,
			// Clients: none detected, confirm the empty selection.
			KEY.enter,
		);
		expect(await run('setup')).toBe(0);
		expect([...read_credentials(path)]).toEqual([
			['GITHUB_API_KEY', GITHUB_KEY],
		]);
		if (process.platform !== 'win32')
			expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(requested(fetcher)).toEqual([
			'https://api.github.com/rate_limit',
		]);
		const text = terminal.text();
		expect(text).toContain('mcp-retriever');
		expect(text).toContain('GitHub: key accepted');
		expect(text).toContain(`Saved 1 setting(s) to ${path} (0600)`);
		expect(terminal.raw()).not.toContain(GITHUB_KEY);
		expect(terminal.is_raw()).toBe(false);
	});

	it('offers spending caps for paid providers', async () => {
		const { run, terminal } = cli({ tty: true });
		terminal.keys(
			KEY.down,
			KEY.down,
			KEY.space,
			KEY.enter,
			TAVILY_KEY,
			KEY.enter,
			// Add caps: yes, then accept the suggested value.
			KEY.enter,
			KEY.enter,
			KEY.enter,
		);
		expect(await run('setup')).toBe(0);
		expect([...read_credentials(path)]).toEqual([
			['TAVILY_API_KEY', TAVILY_KEY],
			['RETRIEVER_SPEND_CAPS', 'tavily:monthly:credits=1000'],
		]);
	});

	it('does not save a rejected key the user chooses to skip', async () => {
		const { run, terminal } = cli({ tty: true, status: 401 });
		terminal.keys(
			KEY.down,
			KEY.space,
			KEY.enter,
			GITHUB_KEY,
			KEY.enter,
			// What now? -> Skip this provider.
			KEY.down,
			KEY.down,
			KEY.enter,
			KEY.enter,
		);
		expect(await run('setup')).toBe(0);
		expect(terminal.text()).toContain('GitHub: key rejected (401)');
		expect(read_credentials(path).size).toBe(0);
	});

	it('saves nothing when cancelled', async () => {
		const { run, terminal } = cli({ tty: true });
		terminal.keys(KEY.down, KEY.space, KEY.enter, KEY.ctrl_c);
		expect(await run('setup')).toBe(130);
		expect(terminal.text()).toContain(
			'Cancelled. Nothing else was changed.',
		);
		expect(existsSync(path)).toBe(false);
		expect(terminal.is_raw()).toBe(false);
	});

	describe('connecting a client', () => {
		let config: string;
		const before = () => ({
			mcpServers: {
				other: { command: 'other-server' },
				'mcp-retriever': {
					command: 'npx',
					args: ['-y', 'mcp-retriever'],
					env: {
						TAVILY_API_KEY: TAVILY_KEY,
						RETRIEVER_TOOL_GROUPS: 'search',
					},
				},
			},
		});

		beforeEach(() => {
			mkdirSync(join(home, '.cursor'));
			config = join(home, '.cursor', 'mcp.json');
			writeFileSync(config, JSON.stringify(before()));
		});

		it('moves inline keys into the credentials file before rewriting the entry', async () => {
			const { run, terminal } = cli({ tty: true });
			terminal.keys(
				KEY.down,
				KEY.space,
				KEY.enter,
				GITHUB_KEY,
				KEY.enter,
				// Clients: Cursor is preselected. Then confirm the write.
				KEY.enter,
				KEY.enter,
			);
			expect(await run('setup')).toBe(0);
			expect([...read_credentials(path)]).toEqual([
				['GITHUB_API_KEY', GITHUB_KEY],
				['TAVILY_API_KEY', TAVILY_KEY],
			]);
			expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({
				mcpServers: {
					other: { command: 'other-server' },
					'mcp-retriever': {
						command: 'node',
						args: [ENTRY],
						env: { RETRIEVER_TOOL_GROUPS: 'search' },
					},
				},
			});
			expect(
				JSON.parse(readFileSync(`${config}.bak`, 'utf8')),
			).toEqual(before());
			const text = terminal.text();
			expect(text).toContain('carries TAVILY_API_KEY inline');
			expect(text).toContain(`Moved TAVILY_API_KEY into ${path}`);
			expect(text).toContain(
				`Cursor: ${config}.bak still holds TAVILY_API_KEY in plain text`,
			);
			if (process.platform !== 'win32')
				expect(statSync(`${config}.bak`).mode & 0o777).toBe(0o600);
			expect(terminal.raw()).not.toContain(TAVILY_KEY);
		});

		const OLD_KEY = 'tvly-OLD-0123456789abcd';
		// Tavily is preselected from the file and its saved key kept,
		// no caps, Cursor preselected, the write confirmed.
		const keep_saved_then_write = [
			KEY.enter,
			KEY.enter,
			'n',
			KEY.enter,
			KEY.enter,
		];

		it('asks which value to keep when the inline key differs', async () => {
			save(['TAVILY_API_KEY', OLD_KEY]);
			const { run, terminal } = cli({ tty: true });
			terminal.keys(
				...keep_saved_then_write,
				// Use the value from Cursor.
				KEY.down,
				KEY.enter,
			);
			expect(await run('setup')).toBe(0);
			expect(read_credentials(path).get('TAVILY_API_KEY')).toBe(
				TAVILY_KEY,
			);
			const text = terminal.text();
			expect(text).toContain(
				'TAVILY_API_KEY in Cursor differs from the saved value',
			);
			expect(text).toContain(`Moved TAVILY_API_KEY into ${path}`);
			expect(terminal.raw()).not.toContain(TAVILY_KEY);
			expect(terminal.raw()).not.toContain(OLD_KEY);
		});

		it('keeps the saved key on request and says where the inline one went', async () => {
			save(['TAVILY_API_KEY', OLD_KEY]);
			const { run, terminal } = cli({ tty: true });
			terminal.keys(...keep_saved_then_write, KEY.enter);
			expect(await run('setup')).toBe(0);
			expect(read_credentials(path).get('TAVILY_API_KEY')).toBe(
				OLD_KEY,
			);
			const text = terminal.text();
			expect(text).not.toContain('Moved TAVILY_API_KEY');
			expect(text).toContain(
				`Cursor: kept the saved TAVILY_API_KEY; the inline value was discarded and remains in ${config}.bak`,
			);
			expect(
				JSON.parse(readFileSync(config, 'utf8')).mcpServers[
					'mcp-retriever'
				].env,
			).toEqual({ RETRIEVER_TOOL_GROUPS: 'search' });
			expect(terminal.raw()).not.toContain(TAVILY_KEY);
			expect(terminal.raw()).not.toContain(OLD_KEY);
		});

		it('warns when an inline control overrides the one just saved', async () => {
			writeFileSync(
				config,
				JSON.stringify({
					mcpServers: {
						'mcp-retriever': {
							...before().mcpServers['mcp-retriever'],
							env: {
								TAVILY_API_KEY: TAVILY_KEY,
								RETRIEVER_SPEND_CAPS: 'tavily:monthly:credits=100000',
							},
						},
					},
				}),
			);
			const { run, terminal } = cli({ tty: true });
			terminal.keys(
				KEY.down,
				KEY.down,
				KEY.space,
				KEY.enter,
				TAVILY_KEY,
				KEY.enter,
				// Add caps, accept the suggestion, Cursor, write.
				KEY.enter,
				KEY.enter,
				KEY.enter,
				KEY.enter,
			);
			expect(await run('setup')).toBe(0);
			expect(read_credentials(path).get('RETRIEVER_SPEND_CAPS')).toBe(
				'tavily:monthly:credits=1000',
			);
			const text = terminal.text();
			expect(text).toContain(
				'Cursor: the entry sets RETRIEVER_SPEND_CAPS inline, which overrides the credentials file for this client',
			);
			expect(text).not.toContain('credits=100000');
		});

		it('leaves inline keys in an entry that switches the credentials file off', async () => {
			writeFileSync(
				config,
				JSON.stringify({
					mcpServers: {
						'mcp-retriever': {
							...before().mcpServers['mcp-retriever'],
							env: {
								TAVILY_API_KEY: TAVILY_KEY,
								RETRIEVER_CREDENTIALS_FILE: 'none',
							},
						},
					},
				}),
			);
			const { run, terminal } = cli({ tty: true });
			terminal.keys(
				KEY.down,
				KEY.space,
				KEY.enter,
				GITHUB_KEY,
				KEY.enter,
				KEY.enter,
				KEY.enter,
			);
			expect(await run('setup')).toBe(0);
			expect(
				JSON.parse(readFileSync(config, 'utf8')).mcpServers[
					'mcp-retriever'
				],
			).toEqual({
				command: 'node',
				args: [ENTRY],
				env: {
					TAVILY_API_KEY: TAVILY_KEY,
					RETRIEVER_CREDENTIALS_FILE: 'none',
				},
			});
			// The key stays where this client reads it, and only there.
			expect([...read_credentials(path).keys()]).toEqual([
				'GITHUB_API_KEY',
			]);
			expect(existsSync(`${config}.bak`)).toBe(true);
			expect(terminal.text()).toContain(
				'Cursor: TAVILY_API_KEY stays inline',
			);
			expect(terminal.text()).not.toContain('moves them');
			expect(terminal.text()).toContain(
				`Cursor: the entry sets RETRIEVER_CREDENTIALS_FILE=none inline, so this client loads nothing from ${path}`,
			);
			expect(terminal.raw()).not.toContain(TAVILY_KEY);
		});

		it('warns when the entry names another credentials file inline', async () => {
			const other = join(home, 'other-keys.env');
			writeFileSync(
				config,
				JSON.stringify({
					mcpServers: {
						'mcp-retriever': {
							command: 'npx',
							env: {
								TAVILY_API_KEY: TAVILY_KEY,
								RETRIEVER_CREDENTIALS_FILE: other,
							},
						},
					},
				}),
			);
			const { run, terminal } = cli({ tty: true });
			terminal.keys(
				KEY.down,
				KEY.space,
				KEY.enter,
				GITHUB_KEY,
				KEY.enter,
				KEY.enter,
				KEY.enter,
			);
			expect(await run('setup')).toBe(0);
			expect(terminal.text()).toContain(
				`Cursor: the entry sets RETRIEVER_CREDENTIALS_FILE inline, so this client reads ${other}, not`,
			);
			expect(
				JSON.parse(readFileSync(config, 'utf8')).mcpServers[
					'mcp-retriever'
				].env,
			).toEqual({
				TAVILY_API_KEY: TAVILY_KEY,
				RETRIEVER_CREDENTIALS_FILE: other,
			});
			expect(existsSync(other)).toBe(false);
		});

		it('replaces a remote entry instead of merging into it', async () => {
			const remote = {
				mcpServers: {
					other: { command: 'other-server' },
					'mcp-retriever': {
						type: 'http',
						url: 'http://100.64.0.1:8000/mcp',
						headers: { 'X-Fixture-Header': 'fixture-header-value' },
					},
				},
			};
			writeFileSync(config, JSON.stringify(remote));
			const { run, terminal } = cli({ tty: true });
			terminal.keys(
				KEY.down,
				KEY.space,
				KEY.enter,
				GITHUB_KEY,
				KEY.enter,
				KEY.enter,
				KEY.enter,
			);
			expect(await run('setup')).toBe(0);
			expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({
				mcpServers: {
					other: { command: 'other-server' },
					'mcp-retriever': { command: 'node', args: [ENTRY] },
				},
			});
			expect(
				JSON.parse(readFileSync(`${config}.bak`, 'utf8')),
			).toEqual(remote);
			const text = terminal.text();
			expect(text).toContain(
				'Cursor: the current entry connects by URL or another transport; writing replaces it with the command above',
			);
			expect(text).toContain(
				`Cursor: entry replaced (backup ${config}.bak)`,
			);
		});

		it('reports a broken config by position, never by its text', async () => {
			const broken =
				'{"mcpServers": {"mcp-retriever": {"env": {"TAVILY_API_KEY": tvly-LEAK-0123456789}}}}';
			writeFileSync(config, broken);
			const { run, terminal } = cli({ tty: true });
			terminal.keys(
				KEY.down,
				KEY.space,
				KEY.enter,
				GITHUB_KEY,
				KEY.enter,
				KEY.enter,
				KEY.enter,
			);
			expect(await run('setup')).toBe(0);
			const text = terminal.text();
			expect(text).toContain(
				'Cursor: config file is not valid JSON; add the entry above by hand',
			);
			expect(text).not.toContain('LEAK');
			expect(text).not.toContain('tvly-');
			expect(readFileSync(config, 'utf8')).toBe(broken);
		});

		it('says what was already saved when cancelled while connecting', async () => {
			const { run, terminal } = cli({ tty: true });
			terminal.keys(
				KEY.down,
				KEY.space,
				KEY.enter,
				GITHUB_KEY,
				KEY.enter,
				KEY.enter,
				KEY.ctrl_c,
			);
			expect(await run('setup')).toBe(130);
			expect(terminal.text()).toContain(
				`Cancelled. The credentials file ${path} was already saved; nothing else was changed.`,
			);
			expect(read_credentials(path).get('GITHUB_API_KEY')).toBe(
				GITHUB_KEY,
			);
			expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual(
				before(),
			);
		});

		it('leaves the client and its keys alone when the write is declined', async () => {
			const { run, terminal } = cli({ tty: true });
			terminal.keys(
				KEY.down,
				KEY.space,
				KEY.enter,
				GITHUB_KEY,
				KEY.enter,
				KEY.enter,
				'n',
			);
			expect(await run('setup')).toBe(0);
			expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual(
				before(),
			);
			expect(existsSync(`${config}.bak`)).toBe(false);
			expect([...read_credentials(path).keys()]).toEqual([
				'GITHUB_API_KEY',
			]);
		});
	});
});

describe('effective_settings', () => {
	it('resolves every setting a check reads as the server does', () => {
		const settings = effective_settings(
			{
				FIRECRAWL_BASE_URL: 'https://fc.env.example',
				SEARXNG_URL: '',
				RETRIEVER_TOOL_GROUPS: '',
				PATH: '/usr/bin',
			},
			new Map([
				['FIRECRAWL_BASE_URL', 'https://fc.file.example'],
				['SEARXNG_URL', 'http://127.0.0.1:8080'],
				['RETRIEVER_TOOL_GROUPS', 'search'],
			]),
		);
		expect([...settings]).toEqual([
			['FIRECRAWL_BASE_URL', 'https://fc.env.example'],
			['SEARXNG_URL', 'http://127.0.0.1:8080'],
			['RETRIEVER_TOOL_GROUPS', ''],
		]);
	});
});

describe('reconcile_inline', () => {
	it('keeps the saved value without a terminal and moves only new names', async () => {
		const terminal = fake_terminal({ tty: false });
		const values = new Map([
			['TAVILY_API_KEY', 'tvly-saved-0123456789'],
		]);
		const outcome = await reconcile_inline(
			{ ...cli().ctx, io: terminal.io },
			'Cursor',
			new Map([
				['TAVILY_API_KEY', TAVILY_KEY],
				['GITHUB_API_KEY', GITHUB_KEY],
				['EXA_API_KEY', 'exa-same-0123456789'],
			]),
			values.set('EXA_API_KEY', 'exa-same-0123456789'),
		);
		expect(outcome).toEqual({
			moved: ['GITHUB_API_KEY'],
			discarded: ['TAVILY_API_KEY'],
		});
		expect([...values]).toEqual([
			['TAVILY_API_KEY', 'tvly-saved-0123456789'],
			['EXA_API_KEY', 'exa-same-0123456789'],
			['GITHUB_API_KEY', GITHUB_KEY],
		]);
		expect(terminal.raw()).toBe('');
	});
});

describe('keys menu', () => {
	it('opens with the compact header and closes on Done', async () => {
		const { run, terminal } = cli({ tty: true });
		terminal.keys(KEY.up, KEY.enter);
		expect(await run('keys')).toBe(0);
		expect(terminal.text()).toContain('mcp-retriever');
		expect(terminal.text()).toContain('Choose a provider to edit');
		expect(existsSync(path)).toBe(false);
	});

	it('offers Test for a key only the environment supplies', async () => {
		const { run, terminal, fetcher } = cli({
			tty: true,
			env: { GITHUB_API_KEY: GITHUB_KEY },
		});
		terminal.keys(
			// GitHub -> Test (after Add), then Done.
			KEY.down,
			KEY.enter,
			KEY.down,
			KEY.enter,
			KEY.up,
			KEY.enter,
		);
		expect(await run('keys')).toBe(0);
		expect(requested(fetcher)).toEqual([
			'https://api.github.com/rate_limit',
		]);
		const text = terminal.text();
		expect(text).toContain('GitHub: key accepted');
		// Remove edits the file, which holds no GitHub key.
		expect(text).not.toContain('Remove');
		expect(terminal.raw()).not.toContain(GITHUB_KEY);
		expect(existsSync(path)).toBe(false);
	});

	it('removes a saved key after confirmation', async () => {
		save(
			['GITHUB_API_KEY', GITHUB_KEY],
			['TAVILY_API_KEY', TAVILY_KEY],
		);
		const { run, terminal } = cli({ tty: true });
		terminal.keys(
			// GitHub -> Remove -> yes, then Done.
			KEY.down,
			KEY.enter,
			KEY.down,
			KEY.down,
			KEY.enter,
			'y',
			KEY.up,
			KEY.enter,
		);
		expect(await run('keys')).toBe(0);
		expect([...read_credentials(path).keys()]).toEqual([
			'TAVILY_API_KEY',
		]);
		expect(terminal.text()).toContain('GitHub removed');
		expect(terminal.raw()).not.toContain(GITHUB_KEY);
	});
});

describe('when the server ignores the credentials file', () => {
	const posix = process.platform !== 'win32';

	it.runIf(posix)(
		'says so in keys list, with the chmod hint, and shows no values',
		async () => {
			save(['TAVILY_API_KEY', TAVILY_KEY]);
			chmodSync(path, 0o644);
			const { run, printed, terminal } = cli();
			expect(await run('keys', 'list')).toBe(0);
			const report = printed.join('\n');
			expect(report).toContain(
				`  The server ignores ${path}: readable by other users. Run: chmod 600 "${path}"`,
			);
			expect(report).toMatch(/tavily\s+••••QRST/);
			expect(report + terminal.raw()).not.toContain(TAVILY_KEY);
		},
	);

	it('says so in keys list when RETRIEVER_CREDENTIALS_FILE=none', async () => {
		save(['TAVILY_API_KEY', TAVILY_KEY]);
		const { run, printed } = cli({
			env: { RETRIEVER_CREDENTIALS_FILE: 'none' },
		});
		expect(await run('keys', 'list')).toBe(0);
		const report = printed.join('\n');
		expect(report).toContain(
			`  The credentials file is switched off (RETRIEVER_CREDENTIALS_FILE=none): the server loads nothing from ${path}`,
		);
		expect(report).not.toContain(TAVILY_KEY);
	});

	it('says nothing for a private file that is switched on', async () => {
		save(['TAVILY_API_KEY', TAVILY_KEY]);
		const { run, printed } = cli();
		expect(await run('keys', 'list')).toBe(0);
		expect(printed.join('\n')).not.toMatch(
			/server ignores|switched off/,
		);
	});

	it.runIf(posix)(
		'warns before keys test checks a key the server will not load',
		async () => {
			const file = join(home, 'keys.env');
			write_credentials(
				file,
				new Map([['GITHUB_API_KEY', GITHUB_KEY]]),
			);
			chmodSync(file, 0o640);
			const { run, terminal, fetcher } = cli({
				env: { RETRIEVER_CREDENTIALS_FILE: file },
			});
			expect(await run('keys', 'test')).toBe(0);
			const text = terminal.text();
			expect(text).toContain(
				`! The server ignores ${file}: readable by other users. Run: chmod 600 "${file}"`,
			);
			expect(text.indexOf('server ignores')).toBeLessThan(
				text.indexOf('GitHub: key accepted'),
			);
			expect(requested(fetcher)).toEqual([
				'https://api.github.com/rate_limit',
			]);
			expect(terminal.raw()).not.toContain(GITHUB_KEY);
		},
	);

	it('warns before keys test checks a key from a switched-off file', async () => {
		save(['GITHUB_API_KEY', GITHUB_KEY]);
		const { run, terminal } = cli({
			env: { RETRIEVER_CREDENTIALS_FILE: 'none' },
		});
		expect(await run('keys', 'test')).toBe(0);
		expect(terminal.text()).toContain(
			'! The credentials file is switched off (RETRIEVER_CREDENTIALS_FILE=none)',
		);
	});

	it('does not warn when keys test checks environment keys only', async () => {
		const { run, terminal } = cli({
			env: {
				RETRIEVER_CREDENTIALS_FILE: 'none',
				GITHUB_API_KEY: GITHUB_KEY,
			},
		});
		expect(await run('keys', 'test')).toBe(0);
		expect(terminal.text()).toContain('GitHub: key accepted');
		expect(terminal.text()).not.toContain('switched off');
	});

	it.runIf(posix)(
		'warns in the keys menu until a save makes the file private',
		async () => {
			save(['TAVILY_API_KEY', TAVILY_KEY]);
			chmodSync(path, 0o644);
			const { run, terminal } = cli({ tty: true });
			terminal.keys(
				// GitHub -> Add a key, then Done.
				KEY.down,
				KEY.enter,
				KEY.enter,
				GITHUB_KEY,
				KEY.enter,
				KEY.up,
				KEY.enter,
			);
			expect(await run('keys')).toBe(0);
			const text = terminal.text();
			expect(text).toContain(
				`! The server ignores ${path}: readable by other users. Run: chmod 600`,
			);
			expect(text.split('server ignores')).toHaveLength(2);
			expect(statSync(path).mode & 0o777).toBe(0o600);
			expect(terminal.raw()).not.toContain(TAVILY_KEY);
		},
	);
});
