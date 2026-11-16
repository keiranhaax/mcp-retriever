/**
 * Two normal forms for result URLs, http(s) only; anything else is
 * `undefined`, and neither function throws.
 *
 * `canonical_url` is still an address: lowercase host, default port,
 * credentials and fragment dropped (hash routes starting `#/` or `#!`
 * are kept, since they name a different page), tracking parameters
 * removed without re-encoding the other pairs, percent-escapes
 * upper-cased with escaped unreserved characters decoded, trailing
 * slash removed. Query order and the rest of the path are kept.
 *
 * `canonical_key` identifies the page for comparison and is not a URL:
 * the same form without the scheme or a leading `www.`, with the query
 * pairs sorted by name. Mobile and AMP hosts, path case, and the order
 * of repeated parameters still count, since they can be other pages.
 *
 * `scripts/eval/scoring.mjs` carries the same rules for the offline
 * scorer; a test keeps the two in agreement.
 */

const TRACKING_PARAM =
	/^(utm_[a-z0-9_]+|fbclid|gclid|gclsrc|dclid|msclkid|mc_cid|mc_eid|igshid|yclid|twclid|ttclid|_ga|_gl|_hsenc|_hsmi|hsa_[a-z0-9_]+|s_kwcid|ref_src|ref_url|srsltid)$/i;

const normalize_escapes = (text: string) =>
	text.replace(/%[0-9a-f]{2}/gi, (escape) => {
		const char = String.fromCharCode(parseInt(escape.slice(1), 16));
		return /[A-Za-z0-9._~-]/.test(char) ? char : escape.toUpperCase();
	});

const pair_name = (pair: string) => {
	const name = pair.split('=', 1)[0];
	try {
		return decodeURIComponent(name.replaceAll('+', ' '));
	} catch {
		return name;
	}
};

interface UrlParts {
	scheme: string;
	host: string;
	path: string;
	pairs: string[];
	route: string;
}

const url_parts = (raw: unknown): UrlParts | undefined => {
	if (typeof raw !== 'string') return undefined;
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		return undefined;
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:')
		return undefined;
	const pairs = url.search
		.slice(1)
		.split('&')
		.filter((pair) => pair && !TRACKING_PARAM.test(pair_name(pair)))
		.map(normalize_escapes);
	const route = /^#[/!]/.test(url.hash) ? url.hash : '';
	return {
		scheme: url.protocol,
		host: url.host,
		path: normalize_escapes(url.pathname).replace(/\/+$/, ''),
		pairs,
		route: normalize_escapes(route),
	};
};

const query = (pairs: string[]) =>
	pairs.length ? `?${pairs.join('&')}` : '';

export const canonical_url = (raw: unknown): string | undefined => {
	const parts = url_parts(raw);
	if (!parts) return undefined;
	const { scheme, host, path, pairs, route } = parts;
	return `${scheme}//${host}${path}${query(pairs)}${route}`;
};

export const canonical_key = (raw: unknown): string | undefined => {
	const parts = url_parts(raw);
	if (!parts) return undefined;
	const { path, pairs, route } = parts;
	const host = /^www\.[^.]+\./.test(parts.host)
		? parts.host.slice(4)
		: parts.host;
	// A stable sort by name keeps repeated parameters in their order.
	const sorted = [...pairs].sort((a, b) => {
		const left = pair_name(a);
		const right = pair_name(b);
		return left < right ? -1 : left > right ? 1 : 0;
	});
	return `${host}${path}${query(sorted)}${route}`;
};
