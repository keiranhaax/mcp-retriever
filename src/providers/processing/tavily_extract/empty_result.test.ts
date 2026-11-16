import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { config } from '../../../config/env.js';
import { reset_provider_cooldowns } from '../../../server/provider_cooldown.js';
import { reset_provider_health } from '../../../server/provider_health.js';
import {
	initialize_web_extract,
	register_web_extract,
} from '../../../server/tools/web_extract.js';

const fetch_mock = vi.fn();
const previous_api_key = config.processing.tavily_extract.api_key;

const web_extract = () => {
	const tools: Array<{ definition: any; handler: any }> = [];
	initialize_web_extract();
	register_web_extract({
		tool: (definition: any, handler: any) =>
			tools.push({ definition, handler }),
	} as any);
	return tools.find((t) => t.definition.name === 'web_extract')!
		.handler;
};

describe('web_extract with Tavily on a page with no extractable content', () => {
	beforeEach(() => {
		fetch_mock.mockReset();
		vi.stubGlobal('fetch', fetch_mock);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		config.processing.tavily_extract.api_key = 'tavily-test-key';
		reset_provider_health();
		reset_provider_cooldowns();
	});
	afterEach(() => {
		config.processing.tavily_extract.api_key = previous_api_key;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		reset_provider_health();
		reset_provider_cooldowns();
	});

	it('reports no_content with the fixed message, not a provider failure', async () => {
		fetch_mock.mockImplementation(async () =>
			Response.json({
				results: [],
				failed_results: [
					{
						url: 'https://example.com/paywalled',
						error: 'PRIVATE upstream reason',
					},
				],
			}),
		);
		const out = await web_extract()({
			provider: 'tavily',
			url: 'https://example.com/paywalled',
		});
		expect(fetch_mock).toHaveBeenCalledTimes(1);
		expect(out.isError).toBe(true);
		expect(out.content[0].text).toBe(
			'tavily_extract error [PROVIDER_ERROR]: No content extracted from URL',
		);
		expect(out.structuredContent).toEqual({
			ok: false,
			error: {
				kind: 'no_content',
				retryable: false,
				provider: 'tavily_extract',
			},
		});
		expect(JSON.stringify(out)).not.toContain('PRIVATE');
	});
});
