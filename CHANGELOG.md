# mcp-retriever

## 0.3.0

### Research and evidence

- Use the experimental [`research` workflow](docs/bounded-research.md)
  to collect evidence across up to three queries under explicit HTTP,
  USD and Tavily credit limits. It reports coverage gaps, usage and a
  stop reason. A paused task can resume once per continuation with its
  remaining budget. Starting over can incur new charges.
- Set `RETRIEVER_TOOL_GROUPS=daily_bounded` to add `research` to the
  daily tools. Use `bounded` for just `research` and `result_read`.
  Both require a configured searcher (Brave or Tavily) and reader (Exa
  or Tavily) for `research`. The default full catalog and the ordinary
  `research` group exclude this tool.
- Set `retain: true` on `web_read` or `search_and_read` to save even
  small replies. Use `result_read` to list sources, find text and
  verify exact quotes locally without further provider requests.
  Research previews favor required terms when space permits and report
  clipped sources even in handle-only replies.
- Read a GitHub file at an exact tag or full commit with
  `github_search`. Cite the returned commit URL and line range.
- The server advertises the `retriever-research` Agent Skill at
  `skill://retriever-research/SKILL.md` in startup instructions. The
  Claude Code plugin includes the guide and pins this release.

### Provider behavior and accounting

- Request `usage_receipt: true` on `search_and_read` for attempts,
  cache hits and reported charges per account. Spending caps count
  reported charges on retries, failed validation and timeouts.
- On `web_read`, a byte budget alone selects compact output. On
  `web_read` and `search_and_read`, `fallback_provider: "exa"` permits
  one extra paid read after eligible failures. Recovery is off by
  default. Versioned documentation searches skip redundant reads.
- Firecrawl Cloud extract mode uses a single JSON scrape. Custom
  endpoints keep the extract job protocol.
- Optional Sentry error reports are off unless `SENTRY_DSN` is set.
  The package bundles the reporting SDK with the other runtime
  dependencies.

### Upgrade notes

- The supplied PM2 entry defaults to `daily`, with up to 12 tools. If
  the native launcher used an implicit shared GitHub token file, set
  `RETRIEVER_GITHUB_ENV_FILE` in its environment before startup.
- Bounded research needs Node with built-in SQLite and a private,
  writable result directory. Its price bounds expire at 00:00 UTC on
  25 January 2027. After that, new paid research requests stop with
  `price_expired` until the price bounds are updated.

## 0.0.25

### Changes

- Record fork authorship: `keiranhaax` is the package author, Scott
  Spence is credited as the original author of `mcp-omnisearch`, and
  `LICENSE` carries both copyright lines.
- Point the npm homepage and the MCP registry `websiteUrl` at
  <https://keiranhaax.dev>, and move `server.json` to the `2025-12-11`
  registry schema.
- Correct the deployment runbook's fork metadata policy, which still
  described the fork as unpublished.
- Test on Node.js 26 alongside 22 and 24. The Docker image now builds
  on `node:26.13.0-bookworm-slim` and fetches pnpm 11.9.0 by checksum,
  since Node 26 does not bundle Corepack. Its build stage installs CA
  certificates, without which Vite+ aborted and the image did not
  build. `engines.node` stays `>=22.0.0`.
- Move the MCP SDK under the bundled `mcp-proxy` 6.7.3 from 2.0.0 to
  2.3.1 (`@modelcontextprotocol/client`, `server` and `core`) to clear
  six advisories in its HTTP server transport and client OAuth
  handling, and `follow-redirects` from 1.16.0 to 1.16.2, which fixes
  credential-header leaks on cross-origin redirects. Both ship in the
  npm package through `bundleDependencies`. Development tooling moves
  to `vitest` 4.1.12 and `source-map-js` 1.2.2.
- Show and store a legacy result's `content` only when `raw_contents`
  cannot rebuild it: the stored readable text has one `URL:` section
  per page, the inline limit counts the MCP text block but not
  `structuredContent`, and the processing output schema no longer
  requires `content`.
- Replay a cached Tavily extract, Exa contents, Context.dev read,
  answer or search only when it was complete, and cache Context.dev
  GET lookups. Exa find-similar with no results is a `no_results`
  error, and a Context.dev read returns the other pages when one URL
  is refused with a 4xx.
- Refuse `ai_search` options that the chosen provider or
  `action=status` does not use, and stop retrying paid answers (Exa,
  Brave, Linkup) and deep Exa searches.
