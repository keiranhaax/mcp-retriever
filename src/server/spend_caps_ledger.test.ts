import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	get_spend_snapshot,
	record_spend,
	reserve_job_spend,
	reset_spend_ledger,
	spend_cap_reached,
} from './spend_caps.js';

// Fails only the ledger's own temp-file writes and renames, never the
// test's. A full disk refuses writes; a read-only directory refuses
// both. (The result directory is reset to 0700 on every use, so chmod
// cannot stand in for it.)
const disk = vi.hoisted(() => ({ full: false, read_only: false }));
const refused = (code: string) =>
	Object.assign(new Error(code), { code });
vi.mock('node:fs', async (original) => {
	const actual = await original<typeof import('node:fs')>();
	return {
		...actual,
		writeFileSync: (
			...args: Parameters<typeof actual.writeFileSync>
		) => {
			if (String(args[0]).endsWith('.tmp')) {
				if (disk.read_only) throw refused('EACCES');
				if (disk.full) throw refused('ENOSPC');
			}
			return actual.writeFileSync(...args);
		},
		renameSync: (...args: Parameters<typeof actual.renameSync>) => {
			if (disk.read_only) throw refused('EACCES');
			return actual.renameSync(...args);
		},
	};
});

let directory: string;
const ledger = () => join(directory, 'spend-ledger.json');
const read_ledger = () => JSON.parse(readFileSync(ledger(), 'utf8'));
const noon = new Date('2026-10-01T12:00:00.000Z');
const totals = (usd: number) => ({
	day: { period: '2026-10-01', usd, credits: 0 },
	month: { period: '2026-10', usd, credits: 0 },
});
const day_usd = (account: string) => {
	const snapshot = get_spend_snapshot(noon);
	return snapshot.enabled
		? snapshot.accounts[account]?.day.usd
		: undefined;
};
const kept_files = () =>
	readdirSync(directory).filter((name) =>
		name.startsWith('spend-ledger.json.malformed-'),
	);

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-ledger-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	disk.full = false;
	disk.read_only = false;
	reset_spend_ledger();
});

