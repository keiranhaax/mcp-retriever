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

const MiB = 1024 * 1024;

describe('parse_tree_rss_limit', () => {
	const digits = fc.string({
		unit: fc.constantFrom('0', '1', '5', '9'),
		minLength: 0,
		maxLength: 22,
	});
	const raw = fc.oneof(
		fc.constant(undefined),
		digits,
		fc.constantFrom(
			'',
			' 5',
			'5 ',
			'+5',
			'-1',
			'1.5',
			'1e3',
			'0x10',
			'٣',
			'1048576',
			'1048577',
			'0',
			'007',
		),
	);

	// TESTED against an independent BigInt oracle over random digit
	// strings (0 to 22 digits, leading zeros, none), blanks, signs,
	// exponents, hex and non-ASCII digits: unset means off (0); a
	// string of ASCII digits worth at most 1048576 gives that many MiB,
	// exactly; anything else throws. The result is therefore always a
	// whole number of MiB between 0 and 1 TiB.
	it('is off when unset, exact when valid and an error otherwise', () => {
		fc.assert(
			fc.property(raw, (text) => {
				if (text === undefined) {
					expect(parse_tree_rss_limit(text)).toBe(0);
					return;
				}
				const valid =
					/^[0-9]+$/.test(text) && BigInt(text) <= 1_048_576n;
				if (valid) {
					const bytes = parse_tree_rss_limit(text);
					expect(BigInt(bytes)).toBe(BigInt(text) * BigInt(MiB));
					expect(bytes % MiB).toBe(0);
					expect(Number.isSafeInteger(bytes)).toBe(true);
				} else {
					expect(() => parse_tree_rss_limit(text)).toThrow(
						/GUARD_MAX_TREE_RSS_MB/,
					);
				}
			}),
			{ numRuns: 1000 },
		);
	});
});

describe('parse_proc_status', () => {
	// Lines that /proc/<pid>/status holds besides the two fields read,
	// including look-alikes that must not be mistaken for them.
	const other_line = fc.constantFrom(
		'Name:\tnode',
		'Name:\tPPid: 99',
		'Name:\tVmRSS: 99 kB',
		'State:\tS (sleeping)',
		'Tgid:\t42',
		'Pid:\t42',
		'TracerPid:\t0',
		'VmSize:\t  123456 kB',
		'VmHWM:\t    9999 kB',
		'RssAnon:\t     777 kB',
		'RssFile:\t     555 kB',
		'Threads:\t11',
	);
	const spacing = fc.constantFrom('\t', ' ', '\t  ', '        ');

	// TESTED over random parent ids (0 to 4194304) and sizes (0 to
	// 2^31 kB), with and without a VmRSS line (kernel threads have
	// none), look-alike lines in any position, and varying blanks: the
	// parent is read from the PPid line only, the size from the VmRSS
	// line only (in bytes, as kB * 1024), a missing size is 0 and a
	// missing parent gives nothing.
	it('reads the parent and the resident size from their own lines', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 4_194_304 }),
				fc.integer({ min: 0, max: 4_194_304 }),
				fc.option(fc.integer({ min: 0, max: 2 ** 31 }), {
					nil: undefined,
				}),
				fc.array(other_line, { maxLength: 8 }),
				fc.array(other_line, { maxLength: 8 }),
				spacing,
				spacing,
				(pid, ppid, rss_kb, before, after, space_a, space_b) => {
					const lines: string[] = [...before];
					lines.push('PPid:' + space_a + String(ppid));
					if (rss_kb !== undefined)
						lines.push('VmRSS:' + space_b + String(rss_kb) + ' kB');
					lines.push(...after);
					const sample = parse_proc_status(
						pid,
						lines.join('\n') + '\n',
					);
					expect(sample).toEqual({
						pid,
						ppid,
						rss_bytes: (rss_kb ?? 0) * 1024,
					});
					// Without its PPid line the text is not a process.
					expect(
						parse_proc_status(
							pid,
							lines
								.filter((line) => !line.startsWith('PPid:'))
								.join('\n'),
						),
					).toBeUndefined();
				},
			),
			{ numRuns: 300 },
		);
	});
});

