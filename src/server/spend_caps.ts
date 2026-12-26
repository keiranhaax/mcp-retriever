import {
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
	PROVIDER_FAMILIES,
	provider_family,
} from '../common/provider_family.js';
import {
	get_budget_dispatch,
	throw_if_aborted,
} from '../common/request_context.js';
import { reported_usage_unit } from '../common/response_metadata.js';
import { ensure_result_dir } from '../common/result_store.js';
import { ErrorType, ProviderError } from '../common/types.js';

/**
 * Optional per-account spending caps over a UTC day or month, enforced
 * before a paid provider call and fed by provider-reported usage after
 * it. Off unless RETRIEVER_SPEND_CAPS is set; then running totals
 * persist in the private result directory so a restart does not reset
 * them. USD and credits are separate units and are never converted.
 *
 * An account is either a provider family (exa, tavily, firecrawl,
 * brave, context), which covers every provider sharing that
 * credential, or one exact provider key that tools record under. A
 * provider is refused when any matching cap is reached. The refusal is
 * a typed error; nothing is rerouted.
 *
 * Calls in flight count against a cap while it applies: each paid call
 * reserves the largest per-unit usage among the recent calls of its
 * kind (tool, provider and cost class), and a call with a known bound
 * (a Firecrawl agent's max_credits) reserves that bound. A started job
 * keeps its bound reserved in the ledger until it reports usage.
 */

export type SpendUnit = 'usd' | 'credits';
export type SpendPeriod = 'daily' | 'monthly';

export interface SpendCap {
	account: string;
	period: SpendPeriod;
	unit: SpendUnit;
	amount: number;
}

export interface SpendUsage {
	usd?: number;
	credits?: number;
}

interface PeriodTotals {
	period: string;
	usd: number;
	credits: number;
	// Once bounded work contributes, retain the disjoint subtotal for
	// combining these reports with the durable per-attempt ledger.
	ordinary?: { usd: number; credits: number };
}

interface ProviderTotals {
	day: PeriodTotals;
	month: PeriodTotals;
}

interface JobReservation {
	usd: number;
	credits: number;
	/** UTC day and month the reservation was made in; it counts there. */
	day: string;
	month: string;
}

interface JobRecord {
	id: string;
	provider: string;
	usd: number;
	credits: number;
	/** Bound held for a started job until it reports a terminal state. */
	reserved?: JobReservation;
}

interface Ledger {
	version: 1;
	providers: Record<string, ProviderTotals>;
	/** High-water marks so repeated job observations add only increments. */
	jobs: JobRecord[];
}

const LEDGER_FILE = 'spend-ledger.json';
const MAX_JOB_RECORDS = 256;
const MAX_CAP_AMOUNT = 1_000_000_000;
const ACCOUNT_PATTERN = /^[a-z0-9_]{1,64}$/;
const AMOUNT_PATTERN = /^\d{1,10}(\.\d{1,6})?$/;

export const spend_family = provider_family;

/**
 * Every key a tool records health, metrics and spend under, whatever is
 * configured. A cap account must be one of these or a family, so a
 * config key such as tavily_extract, which no tool records under, fails
 * startup instead of never matching. The drift test in
 * spend_caps.test.ts registers every tool with fixture keys and checks
 * this list against the keys they actually register.
 */
export const SPEND_PROVIDERS = [
	// web_search, web_search_fused, search_and_read
	'tavily',
	'brave',
	'exa',
	'you',
	'context',
	'searxng',
	'github',
	'brave_news',
	'brave_media',
	// ai_search
	'exa_answer',
	'exa_deep_research',
	'linkup',
	'context_answers',
	'brave_answers',
	'tavily_research',
	// web_extract, web_read, web_crawl, web_map
	'firecrawl',
	// dedicated tools
	'brave_llm_context',
	'firecrawl_agent',
	'context_dev',
] as const;

const ACCOUNTS: readonly string[] = [
	...new Set<string>([...PROVIDER_FAMILIES, ...SPEND_PROVIDERS]),
].sort();

/** Every valid cap account: the families and the recorded keys. */
export const spend_accounts = (): string[] => [...ACCOUNTS];

const cap_matches = (account: string, provider: string) =>
	account === provider || account === spend_family(provider);

/**
 * Parse RETRIEVER_SPEND_CAPS: comma-separated
 * `account:daily|monthly:usd|credits=amount` entries. Malformed input
 * throws so a mistyped cap fails startup instead of silently not
 * applying; the message only echoes the operator's own setting.
 */
