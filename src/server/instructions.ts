/**
 * Loaded by clients into every session. tmcp sends it in the
 * initialize result, and the patched proxy copies it into its own
 * initialize and server/discover answers. The full guide is the
 * resource skill://retriever-research/SKILL.md. The text is static
 * because tmcp needs it at construction, before tools register, so it
 * says that only configured tools are listed instead of naming them.
 */
export const bounded_instructions = [
	'Use research for evidence and result_read for local follow-ups. Use only listed providers.',
	'Separate the objective from up to three queries. Set explicit USD and Tavily credit ceilings. Check stop_reason, missing_terms and remaining. A retry can cost money.',
	'Resume only if can_resume is true. Repeat the original input with continuation set to result_id. Never retry a paid start automatically.',
	'Guide at skill://retriever-research/SKILL.md. Health and spend at retriever://providers/status.',
].join('\n');

export const bounded_guide = [
	'---',
	'name: retriever-research',
	'description: Collect evidence under explicit task limits.',
	'---',
	bounded_instructions,
	'One query runs by default. Increase queries_per_call only to fill a gap. missing_terms contains zero-based required_terms indices. These are literal checks. Verify the conclusion yourself.',
	'Use result_read with result_id and operation=sources, then find or verify with source_id. Quote offsets count UTF-16 units from zero, end excluded. Page the saved JSON for attempts and usage_receipt. A verified quote checks stored wording only.',
].join('\n');

export const daily_instructions = [
	'Use only listed tools and configured providers.',
	'Find links with web_search, merge rankings with web_search_fused or get pages with search_and_read. For a quick check try two sources, eight requests and 15 seconds.',
	'Read known URLs with web_read. Try Exa or Tavily for ordinary pages, Firecrawl for rendering. Use web_map for links and web_extract or context_web_extract for special formats.',
	'Use github_search for code, brave_news_search for news, brave_media_search for images or video and brave_llm_context for passages.',
	'For follow-ups use retain on reads, then result_read to list sources, find text, verify a quote or page locally. Do not restart paid jobs. Stop on spend_cap. Never repeat a nonretryable call unchanged. Try another page or reader. Wait for retry_at or switch on cooldown. Guide at skill://retriever-research/SKILL.md. Health and spend at retriever://providers/status.',
].join('\n');

export const daily_guide = [
	'---',
	'name: retriever-research',
	'description: Read and search with the daily toolkit.',
	'---',
	daily_instructions,
	'For a pinned file use github_search with search_type=file, query=owner/repo, path and ref (tag or full commit). Cite the returned line URL. On search_and_read, usage_receipt=true counts attempts, cache hits and usage by account. Unknown charges can remain.',
	'For web_read, a byte budget alone selects compact mode. Use response_mode full for tables or long quotes. Leave Tavily chunks unset to keep the whole returned page.',
	'For result_read pass next_offset as offset and next_byte_offset as byte_offset. Join byte continuations directly. Join ordinary line pages with a newline.',
	'Set retain=true on web_read (implies compact) or search_and_read to save small replies too. Use result_read with result_id and operation=sources, then find with source_id and find. Pass next_start as start. match_count covers this page of one source. For verify give source_id, start, end and quote. Require operation=verify and verified=true. Offsets count UTF-16 units from zero, end excluded. Check text_kind. This checks saved wording only. Page large or legacy saves. An expired save may require a new paid read.',
	'On web_read and search_and_read, fallback_provider exa allows one extra paid attempt for an empty read or Firecrawl throttling. Use a single basic URL for web_read. The Exa copy may be stale.',
].join('\n');

const research_note =
	'If research is listed, use it for multi-step evidence gathering. Supply an objective, queries, max_cost_usd and max_tavily_credits. Check stop_reason and missing_terms. Resume only when can_resume is true by repeating the input with continuation set to result_id.';

export const preset_guidance = {
	daily: { instructions: daily_instructions, guide: daily_guide },
	bounded: {
		instructions: bounded_instructions,
		guide: bounded_guide,
	},
	daily_bounded: {
		instructions: [daily_instructions, research_note].join('\n'),
		guide: [daily_guide, research_note].join('\n'),
	},
};

export const server_instructions = [
	'mcp-retriever: Choose from the tools listed for this server.',
	'Find links with web_search, compare providers with web_search_fused or read top pages with search_and_read. Search snippets are leads. Check primary sources.',
	'Use web_read for known URLs. Try Exa or Tavily for ordinary pages and Firecrawl for rendering. For follow-ups use retain on web_read or search_and_read. Use result_read to list sources, find text, verify a saved quote or page locally.',
	'Never repeat a paid start. Resume Firecrawl agent jobs by job_id or Tavily research by request_id. A crawl waits for completion.',
	'Stop on spend_cap. Never repeat a nonretryable call unchanged. Try another page or reader. On cooldown switch providers or wait for retry_at.',
	'Guide at skill://retriever-research/SKILL.md. Health and spend at retriever://providers/status.',
].join('\n');
