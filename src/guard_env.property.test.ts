import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { proxy_environment } from './guard_env.js';

// Property tests for the environment the guard hands the proxy: the
// guard's own settings never travel on, nothing the launcher cannot
// withdraw does either, and every other value arrives unchanged,
// empty ones included (an empty RETRIEVER_TOOL_GROUPS must fail closed
// downstream, not vanish here).

const names = fc.oneof(
	fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,20}$/),
	fc.stringMatching(/^GUARD_[A-Z_]{0,12}$/),
	fc.stringMatching(/^RETRIEVER_[A-Z_]{1,16}$/),
	fc.stringMatching(/^[A-Za-z0-9_.-]{1,12}$/),
	fc.string({ unit: 'binary', maxLength: 12 }),
	fc.constantFrom(
		'MCP_API_KEY',
		'MCP_PROXY_API_KEY',
		'GUARD_',
		'GUARD_MAX_TREE_RSS_MB',
		'guard_lower',
		'GUARDED',
		'MCP_API_KEY2',
		'odd-name.secret',
		'1LEADING_DIGIT',
		'NAME\n',
		'\nNAME',
		'NA ME',
		'',
		'__proto__',
		'constructor',
		'toString',
		'ÄNAME',
	),
);
const values = fc.oneof(
	fc.string({ unit: 'binary', maxLength: 30 }),
	fc.constantFrom('', ' ', '0'),
	fc.constant(undefined),
);
const environment = fc
	.array(fc.tuple(names, values), { maxLength: 14 })
	.map((pairs) => Object.fromEntries(pairs) as NodeJS.ProcessEnv);

describe('proxy_environment', () => {
	it('passes identifiers that are not guard settings, and adds only the proxy key', () => {
		fc.assert(
			fc.property(
				environment,
				fc.string({ unit: 'binary', maxLength: 40 }),
				(env, key) => {
					const before = JSON.stringify(Object.entries(env));
					const result = proxy_environment(env, key);
					expect(JSON.stringify(Object.entries(env))).toBe(before);
					const expected = new Map<string, string>();
					for (const [name, value] of Object.entries(env)) {
						if (value === undefined) continue;
						if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
						if (name === 'MCP_API_KEY' || name.startsWith('GUARD_'))
							continue;
						expected.set(name, value);
					}
					expected.set('MCP_PROXY_API_KEY', key);
					expect(new Map(Object.entries(result))).toEqual(expected);
				},
			),
			{ numRuns: 500 },
		);
	});

	it('never carries the edge key or a guard control, whatever else is set', () => {
		fc.assert(
			fc.property(
				environment,
				fc.stringMatching(/^GUARD_[A-Za-z0-9_]{0,12}$/),
				fc.string({ minLength: 1, maxLength: 20 }),
				(env, control, secret) => {
					const result = proxy_environment(
						{ ...env, MCP_API_KEY: secret, [control]: secret },
						'proxy-key',
					);
					expect(result).not.toHaveProperty('MCP_API_KEY');
					expect(
						Object.keys(result).some((name) =>
							name.startsWith('GUARD_'),
						),
					).toBe(false);
					expect(result.MCP_PROXY_API_KEY).toBe('proxy-key');
				},
			),
			{ numRuns: 200 },
		);
	});

	it('replaces an inherited proxy key with the one it was given', () => {
		fc.assert(
			fc.property(fc.string(), fc.string(), (inherited, given) => {
				expect(
					proxy_environment({ MCP_PROXY_API_KEY: inherited }, given)
						.MCP_PROXY_API_KEY,
				).toBe(given);
			}),
		);
	});
});
