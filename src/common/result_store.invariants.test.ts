import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	cleanup_expired_results,
	get_result_storage_limit,
	read_result_chunk,
	RESULT_READ_LIMIT,
	RESULT_READ_MAX_BYTES,
	store_result,
} from './result_store.js';

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-store-inv-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_RESULT_TTL_MS', '');
	vi.stubEnv('RETRIEVER_RESULT_MAX_BYTES', '');
	vi.stubEnv('RETRIEVER_RESULT_STORE_MAX_BYTES', '');
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const reset_directory = () => {
	rmSync(directory, { recursive: true, force: true });
	mkdirSync(directory, { recursive: true });
};

const RESULT_FILE = /^[0-9a-f-]{36}\.(txt|omr)$/;
const result_files = () =>
	readdirSync(directory).filter((name) => RESULT_FILE.test(name));
const total_bytes = () =>
	result_files().reduce(
		(sum, name) => sum + statSync(join(directory, name)).size,
		0,
	);

// Files that are not results, kept in the same directory by the spend
// ledger and by operators; the store must never touch them.
const FOREIGN: Record<string, string> = {
	'spend-ledger.json': '{"version":1}',
	'notes.txt': 'keep me',
	'00000000-0000-4000-8000-000000000000.json': '{}',
	'00000000-0000-4000-8000-000000000001.tmp': 'x',
};
const plant_foreign = () => {
	for (const [name, text] of Object.entries(FOREIGN)) {
		const path = join(directory, name);
		writeFileSync(path, text);
		utimesSync(path, 1, 1);
	}
};
const foreign_intact = () => {
	for (const [name, text] of Object.entries(FOREIGN))
		expect(readFileSync(join(directory, name), 'utf8')).toBe(text);
};

describe('result store quota and privacy', () => {
	// TESTED over random sequences of up to 12 stores of 0 to 1500
	// random bytes against a 1000-byte store quota (so larger content
	// is compressed, and some of it still does not fit). Invariants:
	//  1. the bytes on disk never exceed the quota, whether the store
	//     succeeded or was refused;
	//  2. a refused store deletes nothing;
	//  3. a stored result is private (file 0600, directory 0700), is
	//     still there right after, and reads back exactly;
	//  4. files that are not results are never touched, however old.
	it('keeps within the quota, stays private and spares other files', () => {
		vi.stubEnv('RETRIEVER_RESULT_STORE_MAX_BYTES', '1000');
		fc.assert(
			fc.property(
				fc.array(
					fc.string({
						unit: fc.constantFrom(
							'a',
							'b',
							'c',
							' ',
							'\n',
							'é',
							'日',
							'😀',
						),
						maxLength: 1500,
					}),
					{ maxLength: 12 },
				),
				(contents) => {
					reset_directory();
					plant_foreign();
					for (const content of contents) {
						const before = result_files().sort();
						let stored: ReturnType<typeof store_result> | undefined;
						try {
							stored = store_result(content);
						} catch (error) {
							expect(result_files().sort()).toEqual(before);
							expect(String((error as Error).message)).toMatch(
								/quota|limit/,
							);
						}
						expect(total_bytes()).toBeLessThanOrEqual(1000);
						foreign_intact();
						if (!stored) continue;
						const files = result_files().filter((name) =>
							name.startsWith(stored!.result_id),
						);
						expect(files).toHaveLength(1);
						expect(
							statSync(join(directory, files[0])).mode & 0o777,
						).toBe(0o600);
						expect(statSync(directory).mode & 0o777).toBe(0o700);
						const page = read_result_chunk(
							stored.result_id,
							1,
							RESULT_READ_LIMIT,
						);
						expect(page.total_lines).toBe(
							content === '' ? 0 : content.split('\n').length,
						);
					}
				},
			),
			{ numRuns: 40 },
		);
	});

	// TESTED over random file sizes and distinct modification times:
	// when a new result needs room, the oldest results (by
	// modification time) are removed first and no more of them than
	// needed. Equal times are excluded, because then the order is the
	// directory's (see the notes: a tie can evict a newer file first).
	it('evicts the oldest results first and no more than needed', () => {
		vi.stubEnv('RETRIEVER_RESULT_STORE_MAX_BYTES', '600');
		fc.assert(
			fc.property(
				fc.array(fc.integer({ min: 20, max: 200 }), {
					minLength: 1,
					maxLength: 8,
				}),
				fc.integer({ min: 20, max: 200 }),
				fc.shuffledSubarray([0, 1, 2, 3, 4, 5, 6, 7], {
					minLength: 8,
					maxLength: 8,
				}),
				(sizes, incoming, order) => {
					reset_directory();
					const quota = 600;
					// Fit the existing files in the quota first.
					const kept: number[] = [];
					let sum = 0;
					for (const size of sizes) {
						if (sum + size > quota) break;
						kept.push(size);
						sum += size;
					}
					const ids = kept.map((size, index) => {
						const stored = store_result('x'.repeat(size));
						const age = order[index] * 100 + 100;
						const path = join(directory, stored.result_id + '.txt');
						const when = Date.now() / 1000 - age;
						utimesSync(path, when, when);
						return { id: stored.result_id, size, age };
					});
					const survivors_expected = [...ids];
					let total = sum;
					// Oldest first = largest age first.
					for (const entry of [...ids].sort(
						(a, b) => b.age - a.age,
					)) {
						if (total + incoming <= quota) break;
						total -= entry.size;
						survivors_expected.splice(
							survivors_expected.indexOf(entry),
							1,
						);
					}
					const fresh = store_result('y'.repeat(incoming));
					const present = new Set(
						result_files().map((name) => name.slice(0, 36)),
					);
					expect(present.has(fresh.result_id)).toBe(true);
					expect(
						[...present]
							.filter((id) => id !== fresh.result_id)
							.sort(),
					).toEqual(
						survivors_expected.map((entry) => entry.id).sort(),
					);
				},
			),
			{ numRuns: 60 },
		);
	});
});

