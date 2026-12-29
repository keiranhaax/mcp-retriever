# Tools reference

Behaviour, options, and limits of every tool. The
[README](../README.md) has the short list. A tool is omitted from MCP
discovery when its required provider key is unavailable, so inspect
discovery for the current schema.

## Tool list

### Consolidated tools

- `web_search`: search with Tavily, Brave, Exa, You.com, Context.dev,
  or a self-hosted SearXNG instance. Supports provider-aware domain
  filters, Brave operators, and advanced Exa retrieval options.
- `web_search_fused`: query two or three explicitly listed web search
  providers in parallel and merge the lists with reciprocal rank
  fusion; see below.
- `ai_search`: cited answers and research through Exa, Brave Answers,
  Tavily Research, Linkup, or Context.dev Answers.
- `github_search`: search GitHub code, repositories, and users with
  standard qualifiers, or
  [read a file at a tag or commit](#pinned-github-files).
- `web_extract`: use Tavily extraction, Exa contents/similar pages,
  Context.dev highlights or markdown, or Firecrawl scrape, summarize,
  crawl, map, extract, actions, and search. Actions return a page
  screenshot only with `screenshot: true`, which costs extra credits.
- `search_and_read`: search with one explicit provider, then read the
  top unique pages with one explicit extract provider, up to four at
  once, in a single bounded call; see below.

### Focused tools

- Use [`research`](bounded-research.md) in the `bounded` or
  `daily_bounded` preset to collect evidence under task limits. Check
  `stop_reason` and any coverage gaps. Resume only on `query_pause`
  with `can_resume: true`. A continuation is single-use. Starting over
  opens a new allowance.
- `web_read`: basic public-URL reading via Tavily, Exa, Firecrawl, or
  Context.dev highlights (which need a `query`), without mode
  selection, crawling, or synthesis. A byte budget alone selects
  compact mode on this tool. Explicit legacy mode rejects a budget. In
  compact and full modes Tavily gets the query only with
  `chunks_per_source`. Otherwise the server can select passages from
  all returned text. Legacy still forwards the query.
- `web_crawl`: a Firecrawl crawl from one public URL, using existing
  depth presets and bounded polling.
- `web_map`: Firecrawl URL discovery without page-content crawling.
- `brave_llm_context`: retrieve LLM-ready Brave grounding chunks.
- `brave_news_search`: search recent news with freshness, locale,
  SafeSearch, pagination, and extra snippets.
- `brave_media_search`: search Brave images or videos.
- `firecrawl_agent`: run credit-sensitive multi-step Firecrawl web
  tasks.
- `context_web_extract`: scrape markdown/HTML/images/screenshots,
  crawl, map sites, or search the web with Context.dev.
- `context_news`: search news by query, or a company's news by name,
  domain, ticker, or ISIN, with Context.dev.
- `context_brand_intel`: retrieve company and brand identity data.
- `context_styleguide`: extract style-guide signals and fonts.
- `context_classify`: classify companies using NAICS, SIC, or EIC.
- `context_transaction_identify`: resolve transaction descriptors to
  brands or companies.
- Use `result_read` to page a saved result, list its sources, find
  literal text or verify a quote locally.

The exact tool list is dynamic. A tool is omitted from MCP discovery
when its required provider key is unavailable.
[Capability groups](configuration.md#optional-capability-groups) can
narrow it further.

## Structured outputs and bounded workflow

`web_search` and `web_extract` now return schema-declared
`structuredContent` alongside their existing JSON text. Full
serialized result budgets count both copies; oversized evidence
remains recoverable through `result_read`.

`search_and_read` bundles explicit-provider search and the reading of
a bounded set of unique URLs, up to four at once, with request limits,
cancellation, deadlines, and per-source failures. It does not
synthesize answers or silently fall back to another provider. Separate
search/extract tools remain preferable when selection needs judgment
or batch efficiency. See
[contracts and offline evaluation](structured-search-workflow.md) for
limits, compatibility boundaries, and the measured tradeoffs.

Set `usage_receipt: true` on `search_and_read` for a
[usage breakdown](structured-search-workflow.md#usage-receipts) by
account. The full result includes `metadata.usage_receipt`. For a
`selected` or `retained` reply, page the saved JSON with `result_read`
to see it. Handler errors carry `_meta.retriever.usage_receipt`. The
receipt counts retries and cache hits. Missing charges remain unknown.

`search_and_read` applies top-level site restrictions before choosing
pages to read. A Firecrawl target HTTP error is a per-source error.
The canonical result retains its body, but passage selection skips it.
Crawls with some usable pages put failed target responses in
`metadata.error_documents`. A crawl with no usable page returns an
error.

When this server's own per-provider request queue is full, a tool
returns a `queue_full` error instead of waiting. The provider was not
contacted, so the refusal never counts against its health or starts a
cooldown; retry shortly.

## Pinned GitHub files

Use `github_search` with the repository in `query` and a known path.
For example, to read lines 1 through 10 of a tagged file, send

```json
{
	"search_type": "file",
	"query": "octocat/Hello-World",
	"ref": "v1.0",
	"path": "README",
	"start_line": 1,
	"end_line": 10
}
```

The example illustrates the input shape. Supply an existing tag or a
full 40-character commit SHA. A missing tag fails even if a branch has
the same name. Omit `sort` and `limit`. The response links the
returned lines to the resolved `commit_sha`. Lines start at 1 and
include both endpoints. An explicit range that extends beyond the file
or exceeds the excerpt limits fails.

Omit `end_line` to read as many whole lines as fit. If `truncated` is
true, set `ref` to the returned `commit_sha` and `start_line` to the
returned `end_line` plus one. This keeps subsequent reads on the same
revision even if the tag moves. When `truncated` is false, the
requested range is complete. Only `start_line=1` and
`end_line=total_lines` together indicate a whole file.

One read uses up to three GitHub API requests under one deadline. An
exhausted quota stops further requests. The limits are 512 KiB per API
response, 256 KiB of decoded text and 200 lines per excerpt with at
most 16 KiB of escaped content. Binary files are unsupported. Limit
the [GitHub token](configuration.md#github-token) to the repositories
your clients may read.

Use a regular file for line citations. The
[GitHub Contents API](https://docs.github.com/en/rest/repos/contents#get-repository-content)
can return the target text for a link within the same repository.
Retriever rejects explicit symlink and submodule records, but cannot
identify every link GitHub resolves before responding.

## Multi-provider fused search

`web_search_fused` is registered when at least two web search
providers are configured. The caller lists two or three providers
explicitly, so the explicit-provider contract holds; nothing is chosen
or substituted for them. Each provider is queried in parallel through
its ordinary path, so spending caps, cooldowns, health, metrics and
the request budget apply per provider exactly as in `web_search`.
Result URLs are canonicalised (lowercase host, no fragment, default
port or trailing slash, tracking parameters such as `utm_*` removed)
and duplicates are merged with reciprocal rank fusion (`k = 60`). Each
fused result keeps `source_providers` and the rank it held in every
provider's list; the first provider in the caller's order supplies the
title and snippet. The response lists every provider's outcome,
latency and reported usage; a provider that fails is reported there
beside partial results, and the call fails only when every provider
failed. Oversized results are retained through `result_read`.

## Optional Exa recovery

Set `fallback_provider` to `exa` to allow **one additional paid
request** after a blank read, Tavily's generic “Failed to retrieve
content” response, a Firecrawl API 429, or its cooldown. Both readers
must be configured. This reserves $0.001 against the Exa cap. A cached
response adds no charge. The primary attempt may already have cost
credits. The Exa copy can be stale. Check `metadata.recovery` for the
original error and usage. No automatic recovery runs by default or for
known target failures.

- `web_read` accepts this on one URL string without explicit format or
  chunks. Omitted mode implies compact. Explicit legacy is invalid.
  The alternate gets only the remaining primary timeout. If both reads
  fail, the original error and retry advice stand.
- `search_and_read` tries the first eligible URL in ranking order only
  when no read succeeded and the existing deadline and request budget
  allow it. Check the actual reader on the source. Other failures
  remain.

## Archive fallback for gone pages

`web_extract` accepts `archive_fallback: true` with Tavily extract,
Firecrawl scrape or summarize, and Exa contents. When the provider
reports a requested page gone (HTTP 404 or 410, or the provider's
equivalent), the server asks the Wayback Machine availability API on
`archive.org` for the closest snapshot and reads that snapshot with
the same provider. Only a matching capture with a valid UTC timestamp
and a three-digit 2xx status qualifies. The extra read is paid, capped
and counted like any other. `archive.org` is the only host this adds,
it is fixed, and the server still never fetches a caller-supplied URL
itself. Recovered pages are listed under `metadata.archived` with the
snapshot timestamp, `metadata.archive_fallback` records what was
attempted, and a page with no usable snapshot leaves the original
outcome unchanged. The ledger includes usage reported by both reads
even if either fails. Off by default.

## Search operators and provider options

Brave accepts operators directly in the query string:

- `site:example.com`, `-site:example.com`
- `filetype:pdf` or `ext:pdf`
- `intitle:term`, `inurl:term`, `inbody:term`, `inpage:term`
- `lang:en`, `loc:us`
- `before:2024`, `after:2024-01-01`
- `"exact phrase"`, `+required`, `-excluded`

GitHub search supports qualifiers such as `filename:`, `path:`,
`repo:`, `user:`, `language:`, and `in:file`. It uses the shared HTTP
client without caching.
[Code searches](https://docs.github.com/en/rest/search/search) request
text matches. The client pins
[REST version 2022-11-28](https://docs.github.com/en/rest/about-the-rest-api/api-versions).
A partial-result warning means the search may have missed matches.

Tavily and Exa expose provider-aware domain and retrieval options
through their tool schemas. Inspect MCP discovery for the current
schema instead of assuming every provider accepts the same fields.

### Tavily search and extraction controls

`web_search` accepts these optional fields only with
`provider: "tavily"`:

- `search_depth`: `basic`, `advanced`, `fast`, or `ultra-fast`. The
  default remains `basic`; advanced uses more provider credits. No
  automatic depth selection is enabled.
- `topic`: `general`, `news`, or `finance`. The default remains
  `general`. A country operator mapped to Tavily's `country` field
  requires `topic: "general"`.
- `time_range`: `day`, `week`, `month`, or `year`. Omitted means no
  additional recency filter. The gateway conservatively rejects a
  combination with recognized `before:`/`after:` query operators
  rather than silently choosing one date constraint.

`web_extract` retains its existing Tavily `query` and `extract_depth`
controls and adds:

- `chunks_per_source`: an integer from 1 through 5, requiring a
  non-empty query. This asks Tavily for selected chunks, not the full
  page. `result_read` can recover all content the gateway received,
  not page content the provider omitted.
- `format`: `markdown` or `text`, with no query required. Omitted
  preserves the existing provider default, Markdown.

The new fields reject use with other providers before dispatch.
Unspecified defaults, legacy response shapes, retries, pagination,
provider selection, and Firecrawl's separate format options remain
unchanged. No fallback provider or additional request is introduced.
Query-conditioned provider extraction is not local compact mode.

```json
{
	"provider": "tavily",
	"query": "recent database releases",
	"search_depth": "fast",
	"topic": "news",
	"time_range": "week"
}
```

```json
{
	"provider": "tavily",
	"url": "https://example.com/manual",
	"query": "installation requirements",
	"chunks_per_source": 3,
	"format": "text"
}
```

See [P1A provenance](feature-provenance.md) for the exact donor
revisions and verified documentation contracts. Live provider behavior
and deployment require separate verification.

## Opt-in compact and full evidence

`web_search` and `web_extract` accept `response_mode` and
`output_budget_bytes`. These are local presentation controls, not
provider request options. Omission or `response_mode: "legacy"`
preserves the existing envelope and pagination behavior. The
provider-control sanitization described under
[research metadata and recovery](#research-metadata-and-recovery)
applies in every mode.

- `compact`: return complete normalized results if they fit; otherwise
  return selected source passages plus a handle for the full canonical
  result. Default budget: 12000 bytes.
- `full`: return complete normalized results, using a retained handle
  when they exceed the budget. Default budget: 80000 bytes. This does
  not bypass retention quotas or fetch provider-omitted page content.
- `output_budget_bytes`: integer 2048–80000, valid only with explicit
  `compact` or `full`. Counts UTF-8 bytes of the serialized MCP tool
  result, including escaped text, **excluding JSON-RPC framing**.

```json
{
	"provider": "tavily",
	"url": "https://example.com/manual",
	"query": "installation requirements",
	"response_mode": "compact",
	"output_budget_bytes": 4096
}
```

New-mode responses carry `metadata` once per request: provider,
operation, measured adapter elapsed milliseconds, local completeness,
provider-page completeness (unknown), and safe reported request IDs
and usage when valid. Tavily response time and credits, and Exa
`costDollars.total` as USD, are reported without coercing numeric
strings. Unknown usage is `null`, not an estimated charge. Tavily
research status requests include `include_usage=true`. Provider-owned
metadata is allowlisted before rendering or storage; source evidence
is retained.

Compact selection uses the existing query, deterministic lexical
ranking, source-order passages, and labelled `leading`/`no_hit`
fallbacks. Source IDs are JSON Pointers within canonical `result`;
passage offsets are UTF-16 code units into that source's normalized
text, not original HTML. Source URL query parameters remain intact.
Supported headings and top-level fenced code are atomic; oversized
atoms may be omitted. This is not a complete Markdown parser or a
semantic-relevance guarantee. Limited budgets can omit whole sources;
`source_count` and `omitted_sources` make this explicit.

An exact duplicate aggregate `content` is removed only when it equals
all `raw_contents[].content` joined with two newlines. Distinct
summaries, fields, metadata, URLs, and citations remain canonical.
Small complete results avoid storage by default. Any local omission
retains the canonical JSON first, even below the old offload
threshold. Storage failure returns a bounded error, never an unusable
handle.

Read `result_id` with `result_read`. Follow `next_offset` and
`next_byte_offset` (passed as `byte_offset`); insert a newline between
chunks only when `next_byte_offset` is absent and another page
remains. The reconstructed JSON has `metadata` and `result`, without a
second readable copy of the canonical text. Existing `.txt`/`.omr`
results and legacy readable views remain supported. TTL, oldest-first
eviction, per-result quotas, and aggregate quotas still apply.

### Saving and checking evidence

Use `retain: true` on `web_read` or `search_and_read` to save even a
small answer. The storage handle (`result_id`, `total_lines` and
`expires_at`) counts toward the output budget. If it displaces inline
text, page the saved document. The saved JSON omits its own handle and
includes the usage receipt when requested on `search_and_read`. A
required write that fails returns `storage_failure`, even when the
provider already charged for the read.

For `web_read`, retention implies compact mode unless full is
selected. Explicit legacy with retention is invalid. Compared with
legacy, compact mode can change the Tavily query sent upstream and
miss a cached response. Compare like modes when checking cost. The
retention step itself makes no upstream request.

Send these arguments in three separate `result_read` calls. Replace
`ID` with the same `result_id` each time. Use the `source_id` from
`sources` and the `start` and `end` from `find`. In this example,
`/sources/0` begins with `timeout details`.

```json
[
	{ "result_id": "ID", "operation": "sources" },
	{
		"result_id": "ID",
		"operation": "find",
		"source_id": "/sources/0",
		"find": "timeout"
	},
	{
		"result_id": "ID",
		"operation": "verify",
		"source_id": "/sources/0",
		"start": 0,
		"end": 7,
		"quote": "timeout"
	}
]
```

Each operation returns JSON text and echoes its name. The last call
returns `verified: true`. Changing the quote to `Timeout` returns
`verified: false`. A page from an older server without the operation
field is never proof of a match. These operations make zero provider
requests, including on errors.

- `sources` lists up to 20 entries per page with stable IDs, UTF-16
  lengths and text kinds. Treat IDs as opaque within one handle.
  Excluded entries leave gaps, so the first listed workflow source
  might be `/sources/1`. A presented read can use
  `/raw_contents/0/content`. Only public URL fields already present
  are eligible. Long titles can be clipped and URLs omitted. A
  workflow reports its count of `excluded_sources` and each included
  source's `partial` flag. Presented results report `provider_partial`
  for the whole batch. One failed URL says nothing about the
  completeness of a successful page.
- `find` accepts a case-sensitive literal of 1–500 UTF-16 units. It
  returns up to 20 non-overlapping matches in order. `match_count`
  counts this page. Each match has a range and a surrounding
  `passage`. `context_chars` defaults to 120 units per side, up
  to 400. Zero matches applies only to this source from `start`
  onward.
- For either listing or finding, pass `next_start` as `start` until
  absent. For `sources` it indexes the filtered list. For `find` it is
  a UTF-16 position in the source text. Keep the same handle and
  search parameters.
- `verify` compares a nonempty quote of up to 40,000 UTF-16 units
  exactly with `[start, end)` on the named source. Positions are
  zero-based and must not split a surrogate pair. A snippet, excerpt
  or formatted aggregate can match. Page coverage and freshness remain
  unknown.

Both `find` and `verify` include `text_kind`. A `snippet` comes from
search. An `excerpt` can contain joined highlights. An `aggregate` can
include adapter-written headings, URLs or several pages. `generated`
identifies Firecrawl summary and structured extraction modes. Other
`provider_text` can still be transformed, generated or excerpted. For
example, Tavily may join chunks when reranking is requested. A match
spanning a join need not occur on the original page.

For Exa, `research` saves the matching page text as `provider_text`.
`search_and_read` saves a formatted `aggregate` that can include the
page title and URL. Check the matching passage before attributing a
quote to the page body.

Keep `offset`, `byte_offset` and `limit` for ordinary paging only.
Lookup accepts canonical workflow and compact/full JSON up to 1 MiB
decoded. Each lookup reply fits in 12,000 serialized bytes. Use paging
for `too_large` or `unsupported_layout`. Correct `invalid_arguments`,
`invalid_range` or `unknown_source` using the listed fields and IDs.
`not_found` includes expired and evicted handles. A damaged document
can return `corrupt`. A local read failure can return
`storage_failure`. Check local storage before considering a new
provider request, which can cost credits.

**Privacy boundary:** this instance's clients are mutually trusted.
Opaque handles and private filesystem permissions do **not** enforce
per-client ownership. A client with access to this instance and a
valid handle can read its retained result. Do not expose it as a
multi-tenant private evidence store.

See the [P1B report](search-gateway-evolution-p1b.md) for offline
validation and remaining release gates.

## Research metadata and recovery

`ai_search` and `firecrawl_agent` handlers add request-level
`_meta.retriever`: provider, operation, measured elapsed milliseconds,
reported usage or explicit unknown usage, local completeness, and
typed job/error metadata where applicable. Schema and protocol errors
that reject before dispatch retain their existing response format.

Job states are `queued`, `running`, `completed`, `failed`,
`cancelled`, or `unknown`. `partial` identifies observed unfinished
evidence. Unknown states and interrupted local waits do not prove
completion or remote cancellation. Firecrawl creation alone reports
typed state `unknown`; its legacy body still says `processing`.
Firecrawl's cancellation acknowledgement leaves the job state
`unknown` and cancellation unconfirmed. Poll again for the final
status and credits. A cancelled job can end as `failed`. On a credit
stop, any partial data accompanies the job error. Job-scoped usage is
an observation, not another charge on every poll.

An error with a known job ID has JSON text `{error, job, result?}`;
`result` contains available partial evidence or a `result_read`
handle. These responses retain `isError: true`. The entire serialized
async tool result, including `_meta` and escaped text, is capped at
80000 UTF-8 bytes, excluding JSON-RPC framing. Retention failure
reports `local_completeness: "unavailable"`, keeps job recovery
information, and never issues a false handle. `complete` means all
locally returned evidence is inline, not that the remote job or
original page is complete.

Resume Tavily with `action: "status"` and `request_id`; use Firecrawl
`action: "status"` or `"cancel"` with `job_id`. These actions never
create replacement jobs. Partial observations survive failures within
the current bounded wait, not through a new persistent job registry.
The shared trusted-client boundary also applies to job IDs; there are
no per-client ownership checks.

Provider-control sanitization strips provider-owned headers,
configuration, and raw diagnostics from supported Firecrawl/Exa
envelopes before inline output or storage. It preserves document text,
citation IDs, URLs, and extracted JSON fields such as `token` or
`api_key`. It is not a general secret scanner for source content. See
the [P2 report](search-gateway-evolution-p2.md) for exact scope,
compatibility changes, and unverified live gates.

## Examples

### Brave operator search

```json
{
	"query": "filetype:pdf site:microsoft.com +typescript -javascript",
	"provider": "brave",
	"limit": 10
}
```

### Exa deep research

```json
{
	"query": "Compare current MCP transport security guidance",
	"provider": "exa_deep_research",
	"exa_deep_search_type": "deep-reasoning"
}
```

### Firecrawl search

Use `developer` or `gov` alone. If you request several scrape formats,
the first usable body appears in `raw_contents` and the additional
formats stay in the corresponding document metadata.

```json
{
	"provider": "firecrawl",
	"mode": "search",
	"query": "Model Context Protocol security",
	"firecrawl_search_options": {
		"sources": ["web", "news"],
		"limit": 10
	}
}
```

### Read an oversized result

```json
{
	"result_id": "opaque-id-returned-by-another-tool",
	"offset": 1,
	"limit": 200
}
```
