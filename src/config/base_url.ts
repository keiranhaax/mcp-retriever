/**
 * Normalizes an operator-supplied service URL such as
 * FIRECRAWL_BASE_URL: http or https only, no userinfo, query or
 * fragment, and no trailing slash, so `${base}/v2/scrape` is always
 * well formed. Errors describe the problem without echoing the
 * value, which may carry credentials; callers prefix the setting
 * name.
 */
export const normalize_base_url = (raw: string): string => {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new Error('is not a valid URL');
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:')
		throw new Error('must be an http:// or https:// URL');
	if (url.username || url.password)
		throw new Error('must not contain credentials');
	if (url.search || url.hash)
		throw new Error('must not have a query or fragment');
	return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
};
