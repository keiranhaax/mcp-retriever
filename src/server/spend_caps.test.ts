import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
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
	create_error_response,
	public_error_metadata,
} from '../common/errors.js';
import {
	get_resource_snapshot,
	with_provider_slot,
} from '../common/resource_limits.js';
import { config } from '../config/env.js';
import {
	get_provider_health_snapshot,
	reset_provider_health,
} from './provider_health.js';
import {
	assert_spend_within_cap,
	configured_spend_caps,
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
} from './spend_caps.js';
import { initialize_providers } from './tools/index.js';

let directory: string;
const ledger = () => join(directory, 'spend-ledger.json');
const read_ledger = () => JSON.parse(readFileSync(ledger(), 'utf8'));
const noon = new Date('2026-10-01T12:00:00.000Z');

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-spend-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_SPEND_CAPS', '');
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_spend_ledger();
});

afterEach(() => {
	reset_spend_ledger();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

describe('parse_spend_caps', () => {
	it('is empty when unset or blank', () => {
		expect(parse_spend_caps(undefined)).toEqual([]);
		expect(parse_spend_caps('')).toEqual([]);
		expect(parse_spend_caps(' , ')).toEqual([]);
	});

	it('parses account, period, unit and decimal amounts', () => {
		expect(
			parse_spend_caps(
				' exa:daily:usd=1.50, exa:monthly:usd=20 ,tavily:monthly:credits=1000,firecrawl_agent:daily:credits=0',
			),
		).toEqual([
			{ account: 'exa', period: 'daily', unit: 'usd', amount: 1.5 },
			{ account: 'exa', period: 'monthly', unit: 'usd', amount: 20 },
			{
				account: 'tavily',
				period: 'monthly',
				unit: 'credits',
				amount: 1000,
			},
			{
				account: 'firecrawl_agent',
				period: 'daily',
				unit: 'credits',
				amount: 0,
			},
		]);
	});

	it.each([
		['exa=1', 'expected account'],
		['exa:weekly:usd=1', 'expected account'],
		['exa:daily:dollars=1', 'expected account'],
		['Exa:daily:usd=1', 'account "Exa"'],
		['exa:daily:usd=-1', 'amount "-1"'],
		['exa:daily:usd=1e3', 'amount "1e3"'],
		['exa:daily:usd=', 'expected account'],
		['exa:daily:usd=1.1234567', 'amount "1.1234567"'],
		['exa:daily:usd=10000000000', 'amount "10000000000"'],
		['exa:daily:usd=1,exa:daily:usd=2', 'Duplicate'],
	])('rejects %s', (raw, fragment) => {
		expect(() => parse_spend_caps(raw)).toThrow(fragment);
	});
});

describe('periods', () => {
	it('groups providers by credential family', () => {
		expect(spend_family('exa_deep_research')).toBe('exa');
		expect(spend_family('tavily')).toBe('tavily');
		expect(spend_family('firecrawl_agent')).toBe('firecrawl');
		expect(spend_family('brave_news')).toBe('brave');
		expect(spend_family('you')).toBe('you');
		expect(spend_family('exact')).toBe('exact');
	});

	it('resets at the next UTC midnight or first of next month', () => {
		expect(period_reset('daily', noon).toISOString()).toBe(
			'2026-10-02T00:00:00.000Z',
		);
		expect(period_reset('monthly', noon).toISOString()).toBe(
			'2026-11-01T00:00:00.000Z',
		);
		const year_end = new Date('2026-12-31T23:59:59.999Z');
		expect(period_reset('daily', year_end).toISOString()).toBe(
			'2027-01-01T00:00:00.000Z',
		);
		expect(period_reset('monthly', year_end).toISOString()).toBe(
			'2027-01-01T00:00:00.000Z',
		);
	});
});

describe('ledger', () => {
	it('does nothing at all when no cap is configured', () => {
		record_spend('exa', { usd: 0.5 }, { now: noon });
		expect(existsSync(ledger())).toBe(false);
		expect(spend_cap_reached('exa', noon)).toBeUndefined();
		expect(() => assert_spend_within_cap('exa', noon)).not.toThrow();
		expect(get_spend_snapshot(noon)).toEqual({ enabled: false });
	});

	it('persists per-provider UTC day and month totals in a private file', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:monthly:usd=20');
		record_spend('exa', { usd: 0.007 }, { now: noon });
		record_spend('exa_answer', { usd: 0.01 }, { now: noon });
		record_spend('tavily', { credits: 2 }, { now: noon });
		expect(statSync(ledger()).mode & 0o777).toBe(0o600);
		expect(readdirSync(directory)).toEqual(['spend-ledger.json']);
		expect(read_ledger()).toEqual({
			version: 1,
			providers: {
				exa: {
					day: { period: '2026-10-01', usd: 0.007, credits: 0 },
					month: { period: '2026-10', usd: 0.007, credits: 0 },
				},
				exa_answer: {
					day: { period: '2026-10-01', usd: 0.01, credits: 0 },
					month: { period: '2026-10', usd: 0.01, credits: 0 },
				},
				tavily: {
					day: { period: '2026-10-01', usd: 0, credits: 2 },
					month: { period: '2026-10', usd: 0, credits: 2 },
				},
			},
			jobs: [],
		});
		// A fresh process reads the same totals back.
		reset_spend_ledger();
		expect(get_spend_snapshot(noon)).toMatchObject({
			enabled: true,
			accounts: {
				exa: {
					providers: ['exa', 'exa_answer'],
					month: { usd: 0.017, credits: 0, cap_usd: 20 },
				},
			},
		});
	});

	it('rolls the day and month windows over without touching the other', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		record_spend('exa', { usd: 0.4 }, { now: noon });
		const next_day = new Date('2026-10-02T01:00:00.000Z');
		record_spend('exa', { usd: 0.3 }, { now: next_day });
		expect(read_ledger().providers.exa).toEqual({
			day: { period: '2026-10-02', usd: 0.3, credits: 0 },
			month: { period: '2026-10', usd: 0.7, credits: 0 },
		});
		const next_month = new Date('2026-11-01T00:00:00.000Z');
		record_spend('exa', { usd: 0.2 }, { now: next_month });
		expect(read_ledger().providers.exa).toEqual({
			day: { period: '2026-11-01', usd: 0.2, credits: 0 },
			month: { period: '2026-11', usd: 0.2, credits: 0 },
		});
	});

	it('adds only the increment of cumulative job usage', () => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'firecrawl:monthly:credits=100',
		);
		const job = { job_id: 'job-1', now: noon };
		record_spend('firecrawl_agent', { credits: 5 }, job);
		record_spend('firecrawl_agent', { credits: 5 }, job);
		record_spend('firecrawl_agent', { credits: 12 }, job);
		record_spend('firecrawl_agent', { credits: 12 }, job);
		// A different job with the same id namespace on another provider.
		record_spend('tavily_research', { credits: 3 }, job);
		expect(read_ledger().providers.firecrawl_agent.month).toEqual({
			period: '2026-10',
			usd: 0,
			credits: 12,
		});
		expect(read_ledger().jobs).toEqual([
			{
				id: 'job-1',
				provider: 'firecrawl_agent',
				usd: 0,
				credits: 12,
			},
			{
				id: 'job-1',
				provider: 'tavily_research',
				usd: 0,
				credits: 3,
			},
		]);
		for (let i = 0; i < 300; i++)
			record_spend(
				'firecrawl_agent',
				{ credits: 1 },
				{ job_id: `bulk-${i}`, now: noon },
			);
		expect(read_ledger().jobs).toHaveLength(256);
	});

	it('refuses a provider whose family or exact cap is reached', () => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'exa:daily:usd=0.02,tavily_research:monthly:credits=3,brave:daily:credits=0',
		);
		record_spend('exa', { usd: 0.007 }, { now: noon });
		record_spend('exa_answer', { usd: 0.013 }, { now: noon });
		record_spend('tavily', { credits: 10 }, { now: noon });
		record_spend('tavily_research', { credits: 2 }, { now: noon });

		expect(spend_cap_reached('exa_deep_research', noon)).toEqual({
			account: 'exa',
			period: 'daily',
			unit: 'usd',
			amount: 0.02,
			spent: 0.02,
			reset_at: new Date('2026-10-02T00:00:00.000Z'),
		});
		// The exact cap counts only its own provider, not the family.
		expect(
			spend_cap_reached('tavily_research', noon),
		).toBeUndefined();
		expect(spend_cap_reached('tavily', noon)).toBeUndefined();
		record_spend('tavily_research', { credits: 1 }, { now: noon });
		expect(spend_cap_reached('tavily_research', noon)).toMatchObject({
			account: 'tavily_research',
			spent: 3,
		});
		expect(spend_cap_reached('tavily', noon)).toBeUndefined();
		// A zero cap blocks a provider that never reports usage.
		expect(spend_cap_reached('brave_news', noon)).toMatchObject({
			account: 'brave',
			spent: 0,
		});
		expect(spend_cap_reached('you', noon)).toBeUndefined();
		// The window rolls over and the provider is usable again.
		expect(
			spend_cap_reached('exa', new Date('2026-10-02T00:00:00.000Z')),
		).toBeUndefined();

		let error: unknown;
		try {
			assert_spend_within_cap('exa_answer', noon);
		} catch (thrown) {
			error = thrown;
		}
		expect(public_error_metadata(error)).toEqual({
			kind: 'spend_cap',
			retryable: false,
			provider: 'exa_answer',
			reset_at: '2026-10-02T00:00:00.000Z',
		});
		expect(create_error_response(error)).toEqual({
			error:
				'exa_answer error [PROVIDER_ERROR]: Spending cap reached for exa: 0.02 usd per UTC day; resets at 2026-10-02T00:00:00.000Z',
		});
		expect(get_spend_snapshot(noon)).toMatchObject({
			enabled: true,
			caps: [
				{
					account: 'exa',
					period: 'daily',
					unit: 'usd',
					amount: 0.02,
				},
				{
					account: 'tavily_research',
					period: 'monthly',
					unit: 'credits',
					amount: 3,
				},
				{
					account: 'brave',
					period: 'daily',
					unit: 'credits',
					amount: 0,
				},
			],
			accounts: {
				exa: {
					providers: ['exa', 'exa_answer'],
					day: {
						period: '2026-10-01',
						reset_at: '2026-10-02T00:00:00.000Z',
						usd: 0.02,
						credits: 0,
						cap_usd: 0.02,
						cap_credits: null,
					},
					month: { usd: 0.02, cap_usd: null },
					blocked: true,
				},
				tavily: {
					providers: ['tavily', 'tavily_research'],
					blocked: false,
				},
				tavily_research: {
					providers: ['tavily_research'],
					month: { credits: 3, cap_credits: 3 },
					blocked: true,
				},
				brave: { providers: [], blocked: true },
			},
		});
		expect(JSON.stringify(get_spend_snapshot(noon))).not.toContain(
			directory,
		);
	});

	it('ignores malformed usage, cached-only and empty reports', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		record_spend('exa', null, { now: noon });
		record_spend(
			'exa',
			{ usd: -1, credits: Number.NaN },
			{ now: noon },
		);
		record_spend('exa', {}, { now: noon });
		record_spend('Not Safe', { usd: 1 }, { now: noon });
		expect(existsSync(ledger())).toBe(false);
	});

	it('survives a malformed or unreadable ledger file by keeping in-process totals', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		writeFileSync(ledger(), '{not json');
		record_spend('exa', { usd: 0.5 }, { now: noon });
		expect(read_ledger().providers.exa.day.usd).toBe(0.5);
		// The damaged file is kept aside and named; nothing was readable.
		expect(console.warn).toHaveBeenCalledWith(
			expect.stringMatching(
				/^Spend ledger parse failed \(malformed\); moved it to spend-ledger\.json\.malformed-\d{8}T\d{9}Z; nothing in it could be read$/,
			),
		);
		// Foreign shapes are not trusted; counted fields are re-validated.
		writeFileSync(
			ledger(),
			JSON.stringify({
				version: 1,
				providers: {
					exa: {
						day: { period: '2026-10-01', usd: '9', credits: -4 },
						month: { period: '2026-10', usd: 0.25, credits: 0 },
					},
					'../escape': {
						day: { period: '2026-10-01', usd: 9, credits: 0 },
						month: { period: '2026-10', usd: 9, credits: 0 },
					},
				},
				jobs: [{ id: 'x'.repeat(201), provider: 'exa' }],
			}),
		);
		reset_spend_ledger();
		expect(get_spend_snapshot(noon)).toMatchObject({
			accounts: {
				exa: { day: { usd: 0, credits: 0 }, month: { usd: 0.25 } },
			},
		});
		expect(read_ledger().providers).toHaveProperty('../escape');
		record_spend('exa', { usd: 0.1 }, { now: noon });
		expect(read_ledger()).toEqual({
			version: 1,
			providers: {
				exa: {
					day: { period: '2026-10-01', usd: 0.1, credits: 0 },
					month: { period: '2026-10', usd: 0.35, credits: 0 },
				},
			},
			jobs: [],
		});
	});

	it('merges with totals another process wrote between calls', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		record_spend('exa', { usd: 0.1 }, { now: noon });
		const other = read_ledger();
		other.providers.exa.day.usd = 0.6;
		other.providers.exa.month.usd = 0.6;
		writeFileSync(ledger(), JSON.stringify(other));
		record_spend('exa', { usd: 0.1 }, { now: noon });
		expect(read_ledger().providers.exa.day.usd).toBeCloseTo(0.7);
		expect(spend_cap_reached('exa', noon)).toBeUndefined();
		writeFileSync(
			ledger(),
			JSON.stringify({
				...other,
				providers: {
					exa: {
						day: { period: '2026-10-01', usd: 1, credits: 0 },
						month: { period: '2026-10', usd: 1, credits: 0 },
					},
				},
			}),
		);
		expect(spend_cap_reached('exa', noon)).toMatchObject({
			spent: 1,
		});
	});
});