export const parse_spend_caps = (
	raw: string | undefined,
): SpendCap[] => {
	if (raw === undefined || raw.trim() === '') return [];
	const caps: SpendCap[] = [];
	const seen = new Set<string>();
	for (const entry of raw.split(',')) {
		const text = entry.trim();
		if (!text) continue;
		const match =
			/^([^:=]+):(daily|monthly):(usd|credits)=([^=]+)$/.exec(text);
		if (!match)
			throw new Error(
				`Invalid RETRIEVER_SPEND_CAPS entry "${text}": expected account:daily|monthly:usd|credits=amount`,
			);
		const [, account, period, unit, amount_text] = match;
		if (!ACCOUNT_PATTERN.test(account))
			throw new Error(
				`Invalid RETRIEVER_SPEND_CAPS account "${account}": use lowercase letters, digits and underscores`,
			);
		if (!ACCOUNTS.includes(account))
			throw new Error(
				`Invalid RETRIEVER_SPEND_CAPS account "${account}": no tool records spend under it; use one of ${ACCOUNTS.join(', ')}`,
			);
		if (!AMOUNT_PATTERN.test(amount_text))
			throw new Error(
				`Invalid RETRIEVER_SPEND_CAPS amount "${amount_text}" for ${account}: use a non-negative decimal number`,
			);
		const amount = Number(amount_text);
		if (!Number.isFinite(amount) || amount > MAX_CAP_AMOUNT)
			throw new Error(
				`Invalid RETRIEVER_SPEND_CAPS amount "${amount_text}" for ${account}: exceeds ${MAX_CAP_AMOUNT}`,
			);
		const key = `${account}:${period}:${unit}`;
		if (seen.has(key))
			throw new Error(
				`Duplicate RETRIEVER_SPEND_CAPS entry for ${key}`,
			);
		seen.add(key);
		caps.push({
			account,
			period: period as SpendPeriod,
			unit: unit as SpendUnit,
			amount,
		});
	}
	return caps;
};

// A cap accrues only from usage some covered provider reports in its
// unit. A family cap may cover both metered and unmetered operations.
const cap_can_accrue = (cap: SpendCap) =>
	SPEND_PROVIDERS.some(
		(provider) =>
			cap_matches(cap.account, provider) &&
			reported_usage_unit(provider) === cap.unit,
	);

let announced: string | undefined;

/**
 * The configured caps. The first read of a setting (at startup) says on
 * stderr which caps no provider usage can ever add to.
 */
export const configured_spend_caps = (): SpendCap[] => {
	const raw = process.env.RETRIEVER_SPEND_CAPS;
	const caps = parse_spend_caps(raw);
	if (raw !== announced) {
		announced = raw;
		for (const cap of caps) {
			if (cap_can_accrue(cap)) {
				if (cap.account === 'brave')
					console.warn(
						'Spending cap brave tracks reported Answers costs only. Other Brave operations report no usage.',
					);
				continue;
			}
			console.warn(
				`Spending cap ${cap.account}:${cap.period}:${cap.unit} can only block at 0: no provider under ${cap.account} reports ${cap.unit} usage`,
			);
		}
	}
	return caps;
};

const day_key = (now: Date) => now.toISOString().slice(0, 10);
const month_key = (now: Date) => now.toISOString().slice(0, 7);
const period_key = (period: SpendPeriod, now: Date) =>
	period === 'daily' ? day_key(now) : month_key(now);

export const period_reset = (period: SpendPeriod, now: Date): Date =>
	period === 'daily'
		? new Date(
				Date.UTC(
					now.getUTCFullYear(),
					now.getUTCMonth(),
					now.getUTCDate() + 1,
				),
			)
		: new Date(
				Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
			);

const is_amount = (value: unknown): value is number =>
	typeof value === 'number' && Number.isFinite(value) && value >= 0;

const amount_of = (value: unknown) => (is_amount(value) ? value : 0);

const fresh_totals = (period: string): PeriodTotals => ({
	period,
	usd: 0,
	credits: 0,
});

const empty_ledger = (): Ledger => ({
	version: 1,
	providers: {},
	jobs: [],
});

const ledger_path = () => join(ensure_result_dir(), LEDGER_FILE);

// Last state this process wrote or read; the fallback when the file
// cannot be read, so caps keep applying within the process regardless.
let memory: Ledger | undefined;
// The last write failed, so memory holds spend the file lacks.
let unsaved = false;
let last_write: { ok: boolean; at: Date; error?: string } | undefined;
const warned = new Set<string>();
const warn_once = (what: string, error: unknown) => {
	const code = (error as NodeJS.ErrnoException)?.code ?? 'unknown';
	const key = `${what}:${code}`;
	if (warned.has(key)) return;
	warned.add(key);
	console.warn(`Spend ledger ${what} failed (${code})`);
};

const fields = (value: unknown): Record<string, unknown> =>
	value && typeof value === 'object'
		? (value as Record<string, unknown>)
		: {};

