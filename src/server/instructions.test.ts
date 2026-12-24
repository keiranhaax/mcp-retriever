import { describe, expect, it } from 'vitest';
import { tool_groups } from './capability_groups.js';
import {
	daily_guide,
	daily_instructions,
	server_instructions,
} from './instructions.js';

describe('server instructions', () => {
	it('stay small enough to load into every session', () => {
		// Claude Code cuts instructions at 4,096 characters and every
		// client pays for them in every session.
		expect(server_instructions.length).toBeLessThanOrEqual(2000);
	});

	it('name only tools that exist', () => {
		const not_tools = new Set([
			'job_id',
			'request_id',
			'reset_at',
			'result_id',
			'retry_at',
			'spend_cap',
		]);
		const named = [
			...server_instructions.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g),
		]
			.map((match) => match[0])
			.filter((name) => !not_tools.has(name));
		expect(named.length).toBeGreaterThan(0);
		for (const name of named)
			expect(Object.keys(tool_groups)).toContain(name);
	});

	it('point at the guide resource', () => {
		expect(daily_instructions).toContain(
			'skill://retriever-research/SKILL.md',
		);
		expect(server_instructions).toContain(
			'skill://retriever-research/SKILL.md',
		);
	});

	it('explains how to recognize a local quote check in the pilot guide', () => {
		for (const instructions of [
			daily_instructions,
			server_instructions,
		]) {
			expect(instructions).toContain('retain');
			expect(instructions).toContain('result_read');
		}
		expect(daily_guide).toContain(
			'operation=verify and verified=true',
		);
		expect(daily_guide).toContain('next_start');
		expect(daily_guide).toContain('next_byte_offset');
	});
});
