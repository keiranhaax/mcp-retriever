import {
	mkdtempSync,
	readdirSync,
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
import {
	get_spend_snapshot,
	parse_spend_caps,
	period_reset,
	record_spend,
	reserve_spend,
	reset_spend_ledger,
	spend_accounts,
	spend_cap_reached,
	type SpendCap,
	type SpendPeriod,
	type SpendUnit,
} from './spend_caps.js';
import { ProviderError } from '../common/types.js';

// Property tests for the optional spending caps hardened in 2684dc0
// and 70d3f50: a cap that names no account fails startup, calls in
// flight count against a cap, a job's cumulative usage is counted
// once, a damaged or unwritable ledger keeps counting, and unknown-
// cost calls do not run side by side.

let ledger_dir: string;
const saved = {
	dir: process.env.RETRIEVER_RESULT_DIR,
	caps: process.env.RETRIEVER_SPEND_CAPS,
};
const NOW = new Date(Date.UTC(2026, 10, 20, 12, 0, 0));
const BIG = '1000000000';

beforeEach(() => {
	ledger_dir = mkdtempSync(join(tmpdir(), 'retriever-spend-prop-'));
	process.env.RETRIEVER_RESULT_DIR = ledger_dir;
	process.env.RETRIEVER_SPEND_CAPS =
		'firecrawl:daily:credits=' + BIG + ',exa:daily:usd=' + BIG;
	reset_spend_ledger();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
	if (saved.dir === undefined)
		delete process.env.RETRIEVER_RESULT_DIR;
	else process.env.RETRIEVER_RESULT_DIR = saved.dir;
	if (saved.caps === undefined)
		delete process.env.RETRIEVER_SPEND_CAPS;
	else process.env.RETRIEVER_SPEND_CAPS = saved.caps;
	reset_spend_ledger();
	rmSync(ledger_dir, { recursive: true, force: true });
});

const accounts = spend_accounts();
const periods: SpendPeriod[] = ['daily', 'monthly'];
const units: SpendUnit[] = ['usd', 'credits'];
const amount_text = fc
	.tuple(
		fc.integer({ min: 0, max: 999_999_999 }),
		fc.option(fc.stringMatching(/^\d{1,6}$/), { nil: undefined }),
	)
	.map(([whole, fraction]) =>
		fraction === undefined ? String(whole) : whole + '.' + fraction,
	);
const entry = fc.record({
	account: fc.constantFrom(...accounts),
	period: fc.constantFrom(...periods),
	unit: fc.constantFrom(...units),
	amount: amount_text,
});
const distinct_entries = fc.uniqueArray(entry, {
	selector: (item) => item.account + item.period + item.unit,
	maxLength: 6,
});

describe('parse_spend_caps', () => {
	it('reads exactly what it is given, spaces and empty entries aside', () => {
		fc.assert(
			fc.property(
				distinct_entries,
				fc.constantFrom('', ' ', '\t'),
				fc.boolean(),
				(entries, space, stray_comma) => {
					const text =
						entries
							.map(
								(item) =>
									space +
									item.account +
									':' +
									item.period +
									':' +
									item.unit +
									'=' +
									item.amount +
									space,
							)
							.join(',') + (stray_comma ? ',' : '');
					const expected: SpendCap[] = entries.map((item) => ({
						account: item.account,
						period: item.period,
						unit: item.unit,
						amount: Number(item.amount),
					}));
					expect(parse_spend_caps(text)).toEqual(expected);
				},
			),
			{ numRuns: 200 },
		);
	});

	it('fails startup for an account no tool records spend under', () => {
		// 2684dc0: a cap on tavily_extract would otherwise never match.
		fc.assert(
			fc.property(
				fc
					.stringMatching(/^[a-z0-9_]{1,64}$/)
					.filter((name) => !accounts.includes(name)),
				fc.constantFrom(...periods),
				fc.constantFrom(...units),
				(account, period, unit) => {
					expect(() =>
						parse_spend_caps(
							account + ':' + period + ':' + unit + '=5',
						),
					).toThrow(/Invalid RETRIEVER_SPEND_CAPS/);
				},
			),
			{ numRuns: 200 },
		);
	});

	it('refuses a duplicated cap instead of keeping one of them', () => {
		fc.assert(
			fc.property(entry, entry, (first, second) => {
				const same = {
					...second,
					account: first.account,
					period: first.period,
					unit: first.unit,
				};
				const line = (item: typeof first) =>
					item.account +
					':' +
					item.period +
					':' +
					item.unit +
					'=' +
					item.amount;
				expect(() =>
					parse_spend_caps(line(first) + ',' + line(same)),
				).toThrow(/Duplicate RETRIEVER_SPEND_CAPS/);
			}),
		);
	});

	it('either throws an Error or returns only in-range caps, for any text', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ unit: 'binary', maxLength: 60 }),
					fc
						.tuple(
							fc.constantFrom(...accounts, 'x y', '', 'EXA'),
							fc.constantFrom('daily', 'monthly', 'hourly', ''),
							fc.constantFrom('usd', 'credits', 'eur', ''),
							fc.oneof(
								amount_text,
								fc.constantFrom(
									'',
									'-1',
									'1e3',
									'1.1234567',
									'1,5',
									'99999999999',
									'0x10',
									' 5',
									'5=',
									'1000000000',
									'1000000001',
									'1000000000.000001',
									'9999999999',
									'5.',
									'.5',
									'007',
									'1_0',
								),
							),
						)
						.map(([a, p, u, n]) => a + ':' + p + ':' + u + '=' + n),
				),
				(text) => {
					let caps: SpendCap[] | undefined;
					try {
						caps = parse_spend_caps(text);
					} catch (error) {
						expect(error).toBeInstanceOf(Error);
						return;
					}
					// Accepted only what the documented grammar spells out.
					const entries = text
						.split(',')
						.map((part) => part.trim())
						.filter(Boolean);
					expect(caps).toHaveLength(entries.length);
					for (const part of entries)
						expect(part).toMatch(
							/^[a-z0-9_]+:(daily|monthly):(usd|credits)=\d{1,10}(\.\d{1,6})?$/,
						);
					for (const cap of caps) {
						expect(accounts).toContain(cap.account);
						expect(periods).toContain(cap.period);
						expect(units).toContain(cap.unit);
						expect(Number.isFinite(cap.amount)).toBe(true);
						expect(cap.amount).toBeGreaterThanOrEqual(0);
						expect(cap.amount).toBeLessThanOrEqual(1_000_000_000);
					}
				},
			),
			{ numRuns: 400 },
		);
	});
});

