import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	read_result_chunk,
	RESULT_READ_LIMIT,
	RESULT_READ_MAX_BYTES,
	store_result,
} from './result_store.js';
import { ErrorType, ProviderError } from './types.js';

// Property tests for the large-result store (3bf71aa, 65977a9,
// 42c64dd, 4b48728, 2684dc0): paging is lossless for any text, ids
// cannot name a path, storage is private and bounded, and a damaged
// file is a storage failure rather than the caller's mistake.

let result_dir: string;
const settings = [
	'RETRIEVER_RESULT_DIR',
	'RETRIEVER_RESULT_TTL_MS',
	'RETRIEVER_RESULT_MAX_BYTES',
	'RETRIEVER_RESULT_STORE_MAX_BYTES',
];
const saved = new Map<string, string | undefined>();

beforeEach(() => {
	for (const name of settings) saved.set(name, process.env[name]);
	result_dir = mkdtempSync(join(tmpdir(), 'retriever-result-prop-'));
	process.env.RETRIEVER_RESULT_DIR = result_dir;
	process.env.RETRIEVER_RESULT_TTL_MS = '86400000';
	delete process.env.RETRIEVER_RESULT_MAX_BYTES;
	delete process.env.RETRIEVER_RESULT_STORE_MAX_BYTES;
});
afterEach(() => {
	for (const name of settings) {
		const value = saved.get(name);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(result_dir, { recursive: true, force: true });
});

// Follow next_offset / next_byte_offset to the end. A line-limit page
// omits the line separator, a byte-limit page does not.
const read_all = (result_id: string, limit: number) => {
	let offset = 1;
	let byte_offset = 0;
	let text = '';
	let pages = 0;
	for (;;) {
		const chunk = read_result_chunk(
			result_id,
			offset,
			limit,
			byte_offset,
		);
		pages++;
		text += chunk.content;
		expect(Buffer.byteLength(chunk.content)).toBeLessThanOrEqual(
			RESULT_READ_MAX_BYTES,
		);
		if (chunk.next_offset === undefined) break;
		if (chunk.next_byte_offset === undefined) text += '\n';
		offset = chunk.next_offset;
		byte_offset = chunk.next_byte_offset ?? 0;
		expect(pages).toBeLessThan(5000);
	}
	return text;
};

const line = fc.oneof(
	fc.string({ unit: 'grapheme', maxLength: 40 }),
	fc.string({ unit: 'binary', maxLength: 40 }),
	fc.constantFrom(
		'',
		'\r',
		'\u{2028}',
		'\u{1f600}'.repeat(5),
		'a'.repeat(300),
	),
);
// Several KB of text, then repeated so a page boundary falls inside
// lines of every kind (12000 bytes per page).
const big_text = fc
	.tuple(
		fc.array(line, { minLength: 1, maxLength: 60 }),
		fc.integer({ min: 1, max: 40 }),
		fc.constantFrom('\n', '\n\n', ''),
	)
	.map(
		([lines, repeat, tail]) => lines.join('\n').repeat(repeat) + tail,
	)
	.filter((text) => text.length <= 120_000);

describe('reading a stored result back', () => {
	it('returns the stored text exactly, for any text and any page size', () => {
		fc.assert(
			fc.property(
				big_text,
				fc.oneof(
					fc.integer({ min: 1, max: RESULT_READ_LIMIT }),
					fc.constantFrom(1, 2, 3, RESULT_READ_LIMIT),
				),
				(text, limit) => {
					const stored = store_result(text);
					expect(read_all(stored.result_id, limit)).toBe(
						// A lone surrogate does not survive UTF-8 in either direction.
						Buffer.from(text, 'utf8').toString('utf8'),
					);
				},
			),
			{ numRuns: 40 },
		);
	});

	it('cuts a long multi-byte line only between characters', () => {
		// 3bf71aa: a page ends at 12000 bytes, which may fall inside a
		// character; it must end before it and the next page resume there.
		const glyph = fc.constantFrom(
			'a',
			'\u{e9}',
			'\u{20ac}',
			'\u{65e5}',
			'\u{1f600}',
			'\u{10348}',
		);
		fc.assert(
			fc.property(
				fc.array(glyph, { minLength: 1, maxLength: 40 }),
				fc.integer({ min: 12_001, max: 40_000 }),
				(glyphs, bytes) => {
					const unit = glyphs.join('');
					const text = unit.repeat(
						Math.ceil(bytes / Buffer.byteLength(unit)),
					);
					const stored = store_result(text);
					expect(read_all(stored.result_id, 10)).toBe(text);
				},
			),
			{ numRuns: 40 },
		);
	});

	it('returns the same text when the store had to compress it', () => {
		// 65977a9: a result over the physical quota is kept gzip-framed.
		let compressed = 0;
		fc.assert(
			fc.property(
				fc.array(line, { minLength: 1, maxLength: 20 }),
				fc.integer({ min: 200, max: 400 }),
				fc.integer({ min: 1, max: 100 }),
				(lines, repeat, limit) => {
					process.env.RETRIEVER_RESULT_MAX_BYTES = '3000';
					const text = lines.join('\n').repeat(repeat);
					fc.pre(Buffer.byteLength(text) > 3000);
					let stored;
					try {
						stored = store_result(text);
					} catch (error) {
						// Incompressible input may still not fit; refusing is fine.
						expect(error).toBeInstanceOf(ProviderError);
						return;
					}
					compressed++;
					expect(
						readdirSync(result_dir).filter((name) =>
							name.endsWith('.omr'),
						),
					).toHaveLength(1);
					expect(read_all(stored.result_id, limit)).toBe(
						Buffer.from(text, 'utf8').toString('utf8'),
					);
					for (const name of readdirSync(result_dir))
						rmSync(join(result_dir, name));
				},
			),
			{ numRuns: 15 },
		);
		// Repetitive text compresses well: refusing every case would pass
		// the property above without testing anything.
		expect(compressed).toBeGreaterThan(5);
	});

	it('counts lines the way a reader that splits on LF does', () => {
		fc.assert(
			fc.property(fc.array(line, { maxLength: 30 }), (lines) => {
				const text = lines.join('\n');
				const stored = store_result(text);
				const expected =
					text.length === 0 ? 0 : text.split('\n').length;
				expect(stored.total_lines).toBe(expected);
				expect(read_result_chunk(stored.result_id).total_lines).toBe(
					expected,
				);
			}),
			{ numRuns: 60 },
		);
	});

	it('serves a mid-line byte offset only on a character boundary', () => {
		// 3bf71aa: pages must never split a UTF-8 sequence.
		fc.assert(
			fc.property(
				fc.string({ unit: 'grapheme', minLength: 1, maxLength: 30 }),
				(text) => {
					const flat = text.replace(/\n/g, ' ');
					const stored = store_result(flat);
					const bytes = Buffer.from(flat, 'utf8');
					for (let at = 0; at <= bytes.length; at++) {
						const continuation =
							at < bytes.length && (bytes[at] & 0xc0) === 0x80;
						const call = () =>
							read_result_chunk(stored.result_id, 1, 1, at);
						if (continuation) {
							expect(call).toThrow('UTF-8 character boundary');
						} else {
							expect(call().content).toBe(
								bytes.subarray(at).toString('utf8'),
							);
						}
					}
					expect(() =>
						read_result_chunk(
							stored.result_id,
							1,
							1,
							bytes.length + 1,
						),
					).toThrow('Byte offset exceeds the selected line');
				},
			),
			{ numRuns: 60 },
		);
	});
});

describe('addressing a result', () => {
	it('refuses every id that is not a UUID, however it is spelled', () => {
		// 42c64dd: an id is an opaque name, never a path.
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ unit: 'binary', maxLength: 60 }),
					fc.constantFrom(
						'../x',
						'..',
						'/etc/passwd',
						'a/b',
						'',
						' ',
					),
					fc.uuid().map((id) => id + '/../../x'),
					fc.uuid().map((id) => '../' + id),
					fc.uuid().map((id) => id.slice(1)),
					fc.uuid().map((id) => id + '.txt'),
					fc.uuid().map((id) => id.replace(/-/g, '')),
				),
				(id) => {
					fc.pre(
						!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
							id,
						),
					);
					let failure: unknown;
					try {
						read_result_chunk(id);
					} catch (error) {
						failure = error;
					}
					expect(failure).toBeInstanceOf(ProviderError);
					expect((failure as ProviderError).type).toBe(
						ErrorType.INVALID_INPUT,
					);
					expect((failure as ProviderError).message).toBe(
						'Invalid result ID',
					);
				},
			),
			{ numRuns: 300 },
		);
	});

	it('says an unknown or expired id is not found, and never reads past a TTL', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1000, max: 60_000 }),
				fc.integer({ min: -900, max: 900 }),
				(ttl, skew) => {
					process.env.RETRIEVER_RESULT_TTL_MS = String(ttl);
					const stored = store_result('hello');
					const path = join(result_dir, stored.result_id + '.txt');
					const aged = new Date(Date.now() - ttl - skew);
					utimesSync(path, aged, aged);
					if (skew > 100) {
						expect(() => read_result_chunk(stored.result_id)).toThrow(
							'Result not found or expired',
						);
					} else if (skew < -100) {
						expect(read_result_chunk(stored.result_id).content).toBe(
							'hello',
						);
					}
					expect(() => read_result_chunk(randomUUID())).toThrow(
						'Result not found or expired',
					);
				},
			),
			{ numRuns: 40 },
		);
	});

	it('refuses an offset, limit or byte offset that is not an integer in range', () => {
		const stored_id = () => store_result('a\nb\nc').result_id;
		fc.assert(
			fc.property(
				fc.oneof(
					fc.double({ noInteger: true }),
					fc.integer({ min: -1000, max: 0 }),
					fc.constantFrom(NaN, Infinity, -Infinity, 2 ** 53),
				),
				fc.oneof(
					fc.double({ noInteger: true }),
					fc.integer({ min: -1000, max: 0 }),
					fc.integer({ min: RESULT_READ_LIMIT + 1, max: 100000 }),
					fc.constantFrom(NaN, Infinity),
				),
				fc.oneof(
					fc.double({ noInteger: true }),
					fc.integer({ min: -1000, max: -1 }),
					fc.constantFrom(NaN, Infinity, 2 ** 53),
				),
				(offset, limit, byte_offset) => {
					const id = stored_id();
					for (const call of [
						() => read_result_chunk(id, offset),
						() => read_result_chunk(id, 1, limit),
						() => read_result_chunk(id, 1, 1, byte_offset),
					])
						expect(call).toThrow(
							expect.objectContaining({
								type: ErrorType.INVALID_INPUT,
							}),
						);
				},
			),
			{ numRuns: 60 },
		);
	});
});