- Send explicit `include_domains` and `exclude_domains` to every
  search provider as bare hosts and enforce their paths on the
  results; Exa, Context.dev and You.com also take top-level `site:`
  operators that way, so `web_search` can return fewer results. Exa
  request-level fields are on the first result only, Brave image
  searches ask for 20 results by default with image URLs in metadata,
  and the `limit` descriptions state each provider's real cap.
- Read a GitHub secondary-limit 403 as `rate_limit`, an empty SearXNG
  answer with failed engines as a retryable upstream error, and an
  unambiguous `X-RateLimit-Reset` on a 429 as the retry and cooldown
  time.
- Count the credits Firecrawl reports for crawl, map, extract and
  actions, so spending caps cover them, and bypass the local cache for
  a Firecrawl scrape with any `maxAge`. Agent jobs poll through
  transient failures, agent status and cancel time out after 30 s
  instead of 180 s, job polls and cancels get two slots of their own
  per provider (`<family>:control` in the status resource), and scrape
  errors can carry `gone_urls`.
- Publish input bounds for the Brave media and LLM context, GitHub and
  Context.dev tools (string lengths, integer ranges, list sizes, a
  `safesearch` enum), so out-of-range values are refused before any
  provider call, and check Context.dev domain lists for public
  domains.
- Keep spend estimates per mode (`web_extract`, `context_web_extract`,
  Exa `search_type`) from the last 16 calls, and reserve a Firecrawl
  `web_extract` search per hit. Keep counting in memory when the spend
  ledger cannot be written, move a damaged ledger aside as
  `spend-ledger.json.malformed-<time>` with the totals before the
  damage kept, and report the last write under `spend_caps.ledger`.
  Reading the provider-info resource of an unconfigured provider
  returns -32602 with fixed text.
- Read `subscriptions/listen` bodies at the guard within 8 KiB and 1 s
  (413 or 408 beyond), keep `MCP_API_KEY` and `GUARD_*` out of the
  proxy and stdio server, and drop `MCP_PROXY_API_KEY` in the stdio
  server. `GUARD_MAX_TREE_RSS_MB` (1024 from `start-server.sh`) makes
  the guard stop the whole tree and exit 1 when its memory stays above
  the limit, and `RETRIEVER_GITHUB_ENV_FILE` names the file the
  launcher reads the GitHub token from.
- Say in `keys list`, `keys test` and the keys menu when the server
  will ignore the credentials file, replace rather than merge a client
  entry that connects by URL, warn about an inline
  `RETRIEVER_CREDENTIALS_FILE`, skip a credentials line whose quote is
  not closed, offer Test for environment keys, and write client
  configs through a random private temporary file.
- Name Context.dev in the `web_search` and `web_extract` descriptions,
  and give the Firecrawl agent's default cap as 100 credits or the
  operator ceiling if lower.

## 0.0.24

First release under the `mcp-retriever` name, published to npm and the
MCP registry on 2026-10-06. It includes the upstream `0.0.24` patch
changes listed at the end of this section plus the following.

### Changes

- Rename the project from `mcp-omnisearch` to `mcp-retriever`:
  `RETRIEVER_*` settings, `retriever://` resources, `_meta.retriever`,
  the `~/.cache/mcp-retriever/results` store, and the `/retriever`
  Docker/MCPO path. The README's "License and origins" section lists
  the renames to apply when upgrading.
- Add `setup` and `keys` commands that store provider keys in a
  private `~/.config/mcp-retriever/credentials.env` file and write or
  print client configuration.
- Bundle the patched runtime dependencies so npm installs match the
  tested dependency tree.
- Remove all Kagi integrations and configuration.
- Replace URL summarization with Firecrawl v2 `summary` format.
- Add authenticated remote pagination for oversized results.
- Harden retries, URL validation, provider timeouts, schemas, runtime
  startup, and remote proxy deployment.
- Refresh provider contracts: advertise Exa `publication`, tolerate
  Brave no-result and mixed-row response shapes, normalize Tavily date
  and country filters, and support current Exa and Firecrawl response
  shapes, crawl parameters, and terminal statuses.
- Runtime-validate retained upstream search, AI/GitHub, processing,
  and shared Firecrawl response envelopes with secret-safe
  malformed-response errors; deterministic schema failures are not
  retried.
- Record upstream provider classifications, runtime-validation
  coverage, and excluded provider surfaces in
  `docs/provider-synchronization.md`.