describe('period_reset', () => {
	it('names the next UTC midnight or the first of the next UTC month', () => {
		fc.assert(
			fc.property(
				fc.date({
					min: new Date('1971-01-01'),
					max: new Date('2200-12-31'),
					noInvalidDate: true,
				}),
				(now) => {
					const day = period_reset('daily', now);
					expect(day.getTime()).toBe(
						Math.floor(now.getTime() / 86_400_000) * 86_400_000 +
							86_400_000,
					);
					const month = period_reset('monthly', now);
					expect(month.getTime()).toBeGreaterThan(now.getTime());
					expect(month.getUTCDate()).toBe(1);
					expect(
						month.getUTCHours() +
							month.getUTCMinutes() +
							month.getUTCSeconds(),
					).toBe(0);
					const gap = month.getTime() - now.getTime();
					expect(gap).toBeLessThanOrEqual(31 * 86_400_000);
					// One month on, in a way that does not reuse the code under test.
					const year =
						now.getUTCFullYear() + (now.getUTCMonth() === 11 ? 1 : 0);
					const next = (now.getUTCMonth() + 1) % 12;
					expect(month.toISOString().slice(0, 7)).toBe(
						String(year).padStart(4, '0') +
							'-' +
							String(next + 1).padStart(2, '0'),
					);
				},
			),
			{ numRuns: 400 },
		);
	});
});

