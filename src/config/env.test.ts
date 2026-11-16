import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOADABLE_SETTINGS } from './credentials_file.js';

/**
 * env.ts reads process.env when it is imported, so every case stubs
 * the environment and imports a fresh copy.
 */

const PROVIDER_NAMES = [
	'TAVILY_API_KEY',
	'BRAVE_API_KEY',
	'BRAVE_ANSWERS_API_KEY',
	'GITHUB_API_KEY',
	'EXA_API_KEY',
	'YOU_API_KEY',
	'LINKUP_API_KEY',
	'CONTEXT_DEV_API_KEY',
	'FIRECRAWL_API_KEY',
	'FIRECRAWL_BASE_URL',
	'FIRECRAWL_AGENT_URL',
	'SEARXNG_URL',
];

const load = async (settings: Record<string, string>) => {
	vi.resetModules();
	for (const name of PROVIDER_NAMES)
		vi.stubEnv(name, settings[name] ?? '');
	const lines: string[] = [];
	vi.spyOn(console, 'error').mockImplementation((...args) => {
		lines.push(args.join(' '));
	});
	vi.spyOn(console, 'warn').mockImplementation((...args) => {
		lines.push(args.join(' '));
	});
	const env = await import('./env.js');
	return { ...env, lines };
};

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.resetModules();
});

const FIRECRAWL = [
	'firecrawl_scrape',
	'firecrawl_crawl',
	'firecrawl_map',
	'firecrawl_extract',
	'firecrawl_actions',
	'firecrawl_agent',
	'firecrawl_search',
] as const;

describe('Firecrawl base URL', () => {
	it.each([
		['https://fc.internal.example/', 'https://fc.internal.example'],
		[
			'  https://fc.internal.example//  ',
			'https://fc.internal.example',
		],
		[
			'http://10.0.0.5:3002/firecrawl/',
			'http://10.0.0.5:3002/firecrawl',
		],
	])('normalizes %j once', async (raw, root) => {
		const { config } = await load({
			FIRECRAWL_API_KEY: 'fc-fixture',
			FIRECRAWL_BASE_URL: raw,
		});
		expect(config.processing.firecrawl_scrape.base_url).toBe(
			`${root}/v2/scrape`,
		);
		expect(config.processing.firecrawl_search.base_url).toBe(
			`${root}/v2/search`,
		);
		expect(config.processing.firecrawl_agent.base_url).toBe(
			`${root}/v2/agent`,
		);
		for (const name of FIRECRAWL)
			expect(config.processing[name].api_key).toBe('fc-fixture');
	});

	it('defaults to the public API', async () => {
		const { config } = await load({
			FIRECRAWL_API_KEY: 'fc-fixture',
		});
		expect(config.processing.firecrawl_crawl.base_url).toBe(
			'https://api.firecrawl.dev/v2/crawl',
		);
	});

	it.each([
		['ftp://fc.example', 'must be an http:// or https:// URL'],
		[
			'https://fc.example/?team=1',
			'must not have a query or fragment',
		],
		['fc.example', 'is not a valid URL'],
	])(
		'disables Firecrawl for %j instead of falling back to the public API',
		async (raw, reason) => {
			const { config, validate_config, lines } = await load({
				FIRECRAWL_API_KEY: 'fc-fixture',
				FIRECRAWL_BASE_URL: raw,
				TAVILY_API_KEY: 'tvly-fixture',
			});
			for (const name of FIRECRAWL)
				expect(config.processing[name].api_key).toBeUndefined();
			validate_config();
			expect(lines).toContain(
				`FIRECRAWL_BASE_URL ${reason}; Firecrawl is disabled`,
			);
			expect(lines).toContain(
				'Found provider settings for: TAVILY_API_KEY',
			);
			expect(lines.join('\n')).not.toContain('fc.example');
			expect(lines.join('\n')).not.toContain('fixture');
		},
	);

	it('normalizes the agent override and disables only the agent when it is invalid', async () => {
		const good = await load({
			FIRECRAWL_API_KEY: 'fc-fixture',
			FIRECRAWL_AGENT_URL: 'https://agent.example/v2/agent/',
		});
		expect(good.config.processing.firecrawl_agent.override_url).toBe(
			'https://agent.example/v2/agent',
		);
		const bad = await load({
			FIRECRAWL_API_KEY: 'fc-fixture',
			FIRECRAWL_AGENT_URL: 'file:///etc/passwd',
		});
		expect(
			bad.config.processing.firecrawl_agent.api_key,
		).toBeUndefined();
		expect(
			bad.config.processing.firecrawl_agent.override_url,
		).toBeUndefined();
		expect(bad.config.processing.firecrawl_scrape.api_key).toBe(
			'fc-fixture',
		);
		bad.validate_config();
		expect(bad.lines).toContain(
			'FIRECRAWL_AGENT_URL must be an http:// or https:// URL; the Firecrawl agent is disabled',
		);
	});
});

describe('validate_config', () => {
	it.each([
		['YOU_API_KEY', 'you-fixture'],
		['BRAVE_ANSWERS_API_KEY', 'brave-fixture'],
		['SEARXNG_URL', 'http://127.0.0.1:8080'],
	])(
		'counts a %s-only setup as configured, by name only',
		async (name, value) => {
			const { validate_config, lines } = await load({
				[name]: value,
			});
			validate_config();
			const text = lines.join('\n');
			expect(text).toContain(`Found provider settings for: ${name}`);
			expect(text).not.toContain('No API keys found');
			expect(text).not.toContain(value);
		},
	);

	it('reports a setup with no provider at all', async () => {
		const { validate_config, lines } = await load({});
		validate_config();
		expect(lines[0]).toBe(
			'Warning: No provider settings found. No providers will be available.',
		);
	});

	it('checks every provider setting the credentials file can load', async () => {
		const { PROVIDER_SETTINGS } = await load({});
		const names = PROVIDER_SETTINGS.map(([name]) => name);
		const loadable: readonly string[] = LOADABLE_SETTINGS;
		for (const name of names) expect(loadable).toContain(name);
		expect(names).toEqual(
			loadable.filter(
				(name) => name.endsWith('_API_KEY') || name === 'SEARXNG_URL',
			),
		);
	});
});
