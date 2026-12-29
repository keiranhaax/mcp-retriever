import { randomUUID } from 'node:crypto';
import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	lstatSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { HttpDispatch } from '../common/request_context.js';
import {
	get_response_metadata,
	set_response_metadata,
} from '../common/response_metadata.js';
import { ensure_result_dir } from '../common/result_store.js';
import { ErrorType, ProviderError } from '../common/types.js';
import { config } from '../config/env.js';
import {
	get_spend_snapshot,
	record_spend,
	spend_family,
	type SpendUsage,
} from './spend_caps.js';

// Dated list prices and exact request shapes are reviewed together.
// See docs/bounded-research.md for sources and renewal instructions.
const valid_from = Date.parse('2026-12-25T00:00:00Z');
const valid_until = Date.parse('2027-01-25T00:00:00Z');
const prices = {
	brave: { usd: 0.005 },
	exa_contents: { usd: 0.001 },
	tavily: { credits: 1 },
	tavily_extract: { credits: 1 },
};
export type ResearchRoute = keyof typeof prices;
export const price_bound = (route: ResearchRoute): SpendUsage =>
	prices[route];

export class ResearchStop extends ProviderError {
	constructor(
		readonly reason:
			| 'unpriced'
			| 'price_expired'
			| 'price_mismatch'
			| 'account_cap'
			| 'task_budget'
			| 'request_budget'
			| 'timeout'
			| 'task_expired'
			| 'invalid_continuation'
			| 'storage_failure',
	) {
		super(
			reason === 'invalid_continuation'
				? ErrorType.INVALID_INPUT
				: ErrorType.PROVIDER_ERROR,
			'Research stopped: ' + reason,
			'research',
			{
				cause:
					reason === 'invalid_continuation'
						? undefined
						: reason === 'task_expired'
							? 'timeout'
							: reason === 'request_budget' || reason === 'timeout'
								? reason
								: reason === 'storage_failure'
									? 'storage'
									: 'spend_cap',
				retryable: false,
			},
		);
	}
}

// Check the actual adapter payload just before dispatch, including retries.
export const quoted_route = (
	provider: string,
	url: string,
	method: string,
	body?: BodyInit | null,
): ResearchRoute => {
	if (
		provider === 'brave' &&
		method === 'GET' &&
		body == null &&
		url.startsWith(config.search.brave.base_url + '/web/search?')
	) {
		const query = new URL(url).searchParams;
		if (
			query.get('q') &&
			query.get('result_filter') === 'web' &&
			/^(?:[1-9]|1\d|20)$/.test(query.get('count') ?? '') &&
			[...query.keys()].every(
				(key) =>
					[
						'q',
						'count',
						'result_filter',
						'text_decorations',
					].includes(key) && query.getAll(key).length === 1,
			)
		)
			return 'brave';
	}
	if (method !== 'POST' || typeof body !== 'string')
		throw new ResearchStop('unpriced');
	let data;
	try {
		data = JSON.parse(body);
	} catch {
		throw new ResearchStop('unpriced');
	}
	if (!data || typeof data !== 'object')
		throw new ResearchStop('unpriced');
	const only = (...names: string[]) =>
		Object.keys(data).every((key) => names.includes(key));
	if (
		provider === 'tavily' &&
		url === config.search.tavily.base_url + '/search' &&
		data.search_depth === 'basic' &&
		data.topic === 'general' &&
		data.include_usage === true &&
		typeof data.query === 'string' &&
		Number.isInteger(data.max_results) &&
		data.max_results >= 1 &&
		data.max_results <= 5 &&
		only(
			'query',
			'max_results',
			'include_domains',
			'exclude_domains',
			'search_depth',
			'topic',
			'include_usage',
			'exact_match',
			'start_date',
			'end_date',
			'country',
		)
	)
		return 'tavily';
	if (
		Array.isArray(data.urls) &&
		data.urls.length === 1 &&
		typeof data.urls[0] === 'string'
	) {
		if (
			provider === 'tavily_extract' &&
			url ===
				config.processing.tavily_extract.base_url + '/extract' &&
			data.extract_depth === 'basic' &&
			data.include_images === false &&
			data.include_usage === true &&
			only('urls', 'include_images', 'include_usage', 'extract_depth')
		)
			return 'tavily_extract';
		if (
			provider === 'exa_contents' &&
			url === config.processing.exa_contents.base_url + '/contents' &&
			data.text === true &&
			data.highlights === false &&
			only('urls', 'text', 'highlights')
		)
			return 'exa_contents';
	}
	throw new ResearchStop('unpriced');
};

