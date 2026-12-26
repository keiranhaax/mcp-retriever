import { randomUUID } from 'node:crypto';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ensure_result_dir } from '../common/result_store.js';
import {
	record_spend,
	reserve_job_spend,
	reset_spend_ledger,
} from './spend_caps.js';
import { open_budget, quoted_route } from './research_budget.js';

const limits = {
	max_cost_usd: 0.006,
	max_tavily_credits: 1,
	max_requests: 4,
};
const open = (cursor?: string, fingerprint = 'same-task') =>
	open_budget(limits, fingerprint, cursor);
beforeEach(() => {
	vi.stubEnv(
		'RETRIEVER_RESULT_DIR',
		join(ensure_result_dir(), randomUUID()),
	);
	reset_spend_ledger();
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-12-26T00:00:00Z'));
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

it('keeps integer balances and unknown charges on disk across connections and consumes a continuation once', () => {
	const cursor = randomUUID();
	const task = open();
	task.reserve('brave');
	task.reserve('tavily');
	task.publish(cursor, 'same-task');
	task.close();
	expect(
		statSync(join(ensure_result_dir(), 'research.sqlite')).mode &
			0o777,
	).toBe(0o600);
	expect(() => open(cursor, 'other-task')).toThrow();
	const next = open(cursor);
	try {
		expect(() => open(cursor)).toThrow();
		expect(next.remaining()).toEqual({
			requests: 2,
			usd_micros: 1000,
			tavily_credits: 0,
			unknown_attempts: 2,
		});
		expect(() => next.reserve('tavily_extract')).toThrow();
		next.reserve('exa_contents');
		expect(() => next.reserve('exa_contents')).toThrow();
		expect(next.remaining().requests).toBe(1);
	} finally {
		next.close();
	}
});

it('retains a reservation after an interrupted call, even for a stricter account limit on a new task', () => {
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:monthly:credits=1');
	const first = open();
	first.reserve('tavily_extract');
	first.close();
	const second = open();
	try {
		expect(() => second.reserve('tavily')).toThrow();
		expect(second.remaining().requests).toBe(4);
	} finally {
		second.close();
	}
});

it.each([
	[0.2, false],
	[0.20000001, true],
] as const)(
	'counts 0.1 plus %s prior credits against an exact 1.3 cap',
	(addend, refuse) => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:daily:credits=1.3');
		record_spend('tavily', { credits: 0.1 });
		record_spend('tavily', { credits: addend });
		reset_spend_ledger();
		const task = open();
		try {
			const dispatch = () => task.reserve('tavily');
			if (refuse) expect(dispatch).toThrow('account_cap');
			else expect(dispatch).not.toThrow();
		} finally {
			task.close();
		}
	},
);

it.each([
	[1.5, true],
	[1.500001, false],
] as const)(
	'accounts for prior fractional spend and job reservations at a %s credit cap',
	(cap, refuse) => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:daily:credits=' + cap);
		record_spend('tavily', { credits: 0.250001 });
		reserve_job_spend('tavily_research', 'active', { credits: 0.25 });
		const task = open();
		try {
			const dispatch = () => task.reserve('tavily');
			if (refuse) expect(dispatch).toThrow('account_cap');
			else expect(dispatch).not.toThrow();
		} finally {
			task.close();
		}
	},
);

it.each([
	['daily', '2026-12-30T00:00:00.000Z', '2026-12-30T23:59:59.999Z'],
	['monthly', '2026-12-26T00:00:00.000Z', '2026-12-31T23:59:59.999Z'],
])(
	'keeps a fractional report across tasks until the %s UTC reset',
	(period, start, end) => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'tavily:' + period + ':credits=1.5',
		);
		vi.setSystemTime(new Date(start));
		const first = open();
		first.reserve('tavily')({ credits: 0.500001 });
		first.close();
		vi.setSystemTime(new Date(end));
		const second = open();
		try {
			expect(() => second.reserve('tavily')).toThrow('account_cap');
			vi.advanceTimersByTime(1);
			expect(() => second.reserve('tavily')).not.toThrow();
		} finally {
			second.close();
		}
	},
);

