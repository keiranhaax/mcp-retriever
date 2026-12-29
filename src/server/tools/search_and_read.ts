import { omitted_doc_versions } from './documentation_versions.js';
import { observed_tool } from './observed_tool.js';
import {
	enable_usage_receipt,
	note_quality,
	usage_receipt,
} from '../../common/invocation_metrics.js';
import {
	assert_read_target,
	eligible_failure,
	fallback_fields,
	recover_read,
	supports_fallback,
} from './read_fallback.js';
import { McpServer } from 'tmcp';
import * as v from 'valibot';
import {
	input_error,
	public_error_metadata,
	type PublicErrorMetadata,
} from '../../common/errors.js';
import {
	create_output_schema,
	compact_success_bytes,
	tool_success,
	tool_error,
	tool_success_bytes,
	retained_success_bytes,
} from '../../common/tool_output.js';
import {
	has_failed_target,
	present_search_read,
	search_read_data_schema,
	type SearchReadResult,
} from '../../common/search_read_result.js';
import {
	combine_request_signal,
	run_with_request_context,
} from '../../common/request_context.js';
import { failed_target_status } from '../../common/firecrawl_utils.js';
import {
	domain_plan,
	filter_by_domains,
} from '../../common/search_operators.js';
import { canonical_key } from '../../common/canonical_url.js';
import {
	copy_response_metadata,
	get_response_metadata,
	provider_partial,
} from '../../common/response_metadata.js';
import { ErrorType, ProviderError } from '../../common/types.js';
import { is_valid_url } from '../../common/validation.js';
import { run_provider_call } from './provider_call.js';
import {
	defaulted_integer,
	optional_boolean,
} from './tool_inputs.js';
import {
	get_available_providers as search_providers,
	get_search_provider,
} from './web_search.js';
import {
	get_available_providers as extract_providers,
	default_modes,
	get_extract_provider,
	type WebExtractProvider,
} from './web_extract.js';

// Context.dev highlights need a relevance query; its limit is 2000.
const HIGHLIGHT_QUERY_CHARS = 2000;
// Matches the per-provider slot limit; more would only queue in http.ts.
const READ_CONCURRENCY = 4;
const workflow_output_schema: v.GenericSchema<{
	ok: boolean;
	data?: unknown;
	error?: PublicErrorMetadata;
}> = create_output_schema(search_read_data_schema);