const read_totals = (value: unknown): PeriodTotals | undefined => {
	const { period, usd, credits, ordinary } = fields(value);
	if (
		typeof period !== 'string' ||
		!/^\d{4}-\d{2}(-\d{2})?$/.test(period)
	)
		return undefined;
	const other = fields(ordinary);
	return {
		period,
		usd: amount_of(usd),
		credits: amount_of(credits),
		...(is_amount(other.usd) && is_amount(other.credits)
			? { ordinary: { usd: other.usd, credits: other.credits } }
			: {}),
	};
};

const read_reservation = (
	value: unknown,
): JobReservation | undefined => {
	const { usd, credits, day, month } = fields(value);
	if (
		typeof day !== 'string' ||
		!/^\d{4}-\d{2}-\d{2}$/.test(day) ||
		typeof month !== 'string' ||
		!/^\d{4}-\d{2}$/.test(month)
	)
		return undefined;
	return {
		usd: amount_of(usd),
		credits: amount_of(credits),
		day,
		month,
	};
};

const parse_ledger = (text: string): Ledger | undefined => {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return undefined;
	}
	const { version, providers, jobs } = fields(raw);
	if (version !== 1 || !providers || typeof providers !== 'object')
		return undefined;
	const ledger = empty_ledger();
	for (const [provider, totals] of Object.entries(providers)) {
		if (!ACCOUNT_PATTERN.test(provider)) continue;
		const day = read_totals(fields(totals).day);
		const month = read_totals(fields(totals).month);
		if (!day || !month) continue;
		ledger.providers[provider] = { day, month };
	}
	if (Array.isArray(jobs)) {
		for (const job of jobs.slice(-MAX_JOB_RECORDS)) {
			const { id, provider, usd, credits, reserved } = fields(job);
			if (
				typeof id !== 'string' ||
				id.length > 200 ||
				typeof provider !== 'string' ||
				!ACCOUNT_PATTERN.test(provider)
			)
				continue;
			const hold = read_reservation(reserved);
			ledger.jobs.push({
				id,
				provider,
				usd: amount_of(usd),
				credits: amount_of(credits),
				...(hold ? { reserved: hold } : {}),
			});
		}
	}
	return ledger;
};

// A write cut short (a crash before the data reached the disk) leaves
// a prefix of the JSON. Cut it after the last complete member and close
// what is still open, so the entries before the damage still count.
// Anything this cannot repair is left to parse_ledger to refuse.
const close_cut_json = (text: string): string | undefined => {
	const open: string[] = [];
	let cut: string | undefined;
	let in_string = false;
	let escaped = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (in_string) {
			if (escaped) escaped = false;
			else if (char === '\\') escaped = true;
			else if (char === '"') in_string = false;
		} else if (char === '"') in_string = true;
		else if (char === '{') open.push('}');
		else if (char === '[') open.push(']');
		else if (char === '}' || char === ']') open.pop();
		else if (char === ',')
			cut = text.slice(0, index) + [...open].reverse().join('');
	}
	return cut;
};

// The larger figure of two copies of one period; a later period
// replaces an earlier one.
const larger_totals = (
	ours: PeriodTotals,
	theirs: PeriodTotals,
): PeriodTotals =>
	ours.period === theirs.period
		? {
				period: ours.period,
				usd: Math.max(ours.usd, theirs.usd),
				credits: Math.max(ours.credits, theirs.credits),
				...(ours.ordinary || theirs.ordinary
					? {
							ordinary: {
								usd: Math.max(
									(ours.ordinary ?? ours).usd,
									(theirs.ordinary ?? theirs).usd,
								),
								credits: Math.max(
									(ours.ordinary ?? ours).credits,
									(theirs.ordinary ?? theirs).credits,
								),
							},
						}
					: {}),
			}
		: ours.period > theirs.period
			? ours
			: theirs;

/**
 * This process's copy after a failed write, combined with the file:
 * the larger figure per provider and period, so neither this process's
 * unsaved spend nor another process's updates are lost. A job this
 * process knows keeps its own reservation state, with the larger
 * high-water marks.
 */
const combine = (ours: Ledger, theirs: Ledger): Ledger => {
	const ledger = empty_ledger();
	for (const provider of new Set([
		...Object.keys(theirs.providers),
		...Object.keys(ours.providers),
	])) {
		const mine = ours.providers[provider];
		const other = theirs.providers[provider];
		ledger.providers[provider] =
			mine && other
				? {
						day: larger_totals(mine.day, other.day),
						month: larger_totals(mine.month, other.month),
					}
				: (mine ?? other)!;
	}
	const job_key = (job: JobRecord) => `${job.provider}:${job.id}`;
	const jobs = new Map(theirs.jobs.map((job) => [job_key(job), job]));
	for (const job of ours.jobs) {
		const other = jobs.get(job_key(job));
		jobs.delete(job_key(job));
		jobs.set(job_key(job), {
			...job,
			usd: Math.max(job.usd, other?.usd ?? 0),
			credits: Math.max(job.credits, other?.credits ?? 0),
		});
	}
	ledger.jobs = [...jobs.values()];
	trim_jobs(ledger.jobs);
	return ledger;
};

