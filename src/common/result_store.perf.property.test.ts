import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import fc from 'fast-check';
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { ErrorType, ProviderError } from './types.js';

// Differential test for the single-pass scan in result_store.ts.
//
// store_result lists the result directory twice, once to delete
// expired files and again right before evicting, and the scan, the
// eviction and the write were rewritten for speed. The functions below
// are the old ones, kept as the oracle; the new module is driven through
// the same operations on a second directory and the two directories
// must stay identical.
//
// Two server processes share each directory. They are two separate
// instances of the module (vi.resetModules), so state kept inside the
// module between calls would show up as a difference. A third party
// adds, deletes and touches files between calls, the clock moves so
// files expire between calls, and sometimes a file is added during a
// write: right after its first listing, or while it compresses.

const hooks = vi.hoisted(() => ({
	ids: [] as string[],
	during_compression: undefined as (() => void) | undefined,
	after_listing: undefined as (() => void) | undefined,
}));

// A fixed id per write, so both directories get identical file names
// and therefore the same directory order when modification times tie.
vi.mock('node:crypto', async (original) => {
	const actual = await original<typeof import('node:crypto')>();
	return {
		...actual,
		randomUUID: () => hooks.ids.shift() ?? actual.randomUUID(),
	};
});
vi.mock('node:zlib', async (original) => {
	const actual = await original<typeof import('node:zlib')>();
	return {
		...actual,
		gzipSync: (...args: Parameters<typeof actual.gzipSync>) => {
			hooks.during_compression?.();
			return actual.gzipSync(...args);
		},
	};
});
// after_listing runs once, right after the next directory listing.
vi.mock('node:fs', async (original) => {
	const actual = await original<typeof import('node:fs')>();
	return {
		...actual,
		readdirSync: ((
			...args: Parameters<typeof actual.readdirSync>
		) => {
			const entries = actual.readdirSync(...args);
			const hook = hooks.after_listing;
			hooks.after_listing = undefined;
			hook?.();
			return entries;
		}) as typeof actual.readdirSync,
	};
});

type ResultStore = typeof import('./result_store.js');

// ---- The oracle: the step 4 code (8c54ff6), unchanged except that
// settings come from the environment through the two helpers below.

const MAX_LOGICAL_BYTES = 100 * 1024 * 1024;
const COMPRESSED_MAGIC = Buffer.from('OMR1');
const RESULT_ID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const is_result_file = (name: string) =>
	(name.endsWith('.txt') || name.endsWith('.omr')) &&
	RESULT_ID_PATTERN.test(name.slice(0, -4));

// The generated settings are inside the ranges the real readers accept
// as they are, so none of them is clamped here.
const number_setting = (name: string) => Number(process.env[name]);
const old_storage_limit = () =>
	Math.min(
		number_setting('RETRIEVER_RESULT_MAX_BYTES'),
		number_setting('RETRIEVER_RESULT_STORE_MAX_BYTES'),
		MAX_LOGICAL_BYTES,
	);

const storage_error = (message: string) =>
	new ProviderError(
		ErrorType.PROVIDER_ERROR,
		message,
		'result_store',
	);

const old_ensure_result_dir = () => {
	const result_dir = process.env.RETRIEVER_RESULT_DIR!;
	mkdirSync(result_dir, { recursive: true, mode: 0o700 });
	chmodSync(result_dir, 0o700);
	return result_dir;
};

