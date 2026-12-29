import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { EvalManifest } from '../../scripts/eval/scoring.mjs';

const script = fileURLToPath(
	new URL('../../scripts/eval-routing.mjs', import.meta.url),
);
const { queries } = JSON.parse(
	readFileSync(
		new URL('./fixtures/eval-queries/manifest.json', import.meta.url),
		'utf8',
	),
) as EvalManifest;

const run = (flag: string, input?: unknown) =>
	spawnSync(process.execPath, [script, flag], {
		input: JSON.stringify(input),
		encoding: 'utf8',
		timeout: 10000,
		env: {},
	});

it('reproduces D1 without treating missing attempts or failed charges as free', () => {
	const result = run('--synthetic');
	expect(result.status, result.stderr).toBe(0);
	expect(JSON.parse(result.stdout)).toMatchObject({
		mode: 'synthetic',
		objective: 'url_discovery',
		queries: 25,
		matched: 23,
		changed: 11,
		excluded: [
			{ id: 'docs-mcp-specification', reason: 'missing' },
			{ id: 'code-tmcp', reason: 'skipped' },
		],
		hit_at_5: { wins: 5, ties: 18, losses: 0 },
		manual: {
			hits: 17,
			answered: 23,
			credits_by_family: { alpha: { total: 23, samples: 23 } },
			answered_ms: { p95: 100 },
		},
		candidate: {
			hits: 22,
			answered: 22,
			failed: 1,
			answered_ms: { samples: 22, p95: 400 },
			failed_ms: { samples: 1, p50: 40 },
			usd: { total: 0.05, samples: 10 },
			credits_by_family: {
				alpha: { total: 12, samples: 12 },
				beta: { total: null, samples: 0, unknown: 11 },
			},
			attempts: { total: null, samples: 0 },
		},
	});
	expect(result.stdout).not.toContain('https://');
});

const provider = {
	configured: true,
	supports_request: true,
	family: 'shared',
	age_ms: 10,
	cost: { usd: 0.005, credits: 0 },
};
const context = {
	as_of_ms: 100,
	timeout_ms: 500,
	top_k: 5,
	output_budget_bytes: 12000,
	budget: { usd: 0.005, credits_by_family: {} },
	max_age_ms: 10,
	manual: 'a',
	providers: { a: { ...provider, family: 'other' }, b: provider },
};

const pair = (i: number, changes = {}, other = {}) => {
	const query = queries[i];
	return ['a', 'b'].map((name) => ({
		query_id: query.id,
		provider: name,
		context: {
			...context,
			objective: query.query,
			...changes,
			...(name === 'b' ? other : {}),
		},
		status: 'ok',
		urls: query.anchors.urls?.slice(0, 1) ?? [],
	}));
};

const evaluate = (records: unknown[]) => {
	const result = run('--stdin', {
		mode: 'synthetic',
		preferred: { docs: ['b', 'a'], code: ['b', 'a'] },
		records,
	});
	expect(result.status, result.stderr).toBe(0);
	return JSON.parse(result.stdout);
};

it('honours overrides, checks eligibility before ranking and respects exact boundaries', () => {
	const restricted = (patch: object) => ({
		providers: { ...context.providers, b: { ...provider, ...patch } },
	});
	const report = evaluate([
		...pair(0, { override: 'a' }),
		...pair(1, {
			override: 'b',
			...restricted({ configured: false }),
		}),
		...pair(2, restricted({ configured: false })),
		...pair(3, { family_until_ms: { shared: 101 } }),
		...pair(4, { endpoint_until_ms: { b: 101 } }),
		...pair(5, { family_until_ms: { shared: 100 } }),
		...pair(6, restricted({ age_ms: 11 })),
		...pair(7, restricted({ age_ms: null })),
		...pair(8, restricted({ cost: null })),
		...pair(9, restricted({ cost: { usd: 0, credits: 1 } })),
		...pair(10, restricted({ cost: { usd: 0.006, credits: 0 } })),
		...pair(11, restricted({ supports_request: false })),
		...pair(12, { override: 'b' }),
	]);
	expect(report.excluded[0]).toMatchObject({
		id: queries[1].id,
		reason: 'unavailable',
	});
	expect(report.matched).toBe(12);
	expect(report.pairs).toMatchObject([
		{ manual: 'a', candidate: 'a', reason: 'override' },
		{ candidate: 'a', reason: 'unavailable' },
		{ candidate: 'a', reason: 'family_cooldown' },
		{ candidate: 'a', reason: 'endpoint_cooldown' },
		{ candidate: 'b', reason: 'preferred' },
		{ candidate: 'a', reason: 'freshness' },
		{ candidate: 'a', reason: 'freshness' },
		{ candidate: 'a', reason: 'unknown_cost' },
		{ candidate: 'a', reason: 'budget' },
		{ candidate: 'a', reason: 'budget' },
		{ candidate: 'a', reason: 'unsupported' },
		{ manual: 'b', candidate: 'b', reason: 'override' },
	]);
});