// Keep a malformed ledger beside the new one for the operator to
// inspect; returns the kept file's name. A rename that fails here fails
// for the write as well (both need the directory), except when another
// process moved the file first, so nothing overwrites it unkept.
const keep_malformed = (path: string): string | undefined => {
	const stamp = new Date().toISOString().replace(/[-:.]/g, '');
	const kept = `${LEDGER_FILE}.malformed-${stamp}`;
	try {
		renameSync(path, join(ensure_result_dir(), kept));
		return kept;
	} catch (error) {
		warn_once('move', error);
		return undefined;
	}
};

const recover = (path: string, text: string): Ledger => {
	const closed = close_cut_json(text);
	const salvaged =
		closed === undefined ? undefined : parse_ledger(closed);
	const kept = keep_malformed(path);
	if (kept)
		console.warn(
			salvaged
				? `Spend ledger parse failed (malformed); moved it to ${kept} and kept the totals before the damage`
				: `Spend ledger parse failed (malformed); moved it to ${kept}; nothing in it could be read`,
		);
	// Left in place, every read meets it again: say so once.
	else warn_once('parse', { code: 'malformed' });
	const recovered = combine(
		memory ?? empty_ledger(),
		salvaged ?? empty_ledger(),
	);
	if (kept) save(recovered);
	else {
		memory = recovered;
		unsaved = true;
	}
	return recovered;
};

