// Settings shared by the live scripts (eval-search.mjs, verify-live.mjs).
// Pure helpers: nothing here reads files or networks.

/** Providers eval-search can score live, and the guard rule for each. */
export const LIVE_PROVIDER_RULES = {
	tavily: 'POST https://api.tavily.com/search',
	brave: 'GET https://api.search.brave.com/res/v1/web/search',
	exa: 'POST https://api.exa.ai/search',
	you: 'GET https://api.you.com/v1/search',
};

const UNSUPPORTED = {
	searxng:
		'searxng cannot be evaluated live: the request guard has no rule for a self-hosted instance, so every call would be refused',
};

/** Why `provider` cannot run in a live evaluation, if it cannot. */
export const live_provider_problem = (provider) =>
	Object.hasOwn(UNSUPPORTED, provider)
		? UNSUPPORTED[provider]
		: Object.hasOwn(LIVE_PROVIDER_RULES, provider)
			? undefined
			: `Unknown provider ${provider}`;

/**
 * The first non-empty value among `names`, so an empty
 * `BRAVE_API_KEY=` does not hide `BRAVE_SEARCH_API_KEY`.
 */
export const live_credential = (credentials, names) =>
	names.map((name) => credentials[name]).find(Boolean);

export const SPEND_CAP_NOTICE =
	'Spend caps start at zero for each live run: the run uses a fresh result directory, so RETRIEVER_SPEND_CAPS does not count spend already made this month. --budget-usd and --budget-credits are the real ceiling.';
