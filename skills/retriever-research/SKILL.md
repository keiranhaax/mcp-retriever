---
name: retriever-research
# prettier-ignore
description: Choose the right mcp-retriever tool and provider for web search, page reading, crawling, news, GitHub search and cited answers, page large results, and avoid repeating paid jobs. Use when doing web research through an mcp-retriever server.
---

# Researching with mcp-retriever

The server lists the tools its operator enabled and configured;
`result_read` is always there. Use the tools that are present. Each
tool's input schema is the authority on its providers and options.

## Tool picker

- `search_and_read`: the default for quick grounded research. One
  bounded call searches and reads the top pages with the
  `search_provider` and `extract_provider` you name. For a quick check
  try Brave search, Exa extraction, `max_sources=2`, `max_requests=8`
  and `timeout_ms=15000`. Leave room for retries. A shorter deadline
  can still cost credits. Request `usage_receipt=true` for attempts,
  cache hits and usage by account. Check `unknown` before comparing
  costs. If the reply is shortened, page the saved JSON for the
  receipt.
- `research` collects evidence across queries in the `bounded` and
  `daily_bounded` presets. Supply an objective, up to three queries,
  both providers, `max_cost_usd` and `max_tavily_credits`. Check
  `stop_reason`, `missing_terms` and `truncated_sources`. Use
  `result_read` to check the saved evidence. Resume only when
  `can_resume=true`. Repeat the original arguments with `continuation`
  set to the returned `result_id`. Use each continuation once. Never
  retry a paid start automatically.
- `web_search`: find pages. Brave for search operators, Exa for
  semantic or deep search, Tavily for factual results, Context.dev for
  highlights, You.com as a fast fallback, SearXNG when configured.
- `web_search_fused`: 2 or 3 named providers in parallel, merged by
  reciprocal rank fusion. Reports each provider's outcome, with its
  usage when the provider reports one, and returns partial results if
  one fails.
- `web_read`: read 1 to 20 known URLs. Returns source text, not
  synthesis. Try Exa or Tavily first for text. Use Firecrawl for
  rendering. Compact and full Tavily reads keep the query local unless
  you ask for `chunks_per_source`. Leave chunks unset for tables or
  quotes.
- `web_extract`: provider-specific processing of known URLs, such as
  Firecrawl scrape, summarize, crawl, map, extract, actions and
  search, Exa contents and similar pages, Tavily extract, Context.dev
  highlights or markdown.
- `web_map`: list a site's URLs with Firecrawl without reading them.
  Read the ones you pick with `web_read`.
- `web_crawl`: read many pages of one site with Firecrawl, up to 20,
  or 50 with `extract_depth: advanced`. Starts a paid job and waits
  for it.
- `firecrawl_agent`: an autonomous web task under a credit cap. Starts
  a paid job and returns a `job_id`.
- `ai_search`: synthesized answers from Exa, Tavily, Linkup or
  Context.dev, and plain-text answers from Brave Answers. Use it to
  get oriented. Whether you get citations depends on the provider.
- `github_search`: code, repositories and users, with GitHub search
  qualifiers. For a specific file use `search_type=file`,
  `query=owner/repo`, `path` and `ref` (exact tag or full commit).
  Cite regular files using the returned commit URL and line range. A
  whole file requires `start_line=1` and `end_line=total_lines`.
- `brave_news_search`: recent news with freshness filters.
- `brave_media_search`: image and video results.
- `brave_llm_context`: dense grounding passages from several pages in
  one call.
- `context_news`: news by query or by company.
- `context_web_extract`: Context.dev scraping, screenshots, crawling,
  sitemaps and URL maps.
- `context_brand_intel`: brand and company data for a domain, name or
  ticker.
- `context_styleguide`: design signals for a domain or URL.
- `context_classify`: industry classification for a company.
- `context_transaction_identify`: the company behind a bank or card
  descriptor.
- `result_read` pages, searches or checks a quote in a saved result.

For `web_search` with Exa, try
`contents={"highlights":{"maxCharacters":600}}` without text to get
passages. This setting is specific to standalone search. For a quick
Tavily search try `search_depth=fast`.

## Workflow

1. Start with `search_and_read` or `web_search`. Name the provider
   where the tool takes one, and set limits.
