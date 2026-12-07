import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import * as v from 'valibot';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { set_response_metadata } from '../../common/response_metadata.js';
import { ErrorType, ProviderError } from '../../common/types.js';
import {
	get_provider_health_snapshot,
	reset_provider_health,
} from '../provider_health.js';
import { get_provider_metrics_snapshot } from '../provider_metrics.js';
import {
	get_spend_snapshot,
	reset_spend_ledger,
} from '../spend_caps.js';
import {
	define_legacy_tool,
	define_presented_tool,
	distinct_urls,
	type ToolContract,
} from './define_tool.js';

type Handler = (input: unknown) => Promise<{
	content: { type: string; text: string }[];
	isError?: boolean;
	structuredContent?: { ok: boolean; error?: { kind: string } };
}>;

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'retriever-tool-inv-'));
	vi.stubEnv('RETRIEVER_RESULT_DIR', directory);
	vi.stubEnv('RETRIEVER_SPEND_CAPS', 'firecrawl:daily:credits=10');
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	reset_provider_health();
	reset_spend_ledger();
});
afterEach(() => {
	reset_provider_health();
	reset_spend_ledger();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const contract = {
	name: 'fixture_tool',
	description: 'A fixture tool, not a real provider.',
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: true,
	},
	schema: v.object({}),
	category: 'processing' as const,
	provider: 'firecrawl',
} satisfies ToolContract<v.GenericSchema>;

const register = () => {
	const registered: {
		definition: Record<string, unknown>;
		handler: Handler;
	}[] = [];
	const server = {
		tool: (definition: Record<string, unknown>, handler: Handler) => {
			registered.push({ definition, handler });
		},
	};
	return { server: server as never, registered };
};

const metrics = () =>
	get_provider_metrics_snapshot().providers['processing:firecrawl'];
const credits = () => {
	const snapshot = get_spend_snapshot();
	return snapshot.enabled
		? snapshot.accounts.firecrawl?.day
		: undefined;
};
const health = () =>
	get_provider_health_snapshot().processing.firecrawl;

const failure = new ProviderError(
	ErrorType.PROVIDER_ERROR,
	'boom',
	'firecrawl',
	{
		status: 500,
		retryable: false,
	},
);

/** A provider result that reports 2 credits spent. */
const spent = <T extends object>(result: T): T => {
	set_response_metadata(result, { creditsUsed: 2 }, 'firecrawl');
	return result;
};

interface Scenario {
	name: string;
	input: Record<string, unknown>;
	/** What the work does; absent for a scenario that must not run it. */
	work?: () => Promise<unknown>;
	runs: 0 | 1;
	is_error: boolean;
	ok: 0 | 1;
	failed: 0 | 1;
	/** The provider's health is not blamed unless this is set. */
	blames_provider?: boolean;
	credits: 0 | 2;
	large?: boolean;
	broken_store?: boolean;
	/** The error text must match this. */
	text?: RegExp;
}

const presented_scenarios: Scenario[] = [
	{
		name: 'a normal result',
		input: { response_mode: 'full' },
		work: async () => ({
			result: spent({
				content: 'x',
				metadata: {},
				source_provider: 'firecrawl',
			}),
			operation: 'scrape',
		}),
		runs: 1,
		is_error: false,
		ok: 1,
		failed: 0,
		credits: 2,
	},
	{
		name: 'a budget without a presentation mode',
		input: { output_budget_bytes: 1000 },
		runs: 0,
		is_error: true,
		ok: 0,
		failed: 1,
		credits: 0,
	},
	{
		name: 'an unknown presentation mode',
		input: { response_mode: 'bogus' },
		runs: 0,
		is_error: true,
		ok: 0,
		failed: 1,
		credits: 0,
	},
	{
		name: 'a provider failure',
		input: { response_mode: 'full' },
		work: async () => {
			throw failure;
		},
		runs: 1,
		is_error: true,
		ok: 0,
		failed: 1,
		blames_provider: true,
		credits: 0,
	},
	{
		name: 'a failure of the work that is not a provider error',
		input: { response_mode: 'full' },
		work: async () => {
			throw new TypeError('handler bug');
		},
		runs: 1,
		is_error: true,
		ok: 0,
		failed: 1,
		credits: 0,
	},
	{
		name: 'a result that cannot be rendered',
		input: { response_mode: 'full' },
		work: async () => ({
			result: spent({
				content: 'x',
				metadata: {},
				source_provider: 'firecrawl',
				unrenderable: 1n,
			}),
			operation: 'scrape',
		}),
		runs: 1,
		is_error: true,
		ok: 1,
		failed: 0,
		credits: 2,
	},
];

const legacy_scenarios: Scenario[] = [
	{
		name: 'a small result',
		input: {},
		work: async () => spent({ content: 'small' }),
		runs: 1,
		is_error: false,
		ok: 1,
		failed: 0,
		credits: 2,
	},
	{
		name: 'a large result, stored',
		input: {},
		work: async () => spent({ content: 'x'.repeat(100_000) }),
		large: true,
		runs: 1,
		is_error: false,
		ok: 1,
		failed: 0,
		credits: 2,
	},
	{
		name: 'a large result that cannot be stored',
		input: {},
		work: async () => spent({ content: 'x'.repeat(100_000) }),
		large: true,
		broken_store: true,
		runs: 1,
		is_error: true,
		ok: 1,
		failed: 0,
		credits: 2,
	},
	{
		name: 'a result that cannot be serialised',
		input: {},
		work: async () => spent({ content: 'x', unserialisable: 1n }),
		runs: 1,
		is_error: true,
		ok: 1,
		failed: 0,
		credits: 2,
		text: /Cannot retain complete canonical result/,
	},
	{
		name: 'a provider failure',
		input: {},
		work: async () => {
			throw failure;
		},
		runs: 1,
		is_error: true,
		ok: 0,
		failed: 1,
		blames_provider: true,
		credits: 0,
	},
];

describe('tool lifecycle', () => {
	// TESTED over the enumerated outcomes of a presented tool (6: a
	// normal result, two invalid presentation controls, a provider
	// failure, a failure that is not a ProviderError, a result that
	// cannot be rendered) and of a legacy tool (4: a small result, a
	// large result stored, a large result that cannot be stored, a
	// provider failure), each through the real handler, the real call
	// lifecycle, metrics, health and spend ledger. On every one:
	//  1. the work runs exactly when the input is valid;
	//  2. the answer is an error exactly when the scenario says so, and
	//     the presented envelope's ok flag agrees;
	//  3. the call is counted once in the metrics, as ok when the
	//     provider answered (even if the answer could then not be
	//     rendered or stored) and as failed otherwise;
	//  4. only a real provider fault changes the provider's health: a
	//     bad presentation control, a handler bug, a render failure and
	//     a storage failure do not;
	//  5. what the provider reported spending is in the ledger when its
	//     call finished, even when rendering or storage then failed;
	//  6. nothing stays reserved against the spend cap;
	//  7. the work is handed the call's start time (presented tool).
	it.each([
		...presented_scenarios.map((scenario) => ({
			kind: 'presented' as const,
			...scenario,
		})),
		...legacy_scenarios.map((scenario) => ({
			kind: 'legacy' as const,
			...scenario,
		})),
	])('$kind tool: $name', async (scenario) => {
		const { server, registered } = register();
		let runs = 0;
		const starts: unknown[] = [];
		const work = async (
			_input: unknown,
			context?: { started: number },
		) => {
			runs++;
			starts.push(context?.started);
			return scenario.work!();
		};
		if (scenario.kind === 'presented')
			define_presented_tool(server, contract, work as never);
		else define_legacy_tool(server, contract, work as never);
		if (scenario.broken_store) {
			// A result directory below a plain file can never be created.
			const blocker = join(directory, 'blocker');
			writeFileSync(blocker, 'x');
			vi.stubEnv('RETRIEVER_RESULT_DIR', join(blocker, 'results'));
		}
		const answer = await registered[0].handler(scenario.input);
		expect(runs).toBe(scenario.runs);
		if (scenario.kind === 'presented' && runs === 1) {
			// The work is handed the moment the call started, on the
			// same clock the elapsed time is measured on.
			expect(starts[0]).toEqual(expect.any(Number));
			expect(starts[0] as number).toBeGreaterThan(0);
			expect(starts[0] as number).toBeLessThanOrEqual(
				performance.now(),
			);
		}
		expect(Boolean(answer.isError)).toBe(scenario.is_error);
		if (scenario.text)
			expect(answer.content[0].text).toMatch(scenario.text);
		if (scenario.kind === 'presented')
			expect(answer.structuredContent?.ok).toBe(!scenario.is_error);
		const counted = metrics();
		expect(counted.calls).toBe(1);
		expect(counted.ok).toBe(scenario.ok);
		expect(counted.failed).toBe(scenario.failed);
		const snapshot = health();
		if (scenario.blames_provider)
			expect(snapshot?.last_runtime_status).not.toBe('ok');
		else expect(snapshot?.active_error ?? false).toBe(false);
		const day = credits();
		expect(day?.credits ?? 0).toBe(scenario.credits);
		expect(day?.reserved_credits ?? 0).toBe(0);
		if (scenario.large && !scenario.broken_store)
			expect(JSON.parse(answer.content[0].text)).toHaveProperty(
				'result_id',
			);
	});

	// TESTED over the two registration helpers: the public contract
	// (name, description, annotations, input schema) is forwarded
	// as it is, the presented tool alone declares an output schema,
	// and one registration is one tool.
	it('forwards the public contract unchanged', () => {
		for (const kind of ['presented', 'legacy'] as const) {
			const { server, registered } = register();
			if (kind === 'presented')
				define_presented_tool(server, contract, (async () => ({
					result: {},
					operation: 'x',
				})) as never);
			else
				define_legacy_tool(
					server,
					contract,
					(async () => ({})) as never,
				);
			expect(registered).toHaveLength(1);
			const { definition } = registered[0];
			expect(definition.name).toBe(contract.name);
			expect(definition.description).toBe(contract.description);
			expect(definition.annotations).toBe(contract.annotations);
			expect(definition.schema).toBe(contract.schema);
			expect('outputSchema' in definition).toBe(kind === 'presented');
		}
	});

	// TESTED over random provider keys derived from the input: every
	// outcome (including a rejected presentation) is recorded under
	// the key the contract derives from that input, not under another.
	it('records each call under the provider the input selects', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom('firecrawl', 'tavily_extract', 'exa_answer'),
				fc.boolean(),
				async (key, valid) => {
					reset_provider_health();
					const { server, registered } = register();
					define_presented_tool(
						server,
						{
							...contract,
							schema: v.object({ key: v.string() }),
							provider: (input: { key: string }) => input.key,
						} as never,
						(async () => ({
							result: {
								content: 'x',
								metadata: {},
								source_provider: key,
							},
							operation: 'x',
						})) as never,
					);
					const before = get_provider_metrics_snapshot().providers;
					await registered[0].handler({
						key,
						response_mode: valid ? 'full' : 'bogus',
					});
					const after =
						get_provider_metrics_snapshot().providers[
							'processing:' + key
						];
					const prior = before['processing:' + key]?.calls ?? 0;
					expect(after.calls).toBe(prior + 1);
				},
			),
			{ numRuns: 30 },
		);
	});
});

describe('distinct_urls', () => {
	// TESTED over random inputs: the units a read covers are the
	// number of distinct values of a list, never less than 1, and 1
	// for anything that is not a list.
	it('counts distinct entries, at least one', () => {
		fc.assert(
			fc.property(
				fc.array(fc.constantFrom('a', 'b', 'c', 'd'), {
					maxLength: 12,
				}),
				fc.anything(),
				(list, other) => {
					expect(distinct_urls(list)).toBe(
						Math.max(1, new Set(list).size),
					);
					if (!Array.isArray(other))
						expect(distinct_urls(other)).toBe(1);
				},
			),
			{ numRuns: 300 },
		);
	});
});
