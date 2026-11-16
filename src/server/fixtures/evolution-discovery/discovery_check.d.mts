// Types for discovery_check.mjs, which capture.mjs runs without a build
// step.
export interface DiscoveredTool {
	name: string;
	description?: string;
	inputSchema?: {
		properties?: Record<string, unknown>;
		required?: string[];
		[key: string]: unknown;
	};
	outputSchema?: Record<string, unknown>;
	annotations?: Record<string, unknown>;
	[key: string]: unknown;
}
export interface Discovery {
	tools: DiscoveredTool[];
	capabilities: Record<string, unknown>;
}
export type Additions = Record<
	string,
	Record<string, Record<string, unknown>>
>;
export interface ProfileSincePrevious {
	capabilities: Record<string, unknown>;
	tools: DiscoveredTool[];
	output_schemas: Record<string, unknown>;
}
export interface Fixtures {
	p0: Record<string, DiscoveredTool[]>;
	since_p0: Record<string, ProfileSincePrevious>;
	additions: Additions;
}
export interface FixtureFiles {
	p0: Record<string, URL>;
	since_p0: URL;
	additions: Record<string, URL>;
}
export interface Snapshot {
	p0: DiscoveredTool[];
	since_p0: ProfileSincePrevious;
	added_fields: Additions;
}

export const provider_keys: string[];
export const profiles: Array<{ name: string; enabled: string[] }>;
export const addition_phases: string[];
export function fixture_files(directory?: URL): FixtureFiles;
export function load_fixtures(
	files?: FixtureFiles,
	options?: { allow_missing_since_p0?: boolean },
): Promise<Fixtures>;
export function first_difference(
	actual: unknown,
	expected: unknown,
	path?: string,
): string | undefined;
export function split_discovery(
	tools: DiscoveredTool[],
	p0_names: Set<string>,
	additions: Additions,
): {
	base: DiscoveredTool[];
	added_tools: DiscoveredTool[];
	output_schemas: Record<string, unknown>;
	added_fields: Additions;
};
export function verify_profile(
	profile: string,
	discovery: Discovery,
	fixtures: Fixtures,
): void;
export function snapshot_profile(
	profile: string,
	discovery: Discovery,
	fixtures: Fixtures,
): Snapshot;
export function merge_additions(
	additions: Additions,
	snapshots: Array<[string, Snapshot]>,
): Additions;