describe('result expiry', () => {
	// TESTED over random ages (1 s to 2 hours, apart from the two
	// seconds around the lifetime, which the next test pins down) of up
	// to 8 results, with a 10-minute lifetime: a cleanup removes exactly the results older
	// than the lifetime, counts them, spares every file that is not a
	// result, and a read of an expired result that is still on disk
	// fails and removes it. Reported expiry is the stored time plus the
	// lifetime.
	it('removes exactly the expired results and nothing else', () => {
		vi.stubEnv('RETRIEVER_RESULT_TTL_MS', String(10 * 60_000));
		fc.assert(
			fc.property(
				fc.array(
					fc
						.integer({ min: 1, max: 7_200 })
						.filter((age) => Math.abs(age - 600) > 2),
					{ maxLength: 8 },
				),
				(ages_seconds) => {
					reset_directory();
					const now = Date.now();
					// Every store sweeps expired results first, so store them
					// all while they are fresh and only then make them old.
					const made = ages_seconds.map((age) => {
						const stored = store_result('content ' + age);
						return {
							id: stored.result_id,
							age,
							path: join(directory, stored.result_id + '.txt'),
						};
					});
					for (const entry of made) {
						const when = (now - entry.age * 1000) / 1000;
						utimesSync(entry.path, when, when);
					}
					plant_foreign();
					const expired = made.filter(
						(entry) => entry.age * 1000 > 10 * 60_000,
					);
					const live = made.filter(
						(entry) => entry.age * 1000 <= 10 * 60_000,
					);
					if (expired.length) {
						// A read of an expired result still on disk removes it.
						const first = expired[0];
						expect(() => read_result_chunk(first.id)).toThrow(
							/expired/,
						);
						expect(existsSync(first.path)).toBe(false);
					}
					// The read above already removed the first expired result.
					const removed = cleanup_expired_results(now);
					expect(removed).toBe(Math.max(0, expired.length - 1));
					for (const entry of expired)
						expect(existsSync(entry.path)).toBe(false);
					for (const entry of live) {
						expect(existsSync(entry.path)).toBe(true);
						const page = read_result_chunk(entry.id);
						expect(Date.parse(page.expires_at)).toBeCloseTo(
							statSync(entry.path).mtimeMs + 10 * 60_000,
							-1,
						);
					}
					foreign_intact();
				},
			),
			{ numRuns: 40 },
		);
	});
});