describe('record_spend', () => {
	const day_credits = () => {
		const snapshot = get_spend_snapshot(NOW);
		return snapshot.enabled
			? (snapshot.accounts.firecrawl?.day.credits ?? 0)
			: -1;
	};

	it('counts a job reporting its running total once, as the largest it reported', () => {
		// fa05cd4, 2684dc0: polling reports cumulative usage; only the
		// increments over the last observation are spend.
		fc.assert(
			fc.property(
				fc.array(fc.integer({ min: 0, max: 5000 }), {
					minLength: 1,
					maxLength: 12,
				}),
				fc.array(fc.boolean(), { maxLength: 12 }),
				(observations, terminal) => {
					reset_spend_ledger();
					rmSync(join(ledger_dir, 'spend-ledger.json'), {
						force: true,
					});
					observations.forEach((credits, index) =>
						record_spend(
							'firecrawl_agent',
							{ credits },
							{
								job_id: 'job-1',
								terminal: terminal[index] ?? false,
								now: NOW,
							},
						),
					);
					expect(day_credits()).toBe(Math.max(...observations));
				},
			),
			{ numRuns: 150 },
		);
	});

	it('adds up usage without a job and ignores anything that is not an amount', () => {
		const amount = fc.oneof(
			fc.integer({ min: 0, max: 1000 }),
			fc.double({ min: 0, max: 1000, noNaN: true }),
			fc.constantFrom(-1, -0.5, NaN, Infinity, -Infinity),
			fc.constantFrom(
				undefined,
				null as unknown as number,
				'5' as unknown as number,
			),
		);
		fc.assert(
			fc.property(fc.array(amount, { maxLength: 10 }), (amounts) => {
				reset_spend_ledger();
				rmSync(join(ledger_dir, 'spend-ledger.json'), {
					force: true,
				});
				let expected = 0;
				for (const credits of amounts) {
					record_spend('firecrawl', { credits }, { now: NOW });
					if (
						typeof credits === 'number' &&
						Number.isFinite(credits) &&
						credits >= 0
					)
						expected += credits;
				}
				expect(day_credits()).toBeCloseTo(expected, 6);
			}),
			{ numRuns: 150 },
		);
	});

	it('never throws, whatever it is handed', () => {
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', maxLength: 70 }),
				fc.anything(),
				fc.record(
					{
						job_id: fc.string({ unit: 'binary', maxLength: 300 }),
						terminal: fc.boolean(),
					},
					{ requiredKeys: [] },
				),
				(provider, usage, options) => {
					expect(() =>
						record_spend(provider, usage as never, {
							...options,
							now: NOW,
						}),
					).not.toThrow();
				},
			),
			{ numRuns: 200 },
		);
	});

	it('keeps counting in memory when the ledger cannot be written', () => {
		// 70d3f50: a failed write must not make later calls look free.
		const blocker = join(ledger_dir, 'file');
		writeFileSync(blocker, 'x');
		fc.assert(
			fc.property(
				fc.array(fc.integer({ min: 1, max: 500 }), {
					minLength: 1,
					maxLength: 8,
				}),
				(amounts) => {
					process.env.RETRIEVER_RESULT_DIR = join(blocker, 'sub');
					reset_spend_ledger();
					for (const credits of amounts)
						record_spend('firecrawl', { credits }, { now: NOW });
					const total = amounts.reduce(
						(sum, value) => sum + value,
						0,
					);
					expect(day_credits()).toBe(total);
					const snapshot = get_spend_snapshot(NOW);
					expect(
						snapshot.enabled && snapshot.ledger.last_write_ok,
					).toBe(false);
					process.env.RETRIEVER_SPEND_CAPS =
						'firecrawl:daily:credits=' + total;
					expect(spend_cap_reached('firecrawl', NOW)).toBeDefined();
					process.env.RETRIEVER_SPEND_CAPS =
						'firecrawl:daily:credits=' + (total + 1);
					expect(spend_cap_reached('firecrawl', NOW)).toBeUndefined();
				},
			),
			{ numRuns: 40 },
		);
	});
});

