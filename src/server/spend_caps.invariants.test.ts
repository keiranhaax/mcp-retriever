import {
	mkdtempSync,
	readFileSync,
	rmSync,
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
import { PROVIDER_FAMILIES } from '../common/provider_family.js';
import {
	assert_spend_within_cap,
	get_spend_snapshot,
	note_spend_estimate,
	parse_spend_caps,
	period_reset,
	record_spend,
	reserve_job_spend,
	reserve_spend,
	reset_spend_ledger,
	SPEND_PROVIDERS,
	spend_accounts,
	spend_cap_reached,
	spend_family,
	type SpendLease,
} from './spend_caps.js';

// A switch that makes the ledger's final rename fail, as a full or
// read-only disk would; every other file call is the real one.
const disk = vi.hoisted(() => ({ rename_fails: false }));
vi.mock('node:fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs')>();
	return {
		...actual,
		renameSync: (...args: Parameters<typeof actual.renameSync>) => {
			if (disk.rename_fails)
				throw Object.assign(new Error('denied'), { code: 'EACCES' });
			return actual.renameSync(...args);
		},
	};
});

/**
 * Invariants of the spend ledger and its in-flight reservations.
 *
 * Labels used below: PROVED means an exhaustive enumeration of a
 * finite domain, TESTED means a property test or a bounded scan.
 */

let directory: string;
const noon = new Date('2026-10-01T12:00:00.000Z');

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-spend-inv-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_SPEND_CAPS', '');
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	// Only Date is faked: the reservation code reads new Date() and the
	// scenarios below must not straddle a UTC midnight.
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(noon);
	reset_spend_ledger();
});

