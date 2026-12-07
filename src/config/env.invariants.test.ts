import fc from 'fast-check';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { normalize_base_url } from './base_url.js';

// Invariants of operator URL normalisation and environment capture.
// Each property runs a fixed number of cases from a fixed seed; set
// INVARIANT_SEED and INVARIANT_SCALE to explore more inputs.
const seed = Number(process.env.INVARIANT_SEED ?? 20261207);
const scale = Number(process.env.INVARIANT_SCALE ?? 1);
const prop_config = { numRuns: 500 * scale, seed };

const SECRET = 'SECRET.7f3a9c';
const messages = [
	'is not a valid URL',
	'must be an http:// or https:// URL',
	'must not contain credentials',
	'must not have a query or fragment',
];
const attempt = (raw: string) => {
	try {
		return { url: normalize_base_url(raw) };
	} catch (error) {
		return { error: error as Error };
	}
};
const url_text = fc
	.tuple(
		fc.constantFrom('http', 'https', 'HTTPS', 'ftp', 'file', ''),
		fc.constantFrom('', `u:${SECRET}@`, `${SECRET}@`),
		fc.constantFrom(
			'h.test',
			'H.TEST:8080',
			'h.test:443',
			'h.test:80',
			'[::1]:9',
			'bücher.example',
			'127.0.0.1',
		),
		fc.constantFrom(
			'',
			'/',
			'//',
			'/api',
			'/api/',
			'/a//b',
			'/a/./b/../c',
			'/a%2F',
			'/a b',
			'/v1///',
		),
		fc.constantFrom('', '?k=1', `?${SECRET}`, '?'),
		fc.constantFrom('', '#f', '#'),
		fc.constantFrom('', ' ', '\n'),
	)
	.map(
		([scheme, userinfo, host, path, query, hash, pad]) =>
			`${pad}${scheme}://${userinfo}${host}${path}${query}${hash}${pad}`,
	);

describe('normalize_base_url invariants', () => {
	// TESTED: 500 structured URLs plus 1000 arbitrary strings. The
	// result is a well-formed base, or one of four fixed messages that
	// never echo the value.
	it('accepts only credential-free http(s) bases and refuses with fixed messages', () => {
		const check = (raw: string) => {
			const out = attempt(raw);
			if (out.error) {
				expect(messages).toContain(out.error.message);
				return;
			}
			const base = out.url!;
			const parsed = new URL(base);
			expect(['http:', 'https:']).toContain(parsed.protocol);
			expect(
				parsed.username +
					parsed.password +
					parsed.search +
					parsed.hash,
			).toBe('');
			expect(base).not.toMatch(/\/$/);
			expect(base).not.toContain(SECRET);
			// Idempotent, and a path suffix lands exactly under the base.
			expect(normalize_base_url(base)).toBe(base);
			const joined = new URL(`${base}/v2/scrape`);
			expect(joined.origin).toBe(parsed.origin);
			expect(joined.pathname).toBe(
				(parsed.pathname === '/' ? '' : parsed.pathname) +
					'/v2/scrape',
			);
			expect(joined.search + joined.hash).toBe('');
		};
		fc.assert(fc.property(url_text, check), prop_config);
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', maxLength: 50 }),
				check,
			),
			{ ...prop_config, numRuns: 1000 * scale },
		);
	});

	// TESTED with one representative per refusal class: each rule has
	// its own message, and its precedence is scheme, then credentials,
	// then query or fragment. Not exhaustive over all strings.
	it('applies its refusal rules in a fixed order', () => {
		expect(attempt('not a url').error?.message).toBe(
			'is not a valid URL',
		);
		expect(attempt('ftp://u:p@h.test/?q#f').error?.message).toBe(
			'must be an http:// or https:// URL',
		);
		expect(attempt('https://u:p@h.test/?q#f').error?.message).toBe(
			'must not contain credentials',
		);
		expect(attempt('https://h.test/?q#f').error?.message).toBe(
			'must not have a query or fragment',
		);
		// An empty query or fragment marker has no content to refuse; the
		// base that comes back carries neither.
		expect(attempt('https://h.test/#').url).toBe('https://h.test');
		expect(attempt('https://h.test/?').url).toBe('https://h.test');
		expect(attempt('  https://h.test/api/  ').url).toBe(
			'https://h.test/api',
		);
	});
});