it('does not refund failed attempts or turn a report into a second charge', () => {
	const task = open();
	try {
		task.reserve('exa_contents');
		const settle = task.reserve('exa_contents');
		settle({ usd: 0.0005 });
		expect(task.remaining()).toMatchObject({
			requests: 2,
			usd_micros: 4000,
			unknown_attempts: 1,
		});
	} finally {
		task.close();
	}
});

it.each([{ usd: 0.002 }, { credits: 1 }])(
	'suspends a mispriced route after a conflicting report %j',
	(usage) => {
		const task = open();
		try {
			const settle = task.reserve('exa_contents');
			expect(() => settle(usage)).toThrow();
		} finally {
			task.close();
		}
		const later = open();
		try {
			expect(() => later.reserve('exa_contents')).toThrow();
		} finally {
			later.close();
		}
	},
);

it('keeps a contradictory report recoverable before its transaction commits', async () => {
	const { DatabaseSync } = await import('node:sqlite');
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'tavily:monthly:credits=2');
	const pending = join(
		ensure_result_dir(),
		'research-tavily.pending',
	);
	const first = open();
	const settle = first.reserve('tavily');
	const writer = new DatabaseSync(
		join(ensure_result_dir(), 'research.sqlite'),
	);
	try {
		writer.exec(`CREATE TRIGGER stop_suspension BEFORE INSERT ON suspended
			BEGIN SELECT RAISE(ABORT, 'settlement failure'); END`);
		expect(() => settle({ credits: 2 })).toThrow('storage_failure');
	} finally {
		writer.close();
		first.close();
	}
	expect(statSync(pending).mode & 0o777).toBe(0o600);
	const later = open();
	try {
		expect(() => later.reserve('tavily')).toThrow('storage_failure');
		expect(() => later.reserve('brave', 'tavily_extract')).toThrow(
			'storage_failure',
		);
	} finally {
		later.close();
	}
});

it('clears only its own marker after a successful route suspension', () => {
	const pending = join(
		ensure_result_dir(),
		'research-tavily.pending',
	);
	const task = open();
	try {
		const settle = task.reserve('tavily');
		expect(() => settle({ credits: 2 })).toThrow('price_mismatch');
		expect(existsSync(pending)).toBe(false);
	} finally {
		task.close();
	}
	const later = open();
	try {
		expect(() => later.reserve('tavily')).toThrow('price_mismatch');
		const settle = later.reserve('tavily_extract');
		writeFileSync(pending, 'other writer', {
			flag: 'wx',
			mode: 0o600,
		});
		expect(() => settle({ credits: 2 })).toThrow('price_mismatch');
		expect(existsSync(pending)).toBe(true);
	} finally {
		later.close();
	}
});

it('refuses stale prices, expired continuations, and new attempts past the request cap', () => {
	const task = open_budget(
		{ ...limits, max_requests: 1 },
		'same-task',
	);
	const cursor = randomUUID();
	task.reserve('exa_contents');
	expect(() => task.reserve('brave')).toThrow();
	task.publish(cursor, 'same-task');
	task.close();
	vi.advanceTimersByTime(86400001);
	expect(() => open(cursor)).toThrow();
	vi.setSystemTime(new Date('2028-01-01T00:00:00Z'));
	const late = open();
	try {
		expect(() => late.reserve('tavily')).toThrow();
	} finally {
		late.close();
	}
});

it('refuses unsupported shapes even on a priced provider', () => {
	const read = (body: object) =>
		quoted_route(
			'exa_contents',
			'https://api.exa.ai/contents',
			'POST',
			JSON.stringify(body),
		);
	const basic = {
		urls: ['https://example.test'],
		text: true,
		highlights: false,
	};
	expect(read(basic)).toBe('exa_contents');
	expect(() => read({ ...basic, highlights: true })).toThrow();
	expect(() => read({ ...basic, summary: {} })).toThrow();
	expect(() =>
		read({
			...basic,
			urls: ['https://example.test/1', 'https://example.test/2'],
		}),
	).toThrow();
	expect(() =>
		quoted_route(
			'tavily',
			'https://api.tavily.com/search',
			'POST',
			'{"search_depth":"advanced"}',
		),
	).toThrow();
});
