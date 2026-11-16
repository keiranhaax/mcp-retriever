import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { error_metadata_schema, tool_error } from './tool_output.js';
import { ErrorType, ProviderError } from './types.js';

describe('tool_error', () => {
	it.each([
		['no_content', 'No content extracted from URL'],
		['no_results', 'No context returned for query'],
	] as const)(
		'carries the %s kind in a schema-valid structured envelope',
		(cause, message) => {
			const envelope = tool_error(
				new ProviderError(
					ErrorType.PROVIDER_ERROR,
					message,
					'test_provider',
					{ retryable: false, cause },
				),
			);
			expect(envelope.content[0].text).toBe(
				`test_provider error [PROVIDER_ERROR]: ${message}`,
			);
			expect(envelope.structuredContent).toEqual({
				ok: false,
				error: {
					kind: cause,
					retryable: false,
					provider: 'test_provider',
				},
			});
			expect(
				v.safeParse(
					error_metadata_schema,
					envelope.structuredContent.error,
				).success,
			).toBe(true);
		},
	);
});
