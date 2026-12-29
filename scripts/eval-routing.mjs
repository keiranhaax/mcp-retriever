// node scripts/eval-routing.mjs --synthetic
// node scripts/eval-routing.mjs --stdin < annotated-run.json
import { readFileSync } from 'node:fs';
import { compare_routes } from './eval/routing.mjs';

const fixture = (name) =>
	JSON.parse(
		readFileSync(
			new URL(
				`../src/common/fixtures/eval-queries/${name}.json`,
				import.meta.url,
			),
			'utf8',
		),
	);
const manifest = fixture('manifest');

// Recreate D1's fictional allowances and provider panel. This context
// is for these fixtures only. Never infer it for a recorded run.
const synthetic = () => {
	const run = fixture('synthetic-run');
	const providers = {
		fixture_alpha: {
			configured: true,
			supports_request: true,
			family: 'alpha',
			cost: { usd: 0, credits: 1 },
		},
		fixture_beta: {
			configured: true,
			supports_request: true,
			family: 'beta',
			cost: { usd: 0.005, credits: 0 },
		},
	};
	const preferred = ['fixture_beta', 'fixture_alpha'];
	return {
		mode: 'synthetic',
		preferred: { code: preferred, news: preferred },
		records: run.records
			.filter((row) => Object.hasOwn(providers, row.provider))
			.map((row) => ({
				...row,
				context: {
					objective: manifest.queries.find(
						(q) => q.id === row.query_id,
					).query,
					as_of_ms: Date.parse(run.started_at),
					top_k: run.top_k,
					timeout_ms: 15000,
					output_budget_bytes: 12000,
					budget: {
						usd: 0.005,
						credits_by_family: { alpha: 1, beta: 0 },
					},
					manual: 'fixture_alpha',
					providers,
				},
			})),
	};
};

const [flag, ...rest] = process.argv.slice(2);
if (rest.length || !['--synthetic', '--stdin'].includes(flag)) {
	console.error(
		'Usage: node scripts/eval-routing.mjs --synthetic | --stdin',
	);
	process.exitCode = 1;
} else {
	try {
		const run =
			flag === '--synthetic'
				? synthetic()
				: JSON.parse(readFileSync(0, 'utf8'));
		console.log(
			JSON.stringify(compare_routes(manifest, run), null, 2),
		);
	} catch {
		console.error('Invalid offline routing input');
		process.exitCode = 1;
	}
}
