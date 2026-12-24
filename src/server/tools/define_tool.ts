import { observed_tool } from './observed_tool.js';
import { note_quality } from '../../common/invocation_metrics.js';
import { get_request_signal } from '../../common/request_context.js';
import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import {
	create_error_response,
	public_error_metadata,
	retention_error,
} from '../../common/errors.js';
import {
	present_result,
	validate_presentation,
} from '../../common/presentation.js';
import { provider_partial } from '../../common/response_metadata.js';
import { handle_large_result } from '../../common/results.js';
import {
	output_schema,
	tool_success,
	tool_success_bytes,
	retained_success_bytes,
	tool_error,
} from '../../common/tool_output.js';
import {
	mark_provider_error,
	type ProviderCategory,
} from '../provider_health.js';
import { run_provider_call } from './provider_call.js';

/**
 * Shared registration for provider-backed tools. The public contract
 * (name, description, annotations, input schema) passes through
 * unchanged; the helper owns only the lifecycle every handler repeated:
 * presentation validation, the provider call lifecycle of
 * `run_provider_call` (caps, cooldown, timing, usage and health), result
 * rendering and the success/error envelopes. Rendering runs after the
 * call is recorded, so a local rendering or storage failure is returned
 * as an error without blaming the provider or losing its spend.
 */

export interface ToolAnnotations {
	readOnlyHint: boolean;
	destructiveHint: boolean;
	idempotentHint: boolean;
	openWorldHint: boolean;
}

export interface ToolContract<TSchema extends GenericSchema> {
	name: string;
	description: string;
	annotations: ToolAnnotations;
	schema: TSchema;
	/** Health category the provider is registered under. */
	category: ProviderCategory;
	/** Health key: a fixed provider, or one derived from validated input. */
	provider: string | ((input: v.InferOutput<TSchema>) => string);
	/**
	 * Units of work a call covers for its spend estimate, such as the
	 * distinct URLs of a list; default 1.
	 */
	units?: (input: v.InferOutput<TSchema>) => number;
	/**
	 * A short name for how a call is priced, such as its mode. Calls of
	 * one tool and provider keep a separate spend estimate per class, so
	 * a dear mode does not price a cheap one.
	 */
	cost_class?: (input: v.InferOutput<TSchema>) => string | undefined;
}

export interface PresentedOutcome {
	provider?: string;
	recovery?: Record<string, unknown>;
	/** Raw provider result, presented by `present_result`. */
	result: unknown;
	operation: string;
	query?: string;
	urls?: string | string[];
}

interface PresentationInput {
	retain?: boolean;
	response_mode?: 'legacy' | 'compact' | 'full';
	output_budget_bytes?: number;
}

/** Annotations shared by the tools that only read from the web. */
export const read_only_annotations: ToolAnnotations = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: true,
};

/** Distinct values of a URL input, at least 1: the units a read covers. */
export const distinct_urls = (url: unknown): number =>
	Array.isArray(url) ? Math.max(1, new Set(url).size) : 1;

const resolve_provider = <TSchema extends GenericSchema>(
	contract: ToolContract<TSchema>,
	input: v.InferOutput<TSchema>,
) =>
	typeof contract.provider === 'function'
		? contract.provider(input)
		: contract.provider;

/**
 * A tool whose input carries presentation controls and whose output is
 * the structured `{ ok, data | error }` envelope.
 */
