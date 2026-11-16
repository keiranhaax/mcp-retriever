import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepare_passages, select_passages } from './passages.js';
import {
	present_search_read,
	search_read_data_schema,
	type SearchReadResult,
} from './search_read_result.js';
import { create_output_schema } from './tool_output.js';

vi.mock('./passages.js', async (original) => {
	const actual = await original<typeof import('./passages.js')>();
	return {
		...actual,
		prepare_passages: vi.fn(actual.prepare_passages),
	};
});

// The same envelope search_and_read registers as its output schema.
const output_schema = create_output_schema(search_read_data_schema);

const with_source_error = (kind: string) => ({
	ok: true,
	data: {
		presentation: 'complete',
		sources: [
			{
				id: '/sources/0',
				url: 'https://example.test/a',
				status: 'error',
				search_provider: 'tavily',
				extract_provider: 'tavily',
				error: { kind, retryable: false, provider: 'tavily_extract' },
			},
		],
		metadata: {
			search_provider: 'tavily',
			extract_provider: 'tavily',
			http_requests: 2,
			complete: false,
		},
	},
});

describe('search_and_read source errors', () => {
	it.each(['no_content', 'no_results', 'provider_cooldown'])(
		'accept the public kind %s',
		(kind) => {
			expect(
				v.safeParse(output_schema, with_source_error(kind)).success,
			).toBe(true);
		},
	);

	it('reject a kind outside the public set', () => {
		expect(
			v.safeParse(output_schema, with_source_error('raw_provider'))
				.success,
		).toBe(false);
	});
});

describe('selected presentation', () => {
	let directory: string | undefined;
	afterEach(() => {
		vi.unstubAllEnvs();
		if (directory)
			rmSync(directory, { recursive: true, force: true });
	});

	it('prepares each source once however many budgets it tries', () => {
		directory = mkdtempSync(join(tmpdir(), 'retriever-select-'));
		vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
		const content = (word: string) =>
			`${'filler text '.repeat(400)}${word} needle ${'tail '.repeat(400)}`;
		const result: SearchReadResult = {
			presentation: 'complete',
			sources: ['alpha', 'beta'].map((word, index) => ({
				id: `/sources/${index}`,
				url: `https://example.test/${word}`,
				status: 'ok',
				search_provider: 'tavily',
				extract_provider: 'tavily',
				content: content(word),
			})),
			metadata: {
				search_provider: 'tavily',
				extract_provider: 'tavily',
				http_requests: 3,
				complete: true,
			},
		};
		const sizes: number[] = [];
		// Only a selection whose passages are at most 125 units fits, so
		// several smaller allowances are tried in turn.
		const measure = (value: any) => {
			if (value.presentation !== 'selected') return 1_000_000;
			const longest = Math.max(
				...value.sources.flatMap((source: any) =>
					source.passages.map(
						(passage: any) => passage.end - passage.start,
					),
				),
			);
			sizes.push(longest);
			return longest <= 125 ? 0 : 1_000_000;
		};
		vi.mocked(prepare_passages).mockClear();
		const selected: any = present_search_read(
			result,
			'needle',
			4000,
			measure,
		);
		expect(selected.presentation).toBe('selected');
		expect(sizes.length).toBeGreaterThan(2);
		expect(vi.mocked(prepare_passages)).toHaveBeenCalledTimes(2);
		expect(selected.sources[1].passages).toEqual(
			select_passages(content('beta'), 'needle', 125).passages,
		);
	});
});
