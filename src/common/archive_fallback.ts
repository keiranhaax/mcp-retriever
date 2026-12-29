import * as v from 'valibot';
import { failed_target_status } from './firecrawl_utils.js';
import { canonical_url } from './canonical_url.js';
import { http_json } from './http.js';
import { parse_provider_response } from './provider_response.js';
import {
	get_request_signal,
	throw_if_aborted,
} from './request_context.js';
import { merge_response_metadata } from './response_metadata.js';
import { ProcessingResult, ProviderError } from './types.js';
import { is_valid_url } from './validation.js';
import { count_words } from './word_count.js';

/**
 * Opt-in recovery for pages a provider reports gone. The only host this
 * module contacts is archive.org, fixed here and never caller-controlled:
 * the caller's URL travels as a query parameter of the Wayback
 * availability lookup, and the snapshot is then read by the same paid
 * provider that reported the page gone. This server still never fetches
 * a caller-supplied URL itself.
 */

export const WAYBACK_AVAILABILITY_URL =
	'https://archive.org/wayback/available';
const WAYBACK_HOST = 'web.archive.org';
const WAYBACK_TIMEOUT_MS = 10_000;
const WAYBACK_MAX_RESPONSE_BYTES = 64 * 1024;
const WAYBACK_PROVIDER = 'wayback';

/** HTTP statuses that mean the page itself is gone. */
export const is_gone_status = (status: unknown): boolean =>
	status === 404 || status === 410;

const GONE_SIGNALS = [
	// "404 Client Error", "410 Gone", "404 Not Found"
	/\b(?:404|410)\s+(?:client error|not found|gone)\b/i,
	// "HTTP 404", "HTTP/1.1 410", "status 404", "error: 410"
	/\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s+code)?|error|code)\s*:?\s*(?:404|410)\b/i,
	// "Page not found (404)"
	/\((?:404|410)\)/,
	// "Page not found", "Page gone"; not "API key not found"
	/\b(?:page|url|resource|document)\s+(?:is\s+|was\s+|has\s+been\s+)?(?:not found|gone)\b/i,
];

/** Provider failure text that reports the page gone, for providers
 * that return no status code (Tavily). Only fixed patterns, and the
 * text itself is never stored. URLs are removed first, so a path
 * that merely contains 404 does not count. */
export const is_gone_message = (text: unknown): boolean => {
	if (typeof text !== 'string') return false;
	const message = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ');
	return GONE_SIGNALS.some((signal) => signal.test(message));
};

/**
 * A comparison key for "the same page": canonical URL (lowercase
 * host, no fragment, tracking parameters or trailing slash) with the
 * scheme and a leading `www.` ignored and query parameters sorted,
 * the way the Wayback Machine itself files captures.
 */
const page_key = (raw: unknown): string | undefined => {
	const canonical = canonical_url(raw);
	if (!canonical) return undefined;
	const url = new URL(canonical);
	url.searchParams.sort();
	const path = url.pathname.replace(/\/+$/, '');
	return `${url.host.replace(/^www\./, '')}${path}${url.search}`;
};

/** The URLs a result or a thrown provider error reports gone. */
export const gone_urls_of = (value: unknown): string[] => {
	const source =
		value instanceof ProviderError
			? value.details
			: value && typeof value === 'object'
				? (value as { metadata?: unknown }).metadata
				: undefined;
	const listed =
		source && typeof source === 'object'
			? (source as { gone_urls?: unknown }).gone_urls
			: undefined;
	return Array.isArray(listed)
		? [
				...new Set(
					listed.filter(
						(item): item is string =>
							typeof item === 'string' && is_valid_url(item),
					),
				),
			]
		: [];
};

const availability_schema = v.looseObject({
	archived_snapshots: v.optional(
		v.looseObject({
			closest: v.optional(
				v.nullable(
					v.looseObject({
						available: v.optional(v.boolean()),
						url: v.optional(v.string()),
						timestamp: v.optional(v.string()),
						status: v.optional(v.string()),
					}),
				),
			),
		}),
	),
});

