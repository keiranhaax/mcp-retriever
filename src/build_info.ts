import { readFileSync } from 'node:fs';

export interface BuildInfo {
	name: string;
	version: string;
	/** Short commit of the build, `-dirty` for modified tracked files. */
	commit: string | null;
}

// Replaced by `pack.define` in vite.config.ts when `vp pack` builds dist/.
declare const __RETRIEVER_BUILD__: BuildInfo | undefined;

/**
 * The identity a build was made from. Only a run from source (tests,
 * scripts) falls back to package.json, which can be newer than dist/.
 */
export const resolve_build_info = (
	embedded: BuildInfo | undefined,
	read_package: () => string,
): BuildInfo => {
	if (embedded) return embedded;
	const { name, version } = JSON.parse(read_package()) as {
		name: string;
		version: string;
	};
	return { name, version, commit: null };
};

export const build_info = resolve_build_info(
	typeof __RETRIEVER_BUILD__ === 'undefined'
		? undefined
		: __RETRIEVER_BUILD__,
	() =>
		readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);

export const startup_line = (
	info: BuildInfo,
	node_version: string = process.version,
): string =>
	`${info.name} ${info.version} (commit ${info.commit ?? 'unknown'}) on Node.js ${node_version}`;