const load = (): Ledger => {
	let path: string;
	let text: string;
	try {
		// The path is inside the try: a result directory that cannot be
		// created is a read failure, not a reason to fail the call.
		path = ledger_path();
		text = readFileSync(path, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
			warn_once('read', error);
		return memory ?? empty_ledger();
	}
	const parsed = parse_ledger(text);
	if (!parsed) return recover(path, text);
	memory = unsaved && memory ? combine(memory, parsed) : parsed;
	return memory;
};

// Write to a sibling temp file and rename so readers never see a torn
// ledger. All ledger work is synchronous, so concurrent tool calls in
// this process serialize naturally; a second process sharing the
// directory re-reads before each update, which keeps lost updates to
// the rename window. After a failed write the in-process copy stays
// authoritative: later reads combine it with the file instead of
// replacing it, so caps still apply to this process. It never turns a
// finished paid call into an error.
const save = (ledger: Ledger) => {
	memory = ledger;
	let temp: string | undefined;
	try {
		const path = ledger_path();
		temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
		writeFileSync(temp, JSON.stringify(ledger), { mode: 0o600 });
		renameSync(temp, path);
		unsaved = false;
		last_write = { ok: true, at: new Date() };
	} catch (error) {
		unsaved = true;
		last_write = {
			ok: false,
			at: new Date(),
			error: String(
				(error as NodeJS.ErrnoException)?.code ?? 'unknown',
			),
		};
		warn_once('write', error);
		if (temp === undefined) return;
		try {
			unlinkSync(temp);
		} catch {
			// The temp file was never created or already moved.
		}
	}
};

const current = (
	ledger: Ledger,
	provider: string,
	now: Date,
): ProviderTotals => {
	const day = day_key(now);
	const month = month_key(now);
	const existing = ledger.providers[provider];
	const totals: ProviderTotals = {
		day:
			existing?.day.period === day ? existing.day : fresh_totals(day),
		month:
			existing?.month.period === month
				? existing.month
				: fresh_totals(month),
	};
	ledger.providers[provider] = totals;
	return totals;
};

// The ledger stores JSON numbers. Remove binary addition noise at
// decimal boundaries, retaining sub-cent amounts (caps have at most
// six decimal places and nine whole digits).
const amount_sum = (unit: SpendUnit, left: number, right: number) => {
	const sum = left + right;
	if (unit === 'usd') return Number(sum.toPrecision(15));
	// Add exact decimal credits in integer millionths. Keep genuinely
	// finer charges so a boundary check cannot round them down.
	const a = Math.round(left * 1_000_000);
	const b = Math.round(right * 1_000_000);
	return a / 1_000_000 === left &&
		b / 1_000_000 === right &&
		Number.isSafeInteger(a + b)
		? (a + b) / 1_000_000
		: sum;
};

const account_totals = (
	ledger: Ledger,
	account: string,
	period: SpendPeriod,
	unit: SpendUnit,
	now: Date,
	ordinary_only = false,
): number => {
	const key = period_key(period, now);
	let total = 0;
	for (const [provider, totals] of Object.entries(ledger.providers)) {
		if (!cap_matches(account, provider)) continue;
		const bucket = period === 'daily' ? totals.day : totals.month;
		if (bucket.period === key) {
			const part =
				ordinary_only && bucket.ordinary ? bucket.ordinary : bucket;
			total = amount_sum(unit, total, part[unit]);
		}
	}
	return total;
};

// What started jobs still hold: their bound minus what they reported
// so far, in the period the job was started.
const reserved_totals = (
	ledger: Ledger,
	account: string,
	period: SpendPeriod,
	unit: SpendUnit,
	now: Date,
): number => {
	const key = period_key(period, now);
	let total = 0;
	for (const job of ledger.jobs) {
		if (!job.reserved || !cap_matches(account, job.provider))
			continue;
		const made =
			period === 'daily' ? job.reserved.day : job.reserved.month;
		if (made === key)
			total = amount_sum(
				unit,
				total,
				Math.max(0, amount_sum(unit, job.reserved[unit], -job[unit])),
			);
	}
	return total;
};

const committed_totals = (
	ledger: Ledger,
	account: string,
	period: SpendPeriod,
	unit: SpendUnit,
	now: Date,
	ordinary_only: boolean,
) =>
	amount_sum(
		unit,
		account_totals(ledger, account, period, unit, now, ordinary_only),
		reserved_totals(ledger, account, period, unit, now),
	);

interface SpendOptions {
	job_id?: string;
	terminal?: boolean;
	now?: Date;
	bounded?: boolean;
}

/**
 * Add provider-reported usage from a real (uncached) request. Job
 * usage is cumulative per job, so only the increment above the last
 * observation for that job id is added. A terminal observation that
 * reports usage releases the job's reservation; until then the job
 * keeps its bound minus what it reported. Never throws: a ledger
 * failure is logged once and the in-process totals still count.
 */
export const record_spend = (
	provider: string,
	usage: SpendUsage | null | undefined,
	options: SpendOptions = {},
): void => {
	try {
		add_spend(provider, usage, options);
	} catch (error) {
		warn_once('update', error);
	}
};

const trim_jobs = (jobs: JobRecord[]) => {
	// Drop the oldest settled record first so a live reservation is the
	// last thing the bound evicts.
	while (jobs.length > MAX_JOB_RECORDS) {
		const index = jobs.findIndex((job) => !job.reserved);
		jobs.splice(index >= 0 ? index : 0, 1);
	}
};

// Put a job's record last, rebuilt from its previous one; returns
// that previous record.
const put_job = (
	ledger: Ledger,
	provider: string,
	id: string,
	make: (previous?: JobRecord) => Omit<JobRecord, 'id' | 'provider'>,
) => {
	const index = ledger.jobs.findIndex(
		(job) => job.id === id && job.provider === provider,
	);
	const previous = index >= 0 ? ledger.jobs[index] : undefined;
	if (index >= 0) ledger.jobs.splice(index, 1);
	ledger.jobs.push({ id, provider, ...make(previous) });
	trim_jobs(ledger.jobs);
	return previous;
};

const add_spend = (
	provider: string,
	usage: SpendUsage | null | undefined,
	options: SpendOptions,
): void => {
	if (!usage || !configured_spend_caps().length) return;
	if (!ACCOUNT_PATTERN.test(provider)) return;
	const reported = is_amount(usage.usd) || is_amount(usage.credits);
	let usd = amount_of(usage.usd);
	let credits = amount_of(usage.credits);
	if (usd === 0 && credits === 0 && !options.job_id) return;
	const now = options.now ?? new Date();
	const ledger = load();
	if (options.job_id) {
		const previous = put_job(
			ledger,
			provider,
			options.job_id,
			(before) => ({
				usd: Math.max(before?.usd ?? 0, usd),
				credits: Math.max(before?.credits ?? 0, credits),
				...(before?.reserved && !(options.terminal && reported)
					? { reserved: before.reserved }
					: {}),
			}),
		);
		usd = Math.max(0, amount_sum('usd', usd, -(previous?.usd ?? 0)));
		credits = Math.max(0, credits - (previous?.credits ?? 0));
		if (usd === 0 && credits === 0) {
			save(ledger);
			return;
		}
	}
	const totals = current(ledger, provider, now);
	for (const bucket of [totals.day, totals.month]) {
		if (options.bounded) {
			bucket.ordinary ??= {
				usd: bucket.usd,
				credits: bucket.credits,
			};
		} else if (bucket.ordinary) {
			bucket.ordinary.usd = amount_sum(
				'usd',
				bucket.ordinary.usd,
				usd,
			);
			bucket.ordinary.credits = amount_sum(
				'credits',
				bucket.ordinary.credits,
				credits,
			);
		}
		bucket.usd = amount_sum('usd', bucket.usd, usd);
		bucket.credits = amount_sum('credits', bucket.credits, credits);
	}
	save(ledger);
};

/**
 * Hold a started job's bound against the caps, keyed by job id in the
 * ledger, so a job that is never polled still counts for the period it
 * was started in. Never throws.
 */
export const reserve_job_spend = (
	provider: string,
	job_id: string,
	bound: SpendUsage,
	now = new Date(),
): void => {
	try {
		if (!configured_spend_caps().length) return;
		if (!ACCOUNT_PATTERN.test(provider) || job_id.length > 200)
			return;
		const usd = amount_of(bound.usd);
		const credits = amount_of(bound.credits);
		if (usd === 0 && credits === 0) return;
		const ledger = load();
		put_job(ledger, provider, job_id, (before) => ({
			usd: before?.usd ?? 0,
			credits: before?.credits ?? 0,
			reserved: {
				usd,
				credits,
				day: day_key(now),
				month: month_key(now),
			},
		}));
		save(ledger);
	} catch (error) {
		warn_once('update', error);
	}
};

export interface SpendCapHit extends SpendCap {
	spent: number;
	reset_at: Date;
	/** The bound this call asked for, when it was refused for it. */
	requested?: number;
}

// Calls admitted by reserve_spend and not yet released. Process-local:
// another process sharing the ledger sees only recorded spend.
interface InFlight {
	provider: string;
	usd: number;
	credits: number;
	bounded: boolean;
	/**
	 * Cost still unknown. Other calls of unknown cost on the same account
	 * wait for it; calls of known cost do not.
	 */
	probe: boolean;
}

const in_flight = new Set<InFlight>();
// The per-unit usage of the last calls of each kind (tool, provider
// and cost class); the estimate is their largest, so one dear call
// stops pricing its kind after RECENT_OBSERVATIONS cheaper ones.
const estimates = new Map<
	string,
	Array<{ usd: number; credits: number }>
>();
const MAX_ESTIMATES = 256;
const RECENT_OBSERVATIONS = 16;

const estimate_for = (key: string) => {
	const observed = estimates.get(key);
	if (!observed) return undefined;
	let usd = 0;
	let credits = 0;
	for (const entry of observed) {
		usd = Math.max(usd, entry.usd);
		credits = Math.max(credits, entry.credits);
	}
	return { usd, credits };
};
const waiters = new Set<() => void>();

const pending_totals = (
	account: string,
	unit: SpendUnit,
	ordinary_only: boolean,
) => {
	let total = 0;
	for (const entry of in_flight)
		if (
			(!ordinary_only || !entry.bounded) &&
			cap_matches(account, entry.provider)
		)
			total = amount_sum(unit, total, entry[unit]);
	return total;
};

const probing = (account: string) => {
	for (const entry of in_flight)
		if (entry.probe && cap_matches(account, entry.provider))
			return true;
	return false;
};

// Each waiter removes only itself, which a Set iteration tolerates;
// the woken calls resume on a later microtask.
const wake = () => {
	for (const waiter of waiters) waiter();
};

const wait_for_release = (signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const settle = () => {
			waiters.delete(settle);
			signal?.removeEventListener('abort', settle);
			try {
				throw_if_aborted(signal);
				resolve();
			} catch (error) {
				reject(error);
			}
		};
		waiters.add(settle);
		signal?.addEventListener('abort', settle, { once: true });
	});

