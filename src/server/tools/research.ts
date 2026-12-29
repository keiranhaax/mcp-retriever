import { createHash } from 'node:crypto';
import type { McpServer } from 'tmcp';
import * as v from 'valibot';
import { canonical_key } from '../../common/canonical_url.js';
import { cache_settings } from '../../common/http_cache.js';
import {
	input_error,
	public_error_metadata,
	type PublicErrorMetadata,
} from '../../common/errors.js';
import {
	enable_usage_receipt,
	note_operation,
	note_quality,
	usage_receipt,
} from '../../common/invocation_metrics.js';
import { splits_surrogate } from '../../common/passages.js';
import { provider_family } from '../../common/provider_family.js';
import {
	combine_request_signal,
	run_with_request_context,
	throw_if_aborted,
} from '../../common/request_context.js';
import { read_result_document } from '../../common/result_store.js';
import {
	domain_plan,
	filter_by_domains,
	matches_domain_filter,
	parse_domain_filter,
} from '../../common/search_operators.js';
import {
	present_search_read,
	search_read_data_schema,
	type SearchReadResult,
} from '../../common/search_read_result.js';
import {
	compact_success_bytes,
	create_output_schema,
	tool_success,
} from '../../common/tool_output.js';
import type { SearchResult } from '../../common/types.js';
import { is_valid_url } from '../../common/validation.js';
import { assert_provider_not_cooling } from '../provider_cooldown.js';
import {
	insufficient,
	open_budget,
	price_bound,
	ResearchStop,
	type ResearchBudget,
	type ResearchRoute,
} from '../research_budget.js';
import { read_only_annotations } from './define_tool.js';
import {
	documentation_page_key,
	omitted_doc_versions,
} from './documentation_versions.js';
import { observed_tool } from './observed_tool.js';
import { run_provider_call } from './provider_call.js';
import { defaulted_integer } from './tool_inputs.js';
import {
	default_modes,
	get_available_providers as extract_providers,
	get_extract_provider,
} from './web_extract.js';
import {
	get_available_providers as search_providers,
	get_search_provider,
} from './web_search.js';

const list = (count: number, length: number, description: string) =>
	v.pipe(
		v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(length))),
		v.minLength(1),
		v.maxLength(count),
		v.description(description),
	);
const schema = (
	searches: ('brave' | 'tavily')[],
	readers: ('exa' | 'tavily')[],
) =>
	v.strictObject({
		objective: v.pipe(
			v.string(),
			v.minLength(1),
			v.maxLength(2000),
			v.description(
				'Local ranking goal. Supply separate provider queries.',
			),
		),
		queries: list(
			3,
			400,
			'Ordered queries. Only search again to fill a gap.',
		),
		search_provider: v.picklist(searches),
		extract_provider: v.picklist(readers),
		required_terms: v.optional(
			list(
				8,
				100,
				'Case-sensitive literals to cover across saved texts.',
			),
		),
		prefer_domains: v.optional(
			list(
				10,
				253,
				'Prefer these domains or paths when ranking hits.',
			),
		),
		target_sources: defaulted_integer(
			1,
			5,
			1,
			'Target number of distinct usable texts.',
		),
		max_reads: defaulted_integer(
			1,
			5,
			5,
			'Task limit on attempted pages, including failures.',
		),
		max_requests: defaulted_integer(
			2,
			20,
			8,
			'Task HTTP limit including retries.',
		),
		max_cost_usd: v.pipe(
			v.number(),
			v.minValue(0),
			v.maxValue(1),
			v.description(
				'Task dollar ceiling, at most six decimal places.',
			),
		),
		max_tavily_credits: v.pipe(
			v.number(),
			v.integer(),
			v.minValue(0),
			v.maxValue(20),
			v.description('Separate task credit ceiling.'),
		),
		queries_per_call: defaulted_integer(
			1,
			3,
			1,
			'Pause after this many new queries unless already finished.',
		),
		timeout_ms: defaulted_integer(
			100,
			60000,
			30000,
			'Deadline per invocation.',
		),
		output_budget_bytes: defaulted_integer(
			2048,
			80000,
			12000,
			'MCP result bytes per invocation.',
		),
		continuation: v.optional(
			v.pipe(
				v.string(),
				v.uuid(),
				v.description(
					'Single-use result_id on a paused task. Repeat the original input.',
				),
			),
		),
	});