afterEach(() => {
	reset_spend_ledger();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const fresh_ledger = () => {
	rmSync(join(directory, 'spend-ledger.json'), { force: true });
	reset_spend_ledger();
};

const DAY_MS = 86_400_000;

describe('period_reset', () => {
	// TESTED, bounded scan: every UTC day from 1970-01-01 through
	// 2099-12-31 (47 482 days), at the first and the last millisecond
	// of the day. The oracle is independent of the implementation: day
	// starts are multiples of 86 400 000 ms since the epoch, and month
	// starts are the day starts whose UTC date is 1.
	it('resets at the first instant of the next UTC day and month', () => {
		const first_day = 0;
		const last_day = Date.UTC(2100, 0, 1) / DAY_MS;
		const month_starts: number[] = [];
		for (let day = first_day; day <= last_day + 31; day++)
			if (new Date(day * DAY_MS).getUTCDate() === 1)
				month_starts.push(day * DAY_MS);
		let cursor = 0;
		for (let day = first_day; day < last_day; day++) {
			const start = day * DAY_MS;
			while (month_starts[cursor] <= start) cursor++;
			for (const at of [start, start + DAY_MS - 1]) {
				const now = new Date(at);
				const daily = period_reset('daily', now).getTime();
				const monthly = period_reset('monthly', now).getTime();
				if (daily !== start + DAY_MS)
					expect.fail('daily reset wrong at ' + now.toISOString());
				if (monthly !== month_starts[cursor])
					expect.fail('monthly reset wrong at ' + now.toISOString());
			}
		}
	});

	// TESTED: the ledger's period keys and the reset instants agree for
	// random instants, so a total never outlives the period it counts in.
	it('keys the period of "now" and resets into a different key', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		fc.assert(
			fc.property(
				fc.date({
					min: new Date('1970-01-01T00:00:00.000Z'),
					max: new Date('2200-12-31T23:59:59.999Z'),
					noInvalidDate: true,
				}),
				(now) => {
					const snapshot = get_spend_snapshot(now);
					if (!snapshot.enabled) throw new Error('disabled');
					const { day, month } = snapshot.accounts.exa;
					const iso = now.toISOString();
					expect(day.period).toBe(iso.slice(0, 10));
					expect(month.period).toBe(iso.slice(0, 7));
					for (const [bucket, key_length] of [
						[day, 10],
						[month, 7],
					] as const) {
						const reset = new Date(bucket.reset_at);
						expect(reset.getTime()).toBeGreaterThan(now.getTime());
						expect(reset.toISOString().slice(0, key_length)).not.toBe(
							bucket.period,
						);
						expect(
							new Date(reset.getTime() - 1)
								.toISOString()
								.slice(0, key_length),
						).toBe(bucket.period);
					}
				},
			),
			{ numRuns: 300 },
		);
	});
});

describe('accounts', () => {
	const providers = [
		...new Set<string>([...SPEND_PROVIDERS, ...PROVIDER_FAMILIES]),
	];

	// PROVED by enumeration of the whole finite domain: every cap
	// account (families and recorded keys) against every provider key
	// a tool records under. A cap blocks a provider exactly when the
	// account is the provider itself or the provider's family; a cap on
	// one family never blocks a provider of another family.
	it('matches a cap to a provider only by its own key or its family', () => {
		for (const account of spend_accounts()) {
			vi.stubEnv('RETRIEVER_SPEND_CAPS', account + ':daily:usd=0');
			for (const provider of providers) {
				const blocked = spend_cap_reached(provider) !== undefined;
				const expected =
					provider === account || spend_family(provider) === account;
				if (blocked !== expected)
					expect.fail(
						'cap on ' + account + ' vs provider ' + provider,
					);
			}
		}
	});

	// PROVED by enumeration: every family is itself a valid account,
	// every recorded key's family is a valid account, and the family of
	// a family is that family (so grouping is a partition).
	it('groups every recorded key into exactly one valid account', () => {
		const accounts = new Set(spend_accounts());
		for (const family of PROVIDER_FAMILIES) {
			expect(accounts.has(family)).toBe(true);
			expect(spend_family(family)).toBe(family);
		}
		for (const provider of SPEND_PROVIDERS) {
			expect(accounts.has(spend_family(provider))).toBe(true);
			expect(accounts.has(provider)).toBe(true);
			expect(spend_family(spend_family(provider))).toBe(
				spend_family(provider),
			);
		}
	});
});

describe('parse_spend_caps', () => {
	const account = fc.constantFrom(...spend_accounts());
	const period = fc.constantFrom('daily', 'monthly');
	const unit = fc.constantFrom('usd', 'credits');
	const amount = fc
		.tuple(
			fc.integer({ min: 0, max: 999_999_999 }),
			fc.option(fc.integer({ min: 0, max: 999_999 }), {
				nil: undefined,
			}),
		)
		.map(([whole, fraction]) =>
			fraction === undefined ? String(whole) : whole + '.' + fraction,
		);

	// TESTED: totality. Any text either throws an Error or yields caps
	// whose every field is valid, with no duplicate account:period:unit.
	it('never yields a malformed cap, whatever the text', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ maxLength: 80 }),
					fc.stringMatching(
						/^[a-z_]{0,12}:(daily|monthly|x):(usd|credits|y)=[0-9.a-z-]{0,14}(,[a-z_:=0-9.]{0,20})?$/,
					),
				),
				(text) => {
					let caps;
					try {
						caps = parse_spend_caps(text);
					} catch (error) {
						expect(error).toBeInstanceOf(Error);
						return;
					}
					const seen = new Set<string>();
					for (const cap of caps) {
						expect(spend_accounts()).toContain(cap.account);
						expect(['daily', 'monthly']).toContain(cap.period);
						expect(['usd', 'credits']).toContain(cap.unit);
						expect(Number.isFinite(cap.amount)).toBe(true);
						expect(cap.amount).toBeGreaterThanOrEqual(0);
						expect(cap.amount).toBeLessThanOrEqual(1_000_000_000);
						const key = cap.account + cap.period + cap.unit;
						expect(seen.has(key)).toBe(false);
						seen.add(key);
					}
				},
			),
			{ numRuns: 500 },
		);
	});

	// TESTED: every well-formed, duplicate-free list parses back to the
	// entries written, in order.
	it('reads back exactly what a well-formed list says', () => {
		fc.assert(
			fc.property(
				fc.uniqueArray(fc.tuple(account, period, unit, amount), {
					selector: ([a, p, u]) => a + p + u,
					maxLength: 6,
				}),
				(entries) => {
					const text = entries
						.map(([a, p, u, n]) => a + ':' + p + ':' + u + '=' + n)
						.join(', ');
					const caps = parse_spend_caps(text);
					expect(caps).toEqual(
						entries.map(([a, p, u, n]) => ({
							account: a,
							period: p,
							unit: u,
							amount: Number(n),
						})),
					);
				},
			),
			{ numRuns: 200 },
		);
	});
});