describe('a damaged ledger', () => {
	const provider_names = [
		'exa',
		'tavily',
		'firecrawl',
		'brave',
	] as const;
	const members = fc.uniqueArray(
		fc.record({
			name: fc.constantFrom(...provider_names),
			usd: fc.integer({ min: 0, max: 900 }),
			credits: fc.integer({ min: 0, max: 900 }),
		}),
		{ selector: (item) => item.name, minLength: 1, maxLength: 4 },
	);
	const serialize = (
		rows: Array<{ name: string; usd: number; credits: number }>,
	) => {
		const parts = rows.map((row) => {
			const day = {
				period: '2026-11-20',
				usd: row.usd,
				credits: row.credits,
			};
			const month = {
				period: '2026-11',
				usd: row.usd,
				credits: row.credits,
			};
			return '"' + row.name + '":' + JSON.stringify({ day, month });
		});
		const head = '{"version":1,"providers":{';
		let text = head;
		const ends: number[] = [];
		parts.forEach((part, index) => {
			text += (index ? ',' : '') + part;
			ends.push(text.length);
		});
		return { text: text + '},"jobs":[]}', ends };
	};

	it('keeps the totals written before the damage, and no others', () => {
		// 70d3f50: a write cut short loses only what it did not finish.
		fc.assert(
			fc.property(members, fc.nat(), (rows, cut_seed) => {
				const { text, ends } = serialize(rows);
				const cut = cut_seed % text.length;
				const prefix = text.slice(0, cut);
				writeFileSync(join(ledger_dir, 'spend-ledger.json'), prefix);
				reset_spend_ledger();
				process.env.RETRIEVER_SPEND_CAPS =
					'exa:daily:usd=' +
					BIG +
					',tavily:daily:credits=' +
					BIG +
					',firecrawl:daily:credits=' +
					BIG +
					',brave:daily:usd=' +
					BIG;
				const snapshot = get_spend_snapshot(NOW);
				expect(snapshot.enabled).toBe(true);
				if (!snapshot.enabled) return;
				const last_comma = prefix.lastIndexOf(',');
				rows.forEach((row, index) => {
					const found = snapshot.accounts[row.name]?.day;
					const complete = ends[index] <= last_comma;
					// Never more than was recorded; exactly what was recorded when
					// the member was written out in full.
					expect(found?.usd ?? 0).toBeLessThanOrEqual(row.usd);
					expect(found?.credits ?? 0).toBeLessThanOrEqual(
						row.credits,
					);
					if (complete) {
						expect(found?.usd).toBe(row.usd);
						expect(found?.credits).toBe(row.credits);
					}
				});
				// The damaged file is kept for the operator, not overwritten.
				if (cut > 0)
					expect(
						readdirSync(ledger_dir).some((name) =>
							name.startsWith('spend-ledger.json.malformed-'),
						),
					).toBe(true);
			}),
			{ numRuns: 150 },
		);
	});

	it('is survived whatever the file holds', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc
						.uint8Array({ maxLength: 120 })
						.map((bytes) => Buffer.from(bytes)),
					fc
						.jsonValue()
						.map((value) => Buffer.from(JSON.stringify(value))),
					fc
						.record({
							version: fc.anything(),
							providers: fc.anything(),
							jobs: fc.anything(),
						})
						.map((value) => Buffer.from(JSON.stringify(value))),
				),
				(content) => {
					writeFileSync(
						join(ledger_dir, 'spend-ledger.json'),
						content,
					);
					reset_spend_ledger();
					expect(() =>
						record_spend('firecrawl', { credits: 3 }, { now: NOW }),
					).not.toThrow();
					expect(() =>
						spend_cap_reached('firecrawl', NOW),
					).not.toThrow();
					const snapshot = get_spend_snapshot(NOW);
					expect(snapshot.enabled).toBe(true);
					if (snapshot.enabled) {
						const used =
							snapshot.accounts.firecrawl?.day.credits ?? 0;
						expect(Number.isFinite(used)).toBe(true);
						expect(used).toBeGreaterThanOrEqual(3);
					}
				},
			),
			{ numRuns: 100 },
		);
	});
});

