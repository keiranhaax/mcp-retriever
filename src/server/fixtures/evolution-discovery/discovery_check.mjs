// Reviewed discovery fixtures and the checks capture.mjs runs against a
// built server. src/server/discovery_check.test.ts runs the same checks
// in process. Pure apart from load_fixtures; no provider calls.
//
// The reviewed state of a profile is three layers:
//   <profile>.json   P0 tools as captured at 047a7e1 (no output schemas,
//                    no later optional fields)
//   ../evolution-{p1a,p1b,p4}/schema-additions.json
//                    optional input fields added to P0 tools since
//   since-p0.json    per profile: server capabilities, tools added
//                    since P0 (complete), output schemas of P0 tools
// The expected tool set is whatever those files list.
import { readFile } from 'node:fs/promises';

export const provider_keys = [
	'TAVILY_API_KEY',
	'BRAVE_API_KEY',
	'BRAVE_ANSWERS_API_KEY',
	'EXA_API_KEY',
	'GITHUB_API_KEY',
	'YOU_API_KEY',
	'LINKUP_API_KEY',
	'FIRECRAWL_API_KEY',
	'CONTEXT_DEV_API_KEY',
];

export const profiles = [
	{ name: 'all-providers', enabled: provider_keys },
	{ name: 'no-providers', enabled: [] },
	{
		name: 'no-github',
		enabled: provider_keys.filter((key) => key !== 'GITHUB_API_KEY'),
	},
	{ name: 'tavily-only', enabled: ['TAVILY_API_KEY'] },
];

export const addition_phases = ['p1a', 'p1b', 'p4'];

export const fixture_files = (
	directory = new URL('./', import.meta.url),
) => ({
	p0: Object.fromEntries(
		profiles.map(({ name }) => [
			name,
			new URL(`${name}.json`, directory),
		]),
	),
	since_p0: new URL('since-p0.json', directory),
	additions: Object.fromEntries(
		addition_phases.map((phase) => [
			phase,
			new URL(
				`../evolution-${phase}/schema-additions.json`,
				directory,
			),
		]),
	),
});

const read_json = async (url, fallback) => {
	try {
		return JSON.parse(await readFile(url, 'utf8'));
	} catch (error) {
		if (fallback !== undefined && error?.code === 'ENOENT')
			return fallback;
		throw error;
	}
};

/** since-p0.json may be absent only while --update creates it. */
export const load_fixtures = async (
	files = fixture_files(),
	{ allow_missing_since_p0 = false } = {},
) => ({
	p0: Object.fromEntries(
		await Promise.all(
			Object.entries(files.p0).map(async ([name, url]) => [
				name,
				await read_json(url),
			]),
		),
	),
	since_p0: await read_json(
		files.since_p0,
		allow_missing_since_p0 ? {} : undefined,
	),
	additions: Object.fromEntries(
		await Promise.all(
			Object.entries(files.additions).map(async ([phase, url]) => [
				phase,
				await read_json(url),
			]),
		),
	),
});

/** JSON path of the first difference, or undefined when equal. */
export const first_difference = (actual, expected, path = '') => {
	if (Object.is(actual, expected)) return undefined;
	if (
		typeof actual !== 'object' ||
		typeof expected !== 'object' ||
		actual === null ||
		expected === null ||
		Array.isArray(actual) !== Array.isArray(expected)
	)
		return path || '(root)';
	for (const key of new Set([
		...Object.keys(actual),
		...Object.keys(expected),
	])) {
		const found = first_difference(
			actual[key],
			expected[key],
			path ? `${path}.${key}` : key,
		);
		if (found) return found;
	}
	return undefined;
};

const at = (value, path) =>
	path === '(root)'
		? value
		: path.split('.').reduce((node, key) => node?.[key], value);
const shown = (value) => {
	const text = JSON.stringify(value) ?? 'undefined';
	return text.length > 160 ? `${text.slice(0, 157)}...` : text;
};

const expect_same = (actual, expected, label) => {
	const where = first_difference(actual, expected);
	if (where === undefined) return;
	throw new Error(
		`${label} differs at ${where}: reviewed ${shown(at(expected, where))}, built ${shown(at(actual, where))}. ` +
			'Review the change, then refresh with capture.mjs --update.',
	);
};

/**
 * Splits one tools/list result into the reviewed layers. Throws when a
 * reviewed optional field is gone or became required.
 */