const first_hit = (
	caps: SpendCap[],
	now: Date,
	bound?: { usd: number; credits: number },
	ordinary_only = false,
): SpendCapHit | undefined => {
	const ledger = load();
	for (const cap of caps) {
		const spent = committed_totals(
			ledger,
			cap.account,
			cap.period,
			cap.unit,
			now,
			ordinary_only,
		);
		const pending = pending_totals(
			cap.account,
			cap.unit,
			ordinary_only,
		);
		const requested = bound?.[cap.unit] ?? 0;
		// A known bound is admitted only if it fits; a guess is refused
		// only once committed and in-flight spend reach the cap.
		const combined = amount_sum(cap.unit, spent, pending);
		const refused =
			requested > 0
				? amount_sum(cap.unit, combined, requested) > cap.amount
				: combined >= cap.amount;
		if (refused)
			return {
				...cap,
				spent,
				reset_at: period_reset(cap.period, now),
				...(requested > 0 ? { requested } : {}),
			};
	}
	return undefined;
};

const matching_caps = (provider: string) =>
	configured_spend_caps().filter((cap) =>
		cap_matches(cap.account, provider),
	);

export const has_credit_cap = (provider: string) =>
	matching_caps(provider).some((cap) => cap.unit === 'credits');

/** The first configured cap the provider has reached, if any. */
export const spend_cap_reached = (
	provider: string,
	now = new Date(),
): SpendCapHit | undefined => {
	const caps = matching_caps(provider);
	return caps.length ? first_hit(caps, now) : undefined;
};

