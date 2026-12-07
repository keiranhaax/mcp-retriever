import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { LOADABLE_SETTINGS } from '../config/credentials_file.js';
import {
	effective_settings,
	reconcile_inline,
	type CliContext,
} from './commands.js';

// Property tests for what the setup commands decide about keys
// (2684dc0: "inline keys are reconciled, not dropped; key checks use
// the server's precedence"): a check reads the settings the way the
// server resolves them, and a key a client entry carries inline is
// moved to the credentials file, kept apart from a different saved
// one, never reported by value.

const names = fc.constantFrom(
	...LOADABLE_SETTINGS,
	'CUSTOM_FLAG',
	'PATH',
	'NODE_ENV',
);
const value = fc.oneof(
	fc.string({ unit: 'grapheme', maxLength: 12 }),
	fc.constantFrom('', ' ', 'x', 'tvly-0123456789'),
);
const env_of = fc.dictionary(
	names,
	fc.option(value, { nil: undefined }),
	{
		maxKeys: 10,
	},
);
const stored_of = fc.dictionary(names, value, { maxKeys: 10 });

const wins = (
	name: string,
	env: Record<string, string | undefined>,
) =>
	name.startsWith('RETRIEVER_')
		? env[name] !== undefined
		: Boolean(env[name]);

describe('effective_settings', () => {
	it('resolves each setting as the server does: the environment over the file, an empty key being no key', () => {
		fc.assert(
			fc.property(env_of, stored_of, (env, stored) => {
				const before = new Map(Object.entries(stored));
				const settings = effective_settings(env, before);
				const expected = new Map(Object.entries(stored));
				for (const name of LOADABLE_SETTINGS)
					if (wins(name, env)) expected.set(name, env[name] ?? '');
				expect(settings).toEqual(expected);
				// What the file said is not rewritten by a check.
				expect(before).toEqual(new Map(Object.entries(stored)));
				// A setting the server never loads never leaks in from the environment.
				for (const name of ['CUSTOM_FLAG', 'PATH', 'NODE_ENV'])
					expect(settings.get(name)).toBe(stored[name]);
			}),
			{ numRuns: 300 },
		);
	});
});

describe('reconcile_inline', () => {
	const ctx = (): CliContext => ({
		io: {
			input: { isTTY: false },
			output: { isTTY: false },
		} as unknown as CliContext['io'],
		env: {},
		fetcher: fetch,
		read_stdin: () => '',
		print: () => undefined,
		entry: '/opt/app/dist/index.js',
		version: 'test',
	});
	const pool = [
		'TAVILY_API_KEY',
		'BRAVE_API_KEY',
		'EXA_API_KEY',
		'SEARXNG_URL',
	];
	const secret = fc.stringMatching(/^SEC[a-z0-9]{6,12}$/);

	it('without a terminal moves what the file lacks, keeps what it has, and names only', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.dictionary(fc.constantFrom(...pool), secret, {
					maxKeys: 4,
				}),
				fc.dictionary(fc.constantFrom(...pool), secret, {
					maxKeys: 4,
				}),
				fc.constantFrom(0, 1),
				async (inline_in, saved_in, same) => {
					const inline = new Map(Object.entries(inline_in));
					const values = new Map(Object.entries(saved_in));
					if (same)
						for (const [name, saved] of values)
							if (inline.has(name)) inline.set(name, saved);
					const before = new Map(values);
					const result = await reconcile_inline(
						ctx(),
						'Cursor',
						inline,
						values,
					);
					const moved: string[] = [];
					const discarded: string[] = [];
					for (const [name, inline_value] of inline) {
						const saved = before.get(name);
						if (saved === inline_value) continue;
						if (saved === undefined) {
							moved.push(name);
							expect(values.get(name)).toBe(inline_value);
						} else {
							discarded.push(name);
							expect(values.get(name)).toBe(saved);
						}
					}
					expect(result.moved).toEqual(moved);
					expect(result.discarded).toEqual(discarded);
					// Nothing outside the inline names is touched.
					for (const [name, saved] of before)
						if (!inline.has(name))
							expect(values.get(name)).toBe(saved);
					// The report carries names, never a value.
					const report = JSON.stringify(result);
					for (const text of [...inline.values(), ...before.values()])
						expect(report).not.toContain(text);
				},
			),
			{ numRuns: 200 },
		);
	});
});
