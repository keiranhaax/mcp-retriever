// Offline URL discovery only. Each EvalRecord carries the same
// pre-request context as its peers. Never rank using a response.
import { isDeepStrictEqual } from 'node:util';
import { first_hit_rank } from './scoring.mjs';

const amount = (n) => Number.isFinite(n) && n >= 0;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const label = (s) => typeof s === 'string' && /^[\w][\w.-]*$/.test(s);
const map = (v) =>
	v !== null && typeof v === 'object' && !Array.isArray(v);
const amounts = (v) =>
	map(v) &&
	Object.entries(v).every(([key, n]) => label(key) && amount(n));

const valid_context = (c, query) =>
	c?.objective === query.query &&
	amount(c.as_of_ms) &&
	positive(c.timeout_ms) &&
	positive(c.top_k) &&
	positive(c.output_budget_bytes) &&
	amount(c.budget?.usd) &&
	amounts(c.budget.credits_by_family) &&
	label(c.manual) &&
	(c.override === undefined || label(c.override)) &&
	map(c.providers) &&
	Object.keys(c.providers).every(label) &&
	(c.family_until_ms === undefined || amounts(c.family_until_ms)) &&
	(c.endpoint_until_ms === undefined ||
		amounts(c.endpoint_until_ms)) &&
	(c.max_age_ms === undefined || amount(c.max_age_ms));

// age_ms is an upper bound on cache age known at decision time.
// supports_request covers required features and domain restrictions.
// cost bounds the whole proposed operation in both currencies.
const refusal = (c, name) => {
	const p = c.providers[name];
	if (p?.configured !== true) return 'unavailable';
	if (!label(p.family)) return 'invalid_family';
	if (p.supports_request !== true) return 'unsupported';
	if (c.family_until_ms?.[p.family] > c.as_of_ms)
		return 'family_cooldown';
	if (c.endpoint_until_ms?.[name] > c.as_of_ms)
		return 'endpoint_cooldown';
	if (
		c.max_age_ms !== undefined &&
		(!amount(p.age_ms) || p.age_ms > c.max_age_ms)
	)
		return 'freshness';
	if (!amount(p.cost?.usd) || !amount(p.cost.credits))
		return 'unknown_cost';
	const credits = c.budget.credits_by_family;
	const limit = Object.hasOwn(credits, p.family)
		? credits[p.family]
		: 0;
	if (p.cost.usd > c.budget.usd || p.cost.credits > limit)
		return 'budget';
};

const plan = (c, order) => {
	const pinned = c.override !== undefined;
	const manual = pinned ? c.override : c.manual;
	const blocked = refusal(c, manual);
	if (blocked) return { reason: blocked };
	if (pinned)
		return { manual, candidate: manual, reason: 'override' };
	const candidate = order.find((name) => !refusal(c, name));
	return {
		manual,
		candidate,
		reason: refusal(c, order[0]) ?? 'preferred',
	};
};

const compare = (query, rows, preferred) => {
	if (!rows.length) return { reason: 'missing' };
	const c = rows[0].context;
	if (rows.some((row) => !isDeepStrictEqual(row.context, c)))
		return { reason: 'incompatible' };
	if (!valid_context(c, query)) return { reason: 'invalid_context' };
	const choice = plan(c, preferred[query.category] ?? [c.manual]);
	if (!choice.candidate)
		return { reason: choice.reason ?? 'abstained' };

	// D1 uses a complete panel, including when both routes agree.
	// Missing/skipped captures are exclusions. Errors are observed misses.
	const records = new Map(rows.map((row) => [row.provider, row]));
	if (records.size !== rows.length) return { reason: 'duplicate' };
	for (const name of Object.keys(c.providers)) {
		if (refusal(c, name)) continue;
		const record = records.get(name);
		if (!record) return { reason: 'missing', provider: name };
		if (record.status === 'skipped')
			return { reason: 'skipped', provider: name };
		if (
			record.status !== 'error' &&
			(record.status !== 'ok' ||
				!Array.isArray(record.urls) ||
				record.urls.some((url) => typeof url !== 'string'))
		)
			return { reason: 'invalid_record', provider: name };
	}

	const score = (name) => {
		const record = records.get(name);
		const rank =
			record.status === 'ok'
				? first_hit_rank(record.urls.slice(0, c.top_k), query.anchors)
				: null;
		return { record, rank, hit: rank !== null && rank <= 5 };
	};
	return {
		choice,
		manual: score(choice.manual),
		candidate: score(choice.candidate),
	};
};