type Input = v.InferOutput<ReturnType<typeof schema>>;
const reader_route = (input: Input) =>
	input.extract_provider === 'exa'
		? 'exa_contents'
		: 'tavily_extract';
type Sources = SearchReadResult['sources'];
type Progress = {
	queries_used: number;
	considered_hits: number;
	document?: string;
	duplicates_removed: number;
	sources: Sources;
	attempts: ResearchBudget['attempts'];
};

const start_at = (cursor?: string): Progress => {
	if (!cursor)
		return {
			queries_used: 0,
			considered_hits: 0,
			duplicates_removed: 0,
			sources: [],
			attempts: [],
		};
	try {
		const document = read_result_document(cursor);
		const saved: unknown = JSON.parse(document);
		if (
			v.is(search_read_data_schema, saved) &&
			saved.presentation === 'complete'
		) {
			const { research, attempts, duplicates_removed } =
				saved.metadata;
			if (
				v.is(
					v.object({
						queries_used: v.pipe(
							v.number(),
							v.integer(),
							v.minValue(1),
							v.maxValue(2),
						),
						can_resume: v.literal(true),
					}),
					research,
				) &&
				Array.isArray(attempts) &&
				attempts.length <= 20 &&
				saved.sources.length <= 15
			)
				return {
					queries_used: research.queries_used,
					document,
					considered_hits: saved.metadata.considered_hits ?? 0,
					sources: saved.sources,
					duplicates_removed: duplicates_removed ?? 0,
					attempts,
				};
		}
	} catch {
		/* An expired or missing document cannot safely resume. */
	}
	throw new ResearchStop('invalid_continuation');
};

// Keep the complete task document within the local lookup ceiling even
// for five pages consisting entirely of JSON escapes.
const clipped = (text: string, limit: number) =>
	text.slice(0, splits_surrogate(text, limit) ? limit - 1 : limit);
const page_limit = 24_000;
const public_hit = (url: string) =>
	url.length <= 2048 &&
	is_valid_url(url) &&
	![...new URL(url).searchParams.keys()].some((key) =>
		/^(?:api[-_]?key|access[-_]?token|token|sig(?:nature)?|x-(?:amz|goog)-(?:signature|security-token))$/i.test(
			key,
		),
	);

const ranker = (input: Input) => {
	const words = [
		...new Set(
			input.objective
				.toLowerCase()
				.split(/[^\p{L}\p{N}.]+/u)
				.filter(Boolean),
		),
	].slice(0, 32);
	return (hit: SearchResult, missing: number[]) => {
		const lead = [
			hit.url,
			clipped(hit.title, 256),
			clipped(hit.snippet, 1000),
		].join(' ');
		const lower = lead.toLowerCase();
		return (
			missing.filter((i) => lead.includes(input.required_terms![i]))
				.length *
				10 +
			words.filter((word) => lower.includes(word)).length
		);
	};
};

const coverage = (input: Input, sources: Sources) => {
	const texts = sources.flatMap((source) =>
		source.status === 'ok' && source.content ? [source.content] : [],
	);
	const count = new Set(texts.map((text) => text.trim())).size;
	const missing_terms = (input.required_terms ?? []).flatMap(
		(term, index) =>
			texts.some((text) => text.includes(term)) ? [] : [index],
	);
	return {
		missing_terms,
		needed_sources: Math.max(0, input.target_sources - count),
		useful_sources: count,
	};
};

// Replaying a start opens a new allowance. A claimed continuation
// cannot be used again, even if the underlying provider could retry.
const task_error = (error: unknown) => ({
	...public_error_metadata(error),
	retryable: false,
});

const reason = (error: unknown) => {
	if (error instanceof ResearchStop) return error.reason;
	const kind = public_error_metadata(error).kind;
	return kind === 'spend_cap' ? 'account_cap' : kind;
};