interface Limits {
	max_cost_usd: number;
	max_tavily_credits: number;
	max_requests: number;
}
export interface Balance {
	requests: number;
	usd_micros: number;
	tavily_credits: number;
	unknown_attempts: number;
}

const micros = (price: SpendUsage) =>
	Math.round((price.usd ?? 0) * 1_000_000);
export const insufficient = (
	balance: Balance,
	price: SpendUsage,
	reader?: SpendUsage,
) => {
	if (balance.requests < (reader ? 2 : 1)) return 'request_budget';
	if (
		balance.usd_micros < micros(price) + micros(reader ?? {}) ||
		balance.tavily_credits <
			(price.credits ?? 0) + (reader?.credits ?? 0)
	)
		return 'task_budget';
};

const storage = <T>(fn: () => T): T => {
	try {
		return fn();
	} catch (error) {
		if (error instanceof ResearchStop) throw error;
		throw new ResearchStop('storage_failure');
	}
};
const connect = (dir: string) => {
	const sqlite = process.getBuiltinModule?.('node:sqlite');
	if (!sqlite) throw new ResearchStop('storage_failure');
	const path = join(dir, 'research.sqlite');
	const fd = openSync(
		path,
		constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
		0o600,
	);
	try {
		const file = fstatSync(fd);
		if (
			!file.isFile() ||
			file.nlink !== 1 ||
			(file.mode & 0o077) !== 0 ||
			file.uid !== process.getuid?.()
		)
			throw new ResearchStop('storage_failure');
	} finally {
		closeSync(fd);
	}
	return new sqlite.DatabaseSync(path);
};

// One short write transaction per transition. No lock spans provider IO.
const atomic = <T>(db: DatabaseSync, fn: () => T) =>
	storage(() => {
		db.exec('BEGIN IMMEDIATE');
		try {
			const result = fn();
			db.exec('COMMIT');
			return result;
		} catch (error) {
			db.exec('ROLLBACK');
			throw error;
		}
	});

// Account caps allow six decimal places for either unit. Store millionths
// of that account's own unit and round finer charges upward.
const charge_micros = (amount: number) => {
	const nearest = Math.round(amount * 1_000_000);
	return nearest / 1_000_000 < amount ? nearest + 1 : nearest;
};

// The regular ledger counts reported spend. Unknown attempts survive a
// crash in this second, private ledger. Its reported floor protects
// bounded callers even when another process has an older spend snapshot.
const hold_account = (
	db: DatabaseSync,
	account: string,
	bound: number,
	now: Date,
	needed = 0,
) => {
	const snapshot = get_spend_snapshot(now, { ordinary_only: true });
	const unit = account === 'tavily' ? 'credits' : 'usd';
	const day = now.toISOString().slice(0, 10);
	for (const period of ['day', 'month'] as const) {
		const bucket = snapshot.enabled
			? snapshot.accounts[account]?.[period]
			: undefined;
		const key = period === 'day' ? day : day.slice(0, 7);
		// Keep disjoint totals. A later ordinary call and an earlier
		// billed retry can have identical amounts but both count.
		const row = db
			.prepare(`INSERT INTO exposure VALUES(?,?,?,0,?)
			ON CONFLICT(account,period) DO UPDATE SET
			held_micros=held_micros+excluded.held_micros,
			ordinary_micros=max(ordinary_micros,excluded.ordinary_micros)
			RETURNING held_micros,reported_micros,ordinary_micros`)
			.get(account, key, bound, charge_micros(bucket?.[unit] ?? 0))!;
		if (!bucket) continue;
		const cap = bucket[`cap_${unit}`];
		if (
			bucket.cap_usd === 0 ||
			bucket.cap_credits === 0 ||
			(cap !== null &&
				Number(row.reported_micros) +
					Number(row.ordinary_micros) +
					Number(row.held_micros) +
					needed +
					charge_micros(bucket[`reserved_${unit}`]) >
					Math.round(cap * 1_000_000))
		)
			throw new ResearchStop('account_cap');
	}
	return day;
};