type Provider = 'firecrawl' | 'exa';
type Operation =
	| {
			kind: 'plain';
			provider: Provider;
			usd: number;
			credits: number;
	  }
	| {
			kind: 'job';
			provider: Provider;
			job: string;
			usd: number;
			credits: number;
			terminal: boolean;
	  }
	| {
			kind: 'hold';
			provider: Provider;
			job: string;
			usd: number;
			credits: number;
	  }
	| { kind: 'restart' };

describe('ledger accounting', () => {
	const provider = fc.constantFrom<Provider>('firecrawl', 'exa');
	const job = fc.constantFrom('j0', 'j1', 'j2');
	const amount = fc.integer({ min: 0, max: 40 });
	const operation = fc.oneof(
		fc.record({
			kind: fc.constant<'plain'>('plain'),
			provider,
			usd: amount,
			credits: amount,
		}),
		fc.record({
			kind: fc.constant<'job'>('job'),
			provider,
			job,
			usd: amount,
			credits: amount,
			terminal: fc.boolean(),
		}),
		fc.record({
			kind: fc.constant<'hold'>('hold'),
			provider,
			job,
			usd: amount,
			credits: amount,
		}),
		fc.constant<{ kind: 'restart' }>({ kind: 'restart' }),
	);

	// TESTED against a reference model, with at most 3 jobs per
	// provider (the ledger keeps 256 job records; past that a job it
	// evicted is counted again from zero). Invariants:
	//  1. a provider's period total equals the sum of its plain usage
	//     plus, per job, the running maximum of the figures observed for
	//     that job (cumulative usage adds only increments);
	//  2. totals never decrease;
	//  3. what a started job still holds is its bound minus what it
	//     reported, never negative, and a terminal observation that
	//     reports usage releases it;
	//  4. a restart (forgetting the in-process copy) changes nothing,
	//     because the file is the record.
	it('adds job increments once and keeps holds consistent', () => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'firecrawl:daily:credits=1000000,firecrawl:daily:usd=1000000,exa:daily:usd=1000000,exa:daily:credits=1000000',
		);
		fc.assert(
			fc.property(
				fc.array(operation, { maxLength: 24 }),
				(operations: Operation[]) => {
					fresh_ledger();
					const totals = {
						firecrawl: { usd: 0, credits: 0 },
						exa: { usd: 0, credits: 0 },
					};
					const jobs = new Map<
						string,
						{
							provider: Provider;
							usd: number;
							credits: number;
							bound?: { usd: number; credits: number };
						}
					>();
					for (const op of operations) {
						const before = structuredClone(totals);
						if (op.kind === 'restart') reset_spend_ledger();
						else if (op.kind === 'plain') {
							record_spend(
								op.provider,
								{ usd: op.usd, credits: op.credits },
								{ now: noon },
							);
							totals[op.provider].usd += op.usd;
							totals[op.provider].credits += op.credits;
						} else if (op.kind === 'job') {
							record_spend(
								op.provider,
								{ usd: op.usd, credits: op.credits },
								{ job_id: op.job, terminal: op.terminal, now: noon },
							);
							const key = op.provider + ':' + op.job;
							const previous = jobs.get(key) ?? {
								provider: op.provider,
								usd: 0,
								credits: 0,
							};
							totals[op.provider].usd += Math.max(
								0,
								op.usd - previous.usd,
							);
							totals[op.provider].credits += Math.max(
								0,
								op.credits - previous.credits,
							);
							jobs.set(key, {
								provider: op.provider,
								usd: Math.max(previous.usd, op.usd),
								credits: Math.max(previous.credits, op.credits),
								// Both figures are valid numbers, so a terminal
								// observation counts as a report.
								bound: op.terminal ? undefined : previous.bound,
							});
						} else {
							reserve_job_spend(
								op.provider,
								op.job,
								{ usd: op.usd, credits: op.credits },
								noon,
							);
							if (op.usd === 0 && op.credits === 0) continue;
							const key = op.provider + ':' + op.job;
							const previous = jobs.get(key) ?? {
								provider: op.provider,
								usd: 0,
								credits: 0,
							};
							jobs.set(key, {
								...previous,
								bound: { usd: op.usd, credits: op.credits },
							});
						}
						const snapshot = get_spend_snapshot(noon);
						if (!snapshot.enabled) throw new Error('disabled');
						for (const name of ['firecrawl', 'exa'] as const) {
							const account = snapshot.accounts[name];
							const held = { usd: 0, credits: 0 };
							for (const entry of jobs.values()) {
								if (entry.provider !== name || !entry.bound) continue;
								held.usd += Math.max(0, entry.bound.usd - entry.usd);
								held.credits += Math.max(
									0,
									entry.bound.credits - entry.credits,
								);
							}
							const expected = totals[name];
							const seen = {
								usd: account?.day.usd ?? 0,
								credits: account?.day.credits ?? 0,
							};
							expect(seen).toEqual(expected);
							expect(account?.month.usd ?? 0).toBe(expected.usd);
							expect(account?.month.credits ?? 0).toBe(
								expected.credits,
							);
							expect(account?.day.reserved_usd ?? 0).toBe(held.usd);
							expect(account?.day.reserved_credits ?? 0).toBe(
								held.credits,
							);
							expect(seen.usd).toBeGreaterThanOrEqual(
								before[name].usd,
							);
							expect(seen.credits).toBeGreaterThanOrEqual(
								before[name].credits,
							);
						}
					}
				},
			),
			{ numRuns: 60 },
		);
	});
});