// The general receipt knows operations and cache hits. Reconcile its
// account totals with each strict HTTP attempt, including failed retries.
const receipt_for = (budget?: ResearchBudget) => {
	const receipt = usage_receipt()!;
	for (const [name, account] of Object.entries(receipt.accounts)) {
		const attempts = budget?.attempts.filter(
			(item) => provider_family(item.route) === name,
		);
		if (!attempts?.length) continue;
		const unit = name === 'tavily' ? 'credits' : 'usd';
		const amount = (value: number) =>
			unit === 'usd' ? { usd: value } : { credits: value };
		account.estimated_bound = amount(
			attempts.reduce((n, item) => n + (item.bound[unit] ?? 0), 0),
		);
		const known = attempts.flatMap(
			(item) => item.reported?.[unit] ?? [],
		);
		account.unknown =
			known.length !== attempts.length ||
			attempts.some((item) => item.unit_conflict);
		if (known.length)
			account.reported = amount(known.reduce((a, b) => a + b, 0));
	}
	return receipt;
};

const gather = async (
	input: Input,
	state: Progress,
	budget: ResearchBudget,
	signal: AbortSignal,
) => {
	const search = get_search_provider(input.search_provider)!;
	const extract = get_extract_provider(
		input.extract_provider,
		default_modes[input.extract_provider],
	)!;
	const rank = ranker(input);
	const domains = (input.prefer_domains ?? []).map(
		(item) => parse_domain_filter(item)!,
	);
	const prefers = (url: string) =>
		domains.some((filter) => matches_domain_filter(url, filter));
	const { sources } = state;
	let reads = sources.filter(
		(source) => source.status !== 'skipped',
	).length;
	const pause_at = state.queries_used + input.queries_per_call;
	const run = async <T>(
		category: 'search' | 'processing',
		route: ResearchRoute,
		fn: () => Promise<T>,
	) => {
		throw_if_aborted(signal);
		const { result } = await run_provider_call(
			{
				category,
				provider: provider_family(route),
				tool: 'research',
				max_usage: price_bound(route),
				local_failure: (error) =>
					signal.aborted || error instanceof ResearchStop,
			},
			fn,
		);
		return result;
	};
	const gap = () => {
		const { missing_terms, needed_sources } = coverage(
			input,
			sources,
		);
		if (!missing_terms.length && !needed_sources)
			return 'coverage_met';
		if (budget.expired()) return 'task_expired';
		if (reads >= input.max_reads) return 'read_limit';
		if (!budget.remaining().requests) return 'request_budget';
	};
	while (state.queries_used < input.queries.length) {
		const stop = gap();
		if (stop) return stop;
		if (!cache_settings().bytes) {
			const limit = insufficient(
				budget.remaining(),
				price_bound(input.search_provider),
				price_bound(reader_route(input)),
			);
			if (limit) throw new ResearchStop(limit);
		}
		if (state.queries_used >= pause_at) return 'query_pause';
		try {
			assert_provider_not_cooling(
				'processing',
				input.extract_provider,
			);
		} catch (error) {
			note_operation('refused');
			throw error;
		}
		const plan = domain_plan(input.queries[state.queries_used++]);
		const found = await run('search', input.search_provider, () =>
			search.search({
				query: plan.query,
				limit: 5,
				include_domains: plan.include_domains.length
					? plan.include_domains
					: undefined,
				exclude_domains: plan.exclude_domains.length
					? plan.exclude_domains
					: undefined,
			}),
		);
		const provider = {
			search_provider: input.search_provider,
			extract_provider: input.extract_provider,
		};
		const { missing_terms } = coverage(input, sources);
		const seen = new Set<string>();
		const failed_pages = new Set<string>();
		for (const source of sources) {
			const key = canonical_key(source.url);
			if (!key) continue;
			seen.add(key);
			if (source.status === 'error')
				failed_pages.add(documentation_page_key(key));
		}
		const repeated = [];
		const queue = [];
		for (const [index, hit] of filter_by_domains(
			found,
			plan.include,
			plan.exclude,
		)
			.slice(0, 5)
			.entries()) {
			state.considered_hits++;
			const position = {
				query_index: state.queries_used - 1,
				rank: index + 1,
			};
			const key = public_hit(hit.url) && canonical_key(hit.url);
			if (!key) {
				sources.push({
					id: '/sources/' + sources.length,
					...provider,
					...position,
					status: 'skipped',
					error: { kind: 'bad_input', retryable: false },
				});
				continue;
			}
			// A recurring hit can still establish which edition was
			// requested, even if its earlier read failed.
			const preferred = prefers(hit.url);
			const duplicate = seen.has(key);
			seen.add(key);
			// Another highlight of a failed page is an omitted read.
			// Only canonical aliases count as duplicates.
			if (
				duplicate ||
				failed_pages.has(documentation_page_key(key))
			) {
				repeated.push({ key, preferred });
				if (duplicate) state.duplicates_removed++;
				continue;
			}
			queue.push({
				hit,
				key,
				position,
				preferred,
				score: (preferred ? 100 : 0) + rank(hit, missing_terms),
			});
		}
		// A saved page can cover another edition only when it is
		// eligible under this query's site restrictions.
		const saved = filter_by_domains(
			sources.flatMap(({ status, url }) =>
				status === 'ok' && url ? [{ url }] : [],
			),
			plan.include,
			plan.exclude,
		);
		// Ties preserve provider rank, including among version spellings.
		queue.sort((a, b) => b.score - a.score);
		const omitted = omitted_doc_versions(
			[
				...saved.map(({ url }) => ({
					key: canonical_key(url),
					preferred: prefers(url),
				})),
				...queue,
				...repeated,
			],
			plan.query,
			input.objective,
			...(input.required_terms ?? []),
		);
		// Exhaust unread hits before the next query.
		for (const { hit, key, position } of queue) {
			if (omitted.has(key)) continue;
			const stop = gap();
			if (stop) return stop;
			const source: Sources[number] = {
				id: '/sources/' + sources.length,
				...provider,
				...position,
				url: hit.url,
				title: clipped(hit.title, 256),
				status: 'error',
			};
			sources.push(source);
			reads++;
			try {
				const result = await run(
					'processing',
					reader_route(input),
					() => extract.process_content(hit.url, 'basic'),
				);
				const page = result.raw_contents?.find(
					(item) =>
						public_hit(item.url) && canonical_key(item.url) === key,
				);
				const text = page && clipped(page.content, page_limit);
				if (!text?.trim() || result.metadata.failed_urls?.length) {
					source.error = {
						kind: 'no_content',
						retryable: false,
						provider: input.extract_provider,
					};
					continue;
				}
				source.content = text;
				source.status = 'ok';
				if (page!.content.length > text.length)
					source.truncated = true;
			} catch (error) {
				source.error = public_error_metadata(error);
				if (
					signal.aborted ||
					error instanceof ResearchStop ||
					!['no_content', 'no_results', 'upstream_failure'].includes(
						source.error.kind,
					)
				)
					throw error;
			}
		}
	}
	return gap() ?? 'queries_exhausted';
};

