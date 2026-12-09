/**
 * Word counts for provider results, shared by every provider and by
 * the result aggregation in results.ts.
 */

// Whitespace as /\s/ defines it: the Latin-1 ones in a table, the rest
// by range.
const LOW_SPACE = new Uint8Array(256);
for (const code of [9, 10, 11, 12, 13, 32, 0xa0]) LOW_SPACE[code] = 1;
const is_wide_space = (code: number): boolean =>
	code === 0x1680 ||
	(code >= 0x2000 && code <= 0x200a) ||
	code === 0x2028 ||
	code === 0x2029 ||
	code === 0x202f ||
	code === 0x205f ||
	code === 0x3000 ||
	code === 0xfeff;

/**
 * The words of a text: runs of characters that are not whitespace
 * (the length of text.split(/\s+/) without its empty strings), counted
 * without building them. A word starts at a non-space that follows
 * whitespace or the start. The loop has no branch on the character
 * class: with one it took about a third longer on a 150 KB page.
 */
export const count_words = (text: string): number => {
	let words = 0;
	let after_space = 1;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		const space =
			code < 256 ? LOW_SPACE[code] : is_wide_space(code) ? 1 : 0;
		words += after_space & (space ^ 1);
		after_space = space;
	}
	return words;
};