describe('stored files', () => {
	it('keeps the directory and every file private to the owner', () => {
		// 42c64dd: results hold page text and must not be world-readable.
		fc.assert(
			fc.property(fc.string({ maxLength: 200 }), (text) => {
				chmodSync(result_dir, 0o755);
				const stored = store_result(text);
				expect(statSync(result_dir).mode & 0o077).toBe(0);
				const [name] = readdirSync(result_dir).filter((entry) =>
					entry.startsWith(stored.result_id),
				);
				expect(statSync(join(result_dir, name)).mode & 0o077).toBe(0);
			}),
			{ numRuns: 40 },
		);
	});

	it('never lets the store grow past its total quota', () => {
		// 4b48728: oldest results are pruned to make room.
		fc.assert(
			fc.property(
				fc.integer({ min: 200, max: 1500 }),
				fc.array(fc.integer({ min: 0, max: 900 }), {
					minLength: 1,
					maxLength: 12,
				}),
				(quota, sizes) => {
					process.env.RETRIEVER_RESULT_STORE_MAX_BYTES =
						String(quota);
					for (const name of readdirSync(result_dir))
						rmSync(join(result_dir, name));
					let age = 100;
					for (const size of sizes) {
						// Distinct modification times give a defined pruning order.
						for (const name of readdirSync(result_dir)) {
							const when = new Date(Date.now() - age * 1000);
							utimesSync(join(result_dir, name), when, when);
						}
						age += 1;
						const text = 'x' + 'y'.repeat(size);
						let stored;
						try {
							stored = store_result(text);
						} catch (error) {
							expect(error).toBeInstanceOf(ProviderError);
							expect(size).toBeGreaterThanOrEqual(quota - 20);
						}
						const total = readdirSync(result_dir)
							.map((name) => statSync(join(result_dir, name)).size)
							.reduce((sum, bytes) => sum + bytes, 0);
						expect(total).toBeLessThanOrEqual(quota);
						if (stored) {
							expect(
								read_result_chunk(stored.result_id).content,
							).toBe(text);
						}
					}
				},
			),
			{ numRuns: 40 },
		);
	});
});

describe('a damaged stored file', () => {
	it('is a non-retryable storage failure, never the caller input error', () => {
		// 2684dc0: corrupt or changed storage is not "invalid input".
		fc.assert(
			fc.property(
				fc.oneof(
					fc.uint8Array({ maxLength: 80 }),
					fc
						.tuple(
							fc.uint32Array({ minLength: 1, maxLength: 1 }),
							fc.uint8Array({ maxLength: 60 }),
						)
						.map(([[length], rest]) =>
							Buffer.concat([
								Buffer.from('OMR1'),
								Buffer.from(new Uint32Array([length % 5000]).buffer),
								Buffer.from(rest),
							]),
						),
				),
				(bytes) => {
					const id = randomUUID();
					writeFileSync(join(result_dir, id + '.omr'), bytes);
					let failure: unknown;
					try {
						read_result_chunk(id);
					} catch (error) {
						failure = error;
					}
					expect(failure).toBeInstanceOf(ProviderError);
					const error = failure as ProviderError;
					expect(error.type).toBe(ErrorType.PROVIDER_ERROR);
					expect(error.details).toMatchObject({
						retryable: false,
						cause: 'storage',
					});
				},
			),
			{ numRuns: 100 },
		);
	});
});