const output: v.GenericSchema<{
	ok: boolean;
	data?: unknown;
	error?: PublicErrorMetadata;
}> = create_output_schema(search_read_data_schema);

export const register_research = (
	server: McpServer<v.GenericSchema>,
) => {
	const searches = search_providers().filter(
		(name) => name === 'brave' || name === 'tavily',
	);
	const readers = extract_providers().filter(
		(name) => name === 'exa' || name === 'tavily',
	);
	if (!searches.length || !readers.length) return;
	const inputs = schema(searches, readers);
	observed_tool(
		server,
		{
			name: 'research',
			title: 'research',
			description:
				'Gather and retain evidence under task spending limits. Resume only a paused task. Check source coverage and stop_reason.',
			annotations: {
				...read_only_annotations,
				idempotentHint: false,
			},
			schema: inputs,
			outputSchema: output,
		},
		async (raw) => {
			enable_usage_receipt();
			const started = performance.now();
			let budget: ResearchBudget | undefined;
			const failure = (error: unknown, details: object = {}) => ({
				isError: true as const,
				content: [
					{
						type: 'text' as const,
						text: JSON.stringify({
							stop_reason: reason(error),
							...details,
							usage_receipt: receipt_for(budget),
						}),
					},
				],
				structuredContent: {
					ok: false as const,
					error: task_error(error),
				},
			});
			try {
				const input = v.parse(inputs, raw);
				const { continuation, ...task } = input;
				if (
					!input.objective.trim() ||
					input.queries.some((q) => !q.trim()) ||
					input.required_terms?.some((term) => !term.trim()) ||
					input.prefer_domains?.some(
						(domain) => !parse_domain_filter(domain),
					) ||
					input.target_sources > input.max_reads ||
					Math.round(input.max_cost_usd * 1_000_000) / 1_000_000 !==
						input.max_cost_usd
				)
					throw input_error(
						'Invalid research limits or terms',
						'research',
					);
				const signal = combine_request_signal(
					AbortSignal.timeout(input.timeout_ms),
				)!;
				throw_if_aborted(signal);
				const state = start_at(continuation);
				const fingerprint = (document = '') =>
					createHash('sha256')
						.update(JSON.stringify(task))
						.update(document)
						.digest('hex');
				const active = open_budget(
					input,
					fingerprint(state.document),
					continuation,
					started + input.timeout_ms,
				);
				budget = active;
				let stop_reason: string;
				let problem: unknown;
				try {
					stop_reason = await run_with_request_context(
						signal,
						() => gather(input, state, active, signal),
						{ dispatch: active.dispatch(reader_route(input)) },
					);
				} catch (error) {
					problem = signal.aborted ? signal.reason : error;
					stop_reason = reason(problem);
				}
				const receipt = receipt_for(active);
				const { sources } = state;
				const gaps = coverage(input, sources);
				const truncated_sources = sources.filter(
					(source) => source.truncated,
				).length;
				const summary = {
					stop_reason,
					can_resume: stop_reason === 'query_pause',
					queries_used: state.queries_used,
					...gaps,
					...(truncated_sources ? { truncated_sources } : {}),
					remaining: active.remaining(),
				};
				const complete =
					stop_reason === 'coverage_met' &&
					sources.every(
						(source) => source.status === 'ok' && !source.truncated,
					);
				if (!gaps.useful_sources) note_quality('empty');
				else if (!complete) note_quality('partial');
				const result: SearchReadResult = {
					presentation: 'complete',
					sources,
					metadata: {
						search_provider: input.search_provider,
						extract_provider: input.extract_provider,
						http_requests: receipt.http_attempts,
						complete,
						considered_hits: state.considered_hits,
						sources_omitted:
							state.considered_hits -
							state.duplicates_removed -
							sources.length,
						duplicates_removed: state.duplicates_removed,
						research: summary,
						usage_receipt: receipt,
						attempts: [...state.attempts, ...active.attempts],
						elapsed_ms: Math.round(performance.now() - started),
						...(problem ? { failure: task_error(problem) } : {}),
					},
				};
				const presented = present_search_read(
					result,
					input.objective,
					input.output_budget_bytes,
					compact_success_bytes,
					true,
					input.required_terms?.filter(
						(_, index) => !gaps.missing_terms.includes(index),
					),
				) as { result_id: string };
				if (
					summary.can_resume &&
					!active.publish(
						presented.result_id,
						fingerprint(JSON.stringify(result, null, 2)),
					)
				)
					return failure(new ResearchStop('task_expired'), {
						...summary,
						stop_reason: 'task_expired',
						can_resume: false,
						result_id: presented.result_id,
					});
				if (!gaps.useful_sources)
					return failure(
						problem ??
							input_error('No usable research evidence', 'research', {
								cause: 'no_content',
							}),
						{ ...summary, result_id: presented.result_id },
					);
				return tool_success(presented, true);
			} catch (error) {
				return failure(error);
			} finally {
				budget?.close();
			}
		},
	);
};