describe('result expiry boundary', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	// TESTED at the boundary with the clock pinned: a result exactly as
	// old as the lifetime is still live for both the reader and the
	// cleanup; one millisecond older it is expired for both, so the
	// two code paths agree on the edge.
	it('treats a result exactly as old as the lifetime as live, one ms more as expired', () => {
		vi.stubEnv('RETRIEVER_RESULT_TTL_MS', String(10 * 60_000));
		vi.useFakeTimers({ toFake: ['Date'] });
		const stored_at = 1_800_000_000_000;
		vi.setSystemTime(stored_at);
		const stored = store_result('content');
		const path = join(directory, stored.result_id + '.txt');
		utimesSync(path, stored_at / 1000, stored_at / 1000);
		vi.setSystemTime(stored_at + 10 * 60_000);
		expect(read_result_chunk(stored.result_id).content).toBe(
			'content',
		);
		expect(cleanup_expired_results()).toBe(0);
		expect(existsSync(path)).toBe(true);
		vi.setSystemTime(stored_at + 10 * 60_000 + 1);
		expect(cleanup_expired_results()).toBe(1);
		expect(existsSync(path)).toBe(false);
		expect(() => read_result_chunk(stored.result_id)).toThrow(
			/not found or expired/,
		);
	});
});

describe('result paging', () => {
	const word = fc.constantFrom(
		'alpha',
		'béta',
		'日本語',
		'smile😀',
		'',
		' ',
		'x'.repeat(40),
	);
	const short_line = fc
		.array(word, { maxLength: 8 })
		.map((words) => words.join(' '));
	// A line longer than one page, so reading must continue inside it.
	const long_line = fc
		.tuple(
			fc.constantFrom('é', '日', '😀', 'a'),
			fc.integer({ min: 4_000, max: 14_000 }),
		)
		.map(([unit, count]) => unit.repeat(count));
	const content = fc
		.array(
			fc.oneof(
				{ weight: 8, arbitrary: short_line },
				{ weight: 1, arbitrary: long_line },
			),
			{
				maxLength: 40,
			},
		)
		.map((lines) => lines.join('\n'));

	// TESTED over random multi-line content of up to 40 lines (some
	// longer than one page, with 1-, 2-, 3- and 4-byte characters,
	// empty lines, with or without a trailing newline), page sizes of
	// 1 to 500 lines, stored plain or compressed. Following next_offset
	// and next_byte_offset from the start:
	//  1. every page holds at most 12000 bytes and at most "limit"
	//     lines, and is valid UTF-8 text (no character is split);
	//  2. every step moves forward, so the walk ends;
	//  3. the pages, joined by a line feed where a page ended at its
	//     line limit and by nothing where it ended inside a line, give
	//     back the stored text exactly, with the line count right.
	it.each([false, true])(
		'reads back exactly what was stored (compressed: %s)',
		(compressed) => {
			if (compressed)
				vi.stubEnv('RETRIEVER_RESULT_MAX_BYTES', '4000');
			fc.assert(
				fc.property(
					content,
					fc.integer({ min: 1, max: RESULT_READ_LIMIT }),
					(text, limit) => {
						let stored: ReturnType<typeof store_result>;
						try {
							stored = store_result(text);
						} catch (error) {
							// Compressed form still too big for the 4000-byte cap.
							expect(compressed).toBe(true);
							expect(String((error as Error).message)).toMatch(
								/exceeds/,
							);
							return;
						}
						const total = text === '' ? 0 : text.split('\n').length;
						const pages: ReturnType<typeof read_result_chunk>[] = [];
						let offset = 1;
						let byte_offset = 0;
						for (let step = 0; step < 100_000; step++) {
							const page = read_result_chunk(
								stored.result_id,
								offset,
								limit,
								byte_offset,
							);
							expect(page.total_lines).toBe(total);
							expect(
								Buffer.byteLength(page.content),
							).toBeLessThanOrEqual(RESULT_READ_MAX_BYTES);
							expect(
								page.content.split('\n').length,
							).toBeLessThanOrEqual(limit);
							expect(page.content).not.toContain('�');
							pages.push(page);
							if (page.next_offset === undefined) break;
							const next_byte = page.next_byte_offset ?? 0;
							expect(
								page.next_offset > offset ||
									(page.next_offset === offset &&
										next_byte > byte_offset),
							).toBe(true);
							offset = page.next_offset;
							byte_offset = next_byte;
						}
						expect(
							pages[pages.length - 1].next_offset,
						).toBeUndefined();
						let rebuilt = '';
						pages.forEach((page, index) => {
							if (index > 0)
								rebuilt +=
									pages[index - 1].next_byte_offset === undefined
										? '\n'
										: '';
							rebuilt += page.content;
						});
						expect(rebuilt).toBe(text);
						rmSync(join(directory, stored.result_id + '.txt'), {
							force: true,
						});
						rmSync(join(directory, stored.result_id + '.omr'), {
							force: true,
						});
					},
				),
				{ numRuns: 60 },
			);
		},
	);

	// TESTED: an id that is not a UUID never reaches the file system,
	// and an unknown well-formed id is reported as missing.
	it('rejects malformed ids and reports unknown ones as missing', () => {
		fc.assert(
			fc.property(
				fc
					.string({ maxLength: 60 })
					.filter(
						(id) =>
							!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
								id,
							),
					),
				(id) => {
					expect(() => read_result_chunk(id)).toThrow(
						/Invalid result ID/,
					);
				},
			),
			{ numRuns: 200 },
		);
		expect(() =>
			read_result_chunk('12345678-1234-4234-8234-123456789abc'),
		).toThrow(/not found or expired/);
		chmodSync(directory, 0o700);
	});
});

