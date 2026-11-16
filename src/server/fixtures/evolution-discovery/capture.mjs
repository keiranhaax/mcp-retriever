// Discovery fixture check for a built server (dist/index.js): starts it
// once per profile with fixture keys and blocked networking, and
// compares tools/list and the server capabilities with the reviewed
// fixtures (see discovery_check.mjs). Any unreviewed change to a tool's
// schema, annotations or description, or to the tool set, fails.
//
//   node src/server/fixtures/evolution-discovery/capture.mjs
//   node src/server/fixtures/evolution-discovery/capture.mjs --update
//
// --update rewrites the fixtures from the build (P0 snapshots,
// since-p0.json and the values of the reviewed phase additions) and
// formats them; review the diff before committing it. The historical
// phase flags --p1a, --p1b, --workflow and --focused now run the same
// full verification and cannot be combined with each other or --update.
// Run only in an approved isolated worktree, after building the exact
// source revision being checked. No provider calls.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	fixture_files,
	load_fixtures,
	merge_additions,
	profiles,
	snapshot_profile,
	verify_profile,
} from './discovery_check.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
assert(
	process.argv
		.slice(2)
		.every((argument) =>
			[
				'--update',
				'--p1a',
				'--p1b',
				'--workflow',
				'--focused',
			].includes(argument),
		),
);
const update = process.argv.includes('--update');
const p1a = process.argv.includes('--p1a');
const p1b = process.argv.includes('--p1b');
const focused = process.argv.includes('--focused');
const workflow = process.argv.includes('--workflow') || focused;
assert(
	!(focused && update),
	'Focused verification must not overwrite P0 fixtures',
);
assert(
	!(focused && (p1a || p1b || process.argv.includes('--workflow'))),
	'Use --focused without other phase flags',
);
assert(!(p1a && p1b), 'Choose only one phase: --p1a or --p1b');
assert(
	!(workflow && (p1a || p1b)),
	'Use --workflow without --p1a or --p1b',
);
assert(
	!(workflow && update),
	'Workflow verification must not overwrite P0 fixtures',
);
assert(
	!(update && p1a),
	'P1A verification must not overwrite P0 fixtures',
);
assert(
	!(update && p1b),
	'P1B verification must not overwrite P0 fixtures',
);

const deny_network = `
import net from 'node:net';
import {syncBuiltinESMExports} from 'node:module';
const deny = () => {process.stderr.write('P0_NETWORK_ATTEMPT\\n'); throw new Error('P0_NETWORK_BLOCKED');};
globalThis.fetch = deny;
net.Socket.prototype.connect = deny;
syncBuiltinESMExports();
`;

/** tools/list and capabilities of the built server for one profile. */
const capture = async (profile) => {
	const home = await mkdtemp(join(tmpdir(), 'retriever-p0-schema-'));
	const env = {
		PATH: process.env.PATH,
		HOME: home,
		RETRIEVER_RESULT_DIR: join(home, 'results'),
		RETRIEVER_CREDENTIALS_FILE: 'none',
		NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(deny_network)}`,
	};
	for (const key of profile.enabled)
		env[key] = 'p0-offline-fixture-key';
	const child = spawn(process.execPath, ['dist/index.js'], {
		cwd: root,
		env,
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	let logs = '';
	let pending = '';
	let bytes = 0;
	let sequence = 0;
	const requests = new Map();
	const exit = new Promise((resolve) => {
		child.once('exit', resolve);
		child.once('error', resolve);
	});
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', (chunk) => {
		logs = (logs + chunk).slice(-8000);
	});
	child.stdout.setEncoding('utf8');
	child.stdout.on('data', (chunk) => {
		bytes += Buffer.byteLength(chunk);
		if (bytes > 1024 * 1024) {
			child.kill('SIGTERM');
			return;
		}
		pending += chunk;
		const lines = pending.split('\n');
		pending = lines.pop();
		for (const line of lines) {
			try {
				const message = JSON.parse(line);
				requests.get(message.id)?.(message);
			} catch {
				child.kill('SIGTERM');
			}
		}
	});
	const rpc = (method, params) =>
		new Promise((resolve, reject) => {
			const id = ++sequence;
			const timer = setTimeout(() => {
				requests.delete(id);
				reject(new Error(`P0 ${method} deadline`));
			}, 5000);
			requests.set(id, (message) => {
				clearTimeout(timer);
				requests.delete(id);
				if (message.error)
					reject(new Error(`P0 ${method} RPC failure`));
				else resolve(message.result);
			});
			child.stdin.write(
				JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
			);
		});
	try {
		const initialized = await rpc('initialize', {
			protocolVersion: '2025-11-25',
			capabilities: {},
			clientInfo: { name: 'p0-offline-schema-capture', version: '1' },
		});
		// Direct tmcp stdio negotiates this older revision at the P0 baseline.
		// The proxy supplies the separate legacy/modern HTTP contracts.
		assert.equal(initialized.protocolVersion, '2025-06-18');
		child.stdin.write(
			JSON.stringify({
				jsonrpc: '2.0',
				method: 'notifications/initialized',
			}) + '\n',
		);
		const { tools } = await rpc('tools/list', {});
		assert(!logs.includes('P0_NETWORK_ATTEMPT'));
		return {
			tools,
			capabilities: initialized.capabilities,
			protocol: initialized.protocolVersion,
		};
	} finally {
		if (child.exitCode === null) child.kill('SIGTERM');
		const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
		await exit;
		clearTimeout(timer);
		await rm(home, { recursive: true, force: true });
	}
};

const files = fixture_files();
const fixtures = await load_fixtures(files, {
	allow_missing_since_p0: update,
});
const snapshots = [];
for (const profile of profiles) {
	const discovery = await capture(profile);
	if (update)
		snapshots.push([
			profile.name,
			snapshot_profile(profile.name, discovery, fixtures),
		]);
	else verify_profile(profile.name, discovery, fixtures);
	console.log(
		JSON.stringify({
			profile: profile.name,
			tools: discovery.tools.map((tool) => tool.name),
			count: discovery.tools.length,
			protocol: discovery.protocol,
			network_attempted: false,
		}),
	);
}

if (update) {
	const additions = merge_additions(fixtures.additions, snapshots);
	const written = [];
	const write_json = async (url, value) => {
		await writeFile(url, JSON.stringify(value, null, '\t') + '\n');
		written.push(fileURLToPath(url));
	};
	for (const [name, snapshot] of snapshots)
		await write_json(files.p0[name], snapshot.p0);
	await write_json(
		files.since_p0,
		Object.fromEntries(
			snapshots.map(([name, snapshot]) => [name, snapshot.since_p0]),
		),
	);
	for (const [phase, url] of Object.entries(files.additions))
		await write_json(url, additions[phase]);
	// Match the repository formatting so vp check stays clean.
	const formatted = spawnSync(
		join(root, 'node_modules/.bin/vp'),
		['fmt', ...written],
		{ cwd: root, stdio: ['ignore', 'ignore', 'inherit'] },
	);
	if (formatted.status !== 0) {
		console.error(
			`Fixtures written but not formatted; run ./node_modules/.bin/vp fmt on: ${written.join(' ')}`,
		);
		process.exit(1);
	}
	console.error(
		`Updated ${written.length} fixture files; review git diff before committing.`,
	);
}