const period_label = (period: SpendPeriod) =>
	period === 'daily' ? 'UTC day' : 'UTC month';

/**
 * The refusal. The message is built only from the operator's own cap
 * setting, the caller's bound and the clock, so it is safe to show a
 * client verbatim.
 */
const cap_error = (provider: string, hit: SpendCapHit) =>
	new ProviderError(
		ErrorType.PROVIDER_ERROR,
		hit.requested !== undefined
			? `Spending cap for ${hit.account} cannot cover ${hit.requested} ${hit.unit}: ${hit.amount} ${hit.unit} per ${period_label(hit.period)}; resets at ${hit.reset_at.toISOString()}`
			: `Spending cap reached for ${hit.account}: ${hit.amount} ${hit.unit} per ${period_label(hit.period)}; resets at ${hit.reset_at.toISOString()}`,
		provider,
		{
			retryable: false,
			cause: 'spend_cap',
			public: true,
			reset_time: hit.reset_at,
			account: hit.account,
			period: hit.period,
			unit: hit.unit,
			cap: hit.amount,
			spent: hit.spent,
			...(hit.requested !== undefined
				? { requested: hit.requested }
				: {}),
		},
	);

/** Refuse a provider whose cap is reached, counting calls in flight. */
export const assert_spend_within_cap = (
	provider: string,
	now = new Date(),
): void => {
	const hit = spend_cap_reached(provider, now);
	if (hit) throw cap_error(provider, hit);
};

/** Learn a per-call usage figure for later reservations. */
export const note_spend_estimate = (
	key: string,
	usage: SpendUsage | null,
): void => {
	const observed = estimates.get(key) ?? [];
	estimates.delete(key);
	observed.push({
		usd: amount_of(usage?.usd),
		credits: amount_of(usage?.credits),
	});
	if (observed.length > RECENT_OBSERVATIONS) observed.shift();
	estimates.set(key, observed);
	if (estimates.size > MAX_ESTIMATES)
		estimates.delete(estimates.keys().next().value!);
};

export interface SpendLease {
	/**
	 * Drop the reservation. A finished, uncached call passes what it
	 * reported (null when nothing) so the next call of its kind
	 * reserves that much; a failed call passes nothing.
	 */
	release(observed?: SpendUsage | null): void;
}

const unreserved: SpendLease = { release: () => {} };

export interface SpendReservationOptions {
	/** Calls whose usage is alike share an estimate; default provider. */
	key?: string;
	/** A known bound on the call's spend, reserved instead of a guess. */
	max_usage?: SpendUsage;
	/** Gives up the wait of a call of unknown cost. */
	signal?: AbortSignal;
	/**
	 * How many units of work the call covers, such as distinct URLs;
	 * default 1. The estimate is kept per unit and scaled by this.
	 */
	units?: number;
}

/**
 * Admit a paid call against every cap matching its provider, or throw
 * the typed spend_cap refusal. While a cap the provider can add to
 * applies, the admitted call stays counted until the lease is released.
 * A call reserves the largest per-unit cost among the recent calls of
 * its kind times its own units. A call with neither a bound nor an
 * estimate for its kind is a probe: at most one probe per account runs
 * at a time, and other calls of unknown cost wait for it instead of
 * being refused. Calls of known cost are admitted beside it. While
 * calls of one kind cost about the same per unit, recorded spend can
 * exceed a cap by at most one call of unknown cost plus one call of
 * known cost; an option that makes a call dearer per unit than the
 * recent ones of its kind (a deeper search, a larger result limit) can
 * overrun by the difference. Without a matching cap this is one
 * settings read and the call never waits.
 */