export interface WaybackSnapshot {
	/** The page the caller asked for. */
	url: string;
	/** The snapshot as the Wayback Machine presents it. */
	snapshot_url: string;
	/** The raw archived page (`id_` flag), what the provider reads. */
	extract_url: string;
	/** Snapshot capture time, ISO 8601 UTC. */
	timestamp: string;
}

const snapshot_path =
	/^\/web\/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:[a-z]{2}_)?\/(https?:\/\/.+)$/;

/** The capture-path match of a web.archive.org capture URL, if it is one. */
const capture_match = (raw: string) => {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return undefined;
	}
	if (
		(parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
		parsed.hostname !== WAYBACK_HOST
	)
		return undefined;
	return snapshot_path.exec(parsed.pathname + parsed.search);
};

/** The page a web.archive.org capture URL points at, if it is one. */
const archived_target = (raw: string) => capture_match(raw)?.[7];

/**
 * Accept only a snapshot on web.archive.org with a parsable timestamp,
 * a successful (2xx) capture, and a target that is the requested
 * page; anything else is treated as unavailable.
 */
export const parse_wayback_snapshot = (
	url: string,
	raw: unknown,
): WaybackSnapshot | undefined => {
	const closest = v.safeParse(availability_schema, raw);
	const snapshot = closest.success
		? closest.output.archived_snapshots?.closest
		: undefined;
	if (
		!snapshot ||
		snapshot.available !== true ||
		!snapshot.url ||
		!/^2\d{2}$/.test(snapshot.status ?? '')
	)
		return undefined;
	const match = capture_match(snapshot.url);
	if (!match) return undefined;
	const [, year, month, day, hour, minute, second, target] = match;
	const wanted = page_key(url);
	if (!wanted || page_key(target) !== wanted) return undefined;
	const timestamp = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
	const captured = Date.parse(timestamp);
	// Date can roll an impossible day into the following month.
	if (
		!Number.isFinite(captured) ||
		new Date(captured).toISOString() !== timestamp
	)
		return undefined;
	const stamp = `${year}${month}${day}${hour}${minute}${second}`;
	return {
		url,
		snapshot_url: `https://${WAYBACK_HOST}/web/${stamp}/${target}`,
		extract_url: `https://${WAYBACK_HOST}/web/${stamp}id_/${target}`,
		timestamp,
	};
};

export type WaybackLookup =
	| { status: 'found'; snapshot: WaybackSnapshot }
	/** archive.org answered: no usable snapshot exists. */
	| { status: 'none' }
	/** The lookup itself failed: network, timeout, archive.org error
	 * or a malformed answer. Whether a snapshot exists is unknown. */
	| { status: 'failed' };

/**
 * Ask archive.org for the closest snapshot of `url`. A failed lookup
 * is reported as such, never as "no snapshot"; only cancellation of
 * the caller's request propagates.
 */
export const lookup_wayback_snapshot = async (
	url: string,
): Promise<WaybackLookup> => {
	let answer: unknown;
	try {
		const raw = await http_json(
			WAYBACK_PROVIDER,
			`${WAYBACK_AVAILABILITY_URL}?url=${encodeURIComponent(url)}`,
			{
				method: 'GET',
				headers: { Accept: 'application/json' },
				redirect: 'error',
				max_response_bytes: WAYBACK_MAX_RESPONSE_BYTES,
				signal: AbortSignal.timeout(WAYBACK_TIMEOUT_MS),
			},
		);
		answer = parse_provider_response(
			WAYBACK_PROVIDER,
			availability_schema,
			raw,
		);
	} catch (error) {
		throw_if_aborted(get_request_signal());
		if (
			error instanceof Error &&
			(error.name === 'AbortError' ||
				error.name === 'TimeoutError') &&
			get_request_signal()?.aborted
		)
			throw error;
		return { status: 'failed' };
	}
	const snapshot = parse_wayback_snapshot(url, answer);
	return snapshot
		? { status: 'found', snapshot }
		: { status: 'none' };
};