2. Read primary sources with `web_read` before making a precise claim.
   Search snippets are leads.
3. For a known documentation site, read its `llms.txt` or
   `sitemap.xml` with `web_read`, then read the pages you need in one
   more `web_read` call instead of searching the site.
4. Use `ai_search` to get oriented, then confirm each claim in a
   primary source. Not every provider cites its sources.
5. Say which findings are cited, inferred or uncertain.

## Follow-ups and large results

If the listed schema offers `retain`, set it to true on `web_read` or
`search_and_read` when you expect a follow-up. This saves even small
answers. On `web_read` it selects compact mode unless you request
full. Keep the returned `result_id`.

For a saved workflow or compact/full read, use `result_read` locally.
Pass the same ID each time.

1. Set `operation=sources` and choose a `source_id`. For a selected
   passage, use the containing source's `id` as `source_id`.
2. Set `operation=find` with that `source_id` and a case-sensitive
   literal in `find`. `match_count` counts this page. Zero matches
   applies only to this source from `start` onward. Check other
   sources before claiming absence. For more sources or matches pass
   `next_start` as `start` with the same inputs.
3. Set `operation=verify` with `source_id`, `start`, `end` and
   `quote`. For `timeout` at the start of a source, use 0 and 7. Trust
   a match only when the response has `operation=verify` and
   `verified=true`. Changing the case gives `verified=false`. Offsets
   count UTF-16 units from zero and exclude the end. A match
   establishes the saved wording only. Check `text_kind` and context
   before citing it. Summaries and joined excerpts can also match.

If lookup reports `too_large` or `unsupported_layout`, use the
original paging controls alone. If a handle is gone, a fresh read may
cost credits. Check the task budget first.

- Output over the inline limit is stored and returned with a
  `result_id`. Page it with `result_read`: pass `next_offset` as
  `offset` and `next_byte_offset` as `byte_offset` until `next_offset`
  is gone. A page that comes with `next_byte_offset` stops inside a
  line, so join the next page to it directly. Put a newline between
  all other pages. Do not run the original call again. Stored results
  expire.
- `response_mode`, on the tools that have it, defaults to `legacy`.
  `compact` returns the whole result when it fits a small budget.
  Otherwise it returns selected evidence with a `result_id` for the
  rest, or only the `result_id` when no selection fits. `full` allows
  a larger budget before it falls back to a `result_id`. On these
  tools give an explicit mode with `output_budget_bytes`. On
  `web_read` a budget alone, such as 8000 bytes, selects compact. Use
  `full` for tables and long threads, where the omitted text matters.
- `search_and_read` has no `response_mode`. It keeps its result within
  `output_budget_bytes` the way `compact` does.

## Cost and retries

- On `web_read` or `search_and_read`, `fallback_provider=exa` opts
  into one extra paid attempt for an empty Tavily or Firecrawl read or
  Firecrawl throttling when no read succeeded. The age of the Exa copy
  is unknown. Use a single basic URL for standalone recovery. The
  default is off.

- `web_crawl`, `firecrawl_agent`, `web_extract`
  (`provider: firecrawl`, `mode: crawl`), and `context_web_extract`
  (`mode: crawl_markdown`) create paid crawl or agent jobs. Never
  repeat the start call to retry.
- `firecrawl_agent`: check or stop a job with `action: status` or
  `action: cancel` and its `job_id`.
- `web_crawl` (and `web_extract` in Firecrawl `crawl` mode) waits for
  its own job and has no status or cancel action. If it fails or times
  out, report the error instead of starting another crawl.
- `ai_search` with provider `tavily_research` can return a
  `request_id`. Resume it with `action: status` and that `request_id`,
  without a `query`.
- An error with `retryable: false` must not be retried as it is.
- A `spend_cap` error means the operator's budget cannot admit this
  call now. `reset_at` is when the budget period ends. Stop that work,
  and do not route it to another provider.
- After a rate limit or a server error, a provider can cool down and
  fail fast with a `provider_cooldown` error until `retry_at`. Switch
  provider or wait. Do not loop.

## Status

The resource `retriever://providers/status` shows the configured
providers, their health, the cache and the spend state.
