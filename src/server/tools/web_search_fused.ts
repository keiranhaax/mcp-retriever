import { McpServer } from 'tmcp';
import * as v from 'valibot';
import {
	input_error,
	public_error_metadata,
	type PublicErrorKind,
	type PublicErrorMetadata,
} from '../../common/errors.js';
import { fuse_results, RRF_K } from '../../common/rank_fusion.js';
import {
	combine_request_signal,
	run_with_request_context,
	with_abort_signal,
} from '../../common/request_context.js';
import {
	get_response_metadata,
	usage_source,
} from '../../common/response_metadata.js';
import { handle_large_result } from '../../common/results.js';
import {
	type DomainFilter,
	filter_by_domains,
	parse_domain_filter,
	parse_search_operators,
	top_level_operators,
	without_operators,
} from '../../common/search_operators.js';
import {
	create_output_schema,
	error_metadata_schema,
	retained_schema,
	tool_error,
	tool_success,
} from '../../common/tool_output.js';
import {
	ErrorType,
	ProviderError,
	type SearchResult,
} from '../../common/types.js';
import { run_provider_call } from './provider_call.js';
import {
	get_available_providers as search_providers,
	get_search_provider,
} from './web_search.js';

/**
 * Explicit multi-provider search: the caller names two or three web
 * search providers, each is queried in parallel through the ordinary
 * provider path (spending caps, cooldowns, health, metrics and the
 * request budget all apply per provider), and the lists are merged
 * with reciprocal rank fusion after URL canonicalisation. Top-level
 * `site:` filters are read once and applied to every provider and to
 * the merged list. Providers that fail, or are still running when the
 * grace period after the first answer ends, are reported beside the
 * results instead of failing the call, unless every provider failed.
 */

const MAX_PROVIDERS = 3;
// Providers cap their own page size at 20; asking for more only costs.
const MAX_PER_PROVIDER = 20;
// Fusion needs depth: a page every provider ranks just below the limit
// must still be seen, so each list is at least this long.
const MIN_PER_PROVIDER = 10;
// Once one provider has answered, the others get this much longer:
// at least GRACE_MIN_MS, or GRACE_FACTOR times the fastest answer.
const GRACE_MIN_MS = 3000;
const GRACE_FACTOR = 3;

// When every provider failed, report the failure a caller can act on
// first: a reached cap, then throttling, then credentials.
const FAILURE_PRIORITY: Partial<Record<PublicErrorKind, number>> = {
	spend_cap: 0,
	rate_limit: 1,
	provider_cooldown: 1,
	authentication: 2,
};

const most_useful_failure = (failures: unknown[]) =>
	failures
		.map((error, order) => ({
			error,
			order,
			priority:
				FAILURE_PRIORITY[public_error_metadata(error).kind] ?? 3,
		}))
		.filter(({ error }) => error !== undefined)
		.sort((a, b) => a.priority - b.priority || a.order - b.order)[0]
		?.error;

const cut_off_error = (provider: string) =>
	new ProviderError(
		ErrorType.API_ERROR,
		'Operation timed out',
		provider,
		{ retryable: false, cause: 'timeout' },
	);

const usage_schema = v.nullable(
	v.union([
		v.object({ credits: v.number() }),
		v.object({ usd: v.number() }),
	]),
);
const provider_outcome_schema = v.object({
	name: v.string(),
	status: v.picklist(['ok', 'error']),
	results: v.number(),
	elapsed_ms: v.nullable(v.number()),
	usage: usage_schema,
	usage_source: v.picklist(['provider_reported', 'cache', 'unknown']),
	error: v.optional(error_metadata_schema),
});
const fused_result_schema = v.looseObject({
	title: v.string(),
	url: v.string(),
	snippet: v.string(),
	score: v.number(),
	source_provider: v.string(),
	source_providers: v.array(v.string()),
	ranks: v.record(v.string(), v.number()),
	canonical_url: v.string(),
	metadata: v.optional(v.record(v.string(), v.unknown())),
});
export const fused_data_schema = v.object({
	query: v.string(),
	results: v.array(fused_result_schema),
	providers: v.array(provider_outcome_schema),
	metadata: v.looseObject({
		fusion: v.literal('rrf'),
		k: v.number(),
		limit: v.number(),
		requested: v.number(),
		answered: v.number(),
		candidates: v.number(),
		duplicates_removed: v.number(),
		complete: v.boolean(),
		elapsed_ms: v.number(),
	}),
});
export const fused_output_schema: v.GenericSchema<{
	ok: boolean;
	data?: unknown;
	error?: PublicErrorMetadata;
}> = create_output_schema(
	v.union([fused_data_schema, retained_schema]),
);