export interface ArchiveFallbackSummary {
	attempted: string[];
	recovered: string[];
	/** No usable snapshot exists, or one was found but not read. */
	unavailable: string[];
	/** The availability lookup failed; a snapshot may still exist. */
	lookup_failed: string[];
	/** Set when snapshots were found but reading them failed. */
	failed?: true;
}

/** The label every archived `raw_contents` item carries. */
export interface ArchivedMarker {
	/** The page the caller asked for. */
	url: string;
	snapshot_url: string;
	/** Snapshot capture time, ISO 8601 UTC. */
	timestamp: string;
}

type Item = NonNullable<ProcessingResult['raw_contents']>[number];
type ArchivedItem = Item & { archived: ArchivedMarker };

const unique = (items: string[]) => [...new Set(items)];

/** Adds the summary and keeps the provider usage of `parts`. */
const annotate = (
	result: ProcessingResult,
	summary: ArchiveFallbackSummary,
	parts: object[] = [result],
): ProcessingResult => {
	const annotated = {
		...result,
		metadata: { ...result.metadata, archive_fallback: summary },
	};
	merge_response_metadata(annotated, parts);
	return annotated;
};

// Slash variants can be different resources. Only fall back to a
// normalized match when there is exactly one possible owner.
const requested_url = (urls: string[], raw: unknown) => {
	if (typeof raw !== 'string') return;
	if (urls.includes(raw)) return raw;
	const target = archived_target(raw) ?? raw;
	if (urls.includes(target)) return target;
	const key = page_key(target);
	if (!key) return;
	const matches = urls.filter((url) => page_key(url) === key);
	if (matches.length === 1) return matches[0];
};

/**
 * Pairs each item the archive read returned with its snapshot: by
 * page, then by position when there is one item per snapshot. An
 * item that matches no snapshot is dropped, so archived text never
 * appears without its label.
 */
const attribute = (
	snapshots: WaybackSnapshot[],
	archived: ProcessingResult,
): ArchivedItem[] => {
	const items: Item[] = archived.raw_contents?.length
		? archived.raw_contents
		: snapshots.length === 1 && archived.content.trim()
			? [{ url: snapshots[0].extract_url, content: archived.content }]
			: [];
	const owners: Array<WaybackSnapshot | undefined> = [];
	const taken = new Set<WaybackSnapshot>();
	const claim = (index: number, snapshot?: WaybackSnapshot) => {
		if (!snapshot || taken.has(snapshot) || owners[index]) return;
		owners[index] = snapshot;
		taken.add(snapshot);
	};
	const targets = snapshots.map((snapshot) => snapshot.url);
	const owner = (url: unknown) =>
		snapshots.find(
			(snapshot) =>
				snapshot.extract_url === url || snapshot.snapshot_url === url,
		) ??
		snapshots.find(
			(snapshot) => snapshot.url === requested_url(targets, url),
		);
	items.forEach((item, index) =>
		claim(
			index,
			snapshots.find(
				(snapshot) =>
					snapshot.extract_url === item.url ||
					snapshot.snapshot_url === item.url ||
					snapshot.url === item.url,
			),
		),
	);
	items.forEach((item, index) => claim(index, owner(item.url)));
	if (items.length === snapshots.length)
		items.forEach((_, index) => claim(index, snapshots[index]));
	const failed = new Set(gone_urls_of(archived).map(owner));
	if (Array.isArray(archived.metadata.documents))
		for (const document of archived.metadata.documents)
			if (failed_target_status(document) !== undefined)
				failed.add(owner(document.url));
	return items.flatMap((item, index) => {
		const snapshot = owners[index];
		return snapshot && !failed.has(snapshot)
			? [
					{
						...item,
						url: snapshot.extract_url,
						archived: {
							url: snapshot.url,
							snapshot_url: snapshot.snapshot_url,
							timestamp: snapshot.timestamp,
						},
					},
				]
			: [];
	});
};