export const define_presented_tool = <TSchema extends GenericSchema>(
	server: McpServer<GenericSchema>,
	contract: ToolContract<TSchema> & {
		prepare?: (
			input: v.InferOutput<TSchema>,
		) => v.InferOutput<TSchema>;
		recover?: (
			input: v.InferOutput<TSchema>,
			error: unknown,
			started: number,
		) => Promise<PresentedOutcome>;
	},
	run: (
		input: v.InferOutput<TSchema>,
		context: { started: number },
	) => Promise<PresentedOutcome>,
) => {
	observed_tool(
		server,
		{
			name: contract.name,
			title: contract.name,
			description: contract.description,
			outputSchema: output_schema,
			annotations: contract.annotations,
			schema: contract.schema as never,
		},
		// The public schema is forwarded untouched; tmcp validates against
		// it at runtime. The generic contract cannot satisfy tmcp's
		// conditional handler type statically, so the pair is cast here and
		// `run` carries the real input type.
		(async (raw_input: unknown) => {
			let input = raw_input as v.InferOutput<TSchema> &
				PresentationInput;
			const provider = resolve_provider(contract, input);
			const started = performance.now();
			try {
				if (contract.prepare)
					input = contract.prepare(input) as typeof input;
				validate_presentation({
					retain: input.retain,
					response_mode: input.response_mode,
					output_budget_bytes: input.output_budget_bytes,
				});
			} catch (error) {
				mark_provider_error(contract.category, provider, error, {
					tool: contract.name,
					elapsed_ms: Math.round(performance.now() - started),
				});
				return tool_error(error);
			}
			let call: { result: PresentedOutcome; elapsed_ms: number };
			try {
				call = await run_provider_call(
					{
						category: contract.category,
						provider,
						tool: contract.name,
						started,
						reported_by: (outcome) => outcome.result,
						units: contract.units?.(input),
						cost_class: contract.cost_class?.(input),
					},
					() => run(input, { started }),
				);
			} catch (error) {
				if (!contract.recover) return tool_error(error);
				try {
					const result = await contract.recover(
						input,
						error,
						started,
					);
					call = {
						result,
						elapsed_ms: Math.round(performance.now() - started),
					};
				} catch (failure) {
					// A failed alternate cannot make the primary safe to retry.
					return tool_error(
						get_request_signal()?.aborted ? failure : error,
					);
				}
			}
			try {
				const outcome = call.result;
				return tool_success(
					present_result(outcome.result, {
						provider: outcome.provider ?? provider,
						recovery: outcome.recovery,
						operation: outcome.operation,
						query: outcome.query,
						urls: outcome.urls,
						retain: input.retain,
						response_mode: input.response_mode,
						output_budget_bytes: input.output_budget_bytes,
						measure_bytes: input.retain
							? retained_success_bytes
							: tool_success_bytes,
						elapsed_ms: call.elapsed_ms,
					}),
					input.retain,
				);
			} catch (error) {
				return tool_error(error);
			}
		}) as never,
	);
};

/**
 * A tool with the original text-only envelope: the JSON result (or an
 * opaque large-result handle) as text, errors as text with `isError`.
 */
export const define_legacy_tool = <TSchema extends GenericSchema>(
	server: McpServer<GenericSchema>,
	contract: ToolContract<TSchema>,
	run: (input: v.InferOutput<TSchema>) => Promise<unknown>,
) => {
	observed_tool(
		server,
		{
			name: contract.name,
			title: contract.name,
			description: contract.description,
			annotations: contract.annotations,
			schema: contract.schema as never,
		},
		// The public schema is forwarded untouched; tmcp validates against
		// it at runtime. The generic contract cannot satisfy tmcp's
		// conditional handler type statically, so the pair is cast here and
		// `run` carries the real input type.
		(async (raw_input: unknown) => {
			const input = raw_input as v.InferOutput<TSchema>;
			const provider = resolve_provider(contract, input);
			let safe_result: unknown;
			let incomplete = false;
			try {
				const { result } = await run_provider_call(
					{
						category: contract.category,
						provider,
						tool: contract.name,
						units: contract.units?.(input),
						cost_class: contract.cost_class?.(input),
					},
					() => run(input),
				);
				try {
					incomplete = provider_partial(result);
					if (Array.isArray(result) && !result.length)
						note_quality('empty');
					else if (incomplete) note_quality('partial');
					safe_result = handle_large_result(result, contract.name);
				} catch (failure) {
					// The result store is local; its failure is not the
					// provider's.
					throw public_error_metadata(failure).kind ===
						'storage_failure'
						? failure
						: retention_error('result_store', failure);
				}
			} catch (error) {
				return {
					content: [
						{
							type: 'text' as const,
							text: create_error_response(error).error,
						},
					],
					isError: true,
				};
			}
			return {
				content: [
					{
						type: 'text' as const,
						text: JSON.stringify(safe_result, null, 2),
					},
					...(incomplete
						? [
								{
									type: 'text' as const,
									text: 'Provider returned incomplete search results. Some matches may be missing.',
								},
							]
						: []),
				],
			};
		}) as never,
	);
};
