import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Opt-in watchdog for the whole process tree. PM2's
 * max_memory_restart sees only the process it started, the guard; the
 * proxy and the stdio server beneath it are invisible to it. With
 * GUARD_MAX_TREE_RSS_MB set, the guard samples the resident memory of
 * itself and every descendant from /proc and shuts the tree down when
 * the total stays above the limit, so the supervisor restarts it.
 */

/** One process as /proc reports it. */
export interface ProcessSample {
	pid: number;
	ppid: number;
	rss_bytes: number;
}

export type ProcessTableReader = () => Promise<ProcessSample[]>;

const MiB = 1024 * 1024;

/** GUARD_MAX_TREE_RSS_MB in bytes; 0 (off) when unset or 0. */
export const parse_tree_rss_limit = (
	raw: string | undefined,
): number => {
	if (raw === undefined) return 0;
	const limit_mb = Number(raw);
	if (!/^\d+$/.test(raw) || limit_mb > 1_048_576) {
		throw new Error(
			'guard: GUARD_MAX_TREE_RSS_MB must be 0 (off) or a whole number of MiB no greater than 1048576',
		);
	}
	return limit_mb * MiB;
};

/** Parent and resident size from a /proc/<pid>/status text. */
export const parse_proc_status = (
	pid: number,
	status: string,
): ProcessSample | undefined => {
	const ppid = /^PPid:\s*(\d+)\s*$/m.exec(status);
	if (!ppid) return undefined;
	// Kernel threads have no VmRSS line.
	const rss = /^VmRSS:\s*(\d+) kB\s*$/m.exec(status);
	return {
		pid,
		ppid: Number(ppid[1]),
		rss_bytes: rss ? Number(rss[1]) * 1024 : 0,
	};
};

/** Every process the caller may read under a Linux /proc. */
export const read_proc_table = async (
	proc = '/proc',
): Promise<ProcessSample[]> => {
	const samples = await Promise.all(
		(await readdir(proc))
			.filter((name) => /^\d+$/.test(name))
			.map(async (name) => {
				try {
					return parse_proc_status(
						Number(name),
						await readFile(join(proc, name, 'status'), 'utf8'),
					);
				} catch {
					// Gone between the listing and the read.
					return undefined;
				}
			}),
	);
	return samples.filter(
		(sample): sample is ProcessSample => sample !== undefined,
	);
};

/** Resident bytes of root_pid and all of its descendants. */
export const tree_rss_bytes = (
	root_pid: number,
	samples: readonly ProcessSample[],
): number => {
	const children = new Map<number, ProcessSample[]>();
	for (const sample of samples) {
		const siblings = children.get(sample.ppid) ?? [];
		siblings.push(sample);
		children.set(sample.ppid, siblings);
	}
	const pending = samples.filter((sample) => sample.pid === root_pid);
	const seen = new Set<number>();
	let total = 0;
	for (let sample = pending.pop(); sample; sample = pending.pop()) {
		if (seen.has(sample.pid)) continue;
		seen.add(sample.pid);
		total += sample.rss_bytes;
		pending.push(...(children.get(sample.pid) ?? []));
	}
	return total;
};

export interface TreeMemoryWatchdog {
	limit_bytes: number;
	/** Runs once, after two consecutive samples above the limit. */
	on_exceeded: (total_bytes: number) => void;
	root_pid?: number;
	interval_ms?: number;
	read_table?: ProcessTableReader;
	platform?: NodeJS.Platform;
}

/**
 * Samples the tree every interval_ms. Off, and silent, with a zero
 * limit or outside Linux. The timer never keeps the process alive.
 * Returns the timer, or undefined when off.
 */
export const start_tree_memory_watchdog = ({
	limit_bytes,
	on_exceeded,
	root_pid = process.pid,
	interval_ms = 30_000,
	read_table = read_proc_table,
	platform = process.platform,
}: TreeMemoryWatchdog): NodeJS.Timeout | undefined => {
	if (limit_bytes <= 0 || platform !== 'linux') return undefined;
	let high = 0;
	let sampling = false;
	const sample = async () => {
		let total: number;
		try {
			total = tree_rss_bytes(root_pid, await read_table());
		} catch {
			// An unreadable sample proves nothing either way.
			high = 0;
			return;
		}
		high = total > limit_bytes ? high + 1 : 0;
		if (high < 2) return;
		clearInterval(timer);
		on_exceeded(total);
	};
	const timer = setInterval(() => {
		if (sampling) return;
		sampling = true;
		void sample().finally(() => {
			sampling = false;
		});
	}, interval_ms);
	timer.unref();
	return timer;
};
