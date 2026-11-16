const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The environment the guard gives the proxy, which hands it on to the
 * stdio server: every name that is a valid identifier, plus the proxy
 * key. The launcher withdraws each exported variable off its allowlist,
 * but bash cannot withdraw a name that is not an identifier (such as
 * `odd-name.secret`), so those are dropped here. Empty values pass: an
 * explicitly empty control such as `RETRIEVER_TOOL_GROUPS` must reach
 * the server and fail closed.
 */
export const proxy_environment = (
	env: NodeJS.ProcessEnv,
	api_key: string,
): NodeJS.ProcessEnv => ({
	...Object.fromEntries(
		Object.entries(env).filter(
			([name, value]) => IDENTIFIER.test(name) && value !== undefined,
		),
	),
	MCP_PROXY_API_KEY: api_key,
});
