import { public_error_metadata } from '../../common/errors.js';
import { request_metadata } from '../../common/response_metadata.js';
import {
	present_job_error,
	present_job_result,
} from '../../common/results.js';

/**
 * The text responses of the tools that start or read provider jobs
 * (ai_search, firecrawl_agent): the rendered result or error with the
 * request metadata under `_meta.retriever`.
 */

const job_response = (
	metadata: Record<string, unknown>,
	presented: { text: string; local_completeness: string },
) => ({
	_meta: {
		retriever: {
			...metadata,
			local_completeness: presented.local_completeness,
		},
	},
	content: [{ type: 'text' as const, text: presented.text }],
});

/** The error response of a job tool call that started at `started`. */
export const job_tool_failure = (
	error: unknown,
	tool: string,
	provider: string,
	action: string,
	started: number,
) => {
	const metadata = {
		...request_metadata(
			error,
			provider,
			action,
			performance.now() - started,
		),
		error: public_error_metadata(error),
	};
	return {
		...job_response(
			metadata,
			present_job_error(error, tool, metadata),
		),
		isError: true,
	};
};

/** The response of a recorded job tool call. */
export const job_tool_result = (
	call: { result: object; elapsed_ms: number },
	tool: string,
	provider: string,
	action: string,
) => {
	const metadata = request_metadata(
		call.result,
		provider,
		action,
		call.elapsed_ms,
	);
	return job_response(
		metadata,
		present_job_result(call.result, provider, tool, metadata),
	);
};
