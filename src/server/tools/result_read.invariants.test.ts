import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import {
	read_result_chunk,
	RESULT_READ_LIMIT,
	RESULT_READ_MAX_BYTES,
	store_result,
	type ResultChunk,
} from '../../common/result_store.js';
import { ErrorType, ProviderError } from '../../common/types.js';

// Invariants of result paging: a client that follows next_offset and
// next_byte_offset recovers the stored text exactly, whatever the
// line structure and encoding. Each property runs a fixed number of
// cases from a fixed seed; set INVARIANT_SEED and INVARIANT_SCALE to
// explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);
const config = { numRuns: 40 * scale, seed };

const REPLACEMENT = String.fromCharCode(0xfffd);
const original_max = process.env.RETRIEVER_RESULT_MAX_BYTES;
beforeEach(() => {
	delete process.env.RETRIEVER_RESULT_MAX_BYTES;
});
afterEach(() => {
	if (original_max === undefined)
		delete process.env.RETRIEVER_RESULT_MAX_BYTES;
	else process.env.RETRIEVER_RESULT_MAX_BYTES = original_max;
});

// Text pieces that stress the page cut: 1-4 byte characters, CR, tabs,
// characters JSON must escape, empty lines, and lines far longer than
// a page.
const piece = fc.oneof(
	{ weight: 6, arbitrary: fc.stringMatching(/^[a-z ]{0,30}$/) },
	{
		weight: 3,
		arbitrary: fc.constantFrom(
			'é',
			'ü',
			'日本語',
			'€',
			'😀',
			'🇺🇸',
			'𝒜',
		),
	},
	{
		weight: 1,
		arbitrary: fc.constantFrom(
			'\r',
			'\t',
			'"',
			'\\',
			'\x01',
			'\x1f',
			'\x7f',
		),
	},
	{ weight: 2, arbitrary: fc.constant('') },
);
const line = fc.oneof(
	{
		weight: 8,
		arbitrary: fc
			.array(piece, { maxLength: 12 })
			.map((parts) => parts.join('')),
	},
	// A line longer than one page, built from multibyte pieces so the
	// cut often falls inside a character.
	{
		weight: 1,
		arbitrary: fc
			.tuple(
				fc.constantFrom('é', '日', '😀', 'ab', '€x'),
				fc.integer({ min: 2500, max: 9000 }),
			)
			.map(([unit, count]) => unit.repeat(count)),
	},
);
const content = fc.oneof(
	fc.constant(''),
	fc.array(line, { maxLength: 40 }).map((lines) => lines.join('\n')),
	fc
		.array(line, { minLength: 1, maxLength: 6 })
		.map((lines) => lines.join('\n') + '\n'),
	// Many short lines, to cross the line limit.
	fc
		.array(fc.stringMatching(/^[a-z]{0,4}$/), {
			minLength: 1,
			maxLength: 700,
		})
		.map((lines) => lines.join('\n')),
);
const limit = fc.oneof(
	fc.constantFrom(1, 2, 3, 200, RESULT_READ_LIMIT),
	fc.integer({ min: 1, max: RESULT_READ_LIMIT }),
);

// Follow the cursor to the end, joining the way the tool describes:
// directly after a byte continuation, with LF after a line page.
const read_all = (result_id: string, per_page: number) => {
	let offset = 1;
	let byte_offset = 0;
	let text = '';
	let joined_directly = true;
	const pages: ResultChunk[] = [];
	for (let guard = 0; guard < 100000; guard++) {
		const page = read_result_chunk(
			result_id,
			offset,
			per_page,
			byte_offset,
		);
		pages.push(page);
		text +=
			(pages.length > 1 && !joined_directly ? '\n' : '') +
			page.content;
		if (page.next_offset === undefined) return { text, pages };
		joined_directly = page.next_byte_offset !== undefined;
		offset = page.next_offset;
		byte_offset = page.next_byte_offset ?? 0;
	}
	throw new Error('paging did not terminate');
};
const lines_of = (text: string) =>
	text === '' ? 0 : text.split('\n').length;