- Serve MCP `2026-07-28` through project-local pinned
  `mcp-proxy@6.7.3` while keeping stateless legacy `2025-11-25`
  compatibility; retire the legacy `/sse` endpoint in favor of `/mcp`.
- Add a narrow HTTP security guard (`src/server/http_guard.ts`) that
  owns the public socket: Host and Origin allowlists with clean
  userinfo rejection, route limiting to `POST /mcp` and `GET /ping`, a
  4 MB pre-dispatch body bound, and rejection of modern envelopes
  missing the `MCP-Protocol-Version` header (SDK issue `#2589`).
- Record the Path A architecture decision and staging evidence in
  `docs/architecture-decision-mcp-2026-07-28.md` and the operations
  runbook in `docs/deployment.md`.

### Upstream 0.0.24 patch changes

- bb2f1c5: Add Tavily search operator support: map
  site/date/exact/location operators to native API parameters.
- 6db2d23: Add comprehensive Vitest coverage for shared utilities and
  document tooling with Vite+ and Vitest badges.

## 0.0.23

### Patch Changes

- a49aae8: Migrate build toolchain from tsc/prettier to vite-plus; add
  CI workflow, CLAUDE.md, and VSCode settings

## 0.0.22

### Patch Changes

- 8383048: fix: update Exa, Firecrawl v2, and Tavily APIs to match
  current specs
- 91f2889: fix: update tsconfig for TypeScript 6 and fix Octokit type
  compatibility

## 0.0.21

### Patch Changes

- a9b7c3c: Add Linkup.so as ai_search provider with sourced answer
  support
- 9de2d09: feat: consolidate to 4 tools, remove Perplexity/Jina, split
  utils, add tool annotations

## 0.0.20

### Patch Changes

- 57d7b65: fix: use picklist instead of union literals for proper JSON
  Schema enum output

## 0.0.19

### Patch Changes

- 81573f7: Large results saved to tmp with section index for LLM file
  navigation

## 0.0.18

### Patch Changes

- 09e7fd7: Deduplicate Firecrawl providers with shared utility
  functions
- 2efd54e: Deduplicate query construction logic between Brave and Kagi
  providers
- 9145b10: Fix site: operator by removing parentheses in Brave and
  Kagi query construction
- be9a14d: Refactor: consolidate error handling and utilities
- 4746562: Refactor: standardize error handling

## 0.0.17

### Patch Changes

- 845649b: Enhanced Web Search with Provider-Specific Operators

## 0.0.16

### Patch Changes

- 732a8fd: Consolidate 20 MCP tools into 8

## 0.0.15

### Patch Changes

- correct mcp name

## 0.0.14

### Patch Changes

- d32dcf1: mcp registry setup

## 0.0.13

### Patch Changes

- 0c1d3da: swap mcp/sdk with tmcp

## 0.0.12

### Patch Changes

- 047898a: Refactor Kagi enrichment and Firecrawl providers to
  http_json with timeouts
- 3b529b0: Refactor three providers to http_json; unify auth and error
  handling, config and run prettier
- 8d7fd35: fix exa features
- efa419e: Refactor Perplexity, Kagi FastGPT, Jina providers to
  http_json

## 0.0.11

### Patch Changes

- df090fc: add exa.ai features
- 8b18293: remove exa research feature

## 0.0.10

### Patch Changes

- 9bab891: doesn't break if no GitHub key added

## 0.0.9

### Patch Changes

- 8002c78: feat: add GitHub search provider integration
  - Updated package.json and pnpm-lock.yaml to include Octokit for
    GitHub API interactions.
  - Enhanced SearchResult interface to include optional metadata
    field.
  - Added GITHUB_API_KEY to environment configuration.
  - Implemented GitHubSearchProvider class for searching code,
    repositories, and users on GitHub.
  - Registered GitHub-specific search tools in the tool registry with
    custom handling for search requests.

## 0.0.8

### Patch Changes

- 50ac221: added firecrawl shelf host env variable

## 0.0.7

### Patch Changes

- 95e671f: update documentation

## 0.0.6

### Patch Changes

- feat: add Docker support with MCPO integration for cloud deployment

## 0.0.5

### Patch Changes

- 295f28b: Add search operator support and update provider
  descriptions

## 0.0.4

### Patch Changes

- add firecrawl feature

## 0.0.3

### Patch Changes

- 0d937fa: Add Tavily Extract Provider for web content extraction

## 0.0.2

### Patch Changes

- ability to use individual API keys

## 0.0.1

### Patch Changes

- initial release
