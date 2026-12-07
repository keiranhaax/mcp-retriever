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
	parse_proc_status,
	parse_tree_rss_limit,
	start_tree_memory_watchdog,
	tree_rss_bytes,
	type ProcessSample,
} from './guard_memory.js';

// Property tests for the guard's memory watchdog: the limit setting is
// strict, /proc text is read by its lines and nothing else, a process
// tree is summed once however the table loops, and the watchdog acts
// only on two high samples in a row.

const MiB = 1024 * 1024;

describe('parse_tree_rss_limit', () => {
	it('reads a whole number of MiB up to 1048576, and nothing else', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constant(undefined),
					fc.nat(2_000_000).map(String),
					fc.constantFrom(
						'',
						' 5',
						'5 ',
						'+5',
						'-1',
						'1.5',
						'1e3',
						'0x10',
						'1_000',
						'1048576',
						'1048577',
						'99999999999999999999',
						'００',
					),
					fc.string({ unit: 'binary', maxLength: 10 }),
				),
				(raw) => {
					if (raw === undefined) {
						expect(parse_tree_rss_limit(raw)).toBe(0);
						return;
					}
					if (/^[0-9]+$/.test(raw) && Number(raw) <= 1_048_576)
						expect(parse_tree_rss_limit(raw)).toBe(Number(raw) * MiB);
					else
						expect(() => parse_tree_rss_limit(raw)).toThrow(
							'GUARD_MAX_TREE_RSS_MB',
						);
				},
			),
			{ numRuns: 400 },
		);
	});
});

describe('parse_proc_status', () => {
	const noise = fc.constantFrom(
		'Name:\tnode',
		'State:\tS (sleeping)',
		'Tgid:\t4242',
		'TracerPid:\t0',
		'NSpid:\t4242\t7',
		'Uid:\t1000\t1000\t1000\t1000',
		'VmSize:\t 99999 kB',
		'VmHWM:\t 88888 kB',
		'RssAnon:\t 77777 kB',
		'VmRSSx:\t 66666 kB',
		' VmRSS:\t 55555 kB',
		'xPPid:\t 44444',
		'Threads:\t11',
		'',
	);

	it('takes the parent and the resident size from their own lines', () => {
		fc.assert(
			fc.property(
				fc.nat(4_194_304),
				fc.nat(2 ** 31),
				fc.option(fc.nat(2 ** 31), { nil: undefined }),
				fc.array(noise, { maxLength: 6 }),
				fc.array(noise, { maxLength: 6 }),
				fc.array(noise, { maxLength: 6 }),
				fc.integer({ min: 1, max: 4_194_304 }),
				(pid, ppid, rss_kb, before, between, after, space) => {
					const text = [
						...before,
						'PPid:' +
							' '
								.repeat(space % 3 === 0 ? 0 : 1)
								.replace(/ /g, '\t') +
							ppid,
						...between,
						...(rss_kb === undefined
							? []
							: [
									'VmRSS:\t' + ' '.repeat(space % 5) + rss_kb + ' kB',
								]),
						...after,
					].join('\n');
					expect(parse_proc_status(pid, text)).toEqual({
						pid,
						ppid,
						rss_bytes: rss_kb === undefined ? 0 : rss_kb * 1024,
					});
				},
			),
			{ numRuns: 300 },
		);
	});

	it('gives nothing without a parent line, and never throws', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ unit: 'binary', maxLength: 120 }),
					fc
						.array(noise, { maxLength: 8 })
						.map((lines) => lines.join('\n')),
				),
				(text) => {
					const parsed = parse_proc_status(7, text);
					const has_parent = /^PPid:\s*\d+\s*$/m.test(text);
					expect(parsed !== undefined).toBe(has_parent);
					if (parsed) {
						expect(Number.isFinite(parsed.rss_bytes)).toBe(true);
						expect(parsed.rss_bytes).toBeGreaterThanOrEqual(0);
					}
				},
			),
			{ numRuns: 300 },
		);
	});
});

