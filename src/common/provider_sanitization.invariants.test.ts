import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	sanitize_exa_control_metadata,
	sanitize_exa_grounding,
	sanitize_exa_output,
	sanitize_exa_statuses,
	sanitize_firecrawl_document,
} from './provider_sanitization.js';

// Invariants of the provider-envelope projections. Each property runs
// a fixed number of cases from a fixed seed; set INVARIANT_SEED and
// INVARIANT_SCALE to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);
const config = { numRuns: 500 * scale, seed };

const SECRET = 'SECRET.7f3a9c';
// Any JSON value, plus the hostile keys a parsed payload may carry.
const hostile = fc.constantFrom(
	'__proto__',
	'constructor',
	'prototype',
	'toString',
	'hasOwnProperty',
	'apiKey',
	'headers',
	'error',
	'authorization',
);
const json = fc.jsonValue({ maxDepth: 3 });
const anything = fc.oneof(
	json,
	fc.anything(),
	// Parsed JSON can carry an own __proto__ key; an object literal cannot.
	fc
		.array(fc.tuple(hostile, json), { maxLength: 4 })
		.map((pairs) =>
			JSON.parse(
				`{${pairs.map(([k, x]) => `${JSON.stringify(k)}:${JSON.stringify(x)}`).join(',')}}`,
			),
		),
);
const maybe = <T>(value: fc.Arbitrary<T>) =>
	fc.option(value, { nil: undefined });
const number = fc.oneof(
	fc.nat(),
	fc.double({ noNaN: false }),
	fc.constant(-1),
	fc.constant(Number.MAX_SAFE_INTEGER + 2),
	fc.string(),
);
const costs = fc.record({
	total: maybe(number),
	search: maybe(
		fc.record({
			neural: maybe(number),
			keyword: maybe(number),
			extra: maybe(number),
		}),
	),
	contents: maybe(
		fc.record({
			text: maybe(number),
			highlights: maybe(number),
			summary: maybe(number),
			extra: maybe(number),
		}),
	),
	leak: maybe(fc.constant(SECRET)),
});
const exa_meta = fc.record({
	requestId: maybe(
		fc.oneof(
			fc.string({ maxLength: 140 }),
			fc.stringMatching(/^[A-Za-z0-9_-]{1,130}$/),
		),
	),
	autopromptString: maybe(fc.string({ maxLength: 4200 })),
	resolvedSearchType: maybe(
		fc.oneof(
			fc.constantFrom('auto', 'neural', 'deep', 'bogus'),
			fc.string(),
		),
	),
	searchType: maybe(
		fc.oneof(
			fc.constantFrom('keyword', 'fast', 'bogus'),
			fc.string(),
		),
	),
	costDollars: maybe(fc.oneof(costs, anything)),
	headers: maybe(fc.constant({ authorization: SECRET })),
	apiKey: maybe(fc.constant(SECRET)),
});

const is_plain_number = (value: unknown) =>
	typeof value === 'number' &&
	Number.isFinite(value) &&
	value >= 0 &&
	value <= Number.MAX_SAFE_INTEGER;