const total = (values) => {
	const known = values.filter(amount);
	return {
		samples: known.length,
		unknown: values.length - known.length,
		total: known.length
			? Number(known.reduce((a, b) => a + b, 0).toPrecision(15))
			: null,
	};
};

const latency = (rows) => {
	const ms = rows
		.map((r) => r.latency_ms)
		.filter(amount)
		.sort((a, b) => a - b);
	const percentile = (p) => ms[Math.ceil(ms.length * p) - 1] ?? null;
	return {
		samples: ms.length,
		unknown: rows.length - ms.length,
		p50: percentile(0.5),
		p95: percentile(0.95),
	};
};

const summarize = (scores) => {
	const rows = scores.map((s) => s.record);
	const families = Object.groupBy(
		rows,
		(r) => r.context.providers[r.provider].family,
	);
	const answers = rows.filter((r) => r.status === 'ok');
	const errors = rows.filter((r) => r.status === 'error');
	return {
		hits: scores.filter((s) => s.hit).length,
		answered: answers.length,
		failed: errors.length,
		answered_ms: latency(answers),
		failed_ms: latency(errors),
		attempts: total(
			rows.map((r) =>
				Number.isSafeInteger(r.attempts) ? r.attempts : null,
			),
		),
		usd: total(rows.map((r) => r.usage?.usd)),
		credits_by_family: Object.fromEntries(
			Object.entries(families).map(([name, group]) => [
				name,
				total(group.map((r) => r.usage?.credits)),
			]),
		),
	};
};

export const compare_routes = (manifest, run) => {
	const categories = new Set(manifest.queries.map((q) => q.category));
	if (
		!['synthetic', 'recorded'].includes(run.mode) ||
		!Array.isArray(run.records) ||
		!map(run.preferred) ||
		!Object.entries(run.preferred).every(
			([category, order]) =>
				categories.has(category) &&
				Array.isArray(order) &&
				order.length &&
				order.every(label) &&
				new Set(order).size === order.length,
		)
	)
		throw new Error('Expected an offline routing run');
	const pairs = [],
		excluded = [],
		manual = [],
		candidate = [];
	const hit_at_5 = { wins: 0, ties: 0, losses: 0 };
	for (const query of manifest.queries) {
		const id = query.id;
		const result = compare(
			query,
			run.records.filter((row) => row.query_id === id),
			run.preferred,
		);
		if (!result.choice) {
			excluded.push({ id, ...result });
			continue;
		}
		const { manual: a, candidate: b, choice } = result;
		manual.push(a);
		candidate.push(b);
		if (a.hit === b.hit) hit_at_5.ties++;
		else if (b.hit) hit_at_5.wins++;
		else hit_at_5.losses++;
		pairs.push({
			id,
			...choice,
			manual_rank: a.rank,
			candidate_rank: b.rank,
			manual_status: a.record.status,
			candidate_status: b.record.status,
		});
	}
	return {
		mode: run.mode,
		objective: 'url_discovery',
		queries: manifest.queries.length,
		matched: pairs.length,
		changed: pairs.filter((pair) => pair.manual !== pair.candidate)
			.length,
		hit_at_5,
		manual: summarize(manual),
		candidate: summarize(candidate),
		excluded,
		pairs,
	};
};