const old_cleanup_expired_results = (now = Date.now()): number => {
	const result_dir = old_ensure_result_dir();
	const ttl_ms = number_setting('RETRIEVER_RESULT_TTL_MS');
	let removed = 0;

	for (const entry of readdirSync(result_dir, {
		withFileTypes: true,
	})) {
		if (!entry.isFile() || !is_result_file(entry.name)) continue;
		const path = join(result_dir, entry.name);
		try {
			if (now - statSync(path).mtimeMs > ttl_ms) {
				unlinkSync(path);
				removed++;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
				throw error;
		}
	}

	return removed;
};

const old_prune_to_fit = (
	result_dir: string,
	required_bytes: number,
) => {
	const max_store_bytes = number_setting(
		'RETRIEVER_RESULT_STORE_MAX_BYTES',
	);
	if (required_bytes > max_store_bytes) {
		throw storage_error(
			`Result exceeds the configured ${max_store_bytes}-byte total storage quota`,
		);
	}

	const files = readdirSync(result_dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && is_result_file(entry.name))
		.map((entry) => {
			const path = join(result_dir, entry.name);
			const stats = statSync(path);
			return { path, size: stats.size, mtime_ms: stats.mtimeMs };
		})
		.sort((left, right) => left.mtime_ms - right.mtime_ms);

	let total_bytes = files.reduce((sum, file) => sum + file.size, 0);
	for (const file of files) {
		if (total_bytes + required_bytes <= max_store_bytes) break;
		try {
			unlinkSync(file.path);
			total_bytes -= file.size;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
				throw error;
		}
	}
};

const old_store_result = (content: string) => {
	old_cleanup_expired_results();
	const result_dir = old_ensure_result_dir();
	const content_bytes = Buffer.byteLength(content, 'utf8');
	const max_result_bytes = number_setting(
		'RETRIEVER_RESULT_MAX_BYTES',
	);
	if (content_bytes > MAX_LOGICAL_BYTES) {
		throw storage_error(
			`Result exceeds the ${MAX_LOGICAL_BYTES}-byte logical limit`,
		);
	}
	let bytes = Buffer.from(content, 'utf8');
	let extension = 'txt';
	if (content_bytes > old_storage_limit()) {
		const header = Buffer.alloc(8);
		COMPRESSED_MAGIC.copy(header);
		header.writeUInt32LE(content_bytes, 4);
		bytes = Buffer.concat([header, gzipSync(bytes, { level: 1 })]);
		extension = 'omr';
	}
	if (bytes.length > max_result_bytes) {
		throw storage_error(
			`Result exceeds the configured ${max_result_bytes}-byte storage limit`,
		);
	}
	old_prune_to_fit(result_dir, bytes.length);
	const result_id = randomUUID();
	const path = join(result_dir, `${result_id}.${extension}`);
	writeFileSync(path, bytes, {
		flag: 'wx',
		mode: 0o600,
	});
	chmodSync(path, 0o600);
	const created_at = statSync(path).mtimeMs;
	let total_lines = content.length === 0 ? 0 : 1;
	for (
		let i = content.indexOf('\n');
		i >= 0;
		i = content.indexOf('\n', i + 1)
	)
		total_lines++;

	return {
		result_id,
		total_lines,
		expires_at: new Date(
			created_at + number_setting('RETRIEVER_RESULT_TTL_MS'),
		).toISOString(),
	};
};

// ---- Harness

const settings = [
	'RETRIEVER_RESULT_DIR',
	'RETRIEVER_RESULT_TTL_MS',
	'RETRIEVER_RESULT_MAX_BYTES',
	'RETRIEVER_RESULT_STORE_MAX_BYTES',
];
const saved = new Map<string, string | undefined>();
let processes: ResultStore[];
let work_dir: string;

beforeAll(async () => {
	processes = [];
	for (let i = 0; i < 2; i++) {
		vi.resetModules();
		processes.push(await import('./result_store.js'));
	}
});

beforeEach(() => {
	for (const name of settings) saved.set(name, process.env[name]);
	work_dir = mkdtempSync(join(tmpdir(), 'retriever-store-diff-'));
	vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
	vi.useRealTimers();
	hooks.ids = [];
	hooks.during_compression = undefined;
	hooks.after_listing = undefined;
	for (const name of settings) {
		const value = saved.get(name);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(work_dir, { recursive: true, force: true });
});

const START_S = 1_800_000_000;

// Everything is in whole seconds, so a modification time is exact and
// "exactly as old as the lifetime" is reachable.
interface Config {
	ttl_s: number;
	max_store: number;
	max_result: number;
}

type Op =
	| {
			kind: 'store';
			process: number;
			text: string;
			race?: {
				size: number;
				age: number;
				at: 'listing' | 'compression';
			};
	  }
	| { kind: 'cleanup'; process: number; ahead: number }
	| { kind: 'advance'; step: number }
	| { kind: 'add_file'; size: number; age: number; omr: boolean }
	| { kind: 'delete_file'; pick: number }
	| { kind: 'touch'; pick: number; age: number }
	| { kind: 'add_other_entries' };

// Indexes into [0, 1, ttl - 1, ttl, ttl + 1, 2 * ttl, -3]: the edges
// of the lifetime, and a modification time in the future.
const span = fc.integer({ min: 0, max: 6 });
const span_seconds = (config: Config, pick: number) =>
	[
		0,
		1,
		config.ttl_s - 1,
		config.ttl_s,
		config.ttl_s + 1,
		2 * config.ttl_s,
		-3,
	][pick];

const lone_surrogate = String.fromCharCode(0xd800);
const text_arb = fc.oneof(
	{
		weight: 3,
		arbitrary: fc.string({ unit: 'binary', maxLength: 60 }),
	},
	{
		weight: 2,
		arbitrary: fc.string({ unit: 'grapheme', maxLength: 60 }),
	},
	{
		weight: 2,
		arbitrary: fc
			.tuple(
				fc.constantFrom(
					'a',
					'ab\n',
					'\n',
					'é',
					'\u{1f600}',
					lone_surrogate,
				),
				fc.integer({ min: 1, max: 400 }),
			)
			.map(([unit, count]) => unit.repeat(count)),
	},
	{ weight: 1, arbitrary: fc.constantFrom('', '\n', '\n\n', 'x') },
);

const op_arb: fc.Arbitrary<Op> = fc.oneof(
	{
		weight: 6,
		arbitrary: fc.record({
			kind: fc.constant('store' as const),
			process: fc.integer({ min: 0, max: 1 }),
			text: text_arb,
			race: fc.option(
				fc.record({
					size: fc.integer({ min: 1, max: 200 }),
					age: span,
					at: fc.constantFrom(
						'listing' as const,
						'compression' as const,
					),
				}),
				{ nil: undefined, freq: 4 },
			),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant('cleanup' as const),
			process: fc.integer({ min: 0, max: 1 }),
			ahead: span,
		}),
	},
	{
		weight: 3,
		arbitrary: fc.record({
			kind: fc.constant('advance' as const),
			step: span,
		}),
	},
	{
		weight: 3,
		arbitrary: fc.record({
			kind: fc.constant('add_file' as const),
			size: fc.integer({ min: 0, max: 200 }),
			age: span,
			omr: fc.boolean(),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			kind: fc.constant('delete_file' as const),
			pick: fc.nat({ max: 20 }),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant('touch' as const),
			pick: fc.nat({ max: 20 }),
			age: span,
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			kind: fc.constant('add_other_entries' as const),
		}),
	},
);

const config_arb: fc.Arbitrary<Config> = fc.record({
	ttl_s: fc.integer({ min: 2, max: 6 }),
	max_store: fc.integer({ min: 40, max: 400 }),
	max_result: fc.integer({ min: 10, max: 300 }),
});

const describe_error = (error: unknown) => {
	const failure = error as ProviderError;
	return {
		name: failure.name,
		message: failure.message,
		type: failure.type,
		provider: failure.provider,
	};
};

const attempt = <T>(action: () => T) => {
	try {
		return { value: action() };
	} catch (error) {
		return { error: describe_error(error) };
	}
};

const uuid = (n: number) =>
	`00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

// What the directory holds, as far as the store can tell: names,
// bytes and modification times of the result files; only names and
// kinds of the entries it must ignore (their times are real, so they
// differ between the two directories).
const snapshot = (dir: string) =>
	readdirSync(dir)
		.sort()
		.map((name) => {
			const path = join(dir, name);
			const info = lstatSync(path);
			if (!info.isFile())
				return {
					name,
					kind: info.isSymbolicLink() ? 'link' : 'directory',
				};
			return {
				name,
				kind: 'file',
				mode: info.mode & 0o777,
				mtime_ms: is_result_file(name) ? info.mtimeMs : 0,
				bytes: readFileSync(path).toString('base64'),
			};
		});

const coverage = {
	stored: 0,
	refused: 0,
	compressed: 0,
	expired_removed: 0,
	evicted: 0,
	raced: 0,
	raced_after_listing: 0,
};

const run_scenario = (config: Config, ops: Op[]) => {
	const old_dir = join(work_dir, 'old');
	const new_dir = join(work_dir, 'new');
	rmSync(old_dir, { recursive: true, force: true });
	rmSync(new_dir, { recursive: true, force: true });
	const dirs = [old_dir, new_dir];
	for (const dir of dirs) mkdirSync(dir, { mode: 0o700 });
	process.env.RETRIEVER_RESULT_TTL_MS = String(config.ttl_s * 1000);
	process.env.RETRIEVER_RESULT_STORE_MAX_BYTES = String(
		config.max_store,
	);
	process.env.RETRIEVER_RESULT_MAX_BYTES = String(config.max_result);

	let clock_s = START_S;
	let counter = 0;
	const set_clock = (seconds: number) => {
		clock_s = seconds;
		vi.setSystemTime(clock_s * 1000);
	};
	set_clock(clock_s);

	const set_mtime = (path: string, seconds: number) =>
		utimesSync(path, seconds, seconds);
	const result_files = () =>
		readdirSync(old_dir, { withFileTypes: true })
			.filter((entry) => entry.isFile() && is_result_file(entry.name))
			.map((entry) => entry.name)
			.sort();
	const add_file = (
		dir: string,
		name: string,
		size: number,
		age: number,
	) => {
		const path = join(dir, name);
		writeFileSync(path, 'f'.repeat(size));
		set_mtime(path, clock_s - age);
	};
	const in_dir = <T>(dir: string, action: () => T) => {
		process.env.RETRIEVER_RESULT_DIR = dir;
		return action();
	};
	const expect_same = () =>
		expect(snapshot(new_dir)).toEqual(snapshot(old_dir));

	for (const op of ops) {
		const before = result_files().map((name) => ({
			name,
			expired:
				clock_s - statSync(join(old_dir, name)).mtimeMs / 1000 >
				config.ttl_s,
		}));
		switch (op.kind) {
			case 'store': {
				const id = uuid(counter++);
				const race_name = `${uuid(counter++)}.txt`;
				const run = (
					dir: string,
					store: (text: string) => unknown,
				) => {
					hooks.ids = [id];
					const race = op.race
						? () => {
								coverage.raced++;
								if (op.race!.at === 'listing')
									coverage.raced_after_listing++;
								add_file(
									dir,
									race_name,
									op.race!.size,
									span_seconds(config, op.race!.age),
								);
							}
						: undefined;
					if (op.race?.at === 'listing') hooks.after_listing = race;
					else hooks.during_compression = race;
					try {
						return attempt(() => in_dir(dir, () => store(op.text)));
					} finally {
						hooks.ids = [];
						hooks.during_compression = undefined;
						hooks.after_listing = undefined;
					}
				};
				const expected = run(old_dir, old_store_result);
				const actual = run(
					new_dir,
					processes[op.process].store_result,
				);
				if ('error' in expected) {
					coverage.refused++;
					expect(actual).toEqual(expected);
					break;
				}
				coverage.stored++;
				const stored = [expected.value, actual.value] as {
					result_id: string;
					total_lines: number;
					expires_at: string;
				}[];
				expect(stored[1].result_id).toBe(stored[0].result_id);
				expect(stored[1].total_lines).toBe(stored[0].total_lines);
				// Each answer matches its own file's modification time.
				dirs.forEach((dir, index) => {
					const name = readdirSync(dir).find((entry) =>
						entry.startsWith(id),
					)!;
					const path = join(dir, name);
					if (name.endsWith('.omr') && index === 0)
						coverage.compressed++;
					expect(stored[index].expires_at).toBe(
						new Date(
							statSync(path).mtimeMs + config.ttl_s * 1000,
						).toISOString(),
					);
					set_mtime(path, clock_s);
				});
				break;
			}
			case 'cleanup': {
				const now = (clock_s + span_seconds(config, op.ahead)) * 1000;
				const expected = attempt(() =>
					in_dir(old_dir, () => old_cleanup_expired_results(now)),
				);
				const actual = attempt(() =>
					in_dir(new_dir, () =>
						processes[op.process].cleanup_expired_results(now),
					),
				);
				expect(actual).toEqual(expected);
				break;
			}
			case 'advance':
				set_clock(clock_s + span_seconds(config, op.step));
				break;
			case 'add_file': {
				const name = `${uuid(counter++)}.${op.omr ? 'omr' : 'txt'}`;
				for (const dir of dirs)
					add_file(dir, name, op.size, span_seconds(config, op.age));
				break;
			}
			case 'delete_file': {
				const names = result_files();
				if (names.length === 0) break;
				const name = names[op.pick % names.length];
				for (const dir of dirs) unlinkSync(join(dir, name));
				break;
			}
			case 'touch': {
				const names = result_files();
				if (names.length === 0) break;
				const name = names[op.pick % names.length];
				for (const dir of dirs)
					set_mtime(
						join(dir, name),
						clock_s - span_seconds(config, op.age),
					);
				break;
			}
			case 'add_other_entries': {
				// Entries the store must neither count nor touch.
				const extra = uuid(counter++);
				for (const dir of dirs) {
					for (const name of [
						'spend-ledger.json',
						`${extra}.json`,
						'not-a-result.txt',
						`${extra.slice(0, -1)}.txt`,
					]) {
						if (!existsSync(join(dir, name)))
							writeFileSync(join(dir, name), 'x'.repeat(150));
					}
					if (!existsSync(join(dir, `${extra}.txt`)))
						mkdirSync(join(dir, `${extra}.txt`));
					if (!existsSync(join(dir, `${extra}.omr`)))
						symlinkSync(
							join(dir, 'spend-ledger.json'),
							join(dir, `${extra}.omr`),
						);
				}
				break;
			}
		}
		expect_same();
		const after = new Set(result_files());
		for (const file of before) {
			if (after.has(file.name)) continue;
			if (file.expired) coverage.expired_removed++;
			else coverage.evicted++;
		}
	}
};

describe('result store scan against the step 4 original', () => {
	it('keeps two processes and a third party on one directory identical', () => {
		expect(processes[0]).not.toBe(processes[1]);
		fc.assert(
			fc.property(
				config_arb,
				fc.array(op_arb, { minLength: 1, maxLength: 16 }),
				(config, ops) => run_scenario(config, ops),
			),
			{ numRuns: 1500 },
		);
		// The generator must reach the cases the scan exists for.
		expect(coverage.stored).toBeGreaterThan(0);
		expect(coverage.refused).toBeGreaterThan(0);
		expect(coverage.compressed).toBeGreaterThan(0);
		expect(coverage.expired_removed).toBeGreaterThan(0);
		expect(coverage.evicted).toBeGreaterThan(0);
		expect(coverage.raced).toBeGreaterThan(0);
		expect(coverage.raced_after_listing).toBeGreaterThan(0);
	}, 120_000);

	it('lists the directory twice per write and stats each result file once per listing', () => {
		const dir = join(work_dir, 'once');
		mkdirSync(dir, { mode: 0o700 });
		process.env.RETRIEVER_RESULT_DIR = dir;
		process.env.RETRIEVER_RESULT_TTL_MS = '86400000';
		process.env.RETRIEVER_RESULT_MAX_BYTES = '1000000';
		process.env.RETRIEVER_RESULT_STORE_MAX_BYTES = '1000000';
		const files = 7;
		for (let n = 0; n < files; n++)
			writeFileSync(join(dir, `${uuid(n)}.txt`), 'old');
		const list = vi.spyOn(fs, 'readdirSync');
		const stat = vi.spyOn(fs, 'statSync');
		try {
			processes[0].store_result('new');
			// Once before expiry, once right before eviction.
			expect(list).toHaveBeenCalledTimes(2);
			// Each existing file once per listing, then the file just
			// written.
			expect(stat).toHaveBeenCalledTimes(2 * files + 1);
		} finally {
			list.mockRestore();
			stat.mockRestore();
		}
	});
});