describe('sanitize_exa_control_metadata invariants', () => {
	// TESTED: 500 structured plus 500 arbitrary inputs. Output holds
	// only the four known fields, with bounded values, and no secret
	// placed under any other key reaches it.
	it('keeps only bounded known fields and nothing else', () => {
		const check = (value: unknown) => {
			const out = sanitize_exa_control_metadata(value);
			expect(
				Object.keys(out).every((key) =>
					[
						'requestId',
						'autopromptString',
						'resolvedSearchType',
						'costDollars',
					].includes(key),
				),
			).toBe(true);
			if (out.requestId !== undefined)
				expect(out.requestId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
			if (out.autopromptString !== undefined) {
				expect(out.autopromptString.length).toBeGreaterThan(0);
				expect(out.autopromptString.length).toBeLessThanOrEqual(4096);
			}
			if (out.resolvedSearchType !== undefined)
				expect([
					'auto',
					'lite',
					'neural',
					'keyword',
					'fast',
					'instant',
					'deep-lite',
					'deep',
					'deep-reasoning',
				]).toContain(out.resolvedSearchType);
			if (out.costDollars) {
				expect(
					Object.keys(out.costDollars).every((key) =>
						['total', 'search', 'contents'].includes(key),
					),
				).toBe(true);
				const numbers = [
					out.costDollars.total,
					...Object.values(out.costDollars.search ?? {}),
					...Object.values(out.costDollars.contents ?? {}),
				].filter((x) => x !== undefined);
				expect(numbers.length).toBeGreaterThan(0);
				for (const n of numbers)
					expect(is_plain_number(n)).toBe(true);
			}
			expect(JSON.stringify(out)).not.toContain(SECRET);
			expect(sanitize_exa_control_metadata(out)).toEqual(out);
		};
		fc.assert(fc.property(exa_meta, check), config);
		fc.assert(fc.property(anything, check), config);
	});

	// TESTED: nothing reachable from the result is shared with the input.
	it('does not alias the input or pollute prototypes', () => {
		fc.assert(
			fc.property(exa_meta, (value) => {
				const out = sanitize_exa_control_metadata(value);
				if (
					out.costDollars &&
					typeof (value as { costDollars?: unknown }).costDollars ===
						'object'
				)
					expect(out.costDollars).not.toBe(
						(value as { costDollars?: unknown }).costDollars,
					);
				expect(
					({} as Record<string, unknown>).polluted,
				).toBeUndefined();
			}),
			config,
		);
		const parsed = JSON.parse(
			'{"__proto__":{"polluted":true},"requestId":"abc","costDollars":{"__proto__":{"polluted":true},"total":1}}',
		);
		const out = sanitize_exa_control_metadata(parsed);
		expect(out).toEqual({
			requestId: 'abc',
			costDollars: { total: 1 },
		});
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});

describe('Exa grounding, output and statuses invariants', () => {
	const citation = fc.oneof(
		fc.string({ maxLength: 10 }),
		fc.integer(),
		fc.double(),
		anything,
		fc.record({
			id: maybe(fc.string({ maxLength: 8 })),
			url: maybe(fc.string({ maxLength: 8 })),
			title: maybe(
				fc.oneof(
					fc.string({ maxLength: 8 }),
					fc.constant(null),
					fc.integer(),
				),
			),
			text: maybe(fc.string({ maxLength: 8 })),
			token: maybe(fc.constant(SECRET)),
		}),
	);
	const grounding_entry = fc.record({
		field: maybe(fc.oneof(fc.string({ maxLength: 8 }), fc.integer())),
		confidence: maybe(number),
		citations: maybe(
			fc.oneof(fc.array(citation, { maxLength: 4 }), anything),
		),
		leak: maybe(fc.constant(SECRET)),
	});
	const grounding = fc.oneof(
		fc.array(fc.oneof(grounding_entry, anything), { maxLength: 4 }),
		anything,
	);

	// TESTED: grounding is a list of projected records, idempotently.
	it('sanitize_exa_grounding yields only whitelisted, bounded fields', () => {
		fc.assert(
			fc.property(grounding, (value) => {
				const out = sanitize_exa_grounding(value);
				if (!Array.isArray(value)) {
					expect(out).toBeUndefined();
					return;
				}
				expect(out!.length).toBeLessThanOrEqual(value.length);
				for (const item of out as Array<Record<string, unknown>>) {
					expect(
						Object.keys(item).every((key) =>
							['field', 'confidence', 'citations'].includes(key),
						),
					).toBe(true);
					if (item.confidence !== undefined)
						expect(
							is_plain_number(item.confidence) &&
								(item.confidence as number) <= 1,
						).toBe(true);
					for (const c of (item.citations as unknown[]) ?? [])
						if (c && typeof c === 'object')
							expect(
								Object.keys(c).every((key) =>
									[
										'id',
										'url',
										'title',
										'text',
										'author',
										'publishedDate',
										'image',
										'favicon',
									].includes(key),
								),
							).toBe(true);
						else
							expect(
								typeof c === 'string' || Number.isInteger(c),
							).toBe(true);
				}
				expect(JSON.stringify(out)).not.toContain(SECRET);
				expect(sanitize_exa_grounding(out)).toEqual(out);
			}),
			config,
		);
	});

	// TESTED: only the {content, grounding} envelope is projected;
	// anything else is returned as the same value, so extracted data
	// is never rewritten.
	it('sanitize_exa_output projects the envelope and returns every other value unchanged', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					anything,
					fc.record({
						content: anything,
						grounding: maybe(grounding),
						usage: maybe(fc.constant(SECRET)),
					}),
				),
				(value) => {
					const out = sanitize_exa_output(value);
					const is_envelope =
						typeof value === 'object' &&
						value !== null &&
						!Array.isArray(value) &&
						Object.hasOwn(value, 'content');
					if (!is_envelope) {
						expect(out).toBe(value);
						return;
					}
					expect(
						Object.keys(out as object).every(
							(key) => key === 'content' || key === 'grounding',
						),
					).toBe(true);
					expect((out as { content: unknown }).content).toBe(
						(value as { content: unknown }).content,
					);
				},
			),
			config,
		);
	});

	// TESTED: statuses are a filtered projection that never grows.
	it('sanitize_exa_statuses keeps well-formed statuses with bounded error fields', () => {
		const status = fc.record({
			id: maybe(fc.oneof(fc.string({ maxLength: 20 }), fc.integer())),
			status: maybe(
				fc.constantFrom(
					'success',
					'error',
					'pending',
					1 as unknown as string,
				),
			),
			source: maybe(fc.constantFrom('cached', 'crawled', 'other')),
			error: maybe(
				fc.oneof(
					fc.constant(null),
					fc.record({
						tag: maybe(
							fc.oneof(
								fc.string({ maxLength: 70 }),
								fc.constant('CRAWL_NOT_FOUND'),
								fc.integer(),
							),
						),
						httpStatusCode: maybe(
							fc.oneof(
								fc.integer({ min: -5, max: 700 }),
								fc.constant(null),
								fc.double(),
								fc.string(),
							),
						),
						message: maybe(fc.constant(SECRET)),
					}),
					anything,
				),
			),
		});
		fc.assert(
			fc.property(
				fc.oneof(
					fc.array(fc.oneof(status, anything), { maxLength: 6 }),
					anything,
				),
				(value) => {
					const out = sanitize_exa_statuses(value);
					if (!Array.isArray(value)) {
						expect(out).toBeUndefined();
						return;
					}
					expect(out!.length).toBeLessThanOrEqual(value.length);
					for (const item of out!) {
						expect(typeof item.id).toBe('string');
						expect(['success', 'error']).toContain(item.status);
						if (item.source !== undefined)
							expect(['cached', 'crawled']).toContain(item.source);
						if (item.error) {
							if (item.error.tag !== undefined)
								expect(item.error.tag).toMatch(
									/^[A-Za-z][A-Za-z0-9_-]{0,63}$/,
								);
							const code = item.error.httpStatusCode;
							if (code !== undefined && code !== null)
								expect(
									Number.isInteger(code) &&
										code >= 100 &&
										code <= 599,
								).toBe(true);
						}
					}
					expect(JSON.stringify(out)).not.toContain(SECRET);
					expect(sanitize_exa_statuses(out)).toEqual(out);
				},
			),
			config,
		);
	});
});