export const split_discovery = (tools, p0_names, additions) => {
	const base = [];
	const added_tools = [];
	const output_schemas = {};
	const added_fields = Object.fromEntries(
		Object.keys(additions).map((phase) => [phase, {}]),
	);
	for (const tool of structuredClone(tools)) {
		if (!p0_names.has(tool.name)) {
			added_tools.push(tool);
			continue;
		}
		if (tool.outputSchema !== undefined) {
			output_schemas[tool.name] = tool.outputSchema;
			delete tool.outputSchema;
		}
		const properties = tool.inputSchema?.properties ?? {};
		const required = tool.inputSchema?.required ?? [];
		for (const [phase, delta] of Object.entries(additions)) {
			for (const field of Object.keys(delta[tool.name] ?? {})) {
				if (!Object.hasOwn(properties, field))
					throw new Error(
						`${tool.name}.${field} (reviewed in ${phase}) is missing`,
					);
				if (required.includes(field))
					throw new Error(
						`${tool.name}.${field} (reviewed in ${phase} as optional) is required`,
					);
				(added_fields[phase][tool.name] ??= {})[field] =
					properties[field];
				delete properties[field];
			}
		}
		base.push(tool);
	}
	return { base, added_tools, output_schemas, added_fields };
};

const names = (tools) => tools.map((tool) => tool.name).sort();

/** Throws unless the discovery matches the reviewed fixtures exactly. */
export const verify_profile = (profile, discovery, fixtures) => {
	const p0 = fixtures.p0[profile];
	const since = fixtures.since_p0[profile];
	if (!p0 || !since)
		throw new Error(`No reviewed fixtures for profile ${profile}`);
	const expected = names([...p0, ...since.tools]);
	const actual = names(discovery.tools);
	const unexpected = actual.filter(
		(name) => !expected.includes(name),
	);
	const missing = expected.filter((name) => !actual.includes(name));
	if (
		unexpected.length > 0 ||
		missing.length > 0 ||
		new Set(actual).size !== actual.length
	)
		throw new Error(
			`${profile}: tool set changed (unexpected: ${unexpected.join(', ') || 'none'}; missing: ${missing.join(', ') || 'none'}; ${actual.length} listed)`,
		);
	expect_same(
		discovery.capabilities,
		since.capabilities,
		`${profile}: server capabilities`,
	);
	const split = split_discovery(
		discovery.tools,
		new Set(p0.map((tool) => tool.name)),
		fixtures.additions,
	);
	for (const [phase, fields] of Object.entries(split.added_fields))
		for (const [tool, schemas] of Object.entries(fields))
			for (const [field, schema] of Object.entries(schemas))
				expect_same(
					schema,
					fixtures.additions[phase][tool][field],
					`${profile}: ${tool}.inputSchema.properties.${field} (${phase})`,
				);
	expect_same(
		split.output_schemas,
		since.output_schemas,
		`${profile}: P0 output schemas`,
	);
	const by_name = (tools) =>
		Object.fromEntries(tools.map((tool) => [tool.name, tool]));
	const reviewed = by_name([...p0, ...since.tools]);
	for (const tool of [...split.base, ...split.added_tools])
		expect_same(
			tool,
			reviewed[tool.name],
			`${profile}: ${tool.name}`,
		);
};

/** The fixture content --update writes for one profile. */
export const snapshot_profile = (profile, discovery, fixtures) => {
	const p0_names = new Set(
		(fixtures.p0[profile] ?? []).map((tool) => tool.name),
	);
	const split = split_discovery(
		discovery.tools,
		p0_names,
		fixtures.additions,
	);
	return {
		p0: split.base,
		since_p0: {
			capabilities: discovery.capabilities,
			tools: split.added_tools,
			output_schemas: split.output_schemas,
		},
		added_fields: split.added_fields,
	};
};

/**
 * Refreshes the values of reviewed optional fields from all profiles.
 * Which fields each phase added stays as reviewed; a value that differs
 * between profiles needs a human decision.
 */
export const merge_additions = (additions, snapshots) => {
	const merged = structuredClone(additions);
	const seen = new Set();
	for (const [profile, snapshot] of snapshots)
		for (const [phase, fields] of Object.entries(
			snapshot.added_fields,
		))
			for (const [tool, schemas] of Object.entries(fields))
				for (const [field, schema] of Object.entries(schemas)) {
					const key = `${phase}:${tool}:${field}`;
					if (
						seen.has(key) &&
						first_difference(schema, merged[phase][tool][field])
					)
						throw new Error(
							`${tool}.${field} (${phase}) differs in ${profile} from another profile`,
						);
					seen.add(key);
					merged[phase][tool][field] = schema;
				}
	return merged;
};