export const register_search_and_read = (
	server: McpServer<v.GenericSchema>,
) => {
	const searches = search_providers();
	const extracts = extract_providers().filter(
		(name) => name in default_modes,
	);
	if (!searches.length || !extracts.length) return;
	observed_tool(
		server,
		{
			name: 'search_and_read',
			title: 'search_and_read',
			outputSchema: workflow_output_schema,
			description:
				'Search and read top pages with bounded requests and per-source evidence. For manual selection use separate search and read calls.',
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: true,
			},
			schema: v.strictObject({
				query: v.pipe(v.string(), v.minLength(1), v.maxLength(5000)),
				search_provider: v.picklist(searches),
				extract_provider: v.picklist(extracts),
				...fallback_fields(extracts),
				retain: optional_boolean(
					'Save even an inline answer for result_read.',
				),
				usage_receipt: optional_boolean(
					'Include attempts, cache hits and usage by account.',
				),
				max_sources: defaulted_integer(
					1,
					5,
					3,
					'Maximum unique search hits to attempt reading; default 3.',
				),
				search_limit: defaulted_integer(
					1,
					20,
					5,
					'Maximum search hits considered; must be at least max_sources; default 5.',
				),
				max_requests: defaulted_integer(
					2,
					20,
					8,
					'Maximum provider HTTP attempts including retries, not credits; default 8.',
				),
				timeout_ms: defaulted_integer(
					100,
					60000,
					30000,
					'Whole workflow deadline in milliseconds; default 30000.',
				),
				output_budget_bytes: defaulted_integer(
					2048,
					80000,
					12000,
					'UTF-8 budget for the complete MCP result, excluding JSON-RPC framing; default 12000.',
				),
			}),
		},
		async ({
			query,
			search_provider,
			extract_provider,
			fallback_provider,
			retain,
			usage_receipt: receipt,
			max_sources = 3,
			search_limit = 5,
			max_requests = 8,
			timeout_ms = 30000,
			output_budget_bytes = 12000,
		}) => {
			if (receipt) enable_usage_receipt();
			const started = performance.now();
			const budget = { limit: max_requests, used: 0 };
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
			try {
				if (fallback_provider && !supports_fallback(extract_provider))
					throw input_error(
						'Exa recovery requires a Tavily or Firecrawl reader',
						'search_and_read',
					);
				if (!query.trim() || search_limit < max_sources)
					throw input_error(
						'Invalid search/read limits',
						'search_and_read',
					);
				const search = get_search_provider(search_provider);
				const extract = get_extract_provider(
					extract_provider,
					default_modes[extract_provider as WebExtractProvider],
				);
				if (!search || !extract)
					throw input_error(
						'Provider is not available',
						'search_and_read',
					);
				// The whole-call deadline and the request budget are this
				// tool's own limits, not provider faults.
				const local_failure = (error: unknown) =>
					signal?.aborted === true ||
					public_error_metadata(error).kind === 'request_budget';
				const result = await run_with_request_context(
					signal,
					async () => {
						const plan = domain_plan(query);
						const { result: found } = await run_provider_call(
							{
								category: 'search',
								provider: search_provider,
								tool: 'search_and_read',
								local_failure,
							},
							() =>
								search.search({
									query: plan.query,
									include_domains: plan.include_domains.length
										? plan.include_domains
										: undefined,
									exclude_domains: plan.exclude_domains.length
										? plan.exclude_domains
										: undefined,
									limit: search_limit,
								}),
						);
						const hits = filter_by_domains(
							found,
							plan.include,
							plan.exclude,
						).slice(0, search_limit);
						const seen = new Set<string>();
						const candidates = hits.flatMap((hit) => {
							const canonical = canonical_key(hit.url);
							const key =
								hit.url.length <= 4096 && is_valid_url(hit.url)
									? canonical
									: undefined;
							// Raw invalid text can equal a valid scheme-less key.
							const identity = key ?? '//' + (canonical ?? hit.url);
							if (seen.has(identity)) return [];
							seen.add(identity);
							return [{ hit, key }];
						});
						const omitted = omitted_doc_versions(
							candidates,
							plan.query,
						);
						const sources: SearchReadResult['sources'] = [];
						// Indexes of sources still to read, in ranked order.
						const pending: number[] = [];
						for (const { hit, key } of candidates) {
							if (pending.length >= max_sources) break;
							if (key && omitted.has(key)) continue;
							const source: SearchReadResult['sources'][number] = {
								id: `/sources/${sources.length}`,
								url: hit.url,
								title: hit.title,
								snippet: hit.snippet,
								status: 'ok',
								search_provider,
								extract_provider,
							};
							sources.push(source);
							if (!key) {
								delete source.url;
								delete source.title;
								delete source.snippet;
								source.status = 'error';
								source.error = {
									kind: 'bad_input',
									retryable: false,
								};
								continue;
							}
							pending.push(sources.length - 1);
						}
						const skip = (
							source: SearchReadResult['sources'][number],
							kind: 'timeout' | 'cancelled' | 'request_budget',
						) => {
							source.status = 'skipped';
							source.error = { kind, retryable: false };
						};
						const abort_kind = () =>
							signal?.reason?.name === 'TimeoutError'
								? 'timeout'
								: 'cancelled';
						const eligible = new Map<string, ProviderError>();
						const read = async (
							source: SearchReadResult['sources'][number],
						) => {
							try {
								const { result } = await run_provider_call(
									{
										category: 'processing',
										provider: extract_provider,
										tool: 'search_and_read',
										local_failure,
									},
									async () => {
										const extracted = await extract.process_content(
											source.url!,
											'basic',
											extract_provider === 'context'
												? {
														query: query
															.trim()
															.slice(0, HIGHLIGHT_QUERY_CHARS),
													}
												: undefined,
										);
										assert_read_target(
											source.url!,
											extract_provider,
											extracted,
										);
										source.content = extracted.content;
										// Provider metadata only: the page text is
										// already in `content`, and repeating it
										// inflates the stored result.
										source.extraction = {
											source_provider: extracted.source_provider,
											metadata: extracted.metadata,
										};
										const request_metadata =
											get_response_metadata(extracted);
										source.request_metadata = request_metadata
											? { ...request_metadata }
											: null;
										if (
											!extracted.content.trim() ||
											extracted.metadata.failed_urls?.length
										) {
											const incomplete = new ProviderError(
												ErrorType.PROVIDER_ERROR,
												'No complete content extracted',
												extract_provider,
												{ retryable: false },
											);
											// The provider answered and charged; keep
											// its usage for the ledger.
											copy_response_metadata(extracted, incomplete);
											throw incomplete;
										}
										return extracted;
									},
								);
								const status = failed_target_status(
									result.metadata.documents?.[0],
								);
								if (status !== undefined) {
									source.status = 'error';
									source.error = {
										kind: 'no_content',
										provider: extract_provider,
										http_status: status,
										retryable: false,
									};
								}
							} catch (error) {
								source.status = 'error';
								source.error = public_error_metadata(error);
								if (
									fallback_provider &&
									eligible_failure(extract_provider, error)
								)
									eligible.set(source.id, error);
							}
						};
						// Bounded parallel reads. Each in-flight read reserves one
						// request of the remaining budget, so a read only starts
						// when at least one attempt is guaranteed to fit; the rest
						// wait for a completion and re-check, or are skipped once
						// nothing is in flight. Source order stays ranked.
						let in_flight = 0;
						const waiters: Array<() => void> = [];
						const wait_for_capacity = () =>
							new Promise<void>((resolve) => waiters.push(resolve));
						const worker = async () => {
							while (pending.length) {
								if (signal?.aborted) {
									skip(sources[pending.shift()!], abort_kind());
									continue;
								}
								if (budget.used + in_flight >= budget.limit) {
									if (in_flight === 0) {
										skip(sources[pending.shift()!], 'request_budget');
										continue;
									}
									await wait_for_capacity();
									continue;
								}
								const source = sources[pending.shift()!];
								in_flight++;
								try {
									await read(source);
								} finally {
									in_flight--;
									for (const wake of waiters.splice(0)) wake();
								}
							}
						};
						await Promise.all(
							Array.from(
								{
									length: Math.min(READ_CONCURRENCY, pending.length),
								},
								worker,
							),
						);
						let recovery;
						if (
							eligible.size &&
							!signal?.aborted &&
							budget.used < budget.limit &&
							!sources.some((source) => source.status === 'ok')
						) {
							const source = sources.find((source) =>
								eligible.has(source.id),
							)!;
							const primary = eligible.get(source.id)!;
							try {
								const recovered = await recover_read(
									'search_and_read',
									source.url!,
									primary,
								);
								const { result } = recovered;
								recovery = {
									source_id: source.id,
									...recovered.recovery,
								};
								source.status = 'ok';
								delete source.error;
								source.extract_provider = 'exa';
								source.content = result.content;
								source.extraction = {
									source_provider: result.source_provider,
									metadata: result.metadata,
								};
								source.request_metadata = {
									...get_response_metadata(result),
								};
							} catch (error) {
								recovery = {
									source_id: source.id,
									provider: 'exa',
									primary_error: source.error,
									primary_usage:
										get_response_metadata(primary)?.usage ?? null,
									usage:
										error instanceof ProviderError
											? (get_response_metadata(error)?.usage ?? null)
											: null,
									error: public_error_metadata(error),
								};
							}
						}
						return {
							presentation: 'complete' as const,
							sources,
							metadata: {
								search_provider,
								extract_provider,
								http_requests: budget.used,
								...(receipt
									? { usage_receipt: usage_receipt() }
									: {}),
								...(recovery ? { recovery } : {}),
								max_requests,
								max_sources,
								search_limit,
								duplicates_removed: hits.length - candidates.length,
								considered_hits: hits.length,
								sources_omitted: candidates.length - sources.length,
								complete:
									!provider_partial(found) &&
									sources.length > 0 &&
									sources.every((source) => source.status === 'ok'),
								elapsed_ms: Math.round(performance.now() - started),
								search_request_metadata: get_response_metadata(found)
									? { ...get_response_metadata(found) }
									: null,
							},
						};
					},
					{ http_budget: budget },
				);
				if (
					!result.sources.some(
						(source) =>
							!has_failed_target(source) && source.content?.trim(),
					)
				)
					note_quality('empty');
				else if (!result.metadata.complete) note_quality('partial');
				return tool_success(
					present_search_read(
						result,
						query,
						output_budget_bytes,
						receipt
							? compact_success_bytes
							: retain
								? retained_success_bytes
								: tool_success_bytes,
						retain,
					),
					receipt || retain,
				);
			} catch (error) {
				const failure = tool_error(error);
				return receipt
					? {
							...failure,
							_meta: {
								retriever: { usage_receipt: usage_receipt() },
							},
						}
					: failure;
			} finally {
				clearTimeout(timer);
			}
		},
	);
};
