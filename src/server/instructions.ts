/**
 * Loaded by clients into every session. tmcp sends it in the
 * initialize result, and the patched proxy copies it into its own
 * initialize and server/discover answers. The full guide is the
 * resource skill://retriever-research/SKILL.md. The text is static
 * because tmcp needs it at construction, before tools register, so it
 * says that only configured tools are listed instead of naming them.
 */
export const server_instructions = [
	'mcp-retriever: web search, page reading, crawling, GitHub search and cited answers across several providers. Only the tools the operator enabled and configured are listed. Use the ones present, and name the provider where a tool takes one.',
	'',
	'Pick the narrowest tool:',
	'- search_and_read: default for quick grounded research; one bounded call searches and extracts.',
	'- web_search: find pages. web_search_fused: 2 or 3 providers merged.',
	'- web_read: read 1 to 20 known URLs. web_extract, context_web_extract: provider-specific extraction modes.',
	'- github_search: code, repositories and users.',
	'- brave_news_search, brave_media_search, brave_llm_context, context_news: news, media and grounding passages.',
	'- ai_search: synthesized answers for orientation; confirm claims in primary sources, because not every provider cites them.',
	'- web_map, web_crawl, firecrawl_agent: multi-page work. web_crawl and firecrawl_agent start paid jobs.',
	'- context_brand_intel, context_styleguide, context_classify, context_transaction_identify: brand, design, classification and transaction lookups.',
	'',
	'Rules:',
	'- Paid jobs: never repeat a start call to retry. firecrawl_agent takes action=status or action=cancel with its job_id. ai_search with the Tavily research provider resumes with action=status and its request_id. web_crawl waits for its job and has no status action.',
	'- Large results come back with a result_id. Page them with result_read instead of calling again.',
	'- An error marked retryable false must not be retried as it is. On spend_cap, stop; reset_at is when the budget period ends. On a provider cooldown, switch provider or wait until retry_at. Do not loop.',
	'',
	'Full guide: read the resource skill://retriever-research/SKILL.md. Provider health and spend: retriever://providers/status.',
].join('\n');

export const daily_instructions = [
	'Use only listed tools and configured providers.',
	'Find links with web_search, merge rankings with web_search_fused or get pages with search_and_read. For a quick check try two sources, eight requests and 15 seconds.',
	'Read known URLs with web_read. Try Exa or Tavily for ordinary pages, Firecrawl for rendering. Use web_map for links and web_extract or context_web_extract for special formats.',
	'Use github_search for code, brave_news_search for news, brave_media_search for images or video and brave_llm_context for passages.',
	'Page retained evidence with result_read. Do not restart paid jobs. Stop on spend_cap and nonretryable errors. Wait for retry_at or switch on cooldown. Health and spend are at retriever://providers/status.',
].join('\n');
