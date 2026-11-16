import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../../../config/env.js';
import { BraveLlmContextProvider } from './index.js';

const fetch_mock = vi.fn();
const previous_api_key = config.processing.brave_llm_context.api_key;

describe('BraveLlmContextProvider', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		config.processing.brave_llm_context.api_key = 'brave-test-key';
	});

	afterEach(() => {
		config.processing.brave_llm_context.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it.each(['poi', 'map', 'mixed'])(
		'preserves %s grounding without requiring generic results',
		async (kind) => {
			const poi = {
				name: 'Coffee shop',
				url: 'https://example.com/poi',
				title: 'Cafe',
				snippets: ['Fresh coffee'],
			};
			const map = {
				name: 'Bakery',
				url: 'https://example.com/map',
				title: 'Bakery',
				snippets: ['Fresh bread'],
			};
			fetch_mock.mockResolvedValue(
				new Response(
					JSON.stringify({
						grounding: {
							generic:
								kind === 'mixed'
									? [
											{
												url: 'https://example.com/web',
												title: 'Guide',
												snippets: ['City guide'],
											},
										]
									: [],
							poi: kind === 'map' ? null : poi,
							map: kind === 'poi' ? [] : [map],
						},
						sources: {},
					}),
				),
			);
			const result = await new BraveLlmContextProvider().get_context(
				'coffee',
				{ enable_local: true },
			);
			expect(result.raw_contents).toHaveLength(
				kind === 'mixed' ? 3 : 1,
			);
			expect(result.content).toContain(
				kind === 'map' ? 'Fresh bread' : 'Fresh coffee',
			);
			if (kind === 'mixed') {
				expect(result.content).toContain('City guide');
				expect(result.content).toContain('Fresh bread');
			}
		},
	);

	it.each([
		{},
		{ grounding: { generic: [{}] } },
		{ grounding: { map: 'invalid' } },
		{
			grounding: {
				generic: [
					{
						url: 'https://example.com',
						title: 'Empty',
						snippets: [],
					},
				],
			},
		},
	])(
		'rejects malformed or unusable grounding once: %o',
		async (body) => {
			fetch_mock.mockImplementation(
				async () => new Response(JSON.stringify(body)),
			);
			await expect(
				new BraveLlmContextProvider().get_context('query'),
			).rejects.toMatchObject({
				type: 'PROVIDER_ERROR',
				details: { retryable: false },
			});
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);

	it.each([
		{ grounding: { generic: [] } },
		{ grounding: { generic: [], poi: null, map: [] } },
		{
			grounding: {
				generic: [
					{
						url: 'https://example.com',
						title: 'Blank',
						snippets: ['  '],
					},
				],
			},
		},
	])(
		'reports grounding with no chunks as no_results: %o',
		async (body) => {
			fetch_mock.mockResolvedValue(Response.json(body));
			await expect(
				new BraveLlmContextProvider().get_context('query'),
			).rejects.toMatchObject({
				type: 'PROVIDER_ERROR',
				message: 'No context returned for query',
				details: { retryable: false, cause: 'no_results' },
			});
			expect(fetch_mock).toHaveBeenCalledTimes(1);
		},
	);

	it('keeps a malformed grounding envelope a provider failure', async () => {
		fetch_mock.mockResolvedValue(Response.json({ grounding: [] }));
		const error = await new BraveLlmContextProvider()
			.get_context('query')
			.catch((failure: unknown) => failure);
		expect(error).toMatchObject({
			message: 'Malformed brave_llm_context response',
		});
		expect(
			(error as { details: { cause?: unknown } }).details.cause,
		).toBeUndefined();
	});

	it('forwards valid numeric boundary options without changing them', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					grounding: {
						generic: [
							{
								title: 'Result',
								url: 'https://example.com',
								snippets: ['Snippet'],
							},
						],
					},
					sources: {},
				}),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				},
			),
		);

		const provider = new BraveLlmContextProvider();
		await provider.get_context('best docs', {
			count: 3,
			maximum_number_of_urls: 1,
			maximum_number_of_tokens: 1024,
			maximum_number_of_snippets: 1,
			maximum_number_of_tokens_per_url: 512,
			maximum_number_of_snippets_per_url: 1,
		});

		const body = JSON.parse(fetch_mock.mock.calls[0][1].body);
		expect(body).toMatchObject({
			count: 3,
			maximum_number_of_urls: 1,
			maximum_number_of_tokens: 1024,
			maximum_number_of_snippets: 1,
			maximum_number_of_tokens_per_url: 512,
			maximum_number_of_snippets_per_url: 1,
		});
	});

	it('passes enable_local and goggles in the request body', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					grounding: {
						generic: [
							{
								title: 'Result',
								url: 'https://example.com',
								snippets: ['Snippet'],
							},
						],
					},
					sources: {},
				}),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				},
			),
		);

		const provider = new BraveLlmContextProvider();
		const result = await provider.get_context('best docs', {
			enable_local: true,
			goggles: 'https://example.com/goggle.txt',
		});

		const body = JSON.parse(fetch_mock.mock.calls[0][1].body);
		expect(body).toMatchObject({
			q: 'best docs',
			enable_local: true,
			goggles: 'https://example.com/goggle.txt',
		});
		expect(result.content).toContain('Snippet');
	});

	it('maps location inputs to X-Loc headers', async () => {
		fetch_mock.mockResolvedValue(
			new Response(
				JSON.stringify({
					grounding: {
						generic: [
							{
								title: 'Result',
								url: 'https://example.com',
								snippets: ['Snippet'],
							},
						],
					},
					sources: {},
				}),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				},
			),
		);

		const provider = new BraveLlmContextProvider();
		await provider.get_context('coffee near me', {
			loc_lat: 37.7749,
			loc_long: -122.4194,
			loc_city: 'San Francisco',
			loc_state: 'CA',
			loc_state_name: 'California',
			loc_country: 'US',
			loc_postal_code: '94103',
		});

		const headers = fetch_mock.mock.calls[0][1].headers;
		expect(headers).toMatchObject({
			'X-Loc-Lat': '37.7749',
			'X-Loc-Long': '-122.4194',
			'X-Loc-City': 'San Francisco',
			'X-Loc-State': 'CA',
			'X-Loc-State-Name': 'California',
			'X-Loc-Country': 'US',
			'X-Loc-Postal-Code': '94103',
		});
	});

	it.each([
		['loc_city', 'Łódź'],
		['loc_state_name', 'Île-de-France'],
		['loc_country', 'U\nS'],
		['loc_postal_code', '94103\r\nX-Injected: 1'],
		['loc_state', 'C'.repeat(129)],
	] as const)(
		'rejects an unsendable %s before calling Brave',
		async (field, value) => {
			// Same header validation real fetch performs; no network.
			fetch_mock.mockImplementation(async (_url, init) => {
				new Request('https://localhost.invalid/', init);
				return Response.json({ grounding: { generic: [] } });
			});
			const error = await new BraveLlmContextProvider()
				.get_context('weather', { [field]: value })
				.catch((failure: unknown) => failure);
			expect(error).toMatchObject({
				type: 'INVALID_INPUT',
				provider: 'brave_llm_context',
				message: `${field} must be printable ASCII text of at most 128 characters`,
				details: { retryable: false, public: true },
			});
			expect(fetch_mock).not.toHaveBeenCalled();
		},
	);

	it('accepts printable ASCII location text up to 128 characters', async () => {
		fetch_mock.mockResolvedValue(
			Response.json({
				grounding: {
					generic: [
						{
							url: 'https://example.com',
							snippets: ['Snippet'],
						},
					],
				},
			}),
		);
		await new BraveLlmContextProvider().get_context('weather', {
			loc_city: 'C'.repeat(128),
			loc_state_name: "Provence-Alpes-Cote d'Azur",
		});
		expect(fetch_mock.mock.calls[0][1].headers).toMatchObject({
			'X-Loc-City': 'C'.repeat(128),
			'X-Loc-State-Name': "Provence-Alpes-Cote d'Azur",
		});
	});

	it('rejects invalid latitude and longitude before calling Brave', async () => {
		const provider = new BraveLlmContextProvider();
		await expect(
			provider.get_context('query', { loc_lat: 91 }),
		).rejects.toThrow('loc_lat must be between -90 and 90');
		await expect(
			provider.get_context('query', { loc_long: -181 }),
		).rejects.toThrow('loc_long must be between -180 and 180');
		expect(fetch_mock).not.toHaveBeenCalled();
	});
});