const integer = (
	min: number,
	max: number,
	value: number,
	description: string,
) =>
	v.optional(
		v.pipe(
			v.number(),
			v.integer(),
			v.minValue(min),
			v.maxValue(max),
			v.description(description),
		),
		value,
	);
const domains = (description: string) =>
	v.optional(
		v.pipe(
			v.array(v.pipe(v.string(), v.maxLength(253))),
			v.maxLength(50),
			v.description(description),
		),
	);

type ProviderOutcome = v.InferOutput<typeof provider_outcome_schema>;

const unique = (values: string[]) => [...new Set(values)];

/**
 * One reading of the query's domain constraints for every provider.
 * Top-level `site:` and `-site:` operators join the explicit lists and
 * leave the query, so no provider can ignore them; each provider is
 * sent bare hosts (an excluded path only filters locally, since it
 * must not exclude its whole host), and the merged list is filtered
 * by host and path against the combined lists.
 */
const domain_plan = (
	query: string,
	include_domains: string[] = [],
	exclude_domains: string[] = [],
) => {
	const parsed = parse_search_operators(query);
	const lifted = top_level_operators(parsed, [
		'site',
		'exclude_site',
	]).filter((op) => parse_domain_filter(op.value));
	const filters = (type: 'site' | 'exclude_site') =>
		lifted
			.filter((op) => op.type === type)
			.map((op) => parse_domain_filter(op.value)!);
	const sites = filters('site');
	const excluded = filters('exclude_site');
	const stripped = without_operators(query, lifted);
	const include_all = [
		...include_domains.map(parse_domain_filter),
		...sites,
	];
	return {
		// A query of nothing but filters is sent as written.
		query: stripped || query,
		include_domains: unique([
			...include_domains,
			...sites.map((filter) => filter.host),
		]),
		exclude_domains: unique([
			...exclude_domains,
			...excluded
				.filter((filter) => !filter.path)
				.map((filter) => filter.host),
		]),
		// An include list is one OR filter: check it only when every
		// entry could be read.
		include: include_all.every(Boolean)
			? (include_all as DomainFilter[])
			: [],
		exclude: [
			...exclude_domains.map(parse_domain_filter),
			...excluded,
		].filter((filter): filter is DomainFilter => Boolean(filter)),
	};
};

