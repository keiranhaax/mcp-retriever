import { input_error } from './errors.js';

export interface SearchOperator {
	type:
		| 'site'
		| 'exclude_site'
		| 'filetype'
		| 'ext'
		| 'intitle'
		| 'inurl'
		| 'inbody'
		| 'inpage'
		| 'language'
		| 'location'
		| 'before'
		| 'after'
		| 'exact'
		| 'force_include'
		| 'exclude_term'
		| 'boolean';
	value: string;
	original_text: string;
	start?: number;
}

export interface ParsedQuery {
	base_query: string;
	operators: SearchOperator[];
	original_query?: string;
}

// Operator names are case-insensitive; the Boolean connectors are not,
// since "or" and "not" are ordinary words.
const operator_patterns = {
	exclude_site: /^-site:([^\s]+)$/i,
	site: /^site:([^\s]+)$/i,
	filetype: /^filetype:([^\s]+)$/i,
	ext: /^ext:([^\s]+)$/i,
	intitle: /^intitle:("[^"]+"|[^\s]+)$/i,
	inurl: /^inurl:("[^"]+"|[^\s]+)$/i,
	inbody: /^inbody:("[^"]+"|[^\s]+)$/i,
	inpage: /^inpage:("[^"]+"|[^\s]+)$/i,
	language: /^(?:lang|language):([^\s]+)$/i,
	location: /^(?:loc|location):([^\s]+)$/i,
	before: /^before:(\d{4}(?:-\d{2}(?:-\d{2})?)?)$/i,
	after: /^after:(\d{4}(?:-\d{2}(?:-\d{2})?)?)$/i,
	exact: /^"([^"]+)"$/,
	force_include: /^\+([^\s]+)$/,
	exclude_term: /^-([^\s:]+)$/,
	boolean: /^(AND|OR|NOT)$/,
};