describe('tree_rss_bytes', () => {
	// Random process tables of up to 14 processes with unique ids from
	// 1 to 20. Parents are drawn from 0 to 20 as well, so tables
	// contain orphans, self-parented processes and cycles.
	const table = fc.uniqueArray(
		fc.record({
			pid: fc.integer({ min: 1, max: 20 }),
			ppid: fc.integer({ min: 0, max: 20 }),
			rss_bytes: fc.integer({ min: 0, max: 5_000_000_000 }),
		}),
		{ selector: (sample) => sample.pid, maxLength: 14 },
	);

	const reachable = (root: number, samples: ProcessSample[]) => {
		// Independent oracle: iterate to a fixed point on the set.
		const set = new Set<number>(
			samples.some((sample) => sample.pid === root) ? [root] : [],
		);
		let grew = true;
		while (grew) {
			grew = false;
			for (const sample of samples)
				if (!set.has(sample.pid) && set.has(sample.ppid)) {
					set.add(sample.pid);
					grew = true;
				}
		}
		return set;
	};

	// TESTED against a fixed-point oracle over random tables (orphans,
	// self-parents, cycles included), any root (present or not):
	//  1. the total is exactly the sum of the sizes of the root and the
	//     processes reachable from it, each counted once, so the walk
	//     also terminates on a cycle;
	//  2. a root that is not in the table has an empty tree;
	//  3. the total never exceeds the sum of the whole table, and adding
	//     an unrelated process changes nothing.
	it('sums the root and its descendants once, whatever the table', () => {
		fc.assert(
			fc.property(
				table,
				fc.integer({ min: 0, max: 22 }),
				(samples, root) => {
					const set = reachable(root, samples);
					const expected = samples
						.filter((sample) => set.has(sample.pid))
						.reduce((sum, sample) => sum + sample.rss_bytes, 0);
					const total = tree_rss_bytes(root, samples);
					expect(total).toBe(expected);
					if (!samples.some((sample) => sample.pid === root))
						expect(total).toBe(0);
					expect(total).toBeLessThanOrEqual(
						samples.reduce(
							(sum, sample) => sum + sample.rss_bytes,
							0,
						),
					);
					const stranger: ProcessSample = {
						pid: 99,
						ppid: 98,
						rss_bytes: 12345,
					};
					expect(tree_rss_bytes(root, [...samples, stranger])).toBe(
						expected,
					);
				},
			),
			{ numRuns: 1000 },
		);
	});

	// TESTED: a table that lists a process id twice (a process read
	// twice during a fork) counts it once, whichever entry is read.
	it('counts a process listed twice once', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 1000 }),
				fc.integer({ min: 0, max: 1000 }),
				(first, second) => {
					const samples: ProcessSample[] = [
						{ pid: 1, ppid: 0, rss_bytes: first },
						{ pid: 1, ppid: 0, rss_bytes: second },
						{ pid: 2, ppid: 1, rss_bytes: 7 },
					];
					const total = tree_rss_bytes(1, samples);
					expect([first + 7, second + 7]).toContain(total);
				},
			),
			{ numRuns: 100 },
		);
	});
});