export const register_web_search_fused = (
	server: McpServer<v.GenericSchema>,
) => {
	const names = search_providers();
	if (names.length < 2) return;
	server.tool(
		{
			name: 'web_search_fused',
			outputSchema: fused_output_schema,
			description:
				"Search 2-3 explicit web providers in parallel and merge their results with reciprocal rank fusion (k=60) after URL canonicalisation; each provider is asked for at least 10 hits. After the first answer the others get 3 s, or 3x that answer's time, before they count as timeouts. Reports each provider's outcome and cost; partial results when some fail. No synthesis or fallback.",
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: true,
			},
			schema: v.strictObject({
				query: v.pipe(v.string(), v.minLength(1), v.maxLength(5000)),
				providers: v.pipe(
					v.array(v.picklist(names)),
					v.minLength(2),
					v.maxLength(MAX_PROVIDERS),
					v.description(
						'Two or three distinct web search providers, queried in parallel. Order decides which provider supplies the title and snippet of a merged result.',
					),
				),
				limit: integer(
					1,
					50,
					10,
					'Maximum fused results. Each provider is asked for max(limit, 10) hits, capped at 20, and the merged list is cut to limit. Default 10.',
				),
				include_domains: domains(
					'Only return results from these domains; passed to every provider and enforced on the merged list, with top-level site: operators from the query added.',
				),
				exclude_domains: domains(
					'Exclude results from these domains; passed to every provider and enforced on the merged list, with top-level -site: operators from the query added.',
				),
				timeout_ms: integer(
					100,
					60000,
					30000,
					'Whole call deadline in milliseconds; default 30000.',
				),
			}),
		},
		async ({
			query,
			providers,
			limit = 10,
			include_domains,
			exclude_domains,
			timeout_ms = 30000,
		}) => {
			const started = performance.now();
			const deadline = new AbortController();
			const timer = setTimeout(
				() =>
					deadline.abort(
						new DOMException('Operation timed out', 'TimeoutError'),
					),
				timeout_ms,
			);
			timer.unref();
			const signal = combine_request_signal(deadline.signal);
			let grace: ReturnType<typeof setTimeout> | undefined;
			try {
				if (!query.trim())
					throw input_error(
						'Search query is required',
						'web_search_fused',
					);
				if (new Set(providers).size !== providers.length)
					throw input_error(
						'providers must be distinct',
						'web_search_fused',
					);
				const selected = providers.map((name) => {
					const provider = get_search_provider(name);
					if (!provider)
						throw input_error(
							'Provider is not available',
							'web_search_fused',
						);
					return { name, provider };
				});
				const plan = domain_plan(
					query,
					include_domains,
					exclude_domains,
				);
				let domain_filtered = 0;
				const data = await run_with_request_context(
					signal,
					async () => {
						const lists: Array<{
							provider: string;
							results: SearchResult[];
						}> = [];
						const outcomes: ProviderOutcome[] = [];
						const failures: unknown[] = [];
						// One slow provider must not hold the call: after the
						// first answer the rest are cut off once the grace
						// period ends. The whole-call deadline still applies.
						const cut_offs = selected.map(
							() => new AbortController(),
						);
						const start_grace = (elapsed_ms: number) => {
							if (grace) return;
							grace = setTimeout(
								() => {
									for (const cut of cut_offs)
										cut.abort(
											new DOMException(
												'Operation timed out',
												'TimeoutError',
											),
										);
								},
								Math.max(GRACE_MIN_MS, GRACE_FACTOR * elapsed_ms),
							);
							grace.unref();
						};
						await Promise.all(
							selected.map(async ({ name, provider }, index) => {
								const began = performance.now();
								const cut = cut_offs[index];
								const provider_signal = signal
									? AbortSignal.any([signal, cut.signal])
									: cut.signal;
								const outcome: ProviderOutcome = {
									name,
									status: 'error',
									results: 0,
									elapsed_ms: null,
									usage: null,
									usage_source: 'unknown',
								};
								outcomes[index] = outcome;
								// The cut-off, the whole-call deadline and the
								// request budget are this tool's own limits.
								const local_failure = (error: unknown) =>
									cut.signal.aborted ||
									signal?.aborted === true ||
									public_error_metadata(error).kind ===
										'request_budget';
								try {
									// The cap wait and the call both stop at the
									// cut-off and the whole-call deadline.
									const { result: results, elapsed_ms } =
										await run_with_request_context(
											provider_signal,
											() =>
												run_provider_call(
													{
														category: 'search',
														provider: name,
														tool: 'web_search_fused',
														started: began,
														local_failure,
													},
													() =>
														with_abort_signal(
															() =>
																provider.search({
																	query: plan.query,
																	limit: Math.min(
																		Math.max(limit, MIN_PER_PROVIDER),
																		MAX_PER_PROVIDER,
																	),
																	include_domains: plan
																		.include_domains.length
																		? plan.include_domains
																		: undefined,
																	exclude_domains: plan
																		.exclude_domains.length
																		? plan.exclude_domains
																		: undefined,
																}),
															provider_signal,
														),
												),
										);
									start_grace(elapsed_ms);
									const reported = get_response_metadata(results);
									const kept = filter_by_domains(
										results,
										plan.include,
										plan.exclude,
									);
									domain_filtered += results.length - kept.length;
									lists[index] = { provider: name, results: kept };
									Object.assign(outcome, {
										status: 'ok',
										results: results.length,
										elapsed_ms,
										usage: reported?.usage ?? null,
										usage_source: usage_source(reported),
									});
								} catch (caught) {
									// A cut-off is reported as a timeout and is not
									// a provider fault.
									const cut_off =
										cut.signal.aborted && !signal?.aborted;
									const error = cut_off
										? cut_off_error(name)
										: caught;
									outcome.elapsed_ms = Math.round(
										performance.now() - began,
									);
									outcome.error = public_error_metadata(error);
									failures[index] = error;
								}
							}),
						);
						const answered = lists.filter(Boolean);
						if (!answered.length) throw most_useful_failure(failures);
						const fused = fuse_results(answered, { limit });
						return {
							query,
							results: fused.results,
							providers: outcomes,
							metadata: {
								fusion: 'rrf' as const,
								k: RRF_K,
								limit,
								requested: selected.length,
								answered: answered.length,
								candidates: fused.candidates,
								duplicates_removed: fused.duplicates_removed,
								unaddressed: fused.unaddressed,
								domain_filtered,
								complete: answered.length === selected.length,
								elapsed_ms: Math.round(performance.now() - started),
							},
						};
					},
					{ http_budget: { limit: selected.length * 2, used: 0 } },
				);
				return tool_success(
					handle_large_result(data, 'web_search_fused'),
				);
			} catch (error) {
				return tool_error(error);
			} finally {
				clearTimeout(timer);
				clearTimeout(grace);
			}
		},
	);
};