// Complete tokens, keeping quoted phrases and field values intact.
// Punctuation inside ordinary words is not syntax.
const TOKEN = /(?:[^\s"]|"(?:\\.|[^"\\])*")+/g;

const is_calendar_date = (value: string) => {
	const [year, month = 1, day = 1] = value.split('-').map(Number);
	const date = new Date(Date.UTC(year, month - 1, day));
	return (
		month >= 1 &&
		month <= 12 &&
		date.getUTCFullYear() === year &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day
	);
};

export const parse_search_operators = (
	query: string,
): ParsedQuery => {
	const operators: SearchOperator[] = [];
	const modified_query = query.replace(
		TOKEN,
		(token, start: number) => {
			for (const [type, pattern] of Object.entries(
				operator_patterns,
			)) {
				const match = pattern.exec(token);
				if (!match) continue;
				if (
					(type === 'before' || type === 'after') &&
					!is_calendar_date(match[1])
				)
					throw input_error(
						'before: and after: need a real date: YYYY, YYYY-MM or YYYY-MM-DD',
						'search_operators',
					);
				operators.push({
					type: type as SearchOperator['type'],
					value: match[1].replace(/^"|"$/g, ''),
					original_text: token,
					start,
				});
				return '';
			}
			return token;
		},
	);

	return {
		base_query: modified_query.replace(/\s+/g, ' ').trim(),
		operators,
		original_query: query,
	};
};

export interface SearchParams {
	query: string;
	parsed_query?: ParsedQuery;
	include_domains?: string[];
	exclude_domains?: string[];
	file_type?: string;
	title_filter?: string;
	url_filter?: string;
	body_filter?: string;
	page_filter?: string;
	language?: string;
	location?: string;
	date_before?: string;
	date_after?: string;
	exact_phrases?: string[];
	force_include_terms?: string[];
	exclude_terms?: string[];
	boolean_operators?: {
		type: 'AND' | 'OR' | 'NOT';
		terms: string[];
	}[];
}

export const apply_search_operators = (
	parsed_query: ParsedQuery,
): SearchParams => {
	const params: SearchParams = {
		query: parsed_query.base_query,
		...(parsed_query.original_query !== undefined
			? { parsed_query }
			: {}),
	};

	for (const operator of parsed_query.operators) {
		switch (operator.type) {
			case 'site':
				params.include_domains = [
					...(params.include_domains || []),
					operator.value,
				];
				break;
			case 'exclude_site':
				params.exclude_domains = [
					...(params.exclude_domains || []),
					operator.value,
				];
				break;
			case 'filetype':
			case 'ext':
				params.file_type = operator.value;
				break;
			case 'intitle':
				params.title_filter = operator.value;
				break;
			case 'inurl':
				params.url_filter = operator.value;
				break;
			case 'inbody':
				params.body_filter = operator.value;
				break;
			case 'inpage':
				params.page_filter = operator.value;
				break;
			case 'language':
				params.language = operator.value;
				break;
			case 'location':
				params.location = operator.value;
				break;
			case 'before':
				params.date_before = operator.value;
				break;
			case 'after':
				params.date_after = operator.value;
				break;
			case 'exact':
				params.exact_phrases = [
					...(params.exact_phrases || []),
					operator.value,
				];
				break;
			case 'force_include':
				params.force_include_terms = [
					...(params.force_include_terms || []),
					operator.value,
				];
				break;
			case 'exclude_term':
				params.exclude_terms = [
					...(params.exclude_terms || []),
					operator.value,
				];
				break;
			case 'boolean':
				if (!params.boolean_operators) {
					params.boolean_operators = [];
				}
				params.boolean_operators.push({
					type: operator.value as 'AND' | 'OR' | 'NOT',
					terms: [],
				});
				break;
		}
	}

	return params;
};

export interface QueryBuildOptions {
	exclude_file_type?: boolean;
	exclude_dates?: boolean;
	exclude_operators?: SearchOperator['type'][];
}

export const build_query_with_operators = (
	search_params: SearchParams,
	additional_include_domains?: string[],
	additional_exclude_domains?: string[],
	options?: QueryBuildOptions,
): string => {
	// Use the source query when available: rebuilding from scalar filters
	// loses repeated fields, Boolean order, grouping, and quoting.
	const parsed = search_params.parsed_query;
	if (parsed?.original_query !== undefined) {
		const excluded = new Set(options?.exclude_operators ?? []);
		if (options?.exclude_file_type) {
			excluded.add('filetype');
			excluded.add('ext');
		}
		if (options?.exclude_dates) {
			excluded.add('before');
			excluded.add('after');
		}
		let query = parsed.original_query;
		for (const operator of [...parsed.operators].reverse()) {
			if (
				operator.start !== undefined &&
				excluded.has(operator.type)
			) {
				query =
					query.slice(0, operator.start) +
					query.slice(operator.start + operator.original_text.length);
			}
		}
		return build_query_with_operators(
			{ query: query.trim() },
			additional_include_domains,
			additional_exclude_domains,
		);
	}
	let query = search_params.query;
	const filters: string[] = [];

	const include_domains = [
		...(additional_include_domains ?? []),
		...(search_params.include_domains ?? []),
	];
	if (include_domains.length) {
		const domain_filter = include_domains
			.map((domain) => `site:${domain}`)
			.join(' OR ');
		filters.push(domain_filter);
	}

	const exclude_domains = [
		...(additional_exclude_domains ?? []),
		...(search_params.exclude_domains ?? []),
	];
	if (exclude_domains.length) {
		filters.push(
			...exclude_domains.map((domain) => `-site:${domain}`),
		);
	}

	if (search_params.file_type && !options?.exclude_file_type) {
		filters.push(`filetype:${search_params.file_type}`);
	}

	if (search_params.title_filter) {
		filters.push(`intitle:${search_params.title_filter}`);
	}

	if (search_params.url_filter) {
		filters.push(`inurl:${search_params.url_filter}`);
	}

	if (search_params.body_filter) {
		filters.push(`inbody:${search_params.body_filter}`);
	}

	if (search_params.page_filter) {
		filters.push(`inpage:${search_params.page_filter}`);
	}

	if (search_params.language) {
		filters.push(`lang:${search_params.language}`);
	}

	if (search_params.location) {
		filters.push(`loc:${search_params.location}`);
	}

	if (search_params.date_before && !options?.exclude_dates) {
		filters.push(`before:${search_params.date_before}`);
	}
	if (search_params.date_after && !options?.exclude_dates) {
		filters.push(`after:${search_params.date_after}`);
	}

	if (search_params.exact_phrases?.length) {
		filters.push(
			...search_params.exact_phrases.map((phrase) => `"${phrase}"`),
		);
	}

	if (search_params.force_include_terms?.length) {
		filters.push(
			...search_params.force_include_terms.map((term) => `+${term}`),
		);
	}

	if (search_params.exclude_terms?.length) {
		filters.push(
			...search_params.exclude_terms.map((term) => `-${term}`),
		);
	}

	if (filters.length > 0) {
		query = `${query} ${filters.join(' ')}`;
	}

	return query.trim();
};

interface Token {
	text: string;
	start: number;
	/** Parenthesis depth where the token starts, outside quotes. */
	depth: number;
}

const tokenize = (query: string): Token[] => {
	const tokens: Token[] = [];
	let depth = 0;
	for (const match of query.matchAll(TOKEN)) {
		tokens.push({ text: match[0], start: match.index, depth });
		const bare = match[0].replace(/"(?:\\.|[^"\\])*"/g, '');
		for (const char of bare) {
			if (char === '(') depth++;
			else if (char === ')') depth = Math.max(0, depth - 1);
		}
	}
	return tokens;
};

/**
 * Operators of the given types that constrain the whole query, so a
 * provider may lift them into native filters: outside parentheses,
 * not negated by NOT, in a query with no top-level OR (whose
 * precedence differs between engines). AND is plain conjunction.
 */
export const top_level_operators = (
	parsed: ParsedQuery,
	types: SearchOperator['type'][],
): SearchOperator[] => {
	if (parsed.original_query === undefined) return [];
	const tokens = tokenize(parsed.original_query);
	if (tokens.some(({ text, depth }) => depth === 0 && text === 'OR'))
		return [];
	const index = new Map(tokens.map((token, i) => [token.start, i]));
	return parsed.operators.filter((operator) => {
		if (!types.includes(operator.type)) return false;
		const i =
			operator.start === undefined
				? undefined
				: index.get(operator.start);
		if (i === undefined || tokens[i].depth > 0) return false;
		return tokens[i - 1]?.text !== 'NOT';
	});
};

/**
 * The query with the given parsed operators removed, together with an
 * AND that joined each of them. Everything else is kept verbatim.
 */
export const without_operators = (
	query: string,
	operators: SearchOperator[],
): string => {
	const tokens = tokenize(query);
	const index = new Map(tokens.map((token, i) => [token.start, i]));
	const drop = new Set<number>();
	for (const operator of operators) {
		const i =
			operator.start === undefined
				? undefined
				: index.get(operator.start);
		if (i === undefined) continue;
		drop.add(i);
		if (tokens[i - 1]?.text === 'AND' && !drop.has(i - 1))
			drop.add(i - 1);
		else if (tokens[i + 1]?.text === 'AND') drop.add(i + 1);
	}
	let result = '';
	let cursor = 0;
	for (const i of [...drop].sort((a, b) => a - b)) {
		let start = tokens[i].start;
		while (start > cursor && /\s/.test(query[start - 1])) start--;
		result += query.slice(cursor, start);
		cursor = tokens[i].start + tokens[i].text.length;
	}
	return (result + query.slice(cursor)).trim();
};

/** A `site:` value as a host and an optional path prefix. */
export interface DomainFilter {
	host: string;
	/** Path prefix without a trailing slash; empty for the whole host. */
	path: string;
}

export const parse_domain_filter = (
	value: string,
): DomainFilter | undefined => {
	const text = value
		.trim()
		.replace(/^https?:\/\//i, '')
		.replace(/^\*\./, '');
	if (!text || /^[/?#]/.test(text)) return undefined;
	let url: URL;
	try {
		url = new URL(`https://${text}`);
	} catch {
		return undefined;
	}
	if (url.username || url.password || url.port) return undefined;
	const host = url.hostname.replace(/\.$/, '');
	if (!host) return undefined;
	return { host, path: url.pathname.replace(/\/+$/, '') };
};

const unique = (values: string[]) => [...new Set(values)];

/** What a search sends, and what it checks, for its domain limits. */
export interface DomainPlan {
	/** The query to send; one of nothing but filters is sent as written. */
	query: string;
	/** Bare hosts for the provider's include filter. */
	include_domains: string[];
	/** Bare hosts for the provider's exclude filter. */
	exclude_domains: string[];
	/** Filters every result must match one of; empty when unreadable. */
	include: DomainFilter[];
	/** Filters no result may match. */
	exclude: DomainFilter[];
}

/**
 * One reading of a search's domain limits. Explicit lists are sent as
 * bare hosts; a value that cannot be read is passed on as written.
 * With `lift`, top-level `site:` and `-site:` operators join the
 * lists and leave the query, so a provider that does not read
 * operators cannot ignore them. An excluded path is never sent, since
 * it must not exclude its whole host: like every path, it is enforced
 * by filtering the results against `include` and `exclude`.
 */
export const domain_plan = (
	query: string,
	include_domains: string[] = [],
	exclude_domains: string[] = [],
	{ lift = true }: { lift?: boolean } = {},
): DomainPlan => {
	const lifted = lift
		? top_level_operators(parse_search_operators(query), [
				'site',
				'exclude_site',
			]).filter((op) => parse_domain_filter(op.value))
		: [];
	const filters = (type: 'site' | 'exclude_site') =>
		lifted
			.filter((op) => op.type === type)
			.map((op) => parse_domain_filter(op.value)!);
	const sites = filters('site');
	const excluded = filters('exclude_site');
	const explicit_include = include_domains.map(parse_domain_filter);
	const explicit_exclude = exclude_domains.map(parse_domain_filter);
	const include_all = [...explicit_include, ...sites];
	return {
		query: lifted.length
			? without_operators(query, lifted) || query
			: query,
		include_domains: unique([
			...include_domains.map(
				(value, index) => explicit_include[index]?.host ?? value,
			),
			...sites.map((filter) => filter.host),
		]),
		exclude_domains: unique([
			...exclude_domains.flatMap((value, index) => {
				const filter = explicit_exclude[index];
				if (!filter) return [value];
				return filter.path ? [] : [filter.host];
			}),
			...excluded
				.filter((filter) => !filter.path)
				.map((filter) => filter.host),
		]),
		// An include list is one OR filter: check it only when every
		// entry could be read.
		include: include_all.every(Boolean)
			? (include_all as DomainFilter[])
			: [],
		exclude: [...explicit_exclude, ...excluded].filter(
			(filter): filter is DomainFilter => Boolean(filter),
		),
	};
};

/** Whether a result URL is on the filter's host (or a subdomain) and path. */
export const matches_domain_filter = (
	url: string,
	filter: DomainFilter,
): boolean => {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	const host = parsed.hostname.replace(/\.$/, '');
	if (host !== filter.host && !host.endsWith(`.${filter.host}`))
		return false;
	return (
		!filter.path ||
		parsed.pathname === filter.path ||
		parsed.pathname.startsWith(`${filter.path}/`)
	);
};

/**
 * Results inside at least one include filter (when there are any) and
 * outside every exclude filter. Returns the input when nothing applies.
 */
export const filter_by_domains = <T extends { url: string }>(
	results: T[],
	include: DomainFilter[],
	exclude: DomainFilter[],
): T[] => {
	if (!include.length && !exclude.length) return results;
	return results.filter(
		({ url }) =>
			(!include.length ||
				include.some((filter) =>
					matches_domain_filter(url, filter),
				)) &&
			!exclude.some((filter) => matches_domain_filter(url, filter)),
	);
};