describe('result_read paging invariants', () => {
	// TESTED: 40 random documents, each paged at a random line limit,
	// plain-stored. The pages joined as described give the text back
	// exactly, so no byte is lost, repeated, or cut inside a character.
	it('pages reassemble the stored text exactly', () => {
		fc.assert(
			fc.property(content, limit, (text, per_page) => {
				const stored = store_result(text);
				expect(stored.total_lines).toBe(lines_of(text));
				const { text: rebuilt, pages } = read_all(
					stored.result_id,
					per_page,
				);
				expect(rebuilt).toBe(text);
				for (const page of pages) {
					expect(page.total_lines).toBe(stored.total_lines);
					expect(page.expires_at).toBe(stored.expires_at);
					// A page never exceeds the byte cap, never holds a lone half of a
					// character, and never holds more than the requested lines.
					expect(
						Buffer.byteLength(page.content, 'utf8'),
					).toBeLessThanOrEqual(RESULT_READ_MAX_BYTES);
					if (!text.includes(REPLACEMENT))
						expect(page.content).not.toContain(REPLACEMENT);
					expect(
						page.content.split('\n').length - 1,
					).toBeLessThanOrEqual(per_page);
				}
			}),
			config,
		);
	});

	// TESTED: the same through the gzip-framed form, selected here by
	// lowering the storage limit below the document size.
	it('pages reassemble the text exactly when it is stored compressed', () => {
		let compressed = 0;
		fc.assert(
			fc.property(
				content.filter((text) => Buffer.byteLength(text) > 2000),
				limit,
				(text, per_page) => {
					process.env.RETRIEVER_RESULT_MAX_BYTES = '2000';
					try {
						const stored = store_result(text);
						const files = readdirSync(
							process.env.RETRIEVER_RESULT_DIR!,
						).filter((name) => name.startsWith(stored.result_id));
						expect(files).toEqual([`${stored.result_id}.omr`]);
						expect(read_all(stored.result_id, per_page).text).toBe(
							text,
						);
						compressed++;
					} catch (error) {
						// Incompressible text can exceed even the compressed limit.
						if (
							!(
								error instanceof ProviderError &&
								/storage limit/.test(error.message)
							)
						)
							throw error;
					}
				},
			),
			{ ...config, numRuns: 25 * scale },
		);
		// The property must have exercised the compressed form.
		expect(compressed).toBeGreaterThanOrEqual(5);
	});

	// TESTED: every cursor the tool hands out is valid input to the
	// next call, and moves strictly forward, so a client cannot loop.
	it('hands out cursors that always advance and are always accepted', () => {
		fc.assert(
			fc.property(content, limit, (text, per_page) => {
				const stored = store_result(text);
				let at = { offset: 1, byte_offset: 0 };
				for (let step = 0; step < 100000; step++) {
					const page = read_result_chunk(
						stored.result_id,
						at.offset,
						per_page,
						at.byte_offset,
					);
					if (page.next_offset === undefined) {
						expect(page.next_byte_offset).toBeUndefined();
						return;
					}
					const next = {
						offset: page.next_offset,
						byte_offset: page.next_byte_offset ?? 0,
					};
					const forward =
						next.offset > at.offset ||
						(next.offset === at.offset &&
							next.byte_offset > at.byte_offset);
					expect(forward, JSON.stringify({ at, next })).toBe(true);
					at = next;
				}
				throw new Error('no termination');
			}),
			config,
		);
	});

	// TESTED: a read that starts anywhere on a character boundary of
	// any line returns the bytes that follow it, and a start inside a
	// character is refused rather than decoded as garbage.
	it('reads from any (line, byte offset) on a character boundary and refuses the rest', () => {
		fc.assert(
			fc.property(
				content.filter((text) => text.length > 0),
				fc.nat(),
				fc.nat(),
				limit,
				(text, pick_line, pick_byte, per_page) => {
					const stored = store_result(text);
					const all = text.split('\n');
					const index = pick_line % all.length;
					const line_bytes = Buffer.from(all[index], 'utf8');
					const byte_offset =
						line_bytes.length === 0
							? 0
							: pick_byte % (line_bytes.length + 1);
					const on_boundary =
						byte_offset === line_bytes.length ||
						(line_bytes[byte_offset] & 0xc0) !== 0x80;
					if (!on_boundary) {
						expect(() =>
							read_result_chunk(
								stored.result_id,
								index + 1,
								per_page,
								byte_offset,
							),
						).toThrow(/UTF-8 character boundary/);
						return;
					}
					const page = read_result_chunk(
						stored.result_id,
						index + 1,
						per_page,
						byte_offset,
					);
					const rest = Buffer.concat([
						line_bytes.subarray(byte_offset),
						...all
							.slice(index + 1)
							.flatMap((next) => [
								Buffer.from('\n'),
								Buffer.from(next, 'utf8'),
							]),
					]);
					const expected = rest.toString('utf8');
					expect(expected.startsWith(page.content)).toBe(true);
					if (page.next_offset === undefined)
						expect(page.content).toBe(expected);
				},
			),
			config,
		);
	});

	// TESTED: bad cursors are refused with a typed, fixed error and
	// never read the wrong bytes.
	it('refuses out-of-range cursors with typed errors', () => {
		const stored = store_result('ab\ncd');
		const refused = (call: () => unknown) => {
			try {
				call();
			} catch (error) {
				expect(error).toBeInstanceOf(ProviderError);
				return (error as ProviderError).type;
			}
			return 'accepted';
		};
		fc.assert(
			fc.property(
				fc.integer({ min: -3, max: 10 }),
				fc.integer({ min: -3, max: 10 }),
				fc.integer({ min: -3, max: 600 }),
				(offset, byte_offset, per_page) => {
					const valid =
						offset >= 1 &&
						byte_offset >= 0 &&
						per_page >= 1 &&
						per_page <= RESULT_READ_LIMIT;
					const outcome = refused(() =>
						read_result_chunk(
							stored.result_id,
							offset,
							per_page,
							byte_offset,
						),
					);
					if (!valid) expect(outcome).toBe(ErrorType.INVALID_INPUT);
					// Both lines of the fixture are two bytes long.
					else if (offset <= 2 && byte_offset > 2)
						expect(outcome).toBe(ErrorType.INVALID_INPUT);
				},
			),
			config,
		);
		expect(refused(() => read_result_chunk('not-a-uuid'))).toBe(
			ErrorType.INVALID_INPUT,
		);
		expect(
			refused(() =>
				read_result_chunk('00000000-0000-4000-8000-000000000000'),
			),
		).toBe(ErrorType.INVALID_INPUT);
	});

	// TESTED: the serialised page (as the tool returns it) is bounded
	// by the worst JSON amplification, six characters per control byte.
	it('serialises every page within six times the byte cap plus a fixed envelope', () => {
		fc.assert(
			fc.property(
				fc
					.array(fc.constantFrom('\x01', '"', '\\', '\n', 'é', 'a'), {
						minLength: 1,
						maxLength: 20000,
					})
					.map((parts) => parts.join('')),
				(text) => {
					const stored = store_result(text);
					for (const page of read_all(stored.result_id, 500).pages) {
						const body = JSON.stringify(page, null, 2);
						expect(Buffer.byteLength(body)).toBeLessThanOrEqual(
							RESULT_READ_MAX_BYTES * 6 + 2048,
						);
					}
				},
			),
			{ ...config, numRuns: 15 * scale },
		);
	});
});