describe('tree_rss_bytes', () => {
	const table = fc
		.uniqueArray(fc.integer({ min: 1, max: 30 }), {
			minLength: 0,
			maxLength: 20,
		})
		.chain((pids) =>
			fc.tuple(
				...pids.map((pid) =>
					fc.record({
						pid: fc.constant(pid),
						// Parents may be missing from the table, or form a loop.
						ppid: fc.integer({ min: 0, max: 31 }),
						rss_bytes: fc.integer({ min: 0, max: 1_000_000 }),
					}),
				),
			),
		);

	it('sums the root and everything beneath it once, whatever the table loops into', () => {
		fc.assert(
			fc.property(
				table,
				fc.integer({ min: 1, max: 31 }),
				(samples, root) => {
					// A table that does not list the root has nothing to sum: the
					// guard itself is always in what /proc shows.
					const reached = new Set<number>(
						samples.some((sample) => sample.pid === root)
							? [root]
							: [],
					);
					for (let changed = true; changed; ) {
						changed = false;
						for (const sample of samples)
							if (
								reached.has(sample.ppid) &&
								!reached.has(sample.pid)
							) {
								reached.add(sample.pid);
								changed = true;
							}
					}
					const expected = samples
						.filter((sample) => reached.has(sample.pid))
						.reduce((sum, sample) => sum + sample.rss_bytes, 0);
					expect(tree_rss_bytes(root, samples)).toBe(expected);
					// The order of the table does not matter.
					expect(tree_rss_bytes(root, [...samples].reverse())).toBe(
						expected,
					);
				},
			),
			{ numRuns: 400 },
		);
	});

	it('counts a process that is its own parent once', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 99 }),
				fc.nat(1_000_000),
				(pid, rss) => {
					expect(
						tree_rss_bytes(pid, [{ pid, ppid: pid, rss_bytes: rss }]),
					).toBe(rss);
				},
			),
		);
	});
});

describe('start_tree_memory_watchdog', () => {
	const INTERVAL = 10;
	const LIMIT = 1000;

	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const sample_of = (total: number): ProcessSample[] => [
		{ pid: 1, ppid: 0, rss_bytes: total },
	];

	it('acts on the second high sample in a row, once, and then stops sampling', async () => {
		const reading = fc.oneof(
			fc
				.constantFrom(0, 999, 1000, 1001, 5000)
				.map((total) => ({ total })),
			fc.constant({ total: undefined }),
		);
		await fc.assert(
			fc.asyncProperty(
				fc.array(reading, { minLength: 1, maxLength: 14 }),
				async (readings) => {
					let reads = 0;
					const exceeded: number[] = [];
					const timer = start_tree_memory_watchdog({
						limit_bytes: LIMIT,
						root_pid: 1,
						interval_ms: INTERVAL,
						platform: 'linux',
						on_exceeded: (total) => exceeded.push(total),
						read_table: async () => {
							const next = readings[reads++];
							if (next.total === undefined)
								throw new Error('unreadable');
							return sample_of(next.total);
						},
					});
					expect(timer).toBeDefined();
					let streak = 0;
					let fired: number | undefined;
					let expected_reads = 0;
					for (const next of readings) {
						expected_reads++;
						if (next.total === undefined) streak = 0;
						else streak = next.total > LIMIT ? streak + 1 : 0;
						if (streak >= 2) {
							fired = next.total;
							break;
						}
					}
					await vi.advanceTimersByTimeAsync(
						INTERVAL * (readings.length + 3),
					);
					expect(exceeded).toEqual(
						fired === undefined ? [] : [fired],
					);
					if (fired !== undefined) expect(reads).toBe(expected_reads);
					clearInterval(timer);
				},
			),
			{ numRuns: 200 },
		);
	});

	it('never has two samples of the table in progress at once', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.integer({ min: 0, max: 5 }), {
					minLength: 1,
					maxLength: 8,
				}),
				async (delays) => {
					let active = 0;
					let most = 0;
					let reads = 0;
					const timer = start_tree_memory_watchdog({
						limit_bytes: LIMIT,
						root_pid: 1,
						interval_ms: INTERVAL,
						platform: 'linux',
						on_exceeded: () => {},
						read_table: () => {
							const delay =
								delays[reads++ % delays.length] * INTERVAL;
							active++;
							most = Math.max(most, active);
							return new Promise((resolve) =>
								setTimeout(() => {
									active--;
									resolve(sample_of(0));
								}, delay),
							);
						},
					});
					await vi.advanceTimersByTimeAsync(INTERVAL * 40);
					expect(most).toBe(1);
					expect(reads).toBeGreaterThan(0);
					clearInterval(timer);
				},
			),
			{ numRuns: 60 },
		);
	});

	it('does nothing without a limit or off Linux', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(0, -1, -1e9),
				fc.constantFrom(
					'darwin',
					'win32',
					'freebsd',
					'linux',
				) as fc.Arbitrary<NodeJS.Platform>,
				async (limit_bytes, platform) => {
					const read_table = vi.fn(async () => sample_of(1e12));
					const timer = start_tree_memory_watchdog({
						limit_bytes,
						platform,
						on_exceeded: () => {
							throw new Error('must not fire');
						},
						read_table,
					});
					const off_linux = start_tree_memory_watchdog({
						limit_bytes: LIMIT,
						platform: platform === 'linux' ? 'darwin' : platform,
						on_exceeded: () => {
							throw new Error('must not fire');
						},
						read_table,
					});
					await vi.advanceTimersByTimeAsync(300_000);
					expect(timer).toBeUndefined();
					expect(off_linux).toBeUndefined();
					expect(read_table).not.toHaveBeenCalled();
				},
			),
			{ numRuns: 30 },
		);
	});
});
