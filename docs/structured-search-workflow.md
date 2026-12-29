# Structured outputs and bounded search/read

Use `search_and_read` for a single search followed by a limited set of
page reads. For multiple queries under one task allowance, see
[bounded research](bounded-research.md). Check the server's tool list
for the workflow and providers available in its current preset.

## Structured output compatibility

`web_search`, `web_extract`, and `search_and_read` declare an
object-root MCP `outputSchema` and return `structuredContent`:

- Success: `{ "ok": true, "data": ... }`.
- Handler failure:
  `{ "ok": false, "error": { "kind": ..., "retryable": ... } }`,
  alongside `isError: true`. Bounded provider/status identifiers can
  be included. Existing redacted text remains the human-readable
  message.

The web tools keep their original JSON text shapes: arrays, processing
objects, and retained/compact/full results. The `data` field matches
the parsed text on success. Legacy input schemas and provider defaults
are unchanged. Code should inspect `isError` before assuming
structured output: input-schema rejection and protocol/transport
errors occur before these handlers and retain the installed MCP
library's existing error contract. `result_read` keeps its text-only
paging response. In every mode a processing result omits `content`
when `raw_contents` rebuilds it exactly (the contents joined with a
blank line); a `content` that differs, such as a formatted aggregate,
stays.

In `compact` and `full` modes the envelope's `warnings` also carries
the caller-facing notes a result reports in its own
`metadata.warnings`, such as a page read from an archived snapshot: at
most three, each cut to 300 characters, after the gateway's own
warnings. The complete notes stay in the result. Legacy mode returns
the result unchanged.

With `web_extract` `archive_fallback`, archived pages are labelled per
item (`raw_contents[].archived` with the original URL, snapshot URL
and capture time), listed under `metadata.archived`, and announced in
`metadata.warnings`. `metadata.archive_fallback.lookup_failed` lists
URLs whose Wayback lookup failed, as distinct from `unavailable`.

The shared output schema describes normalized search, processing,
stored handle, and presentation fields. Provider metadata is
extensible. The root schema requires `ok`; the render helpers enforce
exactly one of `data` and `error`. Consumers must not treat the schema
as a dependent-field validator for arbitrary external values.

### Output budgets

Budgets include both JSON text and structured content, measured as
UTF-8 bytes of the serialized MCP tool result. They exclude JSON-RPC
framing. They are not token estimates. Mirroring text into structured
output costs bytes and may cause earlier retention or fewer inline
passages.

For explicit retention and new local evidence lookups the server
reserves room for the modern proxy's `resultType` and `_meta` on both
transports. Its upstream connection hides the client version. The text
copy of an explicitly retained reply uses compact JSON. Stored JSON
and ordinary paging keep their existing formatting. Requests without
these options preserve the previous budget boundary at the server. On
modern HTTP the proxy adds its own fields to those replies afterward.

- Web-tool legacy mode: the 80000-byte ceiling applies to the text
  block alone. `structuredContent` repeats it and is not counted, so a
  legacy response can reach about twice that on the wire. The
  retained-handle contract is used when the text block exceeds the
  ceiling.
- Explicit compact/full modes: the existing 2048–80000 byte limits and
  defaults remain. Full canonical evidence is stored before selection.
  When no useful selected envelope fits, compact may return a retained
  handle. A provenance envelope that cannot fit fails explicitly.
- `search_and_read`: 12000-byte default; 2048–80000 accepted. Returns
  full canonical results when they fit, source-linked selected
  passages when feasible, otherwise a retained handle. No evidence is
  silently discarded to meet the presentation limit.

Storage failure returns a bounded `storage_failure` without a false
handle. Existing private-directory permissions, opaque IDs, expiry,
eviction and quotas remain. Shared credentials/results do not
establish tenant isolation. `result_read` recovers what the gateway
received, not provider-omitted page content.

