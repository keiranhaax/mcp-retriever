import { describe, expect, it } from 'vitest';
import { tool_descriptions } from './descriptions.js';

describe('tool_descriptions', () => {
	it.each(['web_search', 'ai_search', 'web_extract'] as const)(
		'%s names Context.dev, one of its providers',
		(name) => {
			expect(tool_descriptions[name]).toContain('Context.dev');
		},
	);

	it('gives the agent default cap with the operator ceiling', () => {
		expect(tool_descriptions.firecrawl_agent).toContain(
			'default cap 100 credits, or the operator ceiling if lower',
		);
	});
});