describe('accounts', () => {
	it.each([
		'tavily_extract',
		'exa_contents',
		'firecrawl_scrape',
		'exaa',
	])(
		'fails on %s, which no tool records spend under, and lists the valid names',
		(account) => {
			let message = '';
			try {
				parse_spend_caps(`${account}:daily:credits=0`);
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message).toBe(
				`Invalid RETRIEVER_SPEND_CAPS account "${account}": no tool records spend under it; use one of ${spend_accounts().join(', ')}`,
			);
			expect(message).toContain('tavily, tavily_research');
		},
	);

	it('accepts every family and every key tools record under', () => {
		expect(spend_accounts()).toEqual(
			expect.arrayContaining([
				'brave',
				'context',
				'exa',
				'firecrawl',
				'tavily',
				'firecrawl_agent',
				'linkup',
			]),
		);
		for (const account of spend_accounts())
			expect(parse_spend_caps(`${account}:daily:usd=1`)).toEqual([
				{ account, period: 'daily', unit: 'usd', amount: 1 },
			]);
	});

	it('lists exactly the keys the tools register when every provider is configured', () => {
		const settings = Object.values(config).flatMap(Object.values) as {
			api_key?: string;
		}[];
		const keys = settings.map((item) => item.api_key);
		const searxng = config.search.searxng.base_url;
		vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			for (const item of settings) item.api_key = 'drift-fixture-key';
			config.search.searxng.base_url = 'https://searxng.example.test';
			initialize_providers();
			const registered = Object.values(
				get_provider_health_snapshot(),
			).flatMap(Object.keys);
			expect([...new Set(registered)].sort()).toEqual(
				[...new Set(SPEND_PROVIDERS)].sort(),
			);
		} finally {
			settings.forEach((item, i) => {
				item.api_key = keys[i];
			});
			config.search.searxng.base_url = searxng;
			reset_provider_health();
		}
	});

	it('makes context one account and one concurrency pool', async () => {
		expect(spend_family('context_dev')).toBe('context');
		expect(spend_family('context_answers')).toBe('context');
		expect(spend_family('context')).toBe('context');
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'context:daily:credits=0');
		for (const provider of [
			'context',
			'context_dev',
			'context_answers',
		])
			expect(spend_cap_reached(provider, noon)).toMatchObject({
				account: 'context',
			});
		await with_provider_slot(
			'context_answers',
			undefined,
			async () => {
				expect(
					get_resource_snapshot().providers.context,
				).toMatchObject({
					active: 1,
				});
			},
		);
		expect(get_resource_snapshot().providers).not.toHaveProperty(
			'context_answers',
		);
	});

	it('says once on stderr which caps no reported usage can reach', () => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'brave:daily:credits=5,exa:daily:usd=1,exa:daily:credits=2,you:monthly:usd=1,context:daily:credits=0,firecrawl:daily:credits=10,tavily_research:monthly:usd=3',
		);
		configured_spend_caps();
		configured_spend_caps();
		record_spend('exa', { usd: 0.1 }, { now: noon });
		const lines = vi
			.mocked(console.warn)
			.mock.calls.map(([line]) => line)
			.filter((line) => String(line).startsWith('Spending cap'));
		expect(lines).toEqual([
			'Spending cap brave:daily:credits can only block at 0: no provider under brave reports credits usage',
			'Spending cap exa:daily:credits can only block at 0: no provider under exa reports credits usage',
			'Spending cap you:monthly:usd can only block at 0: no provider under you reports usd usage',
			'Spending cap context:daily:credits can only block at 0: no provider under context reports credits usage',
			'Spending cap tavily_research:monthly:usd can only block at 0: no provider under tavily_research reports usd usage',
		]);
	});
});

