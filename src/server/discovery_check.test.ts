import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	load_fixtures,
	merge_additions,
	profiles,
	snapshot_profile,
	verify_profile,
	type Discovery,
	type Fixtures,
} from './fixtures/evolution-discovery/discovery_check.mjs';

// The checks capture.mjs runs against dist/, here against the source
// server with the same fixture keys, so drift fails before a build.

const configured_names = [
	'TAVILY_API_KEY',
	'BRAVE_API_KEY',
	'BRAVE_ANSWERS_API_KEY',
	'EXA_API_KEY',
	'GITHUB_API_KEY',
	'YOU_API_KEY',
	'LINKUP_API_KEY',
	'FIRECRAWL_API_KEY',
	'CONTEXT_DEV_API_KEY',
	'SEARXNG_URL',
	'FIRECRAWL_BASE_URL',
	'FIRECRAWL_AGENT_URL',
	'RETRIEVER_TOOL_GROUPS',
];

const discover = async (enabled: string[]): Promise<Discovery> => {
	vi.resetModules();
	for (const name of configured_names)
		vi.stubEnv(
			name,
			enabled.includes(name) ? 'p0-offline-fixture-key' : undefined,
		);
	const { create_server } = await import('./create_server.js');
	const server = create_server({
		name: 'discovery-check',
		version: '1',
	});
	const initialized = (await server.receive({
		jsonrpc: '2.0',
		id: 1,
		method: 'initialize',
		params: {
			protocolVersion: '2025-11-25',
			capabilities: {},
			clientInfo: { name: 'discovery-check', version: '1' },
		},
	})) as { result: { capabilities: Record<string, unknown> } };
	const listed = (await server.receive({
		jsonrpc: '2.0',
		id: 2,
		method: 'tools/list',
		params: {},
	})) as { result: { tools: Discovery['tools'] } };
	// What a client sees on the wire.
	return JSON.parse(
		JSON.stringify({
			tools: listed.result.tools,
			capabilities: initialized.result.capabilities,
		}),
	) as Discovery;
};

let fixtures: Fixtures;
const discovered = new Map<string, Discovery>();
const profile_discovery = (name: string) =>
	structuredClone(discovered.get(name)!);

beforeAll(async () => {
	fixtures = await load_fixtures();
});
beforeEach(() => {
	vi.stubGlobal('fetch', () => {
		throw new Error('DISCOVERY_CHECK_NETWORK_BLOCKED');
	});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('B24: reviewed discovery fixtures', () => {
	it.each(profiles)(
		'match the current server: $name',
		async ({ name, enabled }) => {
			const discovery = await discover(enabled);
			discovered.set(name, discovery);
			expect(() =>
				verify_profile(name, discovery, fixtures),
			).not.toThrow();
		},
	);

	it('would be rewritten unchanged by --update', () => {
		const snapshots = profiles.map(
			({ name }) =>
				[
					name,
					snapshot_profile(name, profile_discovery(name), fixtures),
				] as [string, ReturnType<typeof snapshot_profile>],
		);
		for (const [name, snapshot] of snapshots) {
			expect(snapshot.p0).toEqual(fixtures.p0[name]);
			expect(snapshot.since_p0).toEqual(fixtures.since_p0[name]);
		}
		expect(merge_additions(fixtures.additions, snapshots)).toEqual(
			fixtures.additions,
		);
	});

	it('fails on an unreviewed description change to a P0 tool', () => {
		const discovery = profile_discovery('all-providers');
		discovery.tools.find(
			(tool) => tool.name === 'web_search',
		)!.description += ' Changed.';
		expect(() =>
			verify_profile('all-providers', discovery, fixtures),
		).toThrow(/web_search differs at description/);
	});

	it('fails on an annotation change to a tool added since P0', () => {
		const discovery = profile_discovery('all-providers');
		const tool = discovery.tools.find(
			({ name }) => name === 'web_read',
		)!;
		tool.annotations = {
			...tool.annotations,
			readOnlyHint: !tool.annotations?.readOnlyHint,
		};
		expect(() =>
			verify_profile('all-providers', discovery, fixtures),
		).toThrow(/web_read differs at annotations\.readOnlyHint/);
	});

	it('fails on a changed reviewed optional field or output schema', () => {
		const field = profile_discovery('tavily-only');
		const search = field.tools.find(
			({ name }) => name === 'web_search',
		)!;
		(
			search.inputSchema!.properties!.response_mode as {
				description: string;
			}
		).description = 'changed';
		expect(() =>
			verify_profile('tavily-only', field, fixtures),
		).toThrow(
			/web_search\.inputSchema\.properties\.response_mode \(p1b\)/,
		);
		const output = profile_discovery('tavily-only');
		output.tools.find(
			({ name }) => name === 'web_extract',
		)!.outputSchema = { type: 'object' };
		expect(() =>
			verify_profile('tavily-only', output, fixtures),
		).toThrow(/P0 output schemas differs at web_extract/);
	});

	it('fails on an unreviewed tool, a missing tool or new capabilities', () => {
		const extra = profile_discovery('tavily-only');
		extra.tools.push({
			name: 'web_teleport',
			inputSchema: { type: 'object' },
		});
		expect(() =>
			verify_profile('tavily-only', extra, fixtures),
		).toThrow(/unexpected: web_teleport; missing: none/);
		const fewer = profile_discovery('tavily-only');
		fewer.tools = fewer.tools.filter(
			({ name }) => name !== 'web_read',
		);
		expect(() =>
			verify_profile('tavily-only', fewer, fixtures),
		).toThrow(/unexpected: none; missing: web_read/);
		const listed = profile_discovery('no-providers');
		listed.capabilities = {
			...listed.capabilities,
			tools: { listChanged: true },
		};
		expect(() =>
			verify_profile('no-providers', listed, fixtures),
		).toThrow(/server capabilities differs at tools\.listChanged/);
	});
});