describe('sanitize_firecrawl_document invariants', () => {
	const metadata = fc.record(
		{
			title: fc.oneof(
				fc.string({ maxLength: 8 }),
				fc.constant(null),
				fc.integer(),
			),
			sourceURL: fc.oneof(
				fc.string({ maxLength: 8 }),
				fc.constant(null),
			),
			statusCode: fc.oneof(
				fc.integer({ min: 0, max: 700 }),
				fc.double(),
				fc.string(),
			),
			scrapeId: fc.oneof(
				fc.stringMatching(/^[A-Za-z0-9_-]{1,40}$/),
				fc.string({ maxLength: 40 }),
			),
			creditsUsed: number,
			pageCount: number,
			cacheState: fc.constantFrom(
				'hit',
				'miss',
				'stale',
				1 as unknown as string,
			),
			proxyUsed: fc.constantFrom('basic', 'stealth', 'residential'),
			cachedAt: fc.oneof(
				fc.constantFrom(
					'2026-01-02T03:04:05Z',
					'2026-01-02T03:04:05.123Z',
					'2026-13-45T03:04:05Z',
					'yesterday',
				),
				fc.string({ maxLength: 20 }),
			),
			apiKey: fc.constant(SECRET),
			headers: fc.constant({ authorization: SECRET }),
			error: fc.constant(SECRET),
		},
		{ requiredKeys: [] },
	);
	const document = fc.record(
		{
			markdown: fc.oneof(fc.string({ maxLength: 10 }), fc.integer()),
			summary: fc.string({ maxLength: 10 }),
			html: fc.string({ maxLength: 10 }),
			rawHtml: fc.string({ maxLength: 10 }),
			screenshot: fc.string({ maxLength: 10 }),
			answer: fc.oneof(
				fc.string({ maxLength: 10 }),
				fc.constant(null),
				fc.integer(),
			),
			highlights: fc.oneof(
				fc.string({ maxLength: 10 }),
				fc.constant(null),
			),
			links: fc.oneof(
				fc.array(
					fc.oneof(
						fc.string({ maxLength: 8 }),
						fc.integer(),
						fc.constant(null),
					),
					{ maxLength: 5 },
				),
				fc.string(),
			),
			json: json,
			llm_extraction: json,
			metadata: fc.oneof(metadata, anything),
			warning: fc.oneof(
				fc.constant(null),
				fc.constant(''),
				fc.constant(`failed with ${SECRET}`),
				fc.string({ maxLength: 30 }),
				fc.integer(),
				fc.constant(undefined),
			),
			request: fc.constant({ apiKey: SECRET }),
			error: fc.constant(SECRET),
			credentials: fc.constant(SECRET),
		},
		{ requiredKeys: [] },
	);
	const page_fields = [
		'title',
		'description',
		'author',
		'language',
		'sourceURL',
		'url',
		'contentType',
		'keywords',
		'robots',
		'favicon',
		'ogTitle',
		'ogDescription',
		'ogUrl',
		'ogImage',
		'ogSiteName',
		'publishedTime',
		'modifiedTime',
		'statusCode',
		'scrapeId',
		'creditsUsed',
		'pageCount',
		'cacheState',
		'proxyUsed',
		'cachedAt',
	];

	// TESTED: the projection keeps only known, well-typed fields, the
	// warning never carries provider text, and re-sanitizing changes
	// nothing.
	it('keeps only known well-typed fields and replaces warning text with a fixed signal', () => {
		fc.assert(
			fc.property(fc.oneof(document, anything), (value) => {
				const out = sanitize_firecrawl_document(value);
				expect(
					Object.keys(out).every((key) =>
						[
							'markdown',
							'summary',
							'html',
							'rawHtml',
							'screenshot',
							'answer',
							'highlights',
							'links',
							'json',
							'llm_extraction',
							'metadata',
							'warning',
						].includes(key),
					),
				).toBe(true);
				for (const key of [
					'markdown',
					'summary',
					'html',
					'rawHtml',
					'screenshot',
				] as const)
					if (out[key] !== undefined)
						expect(typeof out[key]).toBe('string');
				for (const key of ['answer', 'highlights'] as const)
					if (out[key] !== undefined)
						expect(
							out[key] === null || typeof out[key] === 'string',
						).toBe(true);
				if (out.links !== undefined)
					expect(
						out.links.every((link) => typeof link === 'string'),
					).toBe(true);
				if (out.metadata) {
					expect(
						Object.keys(out.metadata).every((key) =>
							page_fields.includes(key),
						),
					).toBe(true);
					const meta = out.metadata;
					if (meta.statusCode !== undefined)
						expect(
							Number.isInteger(meta.statusCode) &&
								(meta.statusCode as number) >= 100 &&
								(meta.statusCode as number) <= 599,
						).toBe(true);
					if (meta.scrapeId !== undefined)
						expect(meta.scrapeId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
					for (const key of ['creditsUsed', 'pageCount'])
						if (meta[key] !== undefined)
							expect(
								Number.isInteger(meta[key]) &&
									(meta[key] as number) >= 0,
							).toBe(true);
					if (meta.cachedAt !== undefined)
						expect(meta.cachedAt).toMatch(
							/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/,
						);
				}
				if (out.warning !== undefined)
					expect([
						null,
						'',
						'Provider reported a scrape warning',
					]).toContain(out.warning);
				expect(JSON.stringify(out)).not.toContain(SECRET);
				expect(sanitize_firecrawl_document(out)).toEqual(out);
			}),
			config,
		);
	});

	// TESTED: evidence fields pass through unchanged, since they are
	// source data rather than provider envelope.
	it('passes strings, json and llm_extraction through unchanged', () => {
		fc.assert(
			fc.property(
				json,
				fc.string({ maxLength: 50 }),
				(data, text) => {
					const out = sanitize_firecrawl_document({
						markdown: text,
						json: data,
						llm_extraction: data,
					});
					expect(out.markdown).toBe(text);
					expect(out.json).toStrictEqual(data);
					expect(out.llm_extraction).toStrictEqual(data);
				},
			),
			config,
		);
	});
});
