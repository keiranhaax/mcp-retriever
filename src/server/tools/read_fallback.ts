import * as v from 'valibot';
import { public_error_metadata } from '../../common/errors.js';
import { canonical_key } from '../../common/canonical_url.js';
import { terminal_error } from '../../common/provider_request.js';
import {
	copy_response_metadata,
	get_response_metadata,
} from '../../common/response_metadata.js';
import { is_valid_url } from '../../common/validation.js';
import {
	type ProcessingResult,
	ProviderError,
} from '../../common/types.js';
import {
	get_request_signal,
	throw_if_aborted,
} from '../../common/request_context.js';
import { get_extract_provider } from './web_extract.js';
import { optional_described } from './tool_inputs.js';
import { run_provider_call } from './provider_call.js';

export const supports_fallback = (provider: string) =>
	provider === 'firecrawl' || provider === 'tavily';
export const fallback_fields = (available: string[]) => {
	const fields = {
		fallback_provider: optional_described(
			v.picklist(['exa']),
			'Allow one paid Exa read after blank Tavily/Firecrawl text, a generic Tavily retrieval miss or Firecrawl throttling. No format or chunks. Age unknown.',
		),
	};
	// The field is optional in the inferred input. A strict schema without
	// the field rejects it altogether when either reader is missing.
	return available.includes('exa') &&
		available.some(supports_fallback)
		? fields
		: ({} as typeof fields);
};

export function eligible_failure(
	provider: string,
	error: unknown,
): error is ProviderError {
	if (!(error instanceof ProviderError)) return false;
	const info = public_error_metadata(error);
	if (info.kind === 'no_content')
		return (
			!error.details?.failed_target &&
			error.details?.target_status === undefined &&
			!error.details?.gone_urls &&
			!info.http_status
		);
	return (
		provider === 'firecrawl' &&
		((info.kind === 'rate_limit' && info.http_status === 429) ||
			(info.kind === 'provider_cooldown' &&
				info.trigger_status === 429))
	);
}

// The workflow cites one hit. Its formatted content can include every
// returned page, so validate the whole set before attaching any of it.
export const assert_read_target = (
	url: string,
	provider: string,
	result: ProcessingResult,
) => {
	const pages = result.raw_contents;
	const key = canonical_key(url);
	const matches = (target: string) =>
		is_valid_url(target) && canonical_key(target) === key;
	// Firecrawl builds its row from the input. Check the provider's
	// own source URL too when it supplies one.
	const source = result.metadata.documents?.[0]?.metadata?.sourceURL;
	if (
		pages?.length &&
		pages.every((page) => matches(page.url)) &&
		(source === undefined || matches(source))
	)
		return;
	const error = terminal_error(
		'Unexpected extraction target',
		provider,
	);
	copy_response_metadata(result, error);
	throw error;
};

// Run only after the primary reservation is released. The adapter itself
// disables retries because a nested HTTP budget inherits the workflow's limit.
export async function recover_read(
	tool: 'web_read' | 'search_and_read',
	url: string,
	primary: ProviderError,
) {
	const reader = get_extract_provider('exa', 'contents');
	if (!reader) throw primary;
	throw_if_aborted(get_request_signal());
	const { result } = await run_provider_call(
		{
			category: 'processing',
			provider: 'exa',
			tool,
			max_usage: { usd: 0.001 },
			local_failure: (error) =>
				get_request_signal()?.aborted === true ||
				public_error_metadata(error).kind === 'request_budget',
		},
		async () => {
			const page = await reader.process_content(url, 'basic', {
				max_retries: 0,
			});
			if (tool === 'search_and_read')
				assert_read_target(url, 'exa', page);
			return page;
		},
	);
	const reported = get_response_metadata(result);
	return {
		result,
		recovery: {
			primary_error: public_error_metadata(primary),
			primary_usage: get_response_metadata(primary)?.usage ?? null,
			provider: 'exa',
			age: 'unknown',
			usage: reported?.usage ?? null,
			cached: reported?.cached === true,
		},
	};
}