Legacy retention failures preserve their prior redacted text while
reporting `storage_failure` with `retryable: false`. Local quota and
filesystem failures do not mark the upstream provider unhealthy.

### Retained workflow evidence

With `retain: true`, a complete inline workflow also returns
`result_id`, `total_lines` and `expires_at`. Without it, only overflow
creates a handle. In both cases the handle selects the original
complete document, including errors and usage metadata. The same page
retrieved later can have different text and offsets.

The local [evidence operations](tools.md#saving-and-checking-evidence)
on `result_read` use IDs such as `/sources/0`. The range belongs to
the saved source's text. It cannot be used as a line or byte cursor
into the escaped JSON. Skipped hits and failed HTTP targets are
excluded. A source with usable partial text keeps its original ID and
is marked partial. An exact match does not establish page completeness
or correctness of a claim.

## `search_and_read` experiment

Required: `query`, `search_provider`, `extract_provider`.

- Search: configured Tavily, Brave, Exa, You.com, Context.dev, or
  SearXNG adapters.
- Read: configured Tavily extract, Exa contents, Firecrawl scrape, or
  Context.dev highlights, which use the first 2000 characters of
  `query` as their relevance query.
- `search_limit`: 1–20, default 5. Must be at least `max_sources`.
- `max_sources`: 1–5, default 3.
- `max_requests`: 2–20, default 8. Counts attempted provider HTTP
  requests, including adapter retries. It is not a monetary or credit
  budget.
- `timeout_ms`: 100–60000, default 30000. Whole workflow network
  deadline; normal bounded serialization and retention happen
  afterward.
- `output_budget_bytes`: described above.

```json
{
	"query": "database connection pooling documentation",
	"search_provider": "brave",
	"extract_provider": "tavily",
	"search_limit": 5,
	"max_sources": 3,
	"max_requests": 8,
	"timeout_ms": 30000,
	"output_budget_bytes": 12000
}
```

The tool keeps provider order among eligible hits and reads each page
once. It ignores scheme, a leading `www.`, default ports, host case, a
trailing slash, tracking parameters, query order, percent-escape case
and fragments, except hash routes (`#/`, `#!`), which name different
pages. Redirects are not followed. The first readable URL represents
the page. Later spellings count in `duplicates_removed`. An unsafe or
invalid URL is reported as a `bad_input` source. The next readable hit
takes its place. A hit that fails when read keeps its slot. No
additional search is made. Up to four selected sources are read at
once, and each read holds one request of the budget before it starts,
so request accounting, per-source errors, and cancellation stay
predictable. This is not batch-optimized.

Only basic extraction is used. Recovery through `fallback_provider` is
opt-in and can add one paid attempt. There is no synthesized answer,
advanced extraction, crawl, map, actions, paid research job or local
fetch. Existing search-adapter defaults and provider query limits
still apply, including Brave's narrower query limit.

Actual HTTP attempts consume a shared request-scoped budget
immediately before dispatch. Nested adapter retries share that budget
and the existing aggregate response-byte budget. API redirects are
rejected here as in every other tool, so no redirect hop goes
uncounted. Provider-internal page fetches and billing are outside this
count. Caller cancellation and workflow deadlines propagate through
existing HTTP, retry and concurrency helpers. Once exhausted/aborted,
further sources are marked skipped instead of starting new requests.

### Documentation versions

When the search returns multiple editions of the same documentation
page, specify a version in the query. For example,
`Python 3.3 functools` prefers the `/3.3/` guide. A patch such as
`3.3.1` can use the `/3.3/` guide if the exact patch page is absent.
Use `v2` or `version 2` to distinguish a major release from a count.
To compare editions, put `vs` between their names, as in
`Python 3.3 vs current functools` or `stable vs latest`. If the hits
for `v2 vs v3 vs latest` include only `v2` and `latest`, both remain
eligible. A specific number or explicit comparison takes precedence
over a word such as "current" elsewhere in the query.

When a requested edition appears under both `/2/` and `/v2/` on the
same page, one path represents that release. The first eligible hit in
the workflow's ranking wins. The other path counts as an omission.
Without an edition request, those paths remain distinct.

By default, Retriever prefers a `stable`, `latest` or `current`
directory, or a major series such as `/3/` over `/3.3/`. It only
compares matching pages on documentation hosts such as
`docs.example.org` or under paths such as `/docs/`. The locale,
remaining path, meaningful query and hash route must match. It leaves
unrelated pages and ambiguous numbered releases in provider order.
Check the returned URL and text for applicability. Directory names
cannot prove freshness.

On versioned HTML pages at `docs.python.org`, `highlight` marks
[search terms in the browser](https://raw.githubusercontent.com/sphinx-doc/sphinx/v9.1.1/sphinx/themes/basic/static/sphinx_highlight.js#L67-L86).
When choosing editions, Retriever ignores a lone `?highlight=term` or
an empty `?highlight=` after URL normalization. The first eligible URL
for each selected path stays intact for reading and citation. Other
meaningful parameters, repeated `highlight` values and hash routes
keep pages distinct.

An excluded edition counts in `sources_omitted`. Its slot can go to
another page within `search_limit`. With only those two editions the
tool can return one source even when `max_sources` is two. If the
selected read fails, the workflow reports the failure. It does not
automatically switch to a different release.

### Usage receipts

Set `usage_receipt: true` to inspect a single `search_and_read` call.
The complete result includes `metadata.usage_receipt`. If only a
selection or handle fits, use `result_read` to page the saved JSON.
For a tool error after input validation, look under
`_meta.retriever.usage_receipt`. Without the option, requests and
response shapes are unchanged.

The receipt separates started operations, refusals, HTTP attempts
including retries, and cache hits. The `accounts` entries group
operations that share a provider account. Keep different providers'
credits separate. A reported zero counts as a known amount. A cache
hit does not repeat the original charge.

For example, if a failed attempt reports one credit and its retry
reports two, the account shows two HTTP attempts and three reported
credits. If the retry omits usage, the receipt keeps the first credit
and sets `unknown: true`. A timeout or validation failure can also
leave a reported charge. See
[spending caps](configuration.md#spending-caps) for when the ledger
records it.

An `estimated_bound` covers only dispatched operations with explicit
estimates. In this workflow that means the alternate read. A search on
the same account may have no estimate. Never add the bound to
`reported`. If `unknown` is true, any reported amount may cover only
part of the work. This option neither authorizes extra requests nor
enforces a spending limit.

### Evidence and partial results

`presentation` is `complete`, `selected`, or `retained`, independently
of whether all selected sources succeeded. Each selected source is
`ok`, `error`, or `skipped`, with a stable source ID and provider
identity. Per-source errors use safe classifications, including
`request_budget`. Unsafe input URLs are not fetched and their
URL/title/snippet are omitted from that source's public record rather
than reflecting credential-bearing or internal targets.

Every returned excerpt must match the selected hit by canonical URL.
Multiple excerpts for that page can be combined. If any excerpt points
elsewhere, the workflow excludes the entire read from inline and saved
evidence. It also checks Firecrawl's `sourceURL` when present. A
primary mismatch sets the source error to `upstream_failure`. If the
optional Exa recovery returns the wrong page, the source keeps its
original error and `metadata.recovery.error` records the mismatch.

Successful canonical entries include text, the normalized extraction,
and safe reported request metadata. Provider-reported partial evidence
is retained while that source is marked incomplete. Unknown usage is
not estimated. A failure to search returns a tool error. Read failures
return available evidence plus per-source errors, even if every read
fails.

`metadata.complete` means all selected sources returned nonempty
content without a provider-reported failure. It does not certify full
original page coverage or that every search hit was read. A search
that returns no hits reports `complete: false`. `considered_hits`,
`duplicates_removed`, and `sources_omitted` distinguish the bounded
selection. A selected/retained presentation keeps a small metadata
subset inline; `result_read` recovers the complete canonical record.

Selected passage offsets are UTF-16 code units into the retained
source's `content`, not original HTML. Passage selection is
deterministic lexical selection using the query, not a relevance
guarantee. Full citation-bearing text remains recoverable through the
retained handle.

## Offline comparison and scope

The repeatable fixture in `src/server/tools/search_and_read.test.ts`
compares identical two-source evidence through:

- Bundled sequential workflow: one MCP call, three provider HTTP
  calls.
- Separate per-source primitives: three MCP calls, three provider HTTP
  calls.
- Search plus batch extraction: two MCP calls, two provider HTTP
  calls.

The fixture checks identical extracted text and prints actual
serialized payload sizes. The bundle's provenance can make its output
larger; adding structured content also increases wire size. Do not
infer lower provider cost or context use from fewer MCP calls. Client
code-mode composition can already suppress intermediate outputs
without a server bundle.

Offline tests cover deterministic behavior, dispatch, deadlines,
cancellation, request accounting, retention, schema discovery and
compatibility. They do not measure agent tool-selection accuracy, live
provider latency, billing, or real-world relevance. Those remain
separately authorized evaluation work.

## Development checks

Use the existing pinned dependencies and an isolated result directory:

```bash
./node_modules/.bin/vitest run src/server/tools/search_and_read.test.ts src/server/tools/structured_output.test.ts src/common/request_budget.test.ts
./node_modules/.bin/vp check
./node_modules/.bin/vitest run
./node_modules/.bin/vp pack
node scripts/smoke-mcp.mjs
node scripts/smoke-search-workflow.mjs
node src/server/fixtures/evolution-discovery/capture.mjs
node src/server/fixtures/evolution-p1b/smoke.mjs
git diff --check
```

The workflow smoke probe starts the built stdio server with synthetic
credentials and a strict fixture-only fetch implementation. It
exercises successful structured output, budgeted workflow evidence and
lossless pagination. Direct stdio negotiates the installed library's
`2025-06-18` protocol; the separate guard/proxy smoke verifies modern
`2026-07-28` and legacy `2025-11-25` HTTP support. These are different
transport layers.

The discovery check compares the built server's tool list and
capabilities with reviewed fixtures. The historical `--workflow` and
`--focused` flags now run the same full check.

## Verified source checkpoint

These results describe the September 2026 workflow checkpoint. The
implementation landed in `068943a`. See the
[December handoff](agent-handoff.md#local-integration-2026-12-29) for
the later integration and worktree cleanup.

The original branch `feature/structured-search-workflow-20260912` was
based on `c4c8e4f` in an isolated worktree. The existing pinned
dependencies were installed with a private pnpm store and copy
imports, without changing manifests, lockfiles, or dependency patches.

- Unchanged-source baseline: 1779 tests passed across 74 files.
- Final implementation: 1857 tests passed across 77 files, no skipped
  or failed tests; 78 additional cases compared with the baseline.
- Vite+ format/lint/types and build passed.
- Guard/proxy smoke passed 14 checks, including both HTTP protocol
  eras, structured errors before networking, and transport
  protections.
- Built workflow smoke passed with exact evidence recovery across four
  result pages. Four discovery profiles passed without fixture
  refresh.
- The existing P1B success probe also passed with an explicit
  4096-byte compact-selection budget and 2048-byte full-result budget.
- Independent review identified a legacy retention classification gap.
  Eight quota/filesystem regressions reproduced it before the fix;
  default and explicit legacy modes now retain safe text, classify
  storage failure correctly, and leave provider health unchanged.

All provider responses in verification were offline fixtures. At that
checkpoint the changes were uncommitted. The checks involved no merge,
publication, production build, deployment or service restart. They did
not measure live relevance, latency or provider billing.
