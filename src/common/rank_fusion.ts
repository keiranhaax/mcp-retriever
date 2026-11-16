import { canonical_key, canonical_url } from './canonical_url.js';
import type { SearchResult } from './types.js';

/**
 * Reciprocal rank fusion of several providers' ranked lists. Each
 * result scores the sum of 1 / (k + rank) over the providers that
 * returned it, after the URL comparison key collapses duplicates. A
 * repeat inside one list is dropped without taking a rank. The first
 * provider in the caller's order supplies the URL and metadata of a
 * merged result, and the first real title and snippet in that order
 * win over placeholders; every contributing provider and its rank are
 * kept.
 */

export const RRF_K = 60;

export interface FusedResult extends SearchResult {
	canonical_url: string;
	/** Providers that returned this URL, in the caller's order. */
	source_providers: string[];
	/** 1-based rank in each contributing provider's list. */
	ranks: Record<string, number>;
	/** The fused score; higher is better. */
	score: number;
}

export interface RankedList {
	provider: string;
	results: SearchResult[];
}

export interface FusionOutcome {
	results: FusedResult[];
	/** Distinct URLs seen before the limit was applied. */
	candidates: number;
	/** Results dropped because their URL had already been listed. */
	duplicates_removed: number;
	/** Results dropped because they carried no usable http(s) URL. */
	unaddressed: number;
}

interface Entry extends FusedResult {
	order: number;
}

// Fixed filler some adapters emit when a provider sent no text.
const PLACEHOLDERS = new Set([
	'no content available',
	'no description available',
	'no description available.',
	'untitled',
	'untitled result',
]);

const is_placeholder = (text: string, key: string) => {
	const value = text.trim();
	return (
		!value ||
		PLACEHOLDERS.has(value.toLowerCase()) ||
		canonical_key(value) === key
	);
};

const prefer = (current: string, candidate: string, key: string) =>
	is_placeholder(current, key) && !is_placeholder(candidate, key)
		? candidate
		: current;

// Sum in rank order so equal rank sets give bit-identical scores.
const rrf_score = (ranks: Record<string, number>, k: number) =>
	Object.values(ranks)
		.sort((a, b) => a - b)
		.reduce((sum, rank) => sum + 1 / (k + rank), 0);

export const fuse_results = (
	lists: RankedList[],
	options: { limit: number; k?: number },
): FusionOutcome => {
	const k = options.k ?? RRF_K;
	const entries = new Map<string, Entry>();
	let duplicates_removed = 0;
	let unaddressed = 0;
	for (const { provider, results } of lists) {
		let rank = 0;
		for (const result of results) {
			const key = canonical_key(result.url);
			if (!key) {
				unaddressed++;
				continue;
			}
			const existing = entries.get(key);
			if (existing?.ranks[provider] !== undefined) {
				duplicates_removed++;
				continue;
			}
			rank++;
			if (existing) {
				existing.source_providers.push(provider);
				existing.ranks[provider] = rank;
				existing.title = prefer(existing.title, result.title, key);
				existing.snippet = prefer(
					existing.snippet,
					result.snippet,
					key,
				);
				continue;
			}
			entries.set(key, {
				title: result.title,
				url: result.url,
				snippet: result.snippet,
				...(result.metadata ? { metadata: result.metadata } : {}),
				source_provider: provider,
				canonical_url: canonical_url(result.url)!,
				source_providers: [provider],
				ranks: { [provider]: rank },
				score: 0,
				order: entries.size,
			});
		}
	}
	for (const entry of entries.values())
		entry.score = rrf_score(entry.ranks, k);
	const best_rank = (entry: Entry) =>
		Math.min(...Object.values(entry.ranks));
	const ranked = [...entries.values()].sort(
		(a, b) =>
			b.score - a.score ||
			b.source_providers.length - a.source_providers.length ||
			best_rank(a) - best_rank(b) ||
			a.order - b.order,
	);
	return {
		results: ranked
			.slice(0, options.limit)
			.map(({ order: _order, ...entry }) => ({
				...entry,
				score: Number(entry.score.toFixed(6)),
			})),
		candidates: entries.size,
		duplicates_removed,
		unaddressed,
	};
};