// Let pending promise callbacks run.
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('reservations', () => {
	it('leaves uncapped providers and providers that report nothing alone', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		const free = await Promise.all(
			Array.from({ length: 5 }, () => reserve_spend('tavily')),
		);
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'brave:daily:credits=5');
		// Brave never reports usage, so its cap cannot move: no waiting.
		const brave = await Promise.all(
			Array.from({ length: 5 }, () => reserve_spend('brave')),
		);
		for (const lease of [...free, ...brave])
			lease.release({ usd: 1 });
		expect(existsSync(ledger())).toBe(false);
	});

	it('counts calls in flight and waits instead of refusing before the first observation', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		const probe = await reserve_spend('exa', { key: 'search' });
		let admitted = false;
		const waiting = reserve_spend('exa', { key: 'search' }).then(
			(lease) => {
				admitted = true;
				return lease;
			},
		);
		await settle();
		expect(admitted).toBe(false);
		record_spend('exa', { usd: 0.6 });
		probe.release({ usd: 0.6 });
		const second = await waiting;
		// 0.6 recorded plus 0.6 in flight reaches the cap.
		await expect(
			reserve_spend('exa', { key: 'search' }),
		).rejects.toMatchObject({
			details: { cause: 'spend_cap', account: 'exa', spent: 0.6 },
		});
		expect(() => assert_spend_within_cap('exa_answer')).toThrow(
			'Spending cap reached for exa',
		);
		// A failed call releases without recording; the next one fits.
		second.release();
		const third = await reserve_spend('exa', { key: 'search' });
		third.release();
		third.release();
		expect(spend_cap_reached('exa')).toBeUndefined();
	});

	it('admits a call of known cost while another kind probes the account', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		note_spend_estimate('search', { usd: 0.1 });
		// A first deep-research call after a restart: cost unknown.
		const probe = await reserve_spend('exa_deep_research', {
			key: 'research',
		});
		let admitted = false;
		const known = reserve_spend('exa', { key: 'search' }).then(
			(lease) => {
				admitted = true;
				return lease;
			},
		);
		await settle();
		expect(admitted).toBe(true);
		// It still counts against the cap beside the probe.
		const snapshot = get_spend_snapshot();
		expect(snapshot.enabled && snapshot.accounts.exa?.blocked).toBe(
			false,
		);
		(await known).release({ usd: 0.1 });
		probe.release({ usd: 0.5 });
	});

	it('runs two calls of unknown cost on one account one at a time', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		const probe = await reserve_spend('exa_deep_research', {
			key: 'research',
		});
		let admitted = false;
		const other = reserve_spend('exa', { key: 'answer' }).then(
			(lease) => {
				admitted = true;
				return lease;
			},
		);
		await settle();
		expect(admitted).toBe(false);
		probe.release({ usd: 0.2 });
		(await other).release({ usd: 0.2 });
		expect(admitted).toBe(true);
	});

	it('gives up a wait on abort and leaves nothing reserved', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		const probe = await reserve_spend('exa', { key: 'search' });
		const controller = new AbortController();
		const waiting = reserve_spend('exa', {
			key: 'search',
			signal: controller.signal,
		});
		controller.abort();
		await expect(waiting).rejects.toMatchObject({
			name: 'AbortError',
		});
		probe.release({ usd: 0.6 });
		record_spend('exa', { usd: 0.6 });
		// Had the aborted call kept a reservation, 0.6 + 0.6 would refuse.
		const next = await reserve_spend('exa', { key: 'search' });
		next.release();
	});

	it('reserves a known bound and refuses one that does not fit', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=10');
		const first = await reserve_spend('firecrawl_agent', {
			max_usage: { credits: 6 },
		});
		let error: unknown;
		try {
			await reserve_spend('firecrawl_agent', {
				max_usage: { credits: 6 },
			});
		} catch (thrown) {
			error = thrown;
		}
		expect(public_error_metadata(error)).toMatchObject({
			kind: 'spend_cap',
			provider: 'firecrawl_agent',
		});
		expect(create_error_response(error).error).toMatch(
			/^firecrawl_agent error \[PROVIDER_ERROR\]: Spending cap for firecrawl cannot cover 6 credits: 10 credits per UTC day; resets at /,
		);
		// Exactly filling the cap is allowed.
		const second = await reserve_spend('firecrawl_agent', {
			max_usage: { credits: 4 },
		});
		// A call of unknown cost on the same family now sees 10 in flight.
		await expect(reserve_spend('firecrawl')).rejects.toMatchObject({
			details: { cause: 'spend_cap' },
		});
		first.release();
		second.release();
		const after = await reserve_spend('firecrawl');
		after.release();
	});

	it('estimates from the recent calls of a kind, not the dearest since the restart', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		record_spend('exa', { usd: 0.6 });
		note_spend_estimate('search', { usd: 0.5 });
		// A second call refused or admitted beside one held call shows
		// what the held call reserved: 0.6 + 0.5 reaches the cap,
		// 0.6 + 0.01 does not.
		const beside_one = async () => {
			const held = await reserve_spend('exa', { key: 'search' });
			try {
				(await reserve_spend('exa', { key: 'search' })).release();
				return 'admitted';
			} catch {
				return 'refused';
			} finally {
				held.release();
			}
		};
		expect(await beside_one()).toBe('refused');
		for (let call = 1; call <= 15; call++)
			note_spend_estimate('search', { usd: 0.01 });
		// The dear call is still among the last 16.
		expect(await beside_one()).toBe('refused');
		note_spend_estimate('search', { usd: 0.01 });
		expect(await beside_one()).toBe('admitted');
		// Another dear call raises it again at once.
		note_spend_estimate('search', { usd: 0.5 });
		expect(await beside_one()).toBe('refused');
	});

	it('keeps a zero cap blocking a bound in another unit', async () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl_agent:daily:usd=0');
		await expect(
			reserve_spend('firecrawl_agent', { max_usage: { credits: 5 } }),
		).rejects.toMatchObject({ details: { cause: 'spend_cap' } });
	});
});