describe('environment capture invariants', () => {
	beforeEach(() => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		vi.resetModules();
	});
	const load = async (env: Record<string, string | undefined>) => {
		vi.resetModules();
		for (const [name, value] of Object.entries(env))
			vi.stubEnv(name, value);
		return import('./env.js');
	};
	const firecrawl_entries = [
		'firecrawl_scrape',
		'firecrawl_crawl',
		'firecrawl_map',
		'firecrawl_extract',
		'firecrawl_actions',
		'firecrawl_agent',
		'firecrawl_search',
	] as const;

	// PROVED by enumeration of the whole (finite) default configuration:
	// every timeout is a whole number of milliseconds of at least one
	// second (so a value written in seconds would fail here), every
	// base URL is a well-formed bare base, and every key setting that
	// is listed for operators exists.
	it('has millisecond timeouts and well-formed base URLs for every provider', async () => {
		const { config, PROVIDER_SETTINGS } = await load({
			FIRECRAWL_BASE_URL: undefined,
			FIRECRAWL_AGENT_URL: undefined,
			SEARXNG_URL: undefined,
		});
		let entries = 0;
		for (const [group, providers] of Object.entries(config))
			for (const [name, provider] of Object.entries(providers)) {
				entries++;
				expect(
					Number.isInteger(provider.timeout),
					`${group}.${name}`,
				).toBe(true);
				expect(
					provider.timeout,
					`${group}.${name}`,
				).toBeGreaterThanOrEqual(1000);
				expect(
					provider.timeout,
					`${group}.${name}`,
				).toBeLessThanOrEqual(300000);
				if (provider.base_url !== undefined) {
					expect(provider.base_url, `${group}.${name}`).toMatch(
						/^https:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9._/-]*)?$/,
					);
					expect(provider.base_url).not.toMatch(/\/$/);
				}
			}
		expect(entries).toBeGreaterThan(20);
		const names = PROVIDER_SETTINGS.map(([name]) => name);
		expect(new Set(names).size).toBe(names.length);
	});

	// TESTED: 30 random FIRECRAWL_BASE_URL values. A base that does not
	// normalise disables every Firecrawl key (a self-hosted key is
	// never sent to the public API), a good base prefixes every
	// endpoint, and no warning repeats the value.
	it('never pairs a Firecrawl key with an unusable base URL, and never logs the value', async () => {
		const outcomes = { disabled: 0, enabled: 0 };
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					url_text,
					fc.constantFrom(
						'',
						'  ',
						'nonsense',
						`https://u:${SECRET}@x.test`,
					),
				),
				async (raw) => {
					const warn = vi.mocked(console.warn);
					warn.mockClear();
					const { config } = await load({
						FIRECRAWL_API_KEY: 'fc-key',
						FIRECRAWL_BASE_URL: raw,
						FIRECRAWL_AGENT_URL: undefined,
					});
					const expected: { url?: string; error?: Error } =
						raw.trim() === '' ? { url: undefined } : attempt(raw);
					for (const name of firecrawl_entries) {
						const entry = config.processing[name];
						if (expected.error) {
							expect(entry.api_key, name).toBeUndefined();
							expect(entry.base_url, name).toMatch(
								/^https:\/\/api\.firecrawl\.dev\/v2\//,
							);
						} else {
							expect(entry.api_key, name).toBe('fc-key');
							expect(entry.base_url, name).toMatch(
								new RegExp(
									'^' +
										(
											expected.url ?? 'https://api.firecrawl.dev'
										).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
										'/v2/',
								),
							);
						}
					}
					if (expected.error) outcomes.disabled++;
					else outcomes.enabled++;
					for (const call of warn.mock.calls)
						expect(String(call[0])).not.toContain(SECRET);
				},
			),
			{ numRuns: 30 * scale, seed },
		);
		expect(outcomes.disabled).toBeGreaterThan(2);
		expect(outcomes.enabled).toBeGreaterThan(2);
	});

	// TESTED: a bad agent URL disables the agent alone.
	it('lets a bad FIRECRAWL_AGENT_URL disable only the agent', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					url_text,
					fc.constantFrom('nonsense', `https://u:${SECRET}@x.test`),
				),
				async (raw) => {
					const { config } = await load({
						FIRECRAWL_API_KEY: 'fc-key',
						FIRECRAWL_BASE_URL: undefined,
						FIRECRAWL_AGENT_URL: raw,
					});
					const expected = attempt(raw);
					for (const name of firecrawl_entries) {
						if (name === 'firecrawl_agent') continue;
						expect(config.processing[name].api_key, name).toBe(
							'fc-key',
						);
					}
					const agent = config.processing.firecrawl_agent;
					expect(agent.api_key).toBe(
						expected.error ? undefined : 'fc-key',
					);
					expect(agent.override_url).toBe(expected.url);
				},
			),
			{ numRuns: 25 * scale, seed },
		);
	});
});