describe('reserve_spend', () => {
	const refused = async (run: () => Promise<unknown>) => {
		try {
			await run();
		} catch (error) {
			return error as ProviderError;
		}
		return undefined;
	};

	it('admits a bounded call only while recorded, in-flight and requested fit the cap', async () => {
		// 2684dc0: calls in flight are reserved, so concurrent calls
		// cannot each pass a check that only sees recorded spend.
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 200 }),
				fc.integer({ min: 0, max: 200 }),
				fc.array(
					fc.oneof(
						fc.record({
							kind: fc.constant('reserve' as const),
							bound: fc.integer({ min: 1, max: 80 }),
						}),
						fc.record({
							kind: fc.constant('release' as const),
							pick: fc.nat(),
						}),
					),
					{ maxLength: 25 },
				),
				async (cap, recorded, operations) => {
					process.env.RETRIEVER_SPEND_CAPS =
						'firecrawl:daily:credits=' + cap;
					reset_spend_ledger();
					rmSync(join(ledger_dir, 'spend-ledger.json'), {
						force: true,
					});
					const spent = Math.min(recorded, cap);
					record_spend('firecrawl', { credits: spent });
					const held: Array<{ release: () => void; bound: number }> =
						[];
					for (const step of operations) {
						const in_flight = held.reduce(
							(sum, lease) => sum + lease.bound,
							0,
						);
						if (step.kind === 'reserve') {
							const failure = await refused(async () => {
								const lease = await reserve_spend('firecrawl_agent', {
									max_usage: { credits: step.bound },
								});
								held.push({
									release: () => lease.release(),
									bound: step.bound,
								});
							});
							const fits = spent + in_flight + step.bound <= cap;
							if (fits) expect(failure).toBeUndefined();
							else {
								expect(failure).toBeInstanceOf(ProviderError);
								expect(failure?.details).toMatchObject({
									cause: 'spend_cap',
									requested: step.bound,
								});
							}
						} else if (held.length) {
							held.splice(step.pick % held.length, 1)[0].release();
						}
						expect(
							held.reduce((sum, lease) => sum + lease.bound, 0) +
								spent,
						).toBeLessThanOrEqual(cap);
					}
				},
			),
			{ numRuns: 60 },
		);
	});

	it('admits a bound that exactly fills the cap and refuses one unit more', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 5000 }),
				fc.nat(5000),
				fc.integer({ min: 0, max: 3 }),
				async (cap, recorded, held) => {
					process.env.RETRIEVER_SPEND_CAPS =
						'firecrawl:daily:credits=' + cap;
					reset_spend_ledger();
					rmSync(join(ledger_dir, 'spend-ledger.json'), {
						force: true,
					});
					const spent = recorded % cap;
					record_spend('firecrawl', { credits: spent });
					// Leases already out count the same way.
					const taken: Array<{ release: () => void }> = [];
					let in_flight = 0;
					for (let index = 0; index < held; index++) {
						const bound = Math.floor((cap - spent - in_flight) / 3);
						if (bound < 1) break;
						taken.push(
							await reserve_spend('firecrawl_agent', {
								max_usage: { credits: bound },
							}),
						);
						in_flight += bound;
					}
					const room = cap - spent - in_flight;
					fc.pre(room >= 1);
					const over = await refused(() =>
						reserve_spend('firecrawl_agent', {
							max_usage: { credits: room + 1 },
						}),
					);
					expect(over?.details).toMatchObject({ cause: 'spend_cap' });
					const lease = await reserve_spend('firecrawl_agent', {
						max_usage: { credits: room },
					});
					// Now full: even one more unit is refused.
					const full = await refused(() =>
						reserve_spend('firecrawl_agent', {
							max_usage: { credits: 1 },
						}),
					);
					expect(full?.details).toMatchObject({ cause: 'spend_cap' });
					lease.release();
					for (const other of taken) other.release();
				},
			),
			{ numRuns: 80 },
		);
	});

	it('lets only one call of unknown cost run at a time, whatever the interleaving', async () => {
		// 2684dc0: the first call of a kind is a probe; the rest wait.
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler(),
				fc.integer({ min: 2, max: 6 }),
				async (scheduler, calls) => {
					reset_spend_ledger();
					let active = 0;
					let most = 0;
					let finished = 0;
					const work = async () => {
						const lease = await reserve_spend('exa', {
							key: 'probe-kind',
						});
						active++;
						most = Math.max(most, active);
						await scheduler.schedule(Promise.resolve());
						active--;
						// A failed call reports nothing, so the cost stays unknown.
						lease.release();
						finished++;
					};
					await scheduler.waitFor(
						Promise.all(Array.from({ length: calls }, work)),
					);
					expect(most).toBe(1);
					expect(finished).toBe(calls);
				},
			),
			{ numRuns: 60 },
		);
	});

	it('refuses by recorded spend alone once a cap is reached, until the period resets', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 300 }),
				fc.array(fc.integer({ min: 0, max: 100 }), { maxLength: 8 }),
				(cap, amounts) => {
					process.env.RETRIEVER_SPEND_CAPS =
						'firecrawl:daily:credits=' + cap;
					reset_spend_ledger();
					rmSync(join(ledger_dir, 'spend-ledger.json'), {
						force: true,
					});
					let total = 0;
					for (const credits of amounts) {
						record_spend('firecrawl', { credits }, { now: NOW });
						total += credits;
						const hit = spend_cap_reached('firecrawl', NOW);
						expect(hit !== undefined).toBe(total >= cap);
						if (hit) {
							expect(hit.reset_at.getTime()).toBe(
								period_reset('daily', NOW).getTime(),
							);
							// Tomorrow nothing has been spent.
							expect(
								spend_cap_reached('firecrawl', hit.reset_at),
							).toBeUndefined();
						}
					}
				},
			),
			{ numRuns: 100 },
		);
	});
});