describe('start_tree_memory_watchdog', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const LIMIT = 1000;
	const INTERVAL = 100;
	const table_of = (total: number): ProcessSample[] => [
		{ pid: 1, ppid: 0, rss_bytes: total },
	];

	// TESTED over the enumerated cases: a zero or negative limit, and
	// every platform name other than linux (9 names) with a positive
	// limit, start nothing: no timer is created and the reader is not
	// called.
	it('is off, and creates no timer, unless the limit is positive on linux', async () => {
		const read_table = vi.fn(async () => table_of(10 * LIMIT));
		const on_exceeded = vi.fn();
		for (const limit of [0, -1, -1_000_000])
			expect(
				start_tree_memory_watchdog({
					limit_bytes: limit,
					on_exceeded,
					read_table,
					interval_ms: INTERVAL,
					platform: 'linux',
				}),
			).toBeUndefined();
		for (const platform of [
			'darwin',
			'win32',
			'freebsd',
			'openbsd',
			'sunos',
			'aix',
			'android',
			'cygwin',
			'netbsd',
		] as const)
			expect(
				start_tree_memory_watchdog({
					limit_bytes: LIMIT,
					on_exceeded,
					read_table,
					interval_ms: INTERVAL,
					platform,
				}),
			).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(10 * INTERVAL);
		expect(read_table).not.toHaveBeenCalled();
		expect(on_exceeded).not.toHaveBeenCalled();
	});

	// TESTED against a streak model over random sequences of 0 to 14
	// samples, each below the limit, above it, or unreadable (the
	// reader throws). One sample at the limit counts as below ("above"
	// is strictly greater). Invariants:
	//  1. the callback fires exactly once, at the second consecutive
	//     sample above the limit, with that sample's total;
	//  2. an isolated high sample, and an unreadable sample between two
	//     high ones, never fire it;
	//  3. after firing the timer is gone and the table is never read
	//     again; before it, the timer is exactly one, unref'd.
	it('fires once, after two consecutive high samples, and then stops', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.constantFrom('low', 'edge', 'high', 'error'), {
					maxLength: 14,
				}),
				async (events) => {
					const totals: number[] = [];
					let index = 0;
					const read_table = vi.fn(async () => {
						const event = events[index++];
						if (event === 'error') throw new Error('unreadable');
						const total =
							event === 'high'
								? LIMIT + 1 + index
								: event === 'edge'
									? LIMIT
									: 1;
						totals.push(total);
						return table_of(total);
					});
					const on_exceeded = vi.fn();
					const timer = start_tree_memory_watchdog({
						limit_bytes: LIMIT,
						on_exceeded,
						read_table,
						interval_ms: INTERVAL,
						platform: 'linux',
						root_pid: 1,
					});
					expect(timer).toBeDefined();
					expect(timer!.hasRef()).toBe(false);
					expect(vi.getTimerCount()).toBe(1);

					let streak = 0;
					let fired_at = -1;
					events.forEach((event, position) => {
						if (fired_at >= 0) return;
						streak = event === 'high' ? streak + 1 : 0;
						if (streak >= 2) fired_at = position;
					});
					for (let tick = 0; tick < events.length + 3; tick++)
						await vi.advanceTimersByTimeAsync(INTERVAL);
					if (fired_at >= 0) {
						expect(on_exceeded).toHaveBeenCalledTimes(1);
						expect(on_exceeded).toHaveBeenCalledWith(
							LIMIT + 1 + (fired_at + 1),
						);
						expect(read_table).toHaveBeenCalledTimes(fired_at + 1);
						expect(vi.getTimerCount()).toBe(0);
					} else {
						expect(on_exceeded).not.toHaveBeenCalled();
						// When the events run out the reader keeps returning a
						// small total, which is below the limit.
						expect(vi.getTimerCount()).toBe(1);
						clearInterval(timer);
					}
				},
			),
			{ numRuns: 100 },
		);
	});

	// TESTED over random reader latencies of 0 to 5 intervals, 20
	// intervals long: samples never overlap (at most one read is in
	// flight, because a tick that finds a sample running is skipped),
	// and a reader faster than the interval is read on every tick.
	it('never samples concurrently and samples every tick when the reader is fast', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.integer({ min: 0, max: 5 * INTERVAL }), {
					minLength: 1,
					maxLength: 20,
				}),
				async (latencies) => {
					let in_flight = 0;
					let peak = 0;
					let reads = 0;
					const read_table = async () => {
						const latency = latencies[reads++ % latencies.length];
						in_flight++;
						peak = Math.max(peak, in_flight);
						await new Promise((done) => setTimeout(done, latency));
						in_flight--;
						return table_of(1);
					};
					const timer = start_tree_memory_watchdog({
						limit_bytes: LIMIT,
						on_exceeded: vi.fn(),
						read_table,
						interval_ms: INTERVAL,
						platform: 'linux',
						root_pid: 1,
					});
					for (let tick = 0; tick < 20; tick++)
						await vi.advanceTimersByTimeAsync(INTERVAL);
					clearInterval(timer);
					await vi.advanceTimersByTimeAsync(10 * INTERVAL);
					expect(peak).toBe(1);
					if (latencies.every((latency) => latency < INTERVAL))
						expect(reads).toBe(20);
				},
			),
			{ numRuns: 40 },
		);
	});
});
