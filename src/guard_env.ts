const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The guard's own settings: the edge key clients present and every
 * `GUARD_*` control. The proxy reads only `MCP_PROXY_*` names and the
 * stdio server none of these, so they stay with the guard.
 */
const guard_only = (name: string): boolean =>
	name === 'MCP_API_KEY' || name.startsWith('GUARD_');

/**
 * The environment the guard gives the proxy, which hands it on to the
 * stdio server: every name that is a valid identifier and not one of
 * the guard's own settings, plus the proxy key. The launcher withdraws
 * each exported variable off its allowlist, but bash cannot withdraw a
 * name that is not an identifier (such as `odd-name.secret`), so those
 * are dropped here. Empty values pass: an explicitly empty control such
 * as `RETRIEVER_TOOL_GROUPS` must reach the server and fail closed.
 */
export const proxy_environment = (
	env: NodeJS.ProcessEnv,
	api_key: string,
): NodeJS.ProcessEnv => ({
	...Object.fromEntries(
		Object.entries(env).filter(
			([name, value]) =>
				IDENTIFIER.test(name) &&
				!guard_only(name) &&
				value !== undefined,
		),
	),
	MCP_PROXY_API_KEY: api_key,
});