/** The caller-facing notice that some content is not live. */
const archive_warning = (items: ArchivedItem[], total: number) => {
	const one = items.length === 1;
	const pages = items
		.map(
			(item) =>
				`${item.archived.url} (captured ${item.archived.timestamp.slice(0, 10)})`,
		)
		.join(', ');
	return `${items.length} of ${total} URL${total === 1 ? '' : 's'} came from ${
		one ? 'a Wayback Machine snapshot' : 'Wayback Machine snapshots'
	}, not the live page${one ? '' : 's'}: ${pages}`;
};

/** `requested` minus `done`, compared as pages. */
const without = (requested: string[], done: string[]) => {
	return requested.filter((url) => !done.includes(url));
};

/**
 * Run an extraction; when the provider reports some of the URLs gone,
 * look each one up on the Wayback Machine and read the snapshots with
 * the same provider. The merged result keeps live sources first, lists
 * every recovered page under `metadata.archived` with its snapshot
 * timestamp, and reports what was attempted. If nothing can be
 * recovered the original outcome stands, including its error.
 */
export const with_archive_fallback = async (
	urls: string[],
	run: (targets: string[]) => Promise<ProcessingResult>,
): Promise<ProcessingResult> => {
	let live: ProcessingResult | undefined;
	let failure: unknown;
	try {
		live = await run(urls);
	} catch (error) {
		throw_if_aborted(get_request_signal());
		failure = error;
	}
	const requested = unique(urls);
	const missing = new Set(
		gone_urls_of(live ?? failure).map((url) =>
			requested_url(requested, url),
		),
	);
	const gone = requested.filter((url) => missing.has(url));
	if (!gone.length) {
		if (failure) throw failure;
		return live!;
	}
	const lookups = await Promise.all(
		gone.map(lookup_wayback_snapshot),
	).catch((error: unknown) => {
		const first = live ?? failure;
		if (error instanceof Error && first && typeof first === 'object')
			merge_response_metadata(error, [first]);
		throw error;
	});
	const snapshots = lookups.flatMap((lookup) =>
		lookup.status === 'found' ? [lookup.snapshot] : [],
	);
	const summary: ArchiveFallbackSummary = {
		attempted: gone,
		recovered: [],
		unavailable: gone.filter(
			(_, index) => lookups[index].status === 'none',
		),
		lookup_failed: gone.filter(
			(_, index) => lookups[index].status === 'failed',
		),
	};
	if (!snapshots.length) {
		if (failure) throw failure;
		return annotate(live!, summary);
	}
	let archived: ProcessingResult;
	try {
		archived = await run(snapshots.map((item) => item.extract_url));
	} catch (error) {
		const parts = [live ?? failure, error].filter(
			(part): part is object =>
				typeof part === 'object' && part !== null,
		);
		try {
			throw_if_aborted(get_request_signal());
		} catch (abort) {
			if (abort instanceof Error)
				merge_response_metadata(abort, parts);
			throw abort;
		}
		if (failure) {
			if (typeof failure === 'object')
				merge_response_metadata(failure, parts);
			throw failure;
		}
		return annotate(live!, { ...summary, failed: true }, parts);
	}
	const items = attribute(snapshots, archived);
	const recovered = snapshots.filter((snapshot) =>
		items.some((item) => item.archived.url === snapshot.url),
	);
	summary.recovered = recovered.map((snapshot) => snapshot.url);
	summary.unavailable = unique([
		...summary.unavailable,
		...snapshots
			.filter((snapshot) => !recovered.includes(snapshot))
			.map((snapshot) => snapshot.url),
	]);
	if (!recovered.length) {
		if (failure) {
			// The archive read was paid for even though none of it could
			// be used; the rethrown failure carries both reads' usage.
			if (typeof failure === 'object')
				merge_response_metadata(failure, [failure, archived]);
			throw failure;
		}
		return annotate(live!, summary, [live!, archived]);
	}
	const archived_entries = recovered.map((snapshot) => ({
		url: snapshot.url,
		snapshot_url: snapshot.snapshot_url,
		extract_url: snapshot.extract_url,
		timestamp: snapshot.timestamp,
	}));
	const is_recovered = (url: unknown) =>
		recovered.some(
			(snapshot) =>
				snapshot.extract_url === url ||
				snapshot.url === requested_url(requested, url),
		);
	const archived_documents = Array.isArray(
		archived.metadata.documents,
	)
		? archived.metadata.documents.filter((item: { url?: unknown }) =>
				is_recovered(item?.url),
			)
		: [];
	const warnings = (metadata: ProcessingResult['metadata']) => [
		...(Array.isArray(metadata.warnings) ? metadata.warnings : []),
		archive_warning(items, urls.length),
	];
	if (!live) {
		// Nothing was read live: every URL not recovered failed.
		const failed_urls = without(urls, summary.recovered);
		const {
			failed_urls: _archived_failures,
			documents: _archived_documents,
			gone_urls: _gone,
			...rest
		} = archived.metadata;
		const content = items.map((item) => item.content).join('\n\n');
		const result: ProcessingResult = {
			content,
			raw_contents: items,
			metadata: {
				...rest,
				...(items.length !== archived.raw_contents?.length
					? { title: undefined }
					: {}),
				urls_processed: urls.length,
				successful_extractions: items.length,
				word_count: count_words(content),
				...(failed_urls.length ? { failed_urls } : {}),
				...(archived_documents.length
					? { documents: archived_documents }
					: {}),
				archived: archived_entries,
				archive_fallback: summary,
				warnings: warnings(rest),
			},
			source_provider: archived.source_provider,
		};
		merge_response_metadata(
			result,
			failure && typeof failure === 'object'
				? [failure, archived]
				: [archived],
		);
		return result;
	}
	// A recovered page replaces whatever the provider returned for it,
	// such as the body of a 404 page.
	const live_contents = (live.raw_contents ?? []).filter(
		(item) => !is_recovered(item.url),
	);
	const raw_contents = [...live_contents, ...items];
	const content = Array.isArray(live.raw_contents)
		? raw_contents.map((item) => item.content).join('\n\n')
		: [
				// Without per-page contents the live text cannot be split;
				// it is dropped only when every page was recovered.
				without(urls, summary.recovered).length ? live.content : '',
				...items.map((item) => item.content),
			]
				.filter((text) => text.trim())
				.join('\n\n');
	const documents = [
		...(Array.isArray(live.metadata.documents)
			? live.metadata.documents.filter(
					(item: { url?: unknown }) => !is_recovered(item?.url),
				)
			: []),
		...archived_documents,
	];
	// Requested minus read minus recovered: the provider's failures,
	// named by the requested URL, less what the archive supplied.
	const live_failed: unknown[] = Array.isArray(
		live.metadata.failed_urls,
	)
		? live.metadata.failed_urls
		: [];
	const failed_urls = without(
		unique(
			live_failed
				.filter((url): url is string => typeof url === 'string')
				.map((url) => requested_url(requested, url) ?? url),
		),
		summary.recovered,
	);
	const { failed_urls: _live_failures, ...live_metadata } =
		live.metadata;
	const result: ProcessingResult = {
		content,
		raw_contents,
		metadata: {
			...live_metadata,
			word_count: count_words(content),
			...(failed_urls.length ? { failed_urls } : {}),
			successful_extractions: raw_contents.length,
			...(documents.length ? { documents } : {}),
			archived: archived_entries,
			archive_fallback: summary,
			warnings: warnings(live_metadata),
		},
		source_provider: live.source_provider,
	};
	merge_response_metadata(result, [live, archived]);
	return result;
};
