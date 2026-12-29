// Prices and request shapes are paired with the defaults in the four
// search adapters. See docs/search-evaluation.md for the rate sources.
// Keep the full allowance for every started attempt, even on timeout.
export const reserve_attempts = (budget, held, providers, limit) => {
	const next = { ...held };
	for (const provider of providers) {
		switch (provider) {
			case 'tavily':
				next.credits++;
				break;
			case 'exa':
				next.usd += (7 + Math.max(0, limit - 10)) / 1000;
				break;
			case 'you':
			case 'brave':
				next.usd += 0.005;
				break;
			default:
				throw new Error('No search cost bound');
		}
	}
	next.usd = Number(next.usd.toFixed(3));
	if (next.usd <= budget.usd && next.credits <= budget.credits)
		return next;
};

export const recover_search = async (client, handle) => {
	let text = '';
	let offset = 1;
	let byte_offset = 0;
	for (let page = 0; page < 512; page++) {
		const reply = await client.callTool(
			{
				name: 'result_read',
				arguments: {
					result_id: handle.result_id,
					offset,
					byte_offset,
					limit: 500,
				},
			},
			{ timeout: 10000 },
		);
		if (reply.isError) throw new Error('Cannot read retained search');
		const part = JSON.parse(reply.content[0].text);
		if (
			part.result_id !== handle.result_id ||
			typeof part.content !== 'string' ||
			part.content.length > 12000
		)
			throw new Error('Invalid retained search');
		text += part.content;
		if (part.next_offset === undefined) {
			// Fused results can have a readable preamble. The canonical
			// JSON follows its own line, which cannot occur inside JSON.
			const marker = 'FULL RESULT JSON\n';
			const at = text.lastIndexOf(marker);
			return JSON.parse(
				at === -1 ? text : text.slice(at + marker.length),
			);
		}
		if (part.next_byte_offset === undefined) text += '\n';
		offset = part.next_offset;
		byte_offset = part.next_byte_offset ?? 0;
	}
	throw new Error('Retained search exceeds evaluation limit');
};
