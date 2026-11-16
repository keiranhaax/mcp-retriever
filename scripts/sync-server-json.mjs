// Copy package.json's version into server.json for the MCP registry.
//
//   node scripts/sync-server-json.mjs
//
// Runs after `changeset version`. Keeps server.json's tab indentation
// and trailing newline, and fails when server.json does not list this
// package, instead of writing a version nobody publishes.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const sync_server_json = (server_text, pkg) => {
	const server = JSON.parse(server_text);
	const entries = (server.packages ?? []).filter(
		(entry) => entry.identifier === pkg.name,
	);
	if (!entries.length)
		throw new Error(`server.json lists no package named ${pkg.name}`);
	server.version = pkg.version;
	for (const entry of entries) entry.version = pkg.version;
	return `${JSON.stringify(server, null, '\t')}\n`;
};

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const root = new URL('../', import.meta.url);
	const pkg = JSON.parse(
		readFileSync(new URL('package.json', root), 'utf8'),
	);
	const path = new URL('server.json', root);
	const before = readFileSync(path, 'utf8');
	const after = sync_server_json(before, pkg);
	if (after !== before) writeFileSync(path, after);
	console.log(`server.json is at ${pkg.version}`);
}
