import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Property tests for the Firecrawl URL rule (2684dc0): a usable base
// URL is applied to every Firecrawl endpoint, and an unusable one
// disables Firecrawl instead of sending a self-hosted key to the
// public API, with a warning that names the setting and not the value.

const NAMES = [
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
const FIRECRAWL = [
	'firecrawl_scrape',
	'firecrawl_crawl',
	'firecrawl_map',
	'firecrawl_extract',
	'firecrawl_actions',
	'firecrawl_search',
] as const;
const PATHS: Record<string, string> = {
	firecrawl_scrape: '/v2/scrape',
	firecrawl_crawl: '/v2/crawl',
	firecrawl_map: '/v2/map',
	firecrawl_extract: '/v2/extract',
	firecrawl_actions: '/v2/scrape',
	firecrawl_search: '/v2/search',
	firecrawl_agent: '/v2/agent',
};
const KEY = 'fc-KEYMARK';
const MARK = 'URLSECRET';

const load = async (settings: Record<string, string>) => {
	vi.resetModules();
	for (const name of NAMES) vi.stubEnv(name, settings[name] ?? '');
	const lines: string[] = [];
	vi.spyOn(console, 'error').mockImplementation(
		(...args) => void lines.push(args.join(' ')),
	);
	vi.spyOn(console, 'warn').mockImplementation(
		(...args) => void lines.push(args.join(' ')),
	);
	const env = await import('./env.js');
	return { ...env, lines };
};
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.resetModules();
});

const label = fc.stringMatching(/^[a-z][a-z0-9]{0,6}$/);
const good_url = fc
	.tuple(
		fc.constantFrom('http', 'https'),
		fc.array(label, { minLength: 1, maxLength: 2 }),
		fc.array(label, { maxLength: 2 }),
		fc.constantFrom('', '/', '//'),
		fc.constantFrom('', ' ', '\t'),
	)
	.map(([scheme, host, path, slashes, pad]) => ({
		raw:
			pad +
			scheme +
			'://' +
			host.join('.') +
			(path.length ? '/' + path.join('/') : '') +
			slashes +
			pad,
		base:
			scheme +
			'://' +
			host.join('.') +
			(path.length ? '/' + path.join('/') : ''),
	}));
const bad_url = fc.constantFrom(
	'ftp://h.example/' + MARK,
	'https://user:' + MARK + '@h.example',
	'https://' + MARK + '@h.example',
	'https://h.example/?token=' + MARK,
	'https://h.example/#' + MARK,
	'not a url ' + MARK,
	'//h.example/' + MARK,
	'javascript:' + MARK,
);

describe('Firecrawl URL settings', () => {
	it('puts a usable base URL in front of every Firecrawl endpoint and keeps the key', async () => {
		await fc.assert(
			fc.asyncProperty(good_url, async ({ raw, base }) => {
				const { config, PROVIDER_SETTINGS } = await load({
					FIRECRAWL_API_KEY: KEY,
					FIRECRAWL_BASE_URL: raw,
				});
				for (const name of [
					...FIRECRAWL,
					'firecrawl_agent',
				] as const) {
					expect(config.processing[name].api_key).toBe(KEY);
					expect(config.processing[name].base_url).toBe(
						base + PATHS[name],
					);
				}
				expect(
					PROVIDER_SETTINGS.find(
						([name]) => name === 'FIRECRAWL_API_KEY',
					)![1],
				).toBe(KEY);
			}),
			{ numRuns: 25 },
		);
	});

	it('uses the public API with no base URL, and treats a blank one as none', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom('', ' ', '\t \n'),
				async (blank) => {
					const { config } = await load({
						FIRECRAWL_API_KEY: KEY,
						FIRECRAWL_BASE_URL: blank,
					});
					for (const name of [
						...FIRECRAWL,
						'firecrawl_agent',
					] as const) {
						expect(config.processing[name].api_key).toBe(KEY);
						expect(config.processing[name].base_url).toBe(
							'https://api.firecrawl.dev' + PATHS[name],
						);
					}
				},
			),
			{ numRuns: 6 },
		);
	});

	it('disables Firecrawl for an unusable base URL and says why without repeating it', async () => {
		await fc.assert(
			fc.asyncProperty(bad_url, async (raw) => {
				const { config, PROVIDER_SETTINGS, validate_config, lines } =
					await load({
						FIRECRAWL_API_KEY: KEY,
						FIRECRAWL_BASE_URL: raw,
						TAVILY_API_KEY: 'tv-key',
					});
				for (const name of [...FIRECRAWL, 'firecrawl_agent'] as const)
					expect(config.processing[name].api_key).toBeUndefined();
				expect(
					PROVIDER_SETTINGS.find(
						([name]) => name === 'FIRECRAWL_API_KEY',
					)![1],
				).toBeUndefined();
				// Unrelated providers are untouched.
				expect(config.search.tavily.api_key).toBe('tv-key');
				validate_config();
				const text = lines.join('\n');
				expect(text).toContain('FIRECRAWL_BASE_URL');
				expect(text).toContain('Firecrawl is disabled');
				expect(text).not.toContain(MARK);
				expect(text).not.toContain(KEY);
				expect(text).toContain(
					'Found provider settings for: TAVILY_API_KEY',
				);
				expect(text).not.toMatch(
					/Found provider settings for:[^\n]*FIRECRAWL/,
				);
			}),
			{ numRuns: 16 },
		);
	});

	it('disables only the agent for an unusable agent URL, and uses a usable one as given', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					bad_url.map((raw) => ({ raw, ok: false, url: '' })),
					good_url.map(({ raw, base }) => ({
						raw,
						ok: true,
						url: base,
					})),
				),
				async ({ raw, ok, url }) => {
					const { config, validate_config, lines } = await load({
						FIRECRAWL_API_KEY: KEY,
						FIRECRAWL_AGENT_URL: raw,
					});
					for (const name of FIRECRAWL)
						expect(config.processing[name].api_key).toBe(KEY);
					if (ok) {
						expect(config.processing.firecrawl_agent.api_key).toBe(
							KEY,
						);
						expect(
							config.processing.firecrawl_agent.override_url,
						).toBe(url);
					} else {
						expect(
							config.processing.firecrawl_agent.api_key,
						).toBeUndefined();
						expect(
							config.processing.firecrawl_agent.override_url,
						).toBeUndefined();
						validate_config();
						const text = lines.join('\n');
						expect(text).toContain('FIRECRAWL_AGENT_URL');
						expect(text).not.toContain(MARK);
					}
				},
			),
			{ numRuns: 20 },
		);
	});
});