describe('in-flight reservations', () => {
	const CAP = 24;
	const provider = 'firecrawl_agent';

	interface Model {
		spent: number;
		pending: number[];
	}
	interface Real {
		leases: SpendLease[];
	}
	const pending_sum = (model: Model) =>
		model.pending.reduce((sum, value) => sum + value, 0);

	class Reserve implements fc.AsyncCommand<Model, Real> {
		constructor(readonly credits: number) {}
		check = () => true;
		async run(model: Model, real: Real) {
			const fits =
				model.spent + pending_sum(model) + this.credits <= CAP;
			let lease: SpendLease | undefined;
			try {
				lease = await reserve_spend(provider, {
					max_usage: { credits: this.credits },
				});
			} catch (error) {
				expect(fits).toBe(false);
				expect(error).toMatchObject({
					details: { cause: 'spend_cap', requested: this.credits },
				});
				return;
			}
			expect(fits).toBe(true);
			model.pending.push(this.credits);
			real.leases.push(lease);
		}
		toString = () => 'reserve(' + this.credits + ')';
	}
	class Release implements fc.AsyncCommand<Model, Real> {
		constructor(
			readonly index: number,
			readonly twice: boolean,
		) {}
		check = (model: Model) => model.pending.length > 0;
		async run(model: Model, real: Real) {
			const at = this.index % model.pending.length;
			const [lease] = real.leases.splice(at, 1);
			model.pending.splice(at, 1);
			lease.release();
			// A lease is released at most once, whatever the callers do.
			if (this.twice) lease.release();
		}
		toString = () =>
			'release(' + this.index + (this.twice ? ',twice' : '') + ')';
	}
	class Record implements fc.AsyncCommand<Model, Real> {
		constructor(readonly credits: number) {}
		check = () => true;
		async run(model: Model) {
			record_spend(provider, { credits: this.credits });
			model.spent += this.credits;
		}
		toString = () => 'record(' + this.credits + ')';
	}
	class Probe implements fc.AsyncCommand<Model, Real> {
		check = () => true;
		async run(model: Model) {
			const reached = model.spent + pending_sum(model) >= CAP;
			if (reached)
				expect(() => assert_spend_within_cap('firecrawl')).toThrow();
			else
				expect(() =>
					assert_spend_within_cap('firecrawl'),
				).not.toThrow();
		}
		toString = () => 'probe()';
	}

	// TESTED against a model: a call with a known bound is admitted
	// exactly when recorded spend plus every bound still held plus its
	// own bound fits the cap; a release frees exactly its own bound,
	// once; and the gate refuses new unbounded work exactly when
	// recorded plus held spend has reached the cap.
	it('admits a bound only if recorded and held spend leave room', async () => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'firecrawl:daily:credits=' + CAP,
		);
		await fc.assert(
			fc.asyncProperty(
				fc.commands(
					[
						fc
							.integer({ min: 1, max: 10 })
							.map((n) => new Reserve(n)),
						fc
							.tuple(fc.nat(8), fc.boolean())
							.map(([i, twice]) => new Release(i, twice)),
						fc.integer({ min: 1, max: 6 }).map((n) => new Record(n)),
						fc.constant(new Probe()),
					],
					{ maxCommands: 30 },
				),
				async (commands) => {
					fresh_ledger();
					const model: Model = { spent: 0, pending: [] };
					const real: Real = { leases: [] };
					try {
						await fc.asyncModelRun(() => ({ model, real }), commands);
					} finally {
						for (const lease of real.leases) lease.release();
					}
				},
			),
			{ numRuns: 100 },
		);
	});
});