export const reserve_spend = async (
	provider: string,
	options: SpendReservationOptions = {},
): Promise<SpendLease> => {
	const caps = matching_caps(provider);
	if (!caps.length) return unreserved;
	const key = options.key ?? provider;
	const unit = reported_usage_unit(provider);
	const tracked = caps.filter((cap) => cap.unit === unit);
	const bound = options.max_usage
		? {
				usd: amount_of(options.max_usage.usd),
				credits: amount_of(options.max_usage.credits),
			}
		: undefined;
	const units =
		Number.isSafeInteger(options.units) && options.units! > 0
			? options.units!
			: 1;
	const bounded = get_budget_dispatch() !== undefined;
	for (;;) {
		throw_if_aborted(options.signal);
		// Bounded charges and outstanding holds have a dispatch period
		// in SQLite. Process leases and later reports can cross its end.
		const hit = first_hit(caps, new Date(), bound, bounded);
		if (hit) throw cap_error(provider, hit);
		// Usage this provider never reports cannot move these caps.
		if (!tracked.length) return unreserved;
		const per_unit = estimate_for(key);
		const estimate =
			bound ??
			(per_unit && {
				usd: per_unit.usd * units,
				credits: per_unit.credits * units,
			});
		if (!estimate && tracked.some((cap) => probing(cap.account))) {
			await wait_for_release(options.signal);
			continue;
		}
		const entry: InFlight = {
			provider,
			bounded,
			usd: estimate?.usd ?? 0,
			credits: estimate?.credits ?? 0,
			probe: !estimate,
		};
		in_flight.add(entry);
		let released = false;
		return {
			release: (observed) => {
				if (released) return;
				released = true;
				in_flight.delete(entry);
				if (!bound && observed !== undefined)
					note_spend_estimate(
						key,
						observed && {
							usd: amount_of(observed.usd) / units,
							credits: amount_of(observed.credits) / units,
						},
					);
				wake();
			},
		};
	}
};

export interface SpendPeriodSnapshot {
	period: string;
	reset_at: string;
	usd: number;
	credits: number;
	/** Job holds, plus pending ordinary operations for bounded admission. */
	reserved_usd: number;
	reserved_credits: number;
	cap_usd: number | null;
	cap_credits: number | null;
}

export interface SpendAccountSnapshot {
	providers: string[];
	day: SpendPeriodSnapshot;
	month: SpendPeriodSnapshot;
	blocked: boolean;
}

/** Usage against caps for the status resource; no paths or secrets. */
export const get_spend_snapshot = (
	now = new Date(),
	{ ordinary_only = false } = {},
) => {
	const caps = configured_spend_caps();
	if (!caps.length) return { enabled: false as const };
	const ledger = load();
	const accounts = new Set(caps.map((cap) => cap.account));
	for (const provider of Object.keys(ledger.providers))
		accounts.add(spend_family(provider));
	const cap_for = (
		account: string,
		period: SpendPeriod,
		unit: SpendUnit,
	) =>
		caps.find(
			(cap) =>
				cap.account === account &&
				cap.period === period &&
				cap.unit === unit,
		)?.amount ?? null;
	const period_snapshot = (
		account: string,
		period: SpendPeriod,
	): SpendPeriodSnapshot => {
		const total = (sum: typeof account_totals, unit: SpendUnit) =>
			sum(ledger, account, period, unit, now, ordinary_only);
		const reserved = (unit: SpendUnit) =>
			ordinary_only
				? amount_sum(
						unit,
						total(reserved_totals, unit),
						pending_totals(account, unit, true),
					)
				: total(reserved_totals, unit);
		return {
			period: period_key(period, now),
			reset_at: period_reset(period, now).toISOString(),
			usd: total(account_totals, 'usd'),
			credits: total(account_totals, 'credits'),
			reserved_usd: reserved('usd'),
			reserved_credits: reserved('credits'),
			cap_usd: cap_for(account, period, 'usd'),
			cap_credits: cap_for(account, period, 'credits'),
		};
	};
	const snapshot: Record<string, SpendAccountSnapshot> = {};
	for (const account of [...accounts].sort()) {
		const providers = Object.keys(ledger.providers)
			.filter((provider) => cap_matches(account, provider))
			.sort();
		const day = period_snapshot(account, 'daily');
		const month = period_snapshot(account, 'monthly');
		const blocked = caps.some((cap) => {
			if (cap.account !== account) return false;
			const bucket = cap.period === 'daily' ? day : month;
			return (
				amount_sum(
					cap.unit,
					bucket[cap.unit],
					bucket[`reserved_${cap.unit}`],
				) >= cap.amount
			);
		});
		snapshot[account] = { providers, day, month, blocked };
	}
	return {
		enabled: true as const,
		caps: caps.map((cap) => ({ ...cap })),
		accounts: snapshot,
		// Whether this process's last ledger write reached the disk;
		// null before its first. After a failure the totals above are
		// this process's own and the file is behind them.
		ledger: {
			last_write_ok: last_write?.ok ?? null,
			last_write_at: last_write?.at.toISOString() ?? null,
			last_write_error: last_write?.error ?? null,
		},
	};
};

/** Test support: forget the in-process copy; the file is left alone. */
export const reset_spend_ledger = () => {
	memory = undefined;
	unsaved = false;
	last_write = undefined;
	warned.clear();
	announced = undefined;
	estimates.clear();
	in_flight.clear();
	wake();
};