describe('job reservations', () => {
	it('holds a started job until a terminal report replaces the bound with the actual figure', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=10');
		reserve_job_spend(
			'firecrawl_agent',
			'job-1',
			{ credits: 6 },
			noon,
		);
		const day = () =>
			(get_spend_snapshot(noon) as any).accounts.firecrawl.day;
		expect(day()).toMatchObject({ credits: 0, reserved_credits: 6 });
		expect(
			spend_cap_reached('firecrawl_agent', noon),
		).toBeUndefined();
		const job = { job_id: 'job-1', now: noon };
		record_spend('firecrawl_agent', { credits: 2 }, job);
		record_spend('firecrawl_agent', { credits: 2 }, job);
		expect(day()).toMatchObject({ credits: 2, reserved_credits: 4 });
		record_spend(
			'firecrawl_agent',
			{ credits: 3 },
			{ ...job, terminal: true },
		);
		expect(day()).toMatchObject({ credits: 3, reserved_credits: 0 });
		// A terminal read that reports nothing keeps a reservation.
		reserve_job_spend(
			'firecrawl_agent',
			'job-2',
			{ credits: 7 },
			noon,
		);
		record_spend(
			'firecrawl_agent',
			{},
			{ job_id: 'job-2', terminal: true, now: noon },
		);
		expect(spend_cap_reached('firecrawl_agent', noon)).toMatchObject({
			account: 'firecrawl',
			spent: 10,
		});
		expect(read_ledger().jobs).toContainEqual({
			id: 'job-2',
			provider: 'firecrawl_agent',
			usd: 0,
			credits: 0,
			reserved: {
				usd: 0,
				credits: 7,
				day: '2026-10-01',
				month: '2026-10',
			},
		});
		// It survives a restart and lasts for the period it was made in.
		reset_spend_ledger();
		expect(spend_cap_reached('firecrawl_agent', noon)).toMatchObject({
			spent: 10,
		});
		expect(
			spend_cap_reached(
				'firecrawl_agent',
				new Date('2026-10-02T00:00:00.000Z'),
			),
		).toBeUndefined();
	});

	it('evicts settled job records before live reservations', () => {
		vi.stubEnv(
			'RETRIEVER_SPEND_CAPS',
			'firecrawl:monthly:credits=1000',
		);
		reserve_job_spend(
			'firecrawl_agent',
			'held',
			{ credits: 50 },
			noon,
		);
		for (let i = 0; i < 300; i++)
			record_spend(
				'firecrawl_agent',
				{ credits: 0 },
				{ job_id: `settled-${i}`, now: noon },
			);
		expect(read_ledger().jobs).toHaveLength(256);
		expect(read_ledger().jobs[0]).toMatchObject({ id: 'held' });
	});
});

describe('ledger failures', () => {
	it('never throws when the result directory is unusable and keeps counting in process', () => {
		vi.stubEnv('RETRIEVER_SPEND_CAPS', 'exa:daily:usd=1');
		rmSync(directory, { recursive: true, force: true });
		writeFileSync(directory, 'not a directory');
		expect(() =>
			record_spend('exa', { usd: 0.5 }, { now: noon }),
		).not.toThrow();
		expect(() =>
			reserve_job_spend(
				'firecrawl_agent',
				'job',
				{ credits: 1 },
				noon,
			),
		).not.toThrow();
		expect(() => spend_cap_reached('exa', noon)).not.toThrow();
		record_spend('exa', { usd: 0.5 }, { now: noon });
		expect(spend_cap_reached('exa', noon)).toMatchObject({
			spent: 1,
		});
		expect(console.warn).toHaveBeenCalledWith(
			expect.stringMatching(/^Spend ledger (read|write) failed \(E/),
		);
	});
});