describe('calls of unknown cost', () => {
	// TESTED under random interleavings (fc.scheduler) and random
	// aborts: while no call of a kind has reported a cost, at most one
	// call of that account holds a lease; every call either completes
	// or is aborted (no lost wake-up, no call left waiting); and after
	// everything has ended nothing is reserved.
	it('runs one at a time, and an abort never strands the others', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1000');
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler(),
				fc.array(fc.boolean(), { minLength: 2, maxLength: 6 }),
				async (scheduler, aborts) => {
					fresh_ledger();
					let holders = 0;
					let peak = 0;
					let completed = 0;
					let aborted = 0;
					const tasks = aborts.map(async (abort) => {
						const controller = new AbortController();
						if (abort)
							void scheduler
								.schedule(Promise.resolve())
								.then(() => controller.abort());
						let lease: SpendLease;
						try {
							lease = await reserve_spend('exa', {
								key: 'kind',
								signal: controller.signal,
							});
						} catch (error) {
							expect(error).toMatchObject({ name: 'AbortError' });
							aborted++;
							return;
						}
						holders++;
						peak = Math.max(peak, holders);
						await scheduler.schedule(Promise.resolve());
						holders--;
						// A failed call reports nothing, so no cost is learned.
						lease.release();
						completed++;
					});
					await scheduler.waitFor(Promise.all(tasks));
					expect(peak).toBeLessThanOrEqual(1);
					expect(completed + aborted).toBe(aborts.length);
					expect(holders).toBe(0);
					const next = await Promise.race([
						reserve_spend('exa', { key: 'kind' }),
						new Promise<never>((_, reject) =>
							setImmediate(() => reject(new Error('leaked probe'))),
						),
					]);
					next.release();
				},
			),
			{ numRuns: 100 },
		);
	});
});

