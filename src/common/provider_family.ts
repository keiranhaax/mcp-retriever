/**
 * Provider keys that share one credential. The spend ledger groups a
 * family into one cap account, the concurrency limiter into one slot
 * pool and the cooldown into one rate-limit window, so all three read
 * this list. The cooldown alone splits off Brave answers when it runs
 * on a key of its own (BRAVE_ANSWERS_API_KEY).
 */
export const PROVIDER_FAMILIES = [
	'firecrawl',
	'brave',
	'tavily',
	'exa',
	'context',
] as const;

export const provider_family = (provider: string): string => {
	for (const family of PROVIDER_FAMILIES) {
		if (provider === family || provider.startsWith(`${family}_`))
			return family;
	}
	return provider;
};
