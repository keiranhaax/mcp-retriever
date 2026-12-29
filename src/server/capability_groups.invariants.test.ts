import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../config/env.js';
import {
	capability_groups,
	configured_tool_groups,
	tool_allowed,
	tool_groups,
	type CapabilityGroup,
} from './capability_groups.js';
import { create_server } from './create_server.js';

// Invariants of tool-group gating. Each property runs a fixed number
// of cases from a fixed seed; set INVARIANT_SEED and INVARIANT_SCALE
// to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);
const prop_config = { numRuns: 300 * scale, seed };

// Compile-time (PROVED by the type checker): every group the code
// can name is listed once, so enumerating the powerset below covers
// the whole configuration space.
const group_flags = {
	research: true,
	media: true,
	business: true,
	automation: true,
} as const satisfies Record<CapabilityGroup, true>;
export const group_list = Object.keys(
	group_flags,
) as CapabilityGroup[];
// A tool's required groups can only be groups.
export const required_are_groups: ReadonlyArray<
	readonly CapabilityGroup[]
> = Object.values(tool_groups);

const group_names = (raw?: string) => {
	const selection = configured_tool_groups(raw);
	if (typeof selection === 'string')
		throw new Error('Expected capability groups');
	return [...selection];
};
const subsets = group_list.reduce<CapabilityGroup[][]>(
	(all, group) =>
		all.flatMap((subset) => [subset, [...subset, group]]),
	[[]],
);

const settings = Object.values(config).flatMap(Object.values);
const keys = settings.map((item) => item.api_key);
let sequence = 0;
const discover = async (groups: string) => {
	vi.stubEnv('RETRIEVER_TOOL_GROUPS', groups);
	const server = create_server({
		name: 'group-invariants',
		version: '1',
	});
	const result: any = await server.receive({
		jsonrpc: '2.0',
		id: ++sequence,
		method: 'tools/list',
		params: {},
	});
	return new Set<string>(
		result.result.tools.map((tool: { name: string }) => tool.name),
	);
};

beforeEach(() => {
	for (const item of settings) item.api_key = 'group-fixture-key';
	vi.stubGlobal(
		'fetch',
		vi.fn(() => {
			throw new Error('UNEXPECTED_PROVIDER_NETWORK');
		}),
	);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	settings.forEach((item, index) => {
		item.api_key = keys[index];
	});
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('tool group gating invariants', () => {
	// PROVED by exhaustive enumeration of all 16 group subsets over
	// the real server assembly, with every provider configured: the
	// tools a server lists are exactly the classified tools whose
	// required groups are all enabled. This also shows no tool is
	// registered without a classification, no classification names a
	// tool that does not exist, and enabling a group never removes a
	// tool (monotonicity), checked across every subset pair.
	it('lists exactly the classified tools whose groups are enabled, for every configuration', async () => {
		const listed = new Map<string, Set<string>>();
		for (const subset of subsets) {
			const names = await discover(
				subset.length ? subset.join(',') : 'none',
			);
			listed.set(subset.join(','), names);
			const expected = Object.entries(tool_groups)
				.filter(([, required]) =>
					required.every((group) => subset.includes(group)),
				)
				.map(([name]) => name);
			expect(
				[...names].sort(),
				`groups: [${subset.join(',')}]`,
			).toEqual(expected.sort());
		}
		for (const small of subsets)
			for (const large of subsets)
				if (small.every((group) => large.includes(group)))
					for (const name of listed.get(small.join(','))!)
						expect(
							listed.get(large.join(',')),
							`${name} lost when adding groups`,
						).toContain(name);
		// The everything and nothing spellings agree with the lists.
		expect(await discover('all')).toEqual(
			listed.get(group_list.join(',')),
		);
		expect([...(await discover('none'))]).toEqual(['result_read']);
	});

	// PROVED by exhaustion of 16 subsets x every classified tool: the
	// gate agrees with the definition, result_read passes with no
	// group, and unclassified names (including inherited property
	// names) never pass.
	it('tool_allowed is the subset test, and unknown names never pass', () => {
		for (const subset of subsets) {
			const enabled = new Set(subset);
			for (const [name, required] of Object.entries(tool_groups))
				expect(
					tool_allowed(name, enabled),
					`${name} with [${subset.join(',')}]`,
				).toBe(required.every((group) => enabled.has(group)));
			expect(tool_allowed('result_read', enabled)).toBe(true);
			for (const name of [
				'',
				'unknown_future_tool',
				'__proto__',
				'constructor',
				'toString',
				'hasOwnProperty',
				'valueOf',
			])
				expect(tool_allowed(name, enabled), name).toBe(false);
		}
		expect(
			Object.keys(tool_groups).filter(
				(name) => tool_groups[name].length === 0,
			),
		).toEqual(['result_read']);
	});

	// TESTED: any list of valid group names, in any order, with
	// duplicates and padding, reads as that set; the keywords stand
	// for the full and the empty set.
	it('configured_tool_groups reads every valid list as its set', () => {
		fc.assert(
			fc.property(
				fc.array(fc.constantFrom(...capability_groups), {
					minLength: 1,
					maxLength: 8,
				}),
				fc.constantFrom('', ' ', '  '),
				fc.constantFrom(',', ' , ', ',  '),
				(names, pad, separator) => {
					const raw = names
						.map((name) => pad + name + pad)
						.join(separator);
					expect(group_names(raw).sort()).toEqual(
						[...new Set(names)].sort(),
					);
				},
			),
			prop_config,
		);
		expect(group_names('all').sort()).toEqual(
			[...capability_groups].sort(),
		);
		expect(group_names(undefined).sort()).toEqual(
			[...capability_groups].sort(),
		);
		expect(group_names('none')).toEqual([]);
	});

	// TESTED: anything else is refused with one fixed message that
	// never carries the setting's value.
	it('configured_tool_groups refuses everything else without echoing it', () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 300 }), (raw) => {
				const parts = raw.split(',').map((part) => part.trim());
				const valid =
					raw === 'all' ||
					raw === 'none' ||
					raw === 'daily' ||
					raw === 'daily_bounded' ||
					raw === 'bounded' ||
					(raw.length <= 256 &&
						parts.every((part) =>
							(capability_groups as readonly string[]).includes(part),
						));
				if (valid) {
					expect(() => configured_tool_groups(raw)).not.toThrow();
					return;
				}
				try {
					configured_tool_groups(raw);
					expect.fail('accepted an invalid setting');
				} catch (error) {
					expect((error as Error).message).toMatch(
						/^Invalid RETRIEVER_TOOL_GROUPS: use all, none, daily, daily_bounded, bounded, or a comma-separated list/,
					);
					if (raw.length > 8)
						expect((error as Error).message).not.toContain(raw);
				}
			}),
			prop_config,
		);
		for (const raw of [
			'',
			' ',
			'all,media',
			'none,research',
			'daily,research',
			'bounded,research',
			'all,bounded',
			'research,',
			',research',
			'Research',
			'x'.repeat(300),
			['research', ...Array(60).fill('media')].join(','),
		])
			expect(
				() => configured_tool_groups(raw),
				JSON.stringify(raw.slice(0, 20)),
			).toThrow(/Invalid RETRIEVER_TOOL_GROUPS/);
	});
});
