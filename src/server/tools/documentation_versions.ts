import { tokenize } from '../../common/search_operators.js';

// Compare only the version directory of an otherwise identical
// documentation page. Canonical keys keep the host, locale, meaningful
// query parameters and hash routes. Never synthesize a URL to read.
const directory =
	/^((?:(?:docs?|documentation)\.[^/?#]+|[^/?#]+\/(?:docs?|documentation))\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?)(v?\d{1,2}(?:\.\d{1,3}){0,2}|stable|latest|current)(\/[^/?#].*)$/i;

// Python's Sphinx pages use highlight only to mark search terms in
// the browser. Ignore it for selection, keeping the original read URL.
const python_highlight =
	/^(docs\.python\.org\/[^?#]+\.html)\?highlight=[^&#]*$/;

export const documentation_page_key = (key: string) => {
	const match = python_highlight.exec(key);
	return match && directory.test(match[1]) ? match[1] : key;
};

interface Edition {
	key: string;
	page_key: string;
	version: string;
	preferred?: boolean;
}

// Keep the original query for dispatch and literal coverage checks.
// Skip a negated operand through its closing parenthesis, outside quotes.
const positive_text = (field: string) => {
	const tokens = tokenize(field);
	const positive = [];
	for (let i = 0; i < tokens.length; i++) {
		const { text, depth } = tokens[i];
		const operand = text.replace(/^\(+/, '');
		if (operand === 'NOT') i++;
		else if (
			!operand.startsWith('-') &&
			!operand.startsWith('NOT(')
		) {
			positive.push(text);
			continue;
		}
		const outer = depth + text.length - operand.length;
		while (tokens[i + 1]?.depth > outer) i++;
	}
	return positive.join(' ').toLowerCase();
};

interface VersionGroup {
	numbers: string[];
	channels: string[];
}

// Group comparison operands before looking at available pages. A
// missing release in "v2 vs v3 vs latest" must not split the chain.
const version_intent = (fields: string[]) => {
	const groups: VersionGroup[] = [];
	for (const field of fields) {
		const text = positive_text(field);
		const comparing = text.search(/\b(compare|comparison|between)\b/);
		const mentions = [
			...text.matchAll(
				/(?<![-\p{L}\p{N}_.])(?:(v|version\s+)?(\d{1,2}(?:\.\d{1,3}){0,2})|stable|latest|current)(?![\p{L}\p{N}_]|\.\d)/gu,
			),
		];
		const linked = mentions.map((mention, i) => {
			const previous = mentions[i - 1];
			if (!previous) return false;
			const between = text.slice(
				previous.index + previous[0].length,
				mention.index,
			);
			// Only connect adjacent operands. A "vs" comparing two topics
			// elsewhere in the query does not request another release.
			const link =
				/^[\s"')]*(?:vs\.?|versus|(with|and|to))(?:\s+([\p{L}\p{N}_+-]+))?[\s"'(]*$/u.exec(
					between,
				);
			if (!link) return false;
			const [, conjunction, modifier] = link;
			if (
				conjunction &&
				(comparing < 0 || comparing > previous.index)
			)
				return false;
			// Permit "the current" or a product name before a number.
			return !modifier || modifier === 'the' || !!mention[2];
		});

		let group: VersionGroup | undefined;
		for (const [i, [token, marker, number]] of mentions.entries()) {
			// A bare major needs an adjacent dotted release. Ignore counts.
			if (
				number &&
				!marker &&
				!number.includes('.') &&
				!(
					linked[i] && mentions[i - 1][2]?.startsWith(number + '.')
				) &&
				!(
					linked[i + 1] &&
					mentions[i + 1][2]?.startsWith(number + '.')
				)
			) {
				group = undefined;
				continue;
			}
			if (!group || !linked[i]) {
				group = { numbers: [], channels: [] };
				groups.push(group);
			}
			if (number) group.numbers.push(number);
			else group.channels.push(token);
		}
	}
	return groups;
};

const requested_versions = (
	editions: Edition[],
	intent: VersionGroup[],
) => {
	const versions = new Set(editions.map(({ version }) => version));
	const requested = new Set<string>();
	const standalone = new Set<string>();
	for (const { numbers, channels } of intent) {
		// Standalone words like "current" must not displace an
		// explicit comparison or a specific numbered release.
		if (!numbers.length && channels.length === 1) {
			if (versions.has(channels[0])) standalone.add(channels[0]);
			continue;
		}
		const named = new Set<string>();
		for (const number of numbers) {
			// A patch request may have only a minor-series guide.
			const match = versions.has(number)
				? number
				: number.replace(/^(\d+\.\d+)\.\d+$/, '$1');
			if (versions.has(match)) named.add(match);
		}
		for (const match of named) requested.add(match);
		const matched = channels.filter((name) => versions.has(name));
		for (const channel of matched) requested.add(channel);
		if (!named.size || !channels.length || matched.length) continue;

		// "3.3 vs current" may have a /3/ series or a single rolling
		// guide. Never substitute an unrelated numbered release.
		const series = [...named]
			.map((version) => version.split('.')[0])
			.filter((major) => !named.has(major) && versions.has(major));
		const rolling = [...versions].filter((version) =>
			/^(latest|stable)$/.test(version),
		);
		if (
			!series.length &&
			channels.includes('current') &&
			rolling.length === 1
		)
			series.push(rolling[0]);
		for (const match of series) requested.add(match);
	}
	return requested.size ? requested : standalone;
};

const default_versions = (editions: Edition[]) => {
	const preferred = editions.filter((item) => item.preferred);
	const pool = preferred.length ? preferred : editions;
	const rolling = pool.filter(({ version }) =>
		/^(stable|latest|current)$/.test(version),
	);
	const selected = new Set(
		(rolling.length ? rolling : pool).map(({ version }) => version),
	);
	// Only discard a numbered release if its series is present.
	for (const version of selected) {
		const [major, minor] = version.split('.');
		if (minor && selected.has(major)) selected.delete(version);
	}
	return selected;
};

// A version omitted here is a distinct URL, not a canonical alias.
export const omitted_doc_versions = (
	candidates: { key?: string; preferred?: boolean }[],
	...fields: string[]
) => {
	const pages = new Map<string, Edition[]>();
	for (const { key, preferred } of candidates) {
		if (!key) continue;
		const page_key = documentation_page_key(key);
		const match = directory.exec(page_key);
		if (!match) continue;
		const [, prefix, version, rest] = match;
		const page = prefix + rest;
		const editions = pages.get(page) ?? [];
		editions.push({
			key,
			page_key,
			version: version.toLowerCase().replace(/^v/, ''),
			preferred,
		});
		pages.set(page, editions);
	}

	const omitted = new Set<string>();
	if (!pages.size) return omitted;
	const intent = version_intent(fields);
	for (const editions of pages.values()) {
		if (editions.length < 2) continue;
		const requested = requested_versions(editions, intent);
		const selected = requested.size
			? requested
			: default_versions(editions);
		// Saved pages precede ranked hits. Collapse alternate version
		// spellings such as /2/ and /v2/ only for a requested edition.
		const representatives = new Map<string, string>();
		for (const { version, key, page_key } of editions) {
			if (!selected.has(version)) {
				omitted.add(key);
				continue;
			}
			const identity = requested.size ? version : page_key;
			const first = representatives.get(identity);
			if (!first) representatives.set(identity, key);
			else if (first !== key) omitted.add(key);
		}
	}
	return omitted;
};