export const open_budget = (
	limits: Limits,
	fingerprint: string,
	cursor?: string,
	deadline = Infinity,
) => {
	const dir = storage(ensure_result_dir);
	const marker = (account: string, type: 'blocked' | 'pending') =>
		join(dir, 'research-' + account + '.' + type);
	const blocked = (account: string) =>
		lstatSync(marker(account, 'blocked'), {
			throwIfNoEntry: false,
		}) ||
		lstatSync(marker(account, 'pending'), { throwIfNoEntry: false });
	const db = storage(() => connect(dir));
	const id = randomUUID();
	const close = () => db.close();
	// Use the write-ahead log on SQLite with the WAL reset fix.
	// EXTRA also syncs the directory on older rollback-journal builds.
	const [major, minor, patch] = (process.versions.sqlite ?? '')
		.split('.')
		.map(Number);
	const wal =
		major > 3 ||
		(major === 3 && (minor > 51 || (minor === 51 && patch >= 3)));
	const journal = wal ? 'wal' : 'delete';
	let claimed: Balance & { expires: number };
	try {
		storage(() => {
			db.exec('PRAGMA busy_timeout=100');
			try {
				db.exec('PRAGMA journal_mode=' + journal);
			} catch (error) {
				// Two first opens can race to change the journal. SQLITE_BUSY
				// here can skip the busy timeout. Wait for the writer below
				// and require the desired mode before creating any task.
				if ((error as { errcode?: number })?.errcode !== 5)
					throw error;
			}
			db.exec('PRAGMA synchronous=EXTRA');
		});
		claimed = atomic(db, () => {
			if (
				db.prepare('PRAGMA journal_mode').get()?.journal_mode !==
				journal
			)
				throw new ResearchStop('storage_failure');
			db.exec(`
			CREATE TABLE IF NOT EXISTS tasks(
				id TEXT PRIMARY KEY, fingerprint TEXT, expires INTEGER,
				requests INTEGER, usd_micros INTEGER, tavily_credits INTEGER, unknown_attempts INTEGER
			) STRICT;
			CREATE TABLE IF NOT EXISTS exposure(
				account TEXT, period TEXT, held_micros INTEGER, reported_micros INTEGER,
				ordinary_micros INTEGER,
				PRIMARY KEY(account,period)
			) STRICT;
			CREATE TABLE IF NOT EXISTS suspended(route TEXT PRIMARY KEY) STRICT;
		`);
			const now = Date.now();
			db.prepare('DELETE FROM tasks WHERE expires <= ?').run(now);
			db.prepare('DELETE FROM exposure WHERE period < ?').run(
				new Date(now).toISOString().slice(0, 7),
			);
			if (cursor !== undefined) {
				// Claim the old handle once. Even an interrupted resume cannot replay it.
				const claim = db
					.prepare(
						'UPDATE tasks SET id=? WHERE id=? AND fingerprint=?',
					)
					.run(id, cursor, fingerprint);
				if (!claim.changes)
					throw new ResearchStop('invalid_continuation');
			} else {
				if (
					Number(
						db.prepare('SELECT count(*) n FROM tasks').get()!.n,
					) >= 4096
				)
					throw new ResearchStop('storage_failure');
				db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,0)').run(
					id,
					fingerprint,
					now + 86_400_000,
					limits.max_requests,
					Math.round(limits.max_cost_usd * 1_000_000),
					limits.max_tavily_credits,
				);
			}
			return db
				.prepare(
					'SELECT expires,requests,usd_micros,tavily_credits,unknown_attempts FROM tasks WHERE id=?',
				)
				.get(id) as unknown as Balance & { expires: number };
		});
	} catch (error) {
		close();
		throw error;
	}

	// Only this invocation owns id. Keep its last committed balance for
	// reporting if a concurrent opener prunes it during a paid request.
	const { expires, ...initial } = claimed;
	let balance = initial;
	const remaining = (): Balance => ({ ...balance });
	const expired = () => Date.now() >= expires;
	const publish = (next: string, evidence_fingerprint: string) =>
		atomic(db, () => {
			const changed = db
				.prepare(
					'UPDATE tasks SET id=?,fingerprint=? WHERE id=? AND expires>?',
				)
				.run(next, evidence_fingerprint, id, Date.now()).changes;
			if (!changed && !expired())
				throw new ResearchStop('invalid_continuation');
			return Boolean(changed) && !expired();
		});
	const reserve = (route: ResearchRoute, reader?: ResearchRoute) => {
		const account = spend_family(route);
		const price = price_bound(route);
		const usd = micros(price);
		const credits = price.credits ?? 0;
		const amount = usd || charge_micros(credits);
		const adjust_task = (count: 1 | -1) =>
			db
				.prepare(
					'UPDATE tasks SET requests=requests-?,usd_micros=usd_micros-?,tavily_credits=tavily_credits-?,unknown_attempts=unknown_attempts+? WHERE id=? RETURNING requests,usd_micros,tavily_credits,unknown_attempts',
				)
				.get(
					count,
					usd * count,
					credits * count,
					count,
					id,
				) as unknown as Balance | undefined;
		const admit = () =>
			atomic(db, () => {
				if (performance.now() >= deadline)
					throw new ResearchStop('timeout');
				if (expired()) throw new ResearchStop('task_expired');
				const now = new Date();
				if (
					now.getTime() < valid_from ||
					now.getTime() >= valid_until
				)
					throw new ResearchStop('price_expired');
				if (
					db
						.prepare('SELECT 1 FROM suspended WHERE route IN (?,?)')
						.get(route, reader ?? route)
				)
					throw new ResearchStop('price_mismatch');
				if (
					blocked(account) ||
					(reader &&
						spend_family(reader) !== account &&
						blocked(spend_family(reader)))
				)
					throw new ResearchStop('storage_failure');
				const followup = reader ? price_bound(reader) : undefined;
				const limit = insufficient(remaining(), price, followup);
				if (limit) throw new ResearchStop(limit);
				const date = hold_account(db, account, amount, now);
				// A paid search needs room for a read, even when it uses a
				// different account. Check that room without charging the read.
				if (reader && followup)
					hold_account(
						db,
						spend_family(reader),
						0,
						now,
						charge_micros(followup.credits ?? followup.usd!),
					);
				const next = adjust_task(1);
				if (!next) throw new ResearchStop('invalid_continuation');
				return { date, next };
			});
		// A commit may outlast the timer, task or UTC price/account
		// window. Release an unsent hold and re-admit once on rollover.
		let day: string;
		for (let pass = 0; ; pass++) {
			const { date, next } = admit();
			const late = performance.now() >= deadline;
			const now = new Date();
			if (
				!late &&
				now.getTime() < expires &&
				date === now.toISOString().slice(0, 10)
			) {
				day = date;
				balance = next;
				break;
			}
			atomic(db, () => {
				adjust_task(-1);
				db.prepare(
					'UPDATE exposure SET held_micros=held_micros-? WHERE account=? AND period IN (?,?)',
				).run(amount, account, date, date.slice(0, 7));
			});
			if (late) throw new ResearchStop('timeout');
			if (now.getTime() >= expires)
				throw new ResearchStop('task_expired');
			if (
				pass ||
				now.getTime() < valid_from ||
				now.getTime() >= valid_until
			)
				throw new ResearchStop('price_expired');
		}

		let settled = false;
		return (usage: SpendUsage, unit_conflict = false) => {
			if (settled) return;
			const reported = usd ? usage.usd : usage.credits;
			const mismatch =
				unit_conflict ||
				reported === undefined ||
				!Number.isFinite(reported) ||
				reported < 0 ||
				reported > (price.usd ?? credits) ||
				(usd ? usage.credits : usage.usd) !== undefined;
			// Serialize normal mirrors under the same short writer lock.
			// A busy or failed database must not suppress a known charge
			// in the independent ledger used by ordinary tools.
			const mirror = () => {
				if (settled) return;
				settled = true;
				if (reported !== undefined)
					record_spend(
						account,
						usd ? { usd: reported } : { credits: reported },
						{ bounded: true },
					);
			};
			const mark = (path: string) =>
				writeFileSync(
					path,
					JSON.stringify({ day, route, reported, unit_conflict }),
					{
						flag: 'wx',
						mode: 0o600,
						flush: true,
					},
				);
			let pending = false;
			try {
				atomic(db, () => {
					// A crash after the independent rename rolls SQLite back.
					// Protect a contradiction until its suspension is durable.
					if (mismatch) {
						try {
							mark(marker(account, 'pending'));
							pending = true;
						} catch {
							// Never replace a prior marker. Commit the suspension
							// before attempting an unguarded mirror in finally.
						}
					}
					if (!mismatch || pending) mirror();
					if (mismatch) {
						db.prepare(
							'INSERT OR IGNORE INTO suspended VALUES(?)',
						).run(route);
						// Keep at least the original hold, including on a unit conflict.
						if (
							reported !== undefined &&
							reported > (price.usd ?? credits)
						) {
							const extra =
								Math.min(
									Number.MAX_SAFE_INTEGER / 2,
									charge_micros(reported),
								) - amount;
							db.prepare(
								'UPDATE exposure SET held_micros=held_micros+? WHERE account=? AND period IN (?,?)',
							).run(Math.floor(extra), account, day, day.slice(0, 7));
						}
						return;
					}
					// Never increase the task allowance on settlement.
					db.prepare(
						'UPDATE tasks SET unknown_attempts=unknown_attempts-1 WHERE id=?',
					).run(id);
					db.prepare(
						'UPDATE exposure SET held_micros=held_micros-?,reported_micros=reported_micros+? WHERE account=? AND period IN (?,?)',
					).run(
						amount,
						charge_micros(reported),
						account,
						day,
						day.slice(0, 7),
					);
				});
			} catch (error) {
				// After SQLite's bounded lock retries, a known contradiction
				// must outlive this process even if the DB is still locked.
				// A normal failed settlement already retains its full hold.
				if (mismatch && !pending)
					storage(() => mark(marker(account, 'blocked')));
				throw error;
			} finally {
				mirror();
			}
			if (pending)
				storage(() => unlinkSync(marker(account, 'pending')));
			if (mismatch) throw new ResearchStop('price_mismatch');
			balance.unknown_attempts--;
		};
	};
	const attempts: Array<{
		route: ResearchRoute;
		bound: SpendUsage;
		reported?: SpendUsage;
		unit_conflict?: true;
	}> = [];
	const dispatch =
		(reader: ResearchRoute): HttpDispatch =>
		(provider, url, method, body) => {
			const route = quoted_route(provider, url, method, body);
			const settle = reserve(
				route,
				route === 'brave' || route === 'tavily' ? reader : undefined,
			);
			const attempt: (typeof attempts)[number] = {
				route,
				bound: price_bound(route),
			};
			attempts.push(attempt);
			return (raw) => {
				const report = {};
				set_response_metadata(report, raw, provider);
				const usage = get_response_metadata(report)?.usage;
				// A recognized charge in the other currency cannot be priced.
				if (
					raw &&
					typeof raw === 'object' &&
					'usage' in raw &&
					raw.usage &&
					typeof raw.usage === 'object'
				) {
					const foreign =
						attempt.bound.credits === undefined ? 'credits' : 'usd';
					if (foreign in raw.usage) attempt.unit_conflict = true;
				}
				if (usage) attempt.reported = usage;
				if (usage || attempt.unit_conflict)
					settle(usage ?? {}, attempt.unit_conflict);
			};
		};
	return {
		remaining,
		expired,
		publish,
		reserve,
		close,
		dispatch,
		attempts,
	};
};
export type ResearchBudget = ReturnType<typeof open_budget>;