afterEach(() => {
	disk.full = false;
	reset_spend_ledger();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

describe('a failed ledger write', () => {
	it('keeps the in-process totals authoritative over the stale file', () => {
		record_spend('exa', { usd: 0.4 }, { now: noon });
		disk.full = true;
		record_spend('exa', { usd: 0.4 }, { now: noon });
		record_spend('exa', { usd: 0.4 }, { now: noon });
		// The file still says 0.4; this process has spent 1.2.
		expect(read_ledger().providers.exa.day.usd).toBe(0.4);
		expect(day_usd('exa')).toBeCloseTo(1.2);
		expect(spend_cap_reached('exa', noon)).toMatchObject({
			account: 'exa',
		});
		expect(console.warn).toHaveBeenCalledWith(
			'Spend ledger write failed (ENOSPC)',
		);
		// Once the disk has room again the combined figure is written.
		disk.full = false;
		record_spend('exa', { usd: 0.1 }, { now: noon });
		expect(read_ledger().providers.exa.day.usd).toBeCloseTo(1.3);
	});

	it('keeps the larger figure per provider and period when another process wrote meanwhile', () => {
		record_spend('exa', { usd: 0.2 }, { now: noon });
		record_spend('tavily', { credits: 3 }, { now: noon });
		disk.full = true;
		record_spend('exa', { usd: 0.3 }, { now: noon });
		// Another process sharing the directory records its own spend.
		writeFileSync(
			ledger(),
			JSON.stringify({
				version: 1,
				providers: {
					exa: totals(0.4),
					tavily: {
						day: { period: '2026-10-01', usd: 0, credits: 7 },
						month: { period: '2026-10', usd: 0, credits: 7 },
					},
					exa_answer: totals(0.05),
				},
				jobs: [],
			}),
		);
		const snapshot = get_spend_snapshot(noon);
		expect(snapshot).toMatchObject({
			accounts: {
				// exa 0.5 here beats 0.4 there; exa_answer only exists there.
				exa: {
					providers: ['exa', 'exa_answer'],
					day: { usd: 0.55 },
				},
				tavily: { day: { credits: 7 } },
			},
		});
		disk.full = false;
		record_spend('exa', { usd: 0.1 }, { now: noon });
		expect(read_ledger().providers).toMatchObject({
			exa: { day: { usd: 0.6 } },
			exa_answer: { day: { usd: 0.05 } },
			tavily: { day: { credits: 7 } },
		});
	});

	it('keeps a job reservation this process released while the file still holds it', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=10');
		reserve_job_spend('firecrawl_agent', 'job', { credits: 8 }, noon);
		disk.full = true;
		record_spend(
			'firecrawl_agent',
			{ credits: 2 },
			{ job_id: 'job', terminal: true, now: noon },
		);
		// Released in process: 2 spent, nothing reserved, although the
		// file still holds the 8-credit bound.
		expect(read_ledger().jobs[0].reserved.credits).toBe(8);
		expect(get_spend_snapshot(noon)).toMatchObject({
			accounts: {
				firecrawl: {
					day: { credits: 2, reserved_credits: 0 },
				},
			},
		});
	});

	it('says in the status snapshot whether the last write reached the disk', () => {
		expect(get_spend_snapshot(noon)).toMatchObject({
			ledger: {
				last_write_ok: null,
				last_write_at: null,
				last_write_error: null,
			},
		});
		record_spend('exa', { usd: 0.1 }, { now: noon });
		expect(get_spend_snapshot(noon)).toMatchObject({
			ledger: { last_write_ok: true, last_write_error: null },
		});
		disk.full = true;
		record_spend('exa', { usd: 0.1 }, { now: noon });
		const failed = get_spend_snapshot(noon);
		expect(failed).toMatchObject({
			ledger: { last_write_ok: false, last_write_error: 'ENOSPC' },
		});
		expect(
			failed.enabled &&
				Number.isFinite(Date.parse(failed.ledger.last_write_at!)),
		).toBe(true);
		expect(JSON.stringify(failed)).not.toContain(directory);
	});

	it('never throws from recording', () => {
		disk.full = true;
		expect(() =>
			record_spend('exa', { usd: 0.5 }, { now: noon }),
		).not.toThrow();
		expect(existsSync(ledger())).toBe(false);
		expect(day_usd('exa')).toBe(0.5);
	});
});

describe('a malformed ledger', () => {
	it('keeps the totals before a cut-off write and refuses past the cap', () => {
		writeFileSync(
			ledger(),
			'{"version":1,"providers":{"exa":{"day":{"period":"2026-10-01","usd":0.95,"credits":0},"month":{"period":"2026-10","usd":0.95,"credits":0}}},"jobs":[',
		);
		// A fresh process: nothing in memory.
		reset_spend_ledger();
		expect(day_usd('exa')).toBe(0.95);
		record_spend('exa', { usd: 0.1 }, { now: noon });
		expect(spend_cap_reached('exa', noon)).toMatchObject({
			account: 'exa',
		});
		expect(read_ledger().providers.exa.day.usd).toBeCloseTo(1.05);
	});

	it('moves the damaged file aside with a timestamp before writing a new one, and names it', () => {
		const damaged =
			'{"version":1,"providers":{"exa":{"day":{"period":"2026-10-01","usd":0.3,"credits":0},"month":{"period":"2026-10","usd":0.3';
		writeFileSync(ledger(), damaged);
		record_spend('exa', { usd: 0.1 }, { now: noon });
		const kept = kept_files();
		expect(kept).toHaveLength(1);
		expect(kept[0]).toMatch(
			/^spend-ledger\.json\.malformed-\d{8}T\d{9}Z$/,
		);
		expect(readFileSync(join(directory, kept[0]), 'utf8')).toBe(
			damaged,
		);
		expect(console.warn).toHaveBeenCalledWith(
			`Spend ledger parse failed (malformed); moved it to ${kept[0]} and kept the totals before the damage`,
		);
		// The day bucket was whole; the month bucket was cut inside it,
		// so it keeps only what came before the cut.
		expect(read_ledger().providers.exa).toEqual({
			day: { period: '2026-10-01', usd: 0.4, credits: 0 },
			month: { period: '2026-10', usd: 0.1, credits: 0 },
		});
	});

	it('starts afresh from an unreadable file, still keeping it', () => {
		writeFileSync(ledger(), '');
		record_spend('exa', { usd: 0.2 }, { now: noon });
		const kept = kept_files();
		expect(kept).toHaveLength(1);
		expect(console.warn).toHaveBeenCalledWith(
			`Spend ledger parse failed (malformed); moved it to ${kept[0]}; nothing in it could be read`,
		);
		expect(read_ledger().providers.exa.day.usd).toBe(0.2);
	});

	it('leaves a file it cannot move in place, unwritten, and says so once', () => {
		record_spend('exa', { usd: 0.5 }, { now: noon });
		writeFileSync(ledger(), '{"version":1,"providers":{"exa":');
		disk.read_only = true;
		record_spend('exa', { usd: 0.25 }, { now: noon });
		record_spend('exa', { usd: 0.25 }, { now: noon });
		expect(readFileSync(ledger(), 'utf8')).toBe(
			'{"version":1,"providers":{"exa":',
		);
		expect(kept_files()).toEqual([]);
		expect(day_usd('exa')).toBe(1);
		expect(spend_cap_reached('exa', noon)).toMatchObject({
			spent: 1,
		});
		expect(
			vi
				.mocked(console.warn)
				.mock.calls.filter(([text]) =>
					String(text).includes('malformed'),
				),
		).toEqual([['Spend ledger parse failed (malformed)']]);
	});

	it('combines what it can read with the totals this process holds', () => {
		record_spend('exa', { usd: 0.5 }, { now: noon });
		writeFileSync(ledger(), '{"version":1,"providers":{"exa":');
		expect(day_usd('exa')).toBe(0.5);
		expect(kept_files()).toHaveLength(1);
		expect(read_ledger().providers.exa.day.usd).toBe(0.5);
	});
});