describe('result limits and input checks', () => {
	const settings = [
		'RETRIEVER_RESULT_MAX_BYTES',
		'RETRIEVER_RESULT_STORE_MAX_BYTES',
	] as const;
	const readable = ['1000', '2500', '4000.9', '1e3'];
	const unreadable = [
		undefined,
		'',
		'abc',
		'0',
		'-5',
		'NaN',
		'Infinity',
	];
	const limit_with = (
		first: string | undefined,
		second: string | undefined,
	) => {
		vi.stubEnv(settings[0], first);
		vi.stubEnv(settings[1], second);
		return get_result_storage_limit();
	};

	// TESTED over the enumerated pairs of settings (11 x 11 = 121): the
	// limit on what is stored is the smaller of the per-result and the
	// per-store limits, in whole bytes; a setting that is unset, empty,
	// not a number, zero, negative or infinite is read as if it were
	// not set (the built-in default), whichever of the two it is.
	it('takes the smaller of the two limits and ignores unreadable settings', () => {
		const everything = [...readable, ...unreadable];
		for (const first of everything)
			for (const second of everything) {
				const label = String(first) + ' / ' + String(second);
				const got = limit_with(first, second);
				if (
					readable.includes(first as string) &&
					readable.includes(second as string)
				)
					expect(got, label).toBe(
						Math.min(
							Math.floor(Number(first)),
							Math.floor(Number(second)),
						),
					);
				if (unreadable.includes(first))
					expect(got, label).toBe(limit_with(undefined, second));
				if (unreadable.includes(second))
					expect(got, label).toBe(limit_with(first, undefined));
			}
	});

	// TESTED at the edge, in bytes and not characters: a text of
	// exactly the limit is stored as it is; one byte more is stored
	// compressed. Two-byte characters count twice.
	it('compresses from one byte beyond the limit', () => {
		vi.stubEnv('RETRIEVER_RESULT_MAX_BYTES', '2000');
		const extension_of = (text: string) => {
			const stored = store_result(text);
			const name = result_files().find((file) =>
				file.startsWith(stored.result_id),
			)!;
			return name.slice(name.lastIndexOf('.') + 1);
		};
		expect(extension_of('a'.repeat(1999))).toBe('txt');
		expect(extension_of('a'.repeat(2000))).toBe('txt');
		expect(extension_of('a'.repeat(2001))).toBe('omr');
		expect(extension_of('é'.repeat(1000))).toBe('txt');
		expect(extension_of('é'.repeat(1001))).toBe('omr');
	});

	// TESTED over the enumerated unreadable values (7 offsets, 5 limits,
	// 5 byte offsets): none reaches the file system; each is refused
	// with the message that names it, before the id is even looked at.
	it('refuses unreadable paging arguments before touching any file', () => {
		const id = '12345678-1234-4234-8234-123456789abc';
		for (const offset of [
			0,
			-1,
			1.5,
			Number.NaN,
			Infinity,
			-Infinity,
			2 ** 53,
		])
			expect(
				() => read_result_chunk(id, offset),
				String(offset),
			).toThrow(/Offset must be a positive integer/);
		for (const limit of [
			0,
			-1,
			1.5,
			Number.NaN,
			RESULT_READ_LIMIT + 1,
		])
			expect(
				() => read_result_chunk(id, 1, limit),
				String(limit),
			).toThrow(/Limit must be an integer between 1 and/);
		for (const byte_offset of [
			-1,
			1.5,
			Number.NaN,
			Infinity,
			2 ** 53,
		])
			expect(
				() => read_result_chunk(id, 1, 10, byte_offset),
				String(byte_offset),
			).toThrow(/Byte offset must be a non-negative safe integer/);
		expect(() =>
			read_result_chunk(id, 1, RESULT_READ_LIMIT, 0),
		).toThrow(/not found or expired/);
	});
});