describe('ledger file loading and estimates', () => {
	const path = () => join(directory, 'spend-ledger.json');
	const text_of = (credits: number, jobs: unknown[] = []) =>
		JSON.stringify({
			version: 1,
			providers: {
				firecrawl: {
					day: { period: '2026-10-01', usd: 0, credits },
					month: { period: '2026-10', usd: 0, credits },
				},
			},
			jobs,
		});
	const day = () => {
		const snapshot = get_spend_snapshot();
		if (!snapshot.enabled) throw new Error('caps are not configured');
		return snapshot.accounts.firecrawl.day;
	};

	// TESTED over 10 enumerated stored forms of a job's reservation
	// (absent, null, a number, text, a boolean, an array, an empty
	// object, a bad day, a bad month, a good one): the file is read
	// without throwing, the recorded total survives, and a job whose
	// reservation cannot be read is a job without one, so it holds
	// nothing; a good reservation holds its bound minus what the job
	// has reported.
	it('reads a job with an unreadable reservation as a job without one', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
		const valid = {
			usd: 0,
			credits: 5,
			day: '2026-10-01',
			month: '2026-10',
		};
		const forms: [unknown, number][] = [
			[undefined, 0],
			[null, 0],
			[5, 0],
			['text', 0],
			[true, 0],
			[[], 0],
			[{}, 0],
			[{ ...valid, day: 'yesterday' }, 0],
			[{ ...valid, month: 7 }, 0],
			[valid, 4],
		];
		for (const [reserved, held] of forms) {
			fresh_ledger();
			writeFileSync(
				path(),
				text_of(3, [
					{
						id: 'job-1',
						provider: 'firecrawl',
						usd: 0,
						credits: 1,
						reserved,
					},
				]),
			);
			const snapshot = day();
			expect(snapshot.credits, JSON.stringify(reserved)).toBe(3);
			expect(
				snapshot.reserved_credits,
				JSON.stringify(reserved),
			).toBe(held);
		}
	});

	// TESTED: while nothing is unsaved, a readable file replaces the
	// process's own copy (so a figure edited down by hand, or written
	// by another process, is what counts), and a file that cannot be
	// found leaves the process's copy in force, so caps keep applying.
	it('follows a readable file, and keeps its own copy when the file is gone', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
		record_spend('firecrawl', { credits: 3 });
		expect(day().credits).toBe(3);
		writeFileSync(path(), text_of(1));
		expect(day().credits).toBe(1);
		writeFileSync(path(), text_of(9));
		expect(day().credits).toBe(9);
		rmSync(path());
		expect(day().credits).toBe(9);
	});

	// TESTED at the edge of the window: a kind is priced at the
	// largest of its last 16 observed costs, and a call holds that
	// price while it runs. With one dear observation followed by 15
	// cheap ones the dear one is still in the window, so a running
	// call holds it and the cap (50) counts as reached; one
	// observation later the dear one has left the window and a
	// running call holds only the cheap price.
	it('prices a kind by the largest of its last 16 observations', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=50');
		const key = 'search:fixture:firecrawl';
		note_spend_estimate(key, { credits: 100 });
		for (let index = 0; index < 15; index++)
			note_spend_estimate(key, { credits: 1 });
		const dear = await reserve_spend('firecrawl', { key });
		expect(() => assert_spend_within_cap('firecrawl')).toThrow();
		dear.release();
		note_spend_estimate(key, { credits: 1 });
		const cheap = await reserve_spend('firecrawl', { key });
		expect(() => assert_spend_within_cap('firecrawl')).not.toThrow();
		cheap.release();
	});

	// TESTED over 9 enumerated stored values of a total (a good
	// number, zero, a negative, text, null, a boolean, an object, an
	// array, a number too big to be finite): anything that is not a
	// finite, non-negative number is read as zero.
	it('reads a total that is not a finite, non-negative number as zero', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
		const forms: [string, number][] = [
			['2.5', 2.5],
			['0', 0],
			['-1', 0],
			['"5"', 0],
			['null', 0],
			['true', 0],
			['{}', 0],
			['[]', 0],
			['1e999', 0],
		];
		for (const [json, expected] of forms) {
			fresh_ledger();
			writeFileSync(
				path(),
				'{"version":1,"providers":{"firecrawl":{"day":{"period":"2026-10-01","usd":0,"credits":' +
					json +
					'},"month":{"period":"2026-10","usd":0,"credits":' +
					json +
					'}}},"jobs":[]}',
			);
			expect(day().credits, json).toBe(expected);
		}
	});

	// TESTED over 8 enumerated stored forms of another provider's
	// entry (null, a number, text, a boolean, an array, an empty
	// object, no usable periods, only a day): the file is read without
	// throwing, the entry is skipped and a good entry beside it keeps
	// its total.
	it('skips provider entries that cannot be read and keeps the rest', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
		const good = {
			day: { period: '2026-10-01', usd: 0, credits: 3 },
			month: { period: '2026-10', usd: 0, credits: 3 },
		};
		for (const bad of [
			null,
			5,
			'text',
			true,
			[],
			{},
			{ day: null, month: null },
			{ day: good.day },
		]) {
			fresh_ledger();
			writeFileSync(
				path(),
				JSON.stringify({
					version: 1,
					providers: { exa: bad, firecrawl: good },
					jobs: [],
				}),
			);
			expect(day().credits, JSON.stringify(bad)).toBe(3);
		}
	});

	// TESTED at the edge: a job id of 200 characters is held, one of
	// 201 is not, both when the job is started and when it is read
	// back from the file.
	it('holds a job id of 200 characters and ignores one of 201', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
		for (const [length, held] of [
			[1, 5],
			[200, 5],
			[201, 0],
		] as const) {
			fresh_ledger();
			reserve_job_spend('firecrawl', 'j'.repeat(length), {
				credits: 5,
			});
			expect(day().reserved_credits, String(length)).toBe(held);
		}
		for (const [length, held] of [
			[200, 5],
			[201, 0],
		] as const) {
			fresh_ledger();
			writeFileSync(
				path(),
				text_of(0, [
					{
						id: 'j'.repeat(length),
						provider: 'firecrawl',
						usd: 0,
						credits: 0,
						reserved: {
							usd: 0,
							credits: 5,
							day: '2026-10-01',
							month: '2026-10',
						},
					},
				]),
			);
			expect(day().reserved_credits, 'file ' + length).toBe(held);
		}
	});

	// TESTED at the edge of the amount: a cap may be as large as
	// 1000000000 and no larger, down to its last decimal place.
	it('accepts a cap amount up to 1000000000 and refuses a larger one', () => {
		for (const [amount, accepted] of [
			['0', true],
			['1', true],
			['999999999.999999', true],
			['1000000000', true],
			['1000000000.000000', true],
			['1000000000.000001', false],
			['1000000001', false],
			['9999999999', false],
		] as const) {
			const text = 'firecrawl:daily:credits=' + amount;
			if (accepted)
				expect(parse_spend_caps(text), amount).toHaveLength(1);
			else expect(() => parse_spend_caps(text), amount).toThrow();
		}
	});

	// TESTED over 10 enumerated headers of a stored ledger (version 1
	// or not; providers present or not): only version 1 with a record
	// of providers is read; anything else is treated as a malformed
	// ledger, set aside, and contributes nothing.
	it('reads only a version 1 ledger that has providers', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
		const providers = {
			firecrawl: {
				day: { period: '2026-10-01', usd: 0, credits: 3 },
				month: { period: '2026-10', usd: 0, credits: 3 },
			},
		};
		const forms: [unknown, unknown, number][] = [
			[1, providers, 3],
			[0, providers, 0],
			[2, providers, 0],
			['1', providers, 0],
			[null, providers, 0],
			[undefined, providers, 0],
			[1, null, 0],
			[1, 5, 0],
			[1, 'text', 0],
			[1, undefined, 0],
		];
		for (const [version, body, credits] of forms) {
			fresh_ledger();
			writeFileSync(
				path(),
				JSON.stringify({ version, providers: body, jobs: [] }),
			);
			expect(
				day().credits,
				JSON.stringify([version, body === providers]),
			).toBe(credits);
		}
	});

	// TESTED: when a write fails (the final rename is made to fail),
	// the process keeps the spend it has seen and still takes in what
	// the file says: per provider and period the larger figure, and a
	// provider only one of them knows is kept. Once a write succeeds
	// again, the file is the record and replaces the copy.
	it('keeps its unsaved spend and the larger figures of the file when a write fails', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
		record_spend('firecrawl', { credits: 3 });
		expect(day().credits).toBe(3);
		disk.rename_fails = true;
		try {
			record_spend('firecrawl', { credits: 2 });
			const failed = get_spend_snapshot();
			expect(failed.enabled && failed.ledger.last_write_ok).toBe(
				false,
			);
			expect(day().credits).toBe(5);
			writeFileSync(path(), text_of(9));
			expect(day().credits).toBe(9);
			writeFileSync(
				path(),
				JSON.stringify({
					version: 1,
					providers: {
						exa: {
							day: { period: '2026-10-01', usd: 1, credits: 0 },
							month: { period: '2026-10', usd: 1, credits: 0 },
						},
					},
					jobs: [],
				}),
			);
			expect(day().credits).toBe(9);
		} finally {
			disk.rename_fails = false;
		}
		record_spend('firecrawl', { credits: 1 });
		const saved = get_spend_snapshot();
		expect(saved.enabled && saved.ledger.last_write_ok).toBe(true);
		expect(day().credits).toBe(10);
		writeFileSync(path(), text_of(2));
		expect(day().credits).toBe(2);
	});

	// TESTED: without a matching cap nothing is recorded, and a call
	// that reports no usage is ignored without a trace.
	it('records nothing without a cap or without usage, and says nothing', () => {
		record_spend('firecrawl', { credits: 5 });
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=100');
		expect(day().credits).toBe(0);
		record_spend('firecrawl', null);
		record_spend('firecrawl', undefined);
		expect(day().credits).toBe(0);
		expect(console.warn).not.toHaveBeenCalled();
	});

	// TESTED at the edge: a bound that exactly fills the cap is
	// admitted and one more is not, counting what is recorded and what
	// is held; the gate for unbounded work closes exactly when recorded
	// spend reaches the cap.
	it('admits a bound that exactly fits the cap and refuses one more', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=10');
		await expect(
			reserve_spend('firecrawl', { max_usage: { credits: 11 } }),
		).rejects.toBeDefined();
		const whole = await reserve_spend('firecrawl', {
			max_usage: { credits: 10 },
		});
		await expect(
			reserve_spend('firecrawl', { max_usage: { credits: 1 } }),
		).rejects.toBeDefined();
		whole.release();
		record_spend('firecrawl', { credits: 4 });
		await expect(
			reserve_spend('firecrawl', { max_usage: { credits: 7 } }),
		).rejects.toBeDefined();
		(
			await reserve_spend('firecrawl', { max_usage: { credits: 6 } })
		).release();
		record_spend('firecrawl', { credits: 5 });
		expect(() => assert_spend_within_cap('firecrawl')).not.toThrow();
		record_spend('firecrawl', { credits: 1 });
		expect(() => assert_spend_within_cap('firecrawl')).toThrow();
	});

	// TESTED over 11 enumerated unit counts: a call covers as many
	// units as it says only when that is a positive whole number that
	// can be counted exactly; anything else is one unit. A kind that
	// costs 10 a unit holds 10 for one unit (under the cap of 12) and
	// 20 or more for two or more (over it).
	it('treats units that are not a positive whole number as one', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=12');
		const key = 'search:fixture:firecrawl';
		note_spend_estimate(key, { credits: 10 });
		for (const [units, reached] of [
			[undefined, false],
			[1, false],
			[0, false],
			[-3, false],
			[2.5, false],
			[Number.NaN, false],
			[Number.POSITIVE_INFINITY, false],
			[2 ** 53, false],
			[2, true],
			[3, true],
			[2 ** 53 - 1, true],
		] as const) {
			const lease = await reserve_spend('firecrawl', { key, units });
			if (reached)
				expect(
					() => assert_spend_within_cap('firecrawl'),
					String(units),
				).toThrow();
			else
				expect(
					() => assert_spend_within_cap('firecrawl'),
					String(units),
				).not.toThrow();
			lease.release();
		}
	});

	// TESTED at the edge of the record cap: the ledger keeps the
	// records of the latest 256 jobs, so it holds all of them up to
	// 256 and exactly 256 after that, with the newest present and the
	// oldest gone.
	it('keeps the records of the latest 256 jobs', () => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'firecrawl:daily:credits=100000',
		);
		const stored = () =>
			(
				JSON.parse(readFileSync(path(), 'utf8')) as {
					jobs: { id: string }[];
				}
			).jobs.map((job) => job.id);
		for (let index = 0; index < 258; index++) {
			record_spend(
				'firecrawl',
				{ credits: 1 },
				{ job_id: 'job-' + index, terminal: true },
			);
			if ([254, 255, 256, 257].includes(index)) {
				const ids = stored();
				expect(ids, String(index)).toHaveLength(
					Math.min(index + 1, 256),
				);
				expect(ids.at(-1)).toBe('job-' + index);
				expect(ids.includes('job-0')).toBe(index < 256);
			}
		}
	});
});
