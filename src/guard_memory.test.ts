import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	parse_proc_status,
	parse_tree_rss_limit,
	read_proc_table,
	start_tree_memory_watchdog,
	tree_rss_bytes,
	type ProcessSample,
} from './guard_memory.js';

const MiB = 1024 * 1024;

describe('GUARD_MAX_TREE_RSS_MB', () => {
	it('is off when unset or 0', () => {
		expect(parse_tree_rss_limit(undefined)).toBe(0);
		expect(parse_tree_rss_limit('0')).toBe(0);
	});

	it('takes a whole number of MiB', () => {
		expect(parse_tree_rss_limit('1024')).toBe(1024 * MiB);
		for (const raw of ['', '-1', '1.5', '1e3', 'lots', '1048577'])
			expect(() => parse_tree_rss_limit(raw), raw).toThrow(
				/GUARD_MAX_TREE_RSS_MB/,
			);
	});
});

describe('process table', () => {
	it('reads the parent and resident size from /proc status', () => {
		const status =
			'Name:\tnode\nState:\tS (sleeping)\nPid:\t42\nPPid:\t7\n' +
			'VmPeak:\t  900000 kB\nVmRSS:\t   81234 kB\nThreads:\t11\n';
		expect(parse_proc_status(42, status)).toEqual({
			pid: 42,
			ppid: 7,
			rss_bytes: 81_234 * 1024,
		});
		// Kernel threads have no VmRSS line.
		expect(
			parse_proc_status(2, 'Name:\tkthreadd\nPid:\t2\nPPid:\t0\n'),
		).toEqual({ pid: 2, ppid: 0, rss_bytes: 0 });
		expect(parse_proc_status(3, 'garbage')).toBeUndefined();
	});

	it('sums the root and every descendant, nothing else', () => {
		const table: ProcessSample[] = [
			{ pid: 1, ppid: 0, rss_bytes: 1000 },
			{ pid: 10, ppid: 1, rss_bytes: 79 },
			{ pid: 11, ppid: 10, rss_bytes: 140 },
			{ pid: 12, ppid: 11, rss_bytes: 106 },
			{ pid: 13, ppid: 10, rss_bytes: 5 },
			{ pid: 20, ppid: 1, rss_bytes: 500 },
		];
		expect(tree_rss_bytes(10, table)).toBe(79 + 140 + 106 + 5);
		expect(tree_rss_bytes(11, table)).toBe(140 + 106);
		expect(tree_rss_bytes(99, table)).toBe(0);
	});

	it.runIf(process.platform === 'linux')(
		'finds a real child process under this one',
		async () => {
			const child = spawn(
				process.execPath,
				['-e', 'setTimeout(() => {}, 10_000)'],
				{ stdio: 'ignore' },
			);
			try {
				await once(child, 'spawn');
				const table = await read_proc_table();
				const own = table.find((row) => row.pid === process.pid);
				const found = table.find((row) => row.pid === child.pid);
				expect(own?.rss_bytes).toBeGreaterThan(0);
				expect(found?.ppid).toBe(process.pid);
				expect(tree_rss_bytes(process.pid, table)).toBeGreaterThan(
					own!.rss_bytes,
				);
			} finally {
				child.kill('SIGKILL');
			}
		},
	);
});

describe('tree memory watchdog', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	// A reader that reports a guard (pid 10) whose tree holds the given
	// totals in turn; an Error entry makes that sample fail.
	const reader = (totals: Array<number | Error>) => {
		let calls = 0;
		const read_table = async (): Promise<ProcessSample[]> => {
			const next = totals[Math.min(calls++, totals.length - 1)];
			if (next instanceof Error) throw next;
			return [
				{ pid: 10, ppid: 1, rss_bytes: next / 2 },
				{ pid: 11, ppid: 10, rss_bytes: next / 2 },
				{ pid: 30, ppid: 1, rss_bytes: 10 * next },
			];
		};
		return { read_table, calls: () => calls };
	};

	it('acts once, after two consecutive samples above the limit', async () => {
		vi.useFakeTimers();
		const source = reader([300, 100, 300, 400, 400]);
		const exceeded: number[] = [];
		start_tree_memory_watchdog({
			limit_bytes: 200,
			root_pid: 10,
			platform: 'linux',
			read_table: source.read_table,
			on_exceeded: (total) => exceeded.push(total),
		});
		await vi.advanceTimersByTimeAsync(29_999);
		expect(source.calls()).toBe(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(source.calls()).toBe(1);
		// 300, 100, 300: the low sample restarts the run.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(source.calls()).toBe(3);
		expect(exceeded).toEqual([]);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(exceeded).toEqual([400]);
		// It stops sampling once it has acted.
		await vi.advanceTimersByTimeAsync(120_000);
		expect(source.calls()).toBe(4);
		expect(exceeded).toEqual([400]);
	});

	it('does not count an unreadable sample as a high one', async () => {
		vi.useFakeTimers();
		const source = reader([300, new Error('EACCES'), 300, 300]);
		const exceeded: number[] = [];
		start_tree_memory_watchdog({
			limit_bytes: 200,
			root_pid: 10,
			platform: 'linux',
			read_table: source.read_table,
			on_exceeded: (total) => exceeded.push(total),
		});
		await vi.advanceTimersByTimeAsync(90_000);
		expect(exceeded).toEqual([]);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(exceeded).toEqual([300]);
	});

	it('stays off without a limit or outside Linux', async () => {
		vi.useFakeTimers();
		const source = reader([10_000]);
		const on_exceeded = vi.fn();
		expect(
			start_tree_memory_watchdog({
				limit_bytes: 0,
				platform: 'linux',
				read_table: source.read_table,
				on_exceeded,
			}),
		).toBeUndefined();
		expect(
			start_tree_memory_watchdog({
				limit_bytes: 1,
				platform: 'darwin',
				read_table: source.read_table,
				on_exceeded,
			}),
		).toBeUndefined();
		await vi.advanceTimersByTimeAsync(300_000);
		expect(source.calls()).toBe(0);
		expect(on_exceeded).not.toHaveBeenCalled();
	});

	it('never keeps the process alive', () => {
		const timer = start_tree_memory_watchdog({
			limit_bytes: 1,
			platform: 'linux',
			read_table: async () => [],
			on_exceeded: () => {},
		});
		try {
			expect(timer).toBeDefined();
			expect(timer!.hasRef()).toBe(false);
		} finally {
			clearInterval(timer);
		}
	});
});
