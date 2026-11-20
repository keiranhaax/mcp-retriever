import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import {
	error_metadata_schema,
	output_schema,
	tool_error,
	tool_success,
} from './tool_output.js';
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

describe('output_schema', () => {
	const page = {
		url: 'https://example.test/a',
		content: 'Page text',
	};
	it('accepts a processing result whose raw_contents replace content', () => {
		const envelope = tool_success({
			raw_contents: [page],
			metadata: {},
			source_provider: 'fixture',
		});
		expect(
			v.safeParse(output_schema, envelope.structuredContent).success,
		).toBe(true);
	});

	it('still rejects a processing result without its metadata', () => {
		const envelope = tool_success({ raw_contents: [page] });
		expect(
			v.safeParse(output_schema, envelope.structuredContent).success,
		).toBe(false);
	});
});
