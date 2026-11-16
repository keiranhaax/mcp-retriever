import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	live_credential,
	live_provider_problem,
	SPEND_CAP_NOTICE,
} from '../../scripts/live-settings.mjs';
import { sync_server_json } from '../../scripts/sync-server-json.mjs';

/**
 * Offline checks for the release and evaluation scripts. Nothing here
 * runs a script in live mode or makes a network request.
 */

const root = new URL('../../', import.meta.url);
const read = (name: string) =>
	readFileSync(new URL(name, root), 'utf8');
const pkg = JSON.parse(read('package.json')) as {
	name: string;
	version: string;
	mcpName: string;
	scripts: Record<string, string>;
};

describe('server.json', () => {
	it('agrees with package.json on name and version', () => {
		const server = JSON.parse(read('server.json'));
		expect(server.name).toBe(pkg.mcpName);
		expect(server.version).toBe(pkg.version);
		expect(server.packages).toEqual([
			expect.objectContaining({
				identifier: pkg.name,
				version: pkg.version,
			}),
		]);
	});

	it('is already in the form the sync script writes', () => {
		expect(sync_server_json(read('server.json'), pkg)).toBe(
			read('server.json'),
		);
	});

	it('is synced by the version script', () => {
		expect(pkg.scripts.version).toBe(
			'changeset version && node scripts/sync-server-json.mjs',
		);
		expect(pkg.scripts['sync-server-json']).toBe(
			'node scripts/sync-server-json.mjs',
		);
	});
});

describe('sync_server_json', () => {
	it('copies the version and keeps tabs and a trailing newline', () => {
		const before = JSON.stringify(
			{
				name: 'io.example/thing',
				version: '0.0.1',
				packages: [{ identifier: 'thing', version: '0.0.1' }],
			},
			null,
			2,
		);
		expect(
			sync_server_json(before, { name: 'thing', version: '1.2.3' }),
		).toBe(
			[
				'{',
				'\t"name": "io.example/thing",',
				'\t"version": "1.2.3",',
				'\t"packages": [',
				'\t\t{',
				'\t\t\t"identifier": "thing",',
				'\t\t\t"version": "1.2.3"',
				'\t\t}',
				'\t]',
				'}',
				'',
			].join('\n'),
		);
	});

	it('refuses a server.json that does not list the package', () => {
		expect(() =>
			sync_server_json('{"version": "1", "packages": []}', pkg),
		).toThrow(`server.json lists no package named ${pkg.name}`);
	});
});

describe('live script settings', () => {
	it('does not let an empty primary key hide its alias', () => {
		expect(
			live_credential(
				{ BRAVE_API_KEY: '', BRAVE_SEARCH_API_KEY: 'brave-alias' },
				['BRAVE_API_KEY', 'BRAVE_SEARCH_API_KEY'],
			),
		).toBe('brave-alias');
		expect(
			live_credential(
				{ BRAVE_API_KEY: 'brave-primary', BRAVE_SEARCH_API_KEY: 'x' },
				['BRAVE_API_KEY', 'BRAVE_SEARCH_API_KEY'],
			),
		).toBe('brave-primary');
		expect(live_credential({}, ['TAVILY_API_KEY'])).toBeUndefined();
	});

	it('refuses SearXNG for live evaluation up front', () => {
		expect(live_provider_problem('searxng')).toBe(
			'searxng cannot be evaluated live: the request guard has no rule for a self-hosted instance, so every call would be refused',
		);
		for (const provider of ['tavily', 'brave', 'exa', 'you'])
			expect(live_provider_problem(provider)).toBeUndefined();
		expect(live_provider_problem('nope')).toBe(
			'Unknown provider nope',
		);
	});

	it('says plainly that spend caps start at zero for each run', () => {
		expect(SPEND_CAP_NOTICE).toBe(
			'Spend caps start at zero for each live run: the run uses a fresh result directory, so RETRIEVER_SPEND_CAPS does not count spend already made this month. --budget-usd and --budget-credits are the real ceiling.',
		);
		expect(read('scripts/eval-search.mjs')).toContain(
			'SPEND_CAP_NOTICE',
		);
	});
});
