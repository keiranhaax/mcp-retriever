import { present_search_read } from './search_read_result.js';
import {
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepare_passages, select_passages } from './passages.js';
import {
	canonical_result,
	present_result,
	tool_result_bytes,
} from './presentation.js';
import { read_result_chunk } from './result_store.js';
import { tool_success, tool_success_bytes } from './tool_output.js';

vi.mock('./passages.js', async (original) => {
	const actual = await original<typeof import('./passages.js')>();
	return {
		...actual,
		prepare_passages: vi.fn(actual.prepare_passages),
		select_passages: vi.fn(actual.select_passages),
	};
});

let directory: string;
const options = {
	response_mode: 'compact' as const,
	provider: 'fixture',
	operation: 'extract',
	elapsed_ms: 0,
	output_budget_bytes: 2048,
};
const fixture = (text = 'evidence😀漢字\n'.repeat(1000)) => ({
	content: text,
	raw_contents: [{ url: 'https://example.test/?a=1', content: text }],
	metadata: {},
	source_provider: 'fixture',
});
beforeEach(() => {
	directory = mkdtempSync(
		join(tmpdir(), 'retriever-p1b-presentation-'),
	);
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

it('reports provider partial extraction separately from local selection', () => {
	const result = fixture();
	const response: any = present_result(
		{
			...result,
			metadata: { failed_urls: ['https://example.test/failed'] },
		},
		options,
	);
	expect(response.metadata.provider_partial).toBe(true);
	expect(response.warnings).toContain(
		'Provider reported failed sources; retained content includes successful sources only.',
	);
	expect(tool_result_bytes(response)).toBeLessThanOrEqual(2048);
});

it('keeps useful passages when many source identities exceed a small budget', () => {
	const result = Array.from({ length: 20 }, (_, index) => ({
		title: `Source ${index}`,
		url: `https://example.test/${index}`,
		snippet: 'Needle evidence [1].\n'.repeat(50),
		source_provider: 'fixture',
	}));
	const response: any = present_result(result, {
		...options,
		query: 'Needle',
	});
	expect(
		response.sources.some((source: any) =>
			source.passages.some((passage: any) =>
				passage.text.includes('Needle evidence [1]'),
			),
		),
	).toBe(true);
	expect(response.sources.length + response.omitted_sources).toBe(20);
	expect(tool_result_bytes(response)).toBeLessThanOrEqual(2048);
});

it.each(['similar', 'crawl', 'map', 'search'])(
	'never labels %s aggregate content with the input seed URL',
	(operation) => {
		const response: any = present_result(
			{
				content: 'Aggregate evidence.\n'.repeat(1000),
				raw_contents: [
					{
						url: 'https://example.test/returned',
						content: 'Returned source.\n'.repeat(500),
					},
				],
				metadata: {},
			},
			{ ...options, operation, urls: 'https://example.test/seed' },
		);
		for (const source of response.sources) {
			if (source.id === '/content')
				expect(source.url).toBeUndefined();
			else expect(source.url).toBe('https://example.test/returned');
		}
		expect(JSON.stringify(response.sources)).not.toContain(
			'https://example.test/seed',
		);
	},
);

it('normalizes only an exact duplicate aggregate without mutating input', () => {
	const source = fixture('One\nTwo');
	const original = JSON.stringify(source);
	expect(canonical_result(source)).not.toHaveProperty('content');
	expect(JSON.stringify(source)).toBe(original);
	expect(
		canonical_result({ ...source, content: 'Distinct summary' }),
	).toHaveProperty('content', 'Distinct summary');
});

it.each([2048, 2049, 4096, 12000, 80000])(
	'fits actual UTF-8 serialized budgets of %i with escaping and multibyte sources',
	(budget) => {
		for (const response_mode of ['compact', 'full'] as const) {
			const response: any = present_result(
				fixture('"\\\n😀漢字 [1]\t'.repeat(5000)),
				{ ...options, response_mode, output_budget_bytes: budget },
			);
			expect(tool_result_bytes(response)).toBeLessThanOrEqual(budget);
			expect(response.result_id).toEqual(expect.any(String));
		}
	},
);

it('keeps small complete compact results inline without storage', () => {
	const result: any = present_result(
		fixture('Small citation [1].'),
		options,
	);
	expect(result.metadata.local_completeness).toBe('complete');
	expect(result.result_id).toBeUndefined();
	expect(readdirSync(directory)).toEqual([]);
});

it('honors the exact boundary for the complete escaped tool result', () => {
	const source = fixture('"\\😀'.repeat(600));
	const complete = present_result(source, {
		...options,
		response_mode: 'full',
		output_budget_bytes: 80000,
	});
	const exact = tool_result_bytes(complete);
	expect(exact).toBeGreaterThan(2048);
	expect(
		present_result(source, {
			...options,
			response_mode: 'full',
			output_budget_bytes: exact,
		}),
	).not.toHaveProperty('result_id');
	expect(
		present_result(source, {
			...options,
			response_mode: 'full',
			output_budget_bytes: exact - 1,
		}),
	).toHaveProperty('result_id');
});

it('retains bounded provenance when source identities alone exceed the budget', () => {
	const result = Array.from({ length: 100 }, (_, index) => ({
		title: '漢字'.repeat(1000),
		url: `https://example.test/${index}?q=${'x'.repeat(2000)}`,
		snippet: 'Needle evidence.'.repeat(100),
		source_provider: 'fixture',
	}));
	const response: any = present_result(result, options);
	expect(tool_result_bytes(response)).toBeLessThanOrEqual(2048);
	expect(response.source_count).toBe(100);
	expect(response.omitted_sources + response.sources.length).toBe(
		100,
	);
	expect(response.result_id).toEqual(expect.any(String));
});

it('retains existing private-file permissions and expiry for compact handles', () => {
	vi.stubEnv('RETRIEVER_RESULT_TTL_MS', '1000');
	const response: any = present_result(fixture(), options);
	const path = join(directory, `${response.result_id}.txt`);
	expect(statSync(directory).mode & 0o777).toBe(0o700);
	expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(read_result_chunk(response.result_id).content).toContain(
		'response_mode',
	);
	utimesSync(path, new Date(0), new Date(0));
	expect(() => read_result_chunk(response.result_id)).toThrow(
		'Result not found or expired',
	);
});

it('retains aggregate-quota eviction and separate-directory isolation', () => {
	const source = fixture('evidence\n'.repeat(700));
	const first: any = present_result(source, options);
	const size = statSync(
		join(directory, `${first.result_id}.txt`),
	).size;
	vi.stubEnv('RETRIEVER_RESULT_STORE_MAX_BYTES', String(size + 512));
	const second: any = present_result(source, options);
	expect(() => read_result_chunk(first.result_id)).toThrow(
		'Result not found or expired',
	);
	expect(read_result_chunk(second.result_id).content).toContain(
		'response_mode',
	);
	vi.stubEnv('RETRIEVER_RESULT_DIR', join(directory, 'other'));
	expect(() => read_result_chunk(second.result_id)).toThrow(
		'Result not found or expired',
	);
});

it.each(['compact', 'full'] as const)(
	'shows string warnings the result carries in %s mode',
	(response_mode) => {
		const notice =
			'1 of 1 URL came from a Wayback Machine snapshot, not the live page: https://example.test/ (captured 2024-01-02)';
		const response: any = present_result(
			{ ...fixture('evidence'), metadata: { warnings: [notice, 7] } },
			{ ...options, response_mode, output_budget_bytes: 12000 },
		);
		expect(response.warnings).toContain(notice);
		expect(response.warnings).not.toContain(7);
	},
);

it('keeps legacy mode unchanged by result warnings', () => {
	const result = {
		...fixture('evidence'),
		metadata: { warnings: ['notice'] },
	};
	const response: any = present_result(result, {
		...options,
		response_mode: 'legacy',
		output_budget_bytes: undefined,
	});
	expect(response).toEqual(canonical_result(result));
});

const legacy = {
	...options,
	response_mode: undefined,
	output_budget_bytes: undefined,
	measure_bytes: tool_success_bytes,
};

it('returns each page once in legacy mode and measures only the text block', () => {
	// About 31 KB of page text: four copies across the text block and
	// structuredContent exceeded 80000 bytes, one copy does not.
	const result = fixture(
		`Legacy marker.\n${'evidence line\n'.repeat(2200)}`,
	);
	const response: any = present_result(result, legacy);
	expect(response).not.toHaveProperty('result_id');
	expect(response).toEqual(canonical_result(result));
	const text = tool_success(response).content[0].text;
	expect(text.split('Legacy marker.').length - 1).toBe(1);
});

it('hands over a legacy text block above 80000 bytes with the canonical JSON', () => {
	const result = fixture('evidence line\n'.repeat(7000));
	const response: any = present_result(result, legacy);
	expect(response.result_id).toEqual(expect.any(String));
	let stored = '';
	let offset = 1;
	let byte_offset = 0;
	for (let step = 0; step < 1000; step++) {
		const chunk = read_result_chunk(
			response.result_id,
			offset,
			500,
			byte_offset,
		);
		stored += chunk.content;
		if (chunk.next_offset === undefined) break;
		if (chunk.next_byte_offset === undefined) stored += '\n';
		offset = chunk.next_offset;
		byte_offset = chunk.next_byte_offset ?? 0;
	}
	const marker = '\nFULL RESULT JSON\n';
	expect(
		JSON.parse(
			stored.slice(stored.lastIndexOf(marker) + marker.length),
		),
	).toEqual(canonical_result(result));
});

it('bounds how many result warnings are shown and how long', () => {
	const response: any = present_result(
		{
			...fixture('evidence'),
			metadata: {
				failed_urls: ['https://example.test/failed'],
				warnings: Array.from({ length: 50 }, (_, i) =>
					`${i}:`.padEnd(100_000, '😀'),
				),
			},
		},
		{ ...options, output_budget_bytes: 12000 },
	);
	const lifted = response.warnings.filter((text: string) =>
		/^\d+:/.test(text),
	);
	expect(lifted.map((text: string) => text.slice(0, 2))).toEqual([
		'0:',
		'1:',
		'2:',
	]);
	for (const text of lifted) {
		expect(text.length).toBeLessThanOrEqual(300);
		expect(text.endsWith('…')).toBe(true);
		// No surrogate pair is split by the cut.
		expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	}
	expect(response.warnings[0]).toBe(
		'Provider reported failed sources; retained content includes successful sources only.',
	);
	expect(tool_result_bytes(response)).toBeLessThanOrEqual(12000);
});

it.each(['compact', 'full'] as const)(
	'drops lifted warnings rather than refuse a %s envelope that cannot fit them',
	(response_mode) => {
		// Three notices at the 300-character cap; through the real MCP
		// envelope each character counts twice.
		const notices = [1, 2, 3].map(
			(n) =>
				`Archived ${n}: ${'https://example.test/gone/'.padEnd(287, 'x')}`,
		);
		const response: any = present_result(
			{
				...fixture(),
				metadata: {
					failed_urls: ['https://example.test/failed'],
					warnings: notices,
				},
			},
			{
				...options,
				response_mode,
				output_budget_bytes: 2048,
				measure_bytes: tool_success_bytes,
			},
		);
		// The presentation layer's own warning stays; the lifted ones are
		// dropped from the envelope only.
		expect(response.warnings).toContain(
			'Provider reported failed sources; retained content includes successful sources only.',
		);
		for (const notice of notices)
			expect(response.warnings).not.toContain(notice);
		expect(tool_success_bytes(response)).toBeLessThanOrEqual(2048);
		const stored = read_result_chunk(
			response.result_id,
			1,
			500,
		).content;
		for (const notice of notices) expect(stored).toContain(notice);
	},
);

it('keeps a complete result inline when only lifted warnings overflow it', () => {
	const notices = [1, 2, 3].map(
		(n) =>
			`Archived ${n}: ${'https://example.test/gone/'.padEnd(287, 'x')}`,
	);
	const response: any = present_result(
		{ ...fixture('e'.repeat(400)), metadata: { warnings: notices } },
		{ ...options, output_budget_bytes: 2048 },
	);
	expect(response.metadata.local_completeness).toBe('complete');
	expect(response).not.toHaveProperty('warnings');
	// The notices are still in the inline result itself.
	expect(response.result.metadata.warnings).toEqual(notices);
	expect(tool_result_bytes(response)).toBeLessThanOrEqual(2048);
});

// Several sources and a small budget force many budget steps.
const many_sources = () =>
	Array.from({ length: 6 }, (_, index) => ({
		title: `Source ${index}`,
		url: `https://example.test/${index}`,
		snippet: Array.from(
			{ length: 400 },
			(_, line) =>
				`Line ${line} of source ${index}: ${line % 7 ? 'filler text' : 'needle evidence 😀'}.`,
		).join('\n'),
		source_provider: 'fixture',
	}));

it('prepares each compact source once per call', () => {
	vi.mocked(prepare_passages).mockClear();
	vi.mocked(select_passages).mockClear();
	const response: any = present_result(many_sources(), {
		...options,
		query: 'needle evidence',
		output_budget_bytes: 4096,
		measure_bytes: tool_success_bytes,
	});
	expect(response.metadata.local_completeness).toBe('selected');
	expect(vi.mocked(prepare_passages)).toHaveBeenCalledTimes(6);
	expect(vi.mocked(select_passages)).not.toHaveBeenCalled();
});

it.each([
	['needle evidence', 2048],
	['needle evidence', 4096],
	['needle evidence', 12000],
	[undefined, 4096],
	['absent', 4096],
] as const)(
	'selects the same compact passages as fresh selection (query %j, budget %i)',
	async (query, budget) => {
		const actual =
			await vi.importActual<typeof import('./passages.js')>(
				'./passages.js',
			);
		const present = () => {
			const {
				result_id: _id,
				expires_at: _expires,
				...rest
			}: any = present_result(many_sources(), {
				...options,
				query,
				output_budget_bytes: budget,
				measure_bytes: tool_success_bytes,
			});
			return rest;
		};
		const prepared = present();
		// Recompute every selection from scratch, as before the reuse.
		vi.mocked(prepare_passages).mockImplementation(
			(text, terms) => (max_chars) =>
				actual.select_passages(text, terms, max_chars),
		);
		try {
			expect(prepared).toEqual(present());
		} finally {
			vi.mocked(prepare_passages).mockImplementation(
				actual.prepare_passages,
			);
		}
	},
);

it.each([6000, 12000, 16000, 20000])(
	'uses spare envelope space at %i bytes without losing a source',
	(budget) => {
		// Floors measured on bab0304 with the Markdown fixture below,
		// in budget order and per source for a one- or three-page reply.
		const index = [6000, 12000, 16000, 20000].indexOf(budget);
		const markdown = (
			'## Report\n\n' +
			'Useful evidence. '.repeat(22) +
			'\n\n~~~js\nconst value = 42;\n~~~\n\n'
		).repeat(80);
		for (const content of ['x'.repeat(22000), markdown]) {
			for (const count of [1, 3]) {
				const sources = Array.from({ length: count }, (_, index) => ({
					id: '/sources/' + index,
					url: 'https://example.test/' + index,
					content,
					status: 'ok' as const,
					search_provider: 'brave',
					extract_provider: 'tavily',
				}));
				const read = present_result(
					{
						...fixture(content),
						raw_contents: sources.map(({ url, content }) => ({
							url,
							content,
						})),
						content: sources.map((s) => s.content).join('\n\n'),
					},
					{
						...options,
						output_budget_bytes: budget,
						measure_bytes: tool_success_bytes,
					},
				);
				const combined = present_search_read(
					{
						presentation: 'complete',
						sources,
						metadata: {
							search_provider: 'brave',
							extract_provider: 'tavily',
							http_requests: count + 1,
							complete: true,
						},
					},
					'missing',
					budget,
					tool_success_bytes,
				);
				for (const response of [read, combined] as any[]) {
					expect(tool_success_bytes(response)).toBeLessThanOrEqual(
						budget,
					);
					expect(response.sources).toHaveLength(count);
					for (const source of response.sources) {
						const passage = source.passages[0];
						expect(passage.text).toBe(
							content.slice(passage.start, passage.end),
						);
						if (content === markdown) {
							const floors =
								response === read
									? count === 1
										? [1000, 4000, 4000, 4000]
										: [250, 1000, 2000, 2000]
									: count === 1
										? [2000, 2000, 2000, 2000]
										: [500, 1000, 2000, 2000];
							expect(passage.text.length).toBeGreaterThanOrEqual(
								floors[index],
							);
						} else
							expect(passage.text.length).toBeGreaterThan(
								(budget - 3400) / 2 / count,
							);
					}
				}
			}
		}
	},
);
