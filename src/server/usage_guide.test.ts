import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bounded_tools, tool_groups } from './capability_groups.js';
import { usage_guide_markdown } from './usage_guide.generated.js';

const skill_file = new URL(
	'../../skills/retriever-research/SKILL.md',
	import.meta.url,
);

describe('retriever-research skill', () => {
	it('is embedded byte for byte', () => {
		expect(usage_guide_markdown).toBe(
			readFileSync(skill_file, 'utf8'),
		);
	});

	it('is a valid Agent Skill named after its directory', () => {
		const frontmatter =
			/^---\n([\s\S]*?)\n---\n/.exec(usage_guide_markdown)?.[1] ?? '';
		expect(/^name: (.+)$/m.exec(frontmatter)?.[1]).toBe(
			'retriever-research',
		);
		const description =
			/^description: (\S.*)$/m.exec(frontmatter)?.[1] ?? '';
		// The Agent Skills limit is 1,024 characters for the description.
		expect(description.length).toBeGreaterThan(0);
		expect(description.length).toBeLessThanOrEqual(1024);
	});

	it('has exactly one picker entry for every public tool', () => {
		const picker =
			/## Tool picker\n([\s\S]*?)\n## /.exec(
				usage_guide_markdown,
			)?.[1] ?? '';
		const names = [...picker.matchAll(/^- `([a-z_]+)`/gm)].map(
			(match) => match[1],
		);
		expect([...names].sort()).toEqual(
			[
				...new Set([...Object.keys(tool_groups), ...bounded_tools]),
			].sort(),
		);
	});
});