it('excludes mismatched or ambiguous captures and never guesses an absent context', () => {
	const mismatches = [
		{ objective: 'different' },
		{ as_of_ms: 99 },
		{ timeout_ms: 300 },
		{ top_k: 1 },
		{ output_budget_bytes: 2048 },
		{ max_age_ms: 20 },
		{ budget: { usd: 0, credits_by_family: { shared: 2 } } },
		{ providers: { a: provider } },
	];
	const report = evaluate([
		...mismatches.flatMap((patch, i) => pair(i, {}, patch)),
		...pair(8),
		pair(8)[0],
		...pair(9).map((row) => ({ ...row, context: undefined })),
		...pair(10, { objective: 'wrong for both' }),
	]);
	expect(report.matched).toBe(0);
	expect(report.excluded).toHaveLength(25);
	expect(report.excluded.slice(0, 11)).toMatchObject([
		...mismatches.map(() => ({ reason: 'incompatible' })),
		{ reason: 'duplicate' },
		{ reason: 'invalid_context' },
		{ reason: 'invalid_context' },
	]);
});

it('excludes non-string URLs from recorded pairs but counts empty answers and failures', () => {
	const [a, b] = pair(0);
	const [c, d] = pair(1, { top_k: 1 });
	const [empty, hit] = pair(2);
	const [success, failure] = pair(3);
	const result = run('--stdin', {
		mode: 'recorded',
		preferred: { docs: ['b', 'a'] },
		records: [
			{ ...a, urls: [null] },
			b,
			c,
			{ ...d, urls: [...d.urls, 42] },
			{ ...empty, urls: [] },
			hit,
			success,
			{ ...failure, status: 'error', urls: [] },
		],
	});
	expect(result.status, result.stderr).toBe(0);
	const report = JSON.parse(result.stdout);
	expect(report.excluded.slice(0, 2)).toEqual([
		{ id: a.query_id, reason: 'invalid_record', provider: 'a' },
		{ id: d.query_id, reason: 'invalid_record', provider: 'b' },
	]);
	expect(report.excluded).toHaveLength(23);
	expect(report).toMatchObject({
		queries: 25,
		matched: 2,
		hit_at_5: { wins: 1, ties: 0, losses: 1 },
		manual: { answered: 2, failed: 0, hits: 1 },
		candidate: { answered: 1, failed: 1, hits: 1 },
	});
});

it('keeps a selected failure, its attempts and reported zero, even if another route succeeded', () => {
	const [a, b] = pair(0);
	const report = evaluate([
		{ ...b, status: 'error', attempts: 2, usage: { usd: 0 } },
		a,
	]);
	expect(report).toMatchObject({
		matched: 1,
		hit_at_5: { wins: 0, ties: 0, losses: 1 },
		candidate: {
			failed: 1,
			attempts: { samples: 1, total: 2 },
			usd: { samples: 1, total: 0 },
			credits_by_family: { shared: { samples: 0, total: null } },
		},
	});
});

it('keeps credit caps and observed usage separate across families', () => {
	const providers = {
		a: { ...provider, family: 'other', cost: { usd: 0, credits: 1 } },
		b: { ...provider, cost: { usd: 0, credits: 2 } },
	};
	const budget = {
		usd: 0,
		credits_by_family: { other: 1, shared: 2 },
	};
	const rows = [
		...pair(0, { providers, budget }),
		...pair(1, { providers, budget, override: 'a' }),
		...pair(2, {
			providers,
			budget: { usd: 0, credits_by_family: { other: 3 } },
		}),
	].map((row) => ({
		...row,
		usage: { credits: row.provider === 'a' ? 1 : 2 },
	}));
	const report = evaluate(rows);
	expect(report.candidate).not.toHaveProperty('credits');
	expect(report.candidate.credits_by_family).toEqual({
		other: { samples: 2, unknown: 0, total: 2 },
		shared: { samples: 1, unknown: 0, total: 2 },
	});
	expect(report.pairs[2].reason).toBe('budget');
});

it('applies a family cooldown to peers but limits endpoint cooldowns to one provider', () => {
	const providers = { a: provider, b: provider };
	const report = evaluate([
		...pair(0, { providers, family_until_ms: { shared: 101 } }),
		...pair(1, { providers, endpoint_until_ms: { b: 101 } }),
		...pair(2, {
			override: 'b',
			providers: { a: provider, b: { ...provider, family: '' } },
		}),
		...pair(3, { endpoint_until_ms: { b: null } }),
	]);
	expect(report.pairs).toMatchObject([
		{ candidate: 'a', reason: 'endpoint_cooldown' },
	]);
	expect(report.excluded.slice(0, 3)).toMatchObject([
		{ reason: 'family_cooldown' },
		{ reason: 'invalid_family' },
		{ reason: 'invalid_context' },
	]);
});

it('rejects unknown modes, unannotated runs and malformed preferences', () => {
	expect(run('--live').status).toBe(1);
	const input = {
		mode: 'synthetic',
		records: pair(0),
		preferred: {},
	};
	for (const patch of [
		{ mode: 'live' },
		{ mode: 'unknown' },
		{ preferred: undefined },
		{ preferred: [] },
		{ preferred: { typo: ['b'] } },
		...[null, [], 'a', [''], ['a', 'a'], [42]].map((docs) => ({
			preferred: { docs },
		})),
	]) {
		const result = run('--stdin', { ...input, ...patch });
		expect(result.status, JSON.stringify(patch)).toBe(1);
		expect(result.stderr).toContain('Invalid offline routing input');
	}
});
