# Configuration

Every setting is an environment variable passed to the server process,
or a provider setting in the credentials file described below. Only
add keys for providers you intend to use; missing keys disable only
the affected tools. Keep credentials out of source control.

## Credentials file

`mcp-retriever setup` and `mcp-retriever keys` write provider keys and
URLs to `~/.config/mcp-retriever/credentials.env` (under
`$XDG_CONFIG_HOME` when that is set), as `NAME=value` lines in a file
with mode `0600`. A leading `export` is accepted, and in an unquoted
value a space followed by `#` starts a comment. A quoted value ends at
its closing quote, which only a comment may follow. Rewrites keep your
comments and any lines they cannot parse, and a symlinked file is
written through to its target. Lines that are not `NAME=value`,
including a value whose quote is never closed or is followed by more
text, are ignored and reported by line number at startup and in
`mcp-retriever keys list`. At startup, the server loads provider keys
and URLs, `RETRIEVER_SPEND_CAPS`,
`RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS`, and `RETRIEVER_TOOL_GROUPS`
from this file. Other controls in the table below must be set in the
environment. Nonempty environment values take precedence; an empty
provider key can be filled from the file. An explicitly empty
`RETRIEVER_*` control keeps its meaning. On non-Windows systems, a
file accessible to other users is ignored with a warning.
`mcp-retriever keys list`, `keys test` and the keys menu say so too,
with the `chmod 600` command, and still show the masked values the
file holds.

When setup rewrites a JSON client config it first saves a private
(`0600`) backup beside it as `.bak`, then `.bak.1`, `.bak.2` and so
on; an existing backup is never replaced. Keys that were inline in the
old entry remain in that backup, and setup names them. If an inline
key differs from the saved one, setup asks which to keep.
`RETRIEVER_*` controls set inline in a client entry stay there and
override the credentials file for that client. An existing entry that
connects by URL or another transport (`url`, `serverUrl`, `httpUrl`,
or a `type` other than `stdio`) is replaced, not merged; the backup
keeps it. A `RETRIEVER_CREDENTIALS_FILE` set inline also stays, and
setup warns when it points that client at another file or at `none`.
Existing stdio entries keep their inline keys in that case.

`keys list` distinguishes active spending caps from saved overrides.
`keys test exa --paid` and `keys test --paid exa` both target only
Exa. An explicit missing provider key or a failed check gives a
nonzero exit code. `keys set --test` checks the newly saved value even
when the environment overrides it for ordinary calls.

`RETRIEVER_CREDENTIALS_FILE` moves the file, and the value `none`
disables it. With `none` set, the keys commands still edit the default
file and say that the server loads nothing from it. The native HTTP
launcher sets it to `none` unless `.env` names a file, so a
deployment's providers come only from its environment allowlist.

## Client example with every provider

For a source build, use `"command": "node"` and
`"args": ["/absolute/path/to/mcp-retriever/dist/index.js"]` instead.
Choose only the providers you need.

```json
{
	"mcpServers": {
		"mcp-retriever": {
			"command": "npx",
			"args": ["-y", "mcp-retriever"],
			"env": {
				"TAVILY_API_KEY": "your-tavily-key",
				"BRAVE_API_KEY": "your-brave-key",
				"BRAVE_ANSWERS_API_KEY": "your-optional-brave-answers-key",
				"GITHUB_API_KEY": "your-github-key",
				"EXA_API_KEY": "your-exa-key",
				"YOU_API_KEY": "your-you-key",
				"LINKUP_API_KEY": "your-linkup-key",
				"FIRECRAWL_API_KEY": "your-firecrawl-key",
				"CONTEXT_DEV_API_KEY": "your-context-dev-key",
				"SEARXNG_URL": "http://127.0.0.1:8080"
			}
		}
	}
}
```

## Environment variables

| Variable                                | Capability                                                      |
| --------------------------------------- | --------------------------------------------------------------- |
| `TAVILY_API_KEY`                        | Tavily search, extraction, and research                         |
| `BRAVE_API_KEY`                         | Brave web, news, media, LLM context, and Answers fallback       |
| `BRAVE_ANSWERS_API_KEY`                 | Optional separate Brave Answers credential                      |
| `GITHUB_API_KEY`                        | GitHub code, repository, and user search                        |
| `EXA_API_KEY`                           | Exa search, answers, deep research, contents, and similar pages |
| `YOU_API_KEY`                           | You.com web search fallback                                     |
| `LINKUP_API_KEY`                        | Linkup sourced answers                                          |
| `FIRECRAWL_API_KEY`                     | Firecrawl processing, search, and agent tools                   |
| `FIRECRAWL_BASE_URL`                    | Optional self-hosted Firecrawl base URL                         |
| `FIRECRAWL_AGENT_URL`                   | Optional Firecrawl Agent endpoint override                      |
| `CONTEXT_DEV_API_KEY`                   | Context.dev web, news, answers, and business-intelligence tools |
| `SEARXNG_URL`                           | Optional self-hosted SearXNG search; off when unset             |
| `RETRIEVER_TOOL_GROUPS`                 | Optional capability groups; see below                           |
| `RETRIEVER_RESULT_DIR`                  | Private result-store directory                                  |
| `RETRIEVER_RESULT_TTL_MS`               | Result retention, default 24 hours and maximum 7 days           |
| `RETRIEVER_RESULT_MAX_BYTES`            | Per-result limit, default 25 MiB                                |
| `RETRIEVER_RESULT_STORE_MAX_BYTES`      | Total quota, default 256 MiB with oldest-first eviction         |
| `RETRIEVER_SPEND_CAPS`                  | Optional per-account spending caps; see below                   |
| `RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS` | Ceiling on one Firecrawl agent job's `max_credits`, 1000        |
| `RETRIEVER_PROVIDER_COOLDOWN_MS`        | Default provider cooldown, 60000; `0` disables; see below       |
| `RETRIEVER_HTTP_CACHE_BYTES`            | Response cache size; off unless set, at most 256 MiB; see below |
| `RETRIEVER_HTTP_CACHE_TTL_MS`           | Cache entry lifetime, default 5 minutes, at most 24 hours       |
| `RETRIEVER_CALL_LOG`                    | `1` or `true` logs one stderr line per provider call            |
| `RETRIEVER_STDIO_MAX_FRAME_BYTES`       | Longest stdio request line, default 4 MiB, at most 16 MiB       |
| `RETRIEVER_STDIO_MAX_OUTPUT_BYTES`      | Unwritten stdio output, default 1 MiB, at most 16 MiB           |

The HTTP deployment (`start-server.sh` and the guard) also reads
these; see [Deployment](deployment.md) for the rest of the guard
settings:

- `RETRIEVER_NODE_BIN`: node binary the launcher runs (default: first
  `node` on `PATH`). Must be Node.js 22 or newer.
- `GUARD_MAX_INFLIGHT_REQUESTS`: concurrent work requests at the
  guard; default `RETRIEVER_MAX_INFLIGHT`, else 16. Keep it no higher
  than `RETRIEVER_MAX_INFLIGHT`.
- `GUARD_MAX_LISTEN_STREAMS`: open `subscriptions/listen` streams,
  default 4, separate from work slots.
- `GUARD_UPSTREAM_HOST`: address the proxy binds and the guard
  forwards to, default `127.0.0.1`. The guard reads it, but it is not
  on the launcher's allowlist, so under `start-server.sh` the proxy
  always binds `127.0.0.1`. Keep it a loopback address when you start
  `dist/guard.js` another way.
- `GUARD_MAX_TREE_RSS_MB`: memory limit in MiB for the guard's
  process-tree watchdog (Linux). `start-server.sh` defaults it to
  1024; `0`, or leaving it unset when you start the guard by hand,
  turns it off. See [Deployment](deployment.md) for what it measures.
- `RETRIEVER_GITHUB_ENV_FILE`: file the launcher reads the GitHub
  token from at start only if explicitly named. Set it in the
  launcher's own environment (PM2), not in `.env`, which is read
  later.
- `BRAVE_API_KEYS` / `BRAVE_SEARCH_API_KEYS` (comma-separated) or
  `..._FILE` (one key per line): a Brave key pool, rotated one
  position per start into `BRAVE_API_KEY`; state in
  `${XDG_STATE_HOME:-$HOME/.local/state}/mcp-retriever`.

## Provider notes

Verified against provider documentation on 2026-10-19:

- **Context.dev:** `context_news` searches news by natural-language
  `query` or by one company identifier (`company_name`, `domain`,
  `ticker`, or `isin`), with article type or publisher, date, sort,
  `limit`, and `cursor` options. `context_web_extract` adds `mode=map`
  for site URL discovery. Its `web_search` mode accepts `highlights`,
  `highlights_max_characters`, `description_max_characters`,
  `language`, `main_content_only`, and `include_subdomains`, and
  `limit` sets the result count. `ai_search` gains the
  `context_answers` provider (`context_mode` `fast` or `ultra`,
  optional `json_format`); `ultra` costs about ten times `fast`.
  Context.dev highlights are also available in the search and read
  tools. A read that one URL refuses with a 4xx (other than 401, 402
  or 429, or an entitlement or missing-endpoint answer) returns the
  other pages and lists that URL in `metadata.failed_urls`.
- **Exa:** `web_search` `search_type` accepts `lite`, a cheapest
  cache-only type that rejects `additional_queries`, `output_schema`,
  `system_prompt`, and content options other than `text`,
  `highlights`, and `snapshotAsOf`. `instant`, `fast`, and
  `deep-reasoning` are legacy types. Provider warnings and notices are
  returned as bounded `provider_warnings` and `provider_notices`
  metadata. `deep-lite`, `deep` and `deep-reasoning` searches get the
  deep research timeout (70 s) and are never retried automatically.
  Request-level fields (`requestId`, `costDollars`, `output`,
  `provider_warnings`, `provider_notices`) are on the first result
  only.
- **Firecrawl:** search `categories` are `developer`, `gov`,
  `research`, and `pdf`; `github` is no longer accepted. Paper records
  under `data.research` are parsed ahead of Firecrawl's 2026-11-16
  change to the `research` category, and provider warnings are
  returned as `provider_warnings`.
- **Credits:** HTTP 402 from any provider is reported as credits
  exhausted or payment required. It is not retried and the provider
  body is not echoed.
- **Paid answers:** `exa_answer`, `brave_answers` and `linkup` are not
  retried automatically, like Exa deep research and Context.dev
  Answers. `ai_search` refuses `output_schema`, `exa_deep_search_type`
  and `system_prompt` for any provider but `exa_deep_research`,
  `context_mode` and `json_format` for any but `context_answers`, and
  all five with `action=status`.
- **Brave images:** an image search without `count` asks for 20
  results; image and thumbnail URLs are in result metadata only.

## Result store

The result directory is created with mode `0700`; stored results use
mode `0600`. `result_read` returns at most 500 lines and 12,000 UTF-8
content bytes per request, including when a single line is longer. Use
`next_offset` as the next `offset`, and `next_byte_offset` as the next
`byte_offset` (reset to zero when absent). Line-limited pages omit
their separator newline; byte-limited pages preserve it. The stored
`FULL RESULT JSON` section holds the canonical result: every field,
except a `content` that `raw_contents` rebuilds exactly (their
contents joined with a blank line). The text before it shows one
`URL:` section per `raw_contents` page, or `content` when there is no
`raw_contents`; it and the bounded section outline are navigation
aids. The inline/offload threshold is 80,000 UTF-8 bytes including
JSON escaping in the MCP text block; `structuredContent` is not
counted. Near the storage quota, only the canonical JSON view is
stored; optional readable copies are omitted.

Writers on the same host and in the same process namespace stage
private files before evicting old handles. Allow extra disk space per
concurrent writer up to the smaller of the per-result and total
quotas. The filesystem must support atomic renames. Writers serialize
the final quota check and publication. Contention longer than about
100 ms during this step can cause a storage failure. A later writer
can reclaim an abandoned slot when the previous process no longer
exists. A five-minute expiry covers reused process IDs.

For compact/full reads and workflows, the stored document is the
complete canonical JSON. See
[local evidence operations](tools.md#saving-and-checking-evidence) for
explicit retention, source lookup, quote checking and the 1 MiB
decoded lookup limit. Larger documents keep their paging support.

## Measuring agent calls

Read `retriever://providers/status`. The original `metrics` still
counts provider outcomes, including some local rejections. The new
`invocations` section (version 1) measures the following separately.

- `tools[name].calls` counts completed validated handlers, including
  `result_read`. Outcomes are `ok`, `partial`, `empty`, `failed` or
  `cancelled`. Input-schema rejections never enter a handler.
  `handler_ms` measures handler time before transport and final
  library validation. Percentiles use the latest 256 completions.
- `operations` counts provider operations started after spending and
  cooldown checks. An operation can still fail validation locally or
  use a cached response. `refused` counts failures at those checks.
  `http_attempts` counts actual dispatches including retries, polls
  and free requests. It excludes cache hits. A workflow with one
  search, two reads and one retry can be one invocation, three
  operations and four attempts. In-flight operations can appear before
  the handler finishes. Late dispatches after completion appear under
  `late_attempts` and in the per-provider totals.
- `overlaps` counts eligible requests that start while another handler
  has the same cache key in flight, even with caching off. No calls
  are joined. `dropped_keys` records tracking capacity limits. Under
  `http_cache`, misses split into `absent` and `expired`. Capacity
  evictions and oversized bypasses count events. An absent key alone
  cannot establish eviction.
- `evidence` groups successful handles by automatic `overflow`,
  `explicit_inline` (would otherwise fit) and `explicit_overflow`. Fit
  is relative to the selected mode and budget before adding the
  receipt. For example, retention implies compact mode on `web_read`.
  An explicit overflow might have fit in legacy mode. Error receipts
  are separate. For each group use `redeemed_mature / mature` only
  when the denominator is positive. A full observation lasts 24 hours
  or until earlier expiry. Pending, observed early evictions and
  dropped correlations are outside that denominator. Early eviction
  includes a tracked file found missing before its window closes.
  Losses in another process can go unobserved. Only 4,096 hashes are
  tracked at once. Counts cannot identify which client used a handle.
- `first_redemptions` and `repeat_reads` use successful local lookups.
  `continuations` counts repeated pages matching the preceding page
  cursor. Zero matches and quote mismatches are successful lookups. A
  successful read can be unmatched after a restart, a window ends, a
  dropped correlation, an error receipt or cancellation, or when
  another process issued the handle. `expired` covers observed
  expirations only. A file already cleaned up appears as `missing`.

Counters and correlations are process-local. Check `started_at` before
comparing snapshots. Restart an observation period if the process
restarted. No request bodies, URLs, IDs or queries are written to a
metrics history. Overlap and usage are workload signals. They cannot
establish spending or the value of a quote.

## Optional capability groups

`RETRIEVER_TOOL_GROUPS` selects process-wide startup groups:
`research`, `media`, `business`, and `automation`. Unset/`all`
preserves the full configured catalog; `none` leaves only
`result_read`. Use `daily` alone for up to twelve routine tools,
including the two mixed extraction tools. It still permits paid
operations within those tools. Use `bounded` alone for the
[experimental research workflow](bounded-research.md) and local
`result_read`. Use `daily_bounded` to keep the daily tools and add
`research`. Both research presets require a configured searcher (Brave
or Tavily) and reader (Exa or Tavily) to expose `research`. The
ordinary `research` group retains its existing tools. Excluded tools
cannot be discovered or called. Mixed-purpose legacy tools require
every relevant group. Empty/invalid values reject startup. See
[focused-tool and group contracts](focused-tools-and-groups.md) for
mappings, examples, and limits of this control. It is not per-user
authorization or a provider-spend limit.

## Spending caps

`RETRIEVER_SPEND_CAPS` is off by default. Set it to a comma-separated
list of `account:daily|monthly:usd|credits=amount` entries, for
example
`exa:daily:usd=1.50,exa:monthly:usd=20,tavily:monthly:credits=1000`.
An account is a credential family (`exa`, `tavily`, `firecrawl`,
`brave`, `context`), which covers every provider sharing that key, or
one exact provider key that tools record under, such as
`exa_deep_research`, `tavily_research` or `firecrawl_agent`. Config
names such as `tavily_extract` or `exa_contents` are not accounts:
extraction records under the family. Every Context.dev tool records
under `context_dev`, inside the `context` family. Periods are UTC days
and months; USD and credits are tracked separately and never
converted. A malformed entry or an unknown account fails startup with
the list of valid names, and startup prints one line for each cap that
no reported usage can reach in the ordinary ledger.

The
[bounded research workflow](bounded-research.md#prices-and-accounting)
also applies positive account limits to durable estimates, including
Brave web searches without usage reports. Its separate ledger tracks
unconfirmed charges. With caps enabled, the regular ledger also
receives each recognized bounded report, including failed retries and
reports that arrived while SQLite was locked. That ledger retains the
subtotal from other tools to avoid double counting after a preset
change. The startup warnings and the status resource describe the
regular ledger. Its rules follow below.

Only provider-reported usage from real requests counts. Exa returns
USD, as does Brave Answers via its total cost header. Other Brave
operations do not contribute to the USD total. Context.dev reports
credits in its response or header. The server counts one amount per
request, preferring the response body. Tavily search, extract and
research polls request usage explicitly and return credits. Firecrawl
scrape, search, agent, crawl, extract, map and actions count the
credits a response reports (`creditsUsed`, at the top level or under
`metadata`); a response without it counts nothing. A crawl counts its
job total, or the sum of its pages' credits when the status has no
total. HTTP cache hits and repeated job status reads add nothing. For
ordinary calls the ledger records the sum of per-request charges when
the operation finishes, including reported costs of retries, HTTP
errors and responses rejected during validation. A local deadline,
cancellation or request limit still counts any charge the adapter
captured, including a Context.dev header received before the body
stopped. Local cutoffs leave provider health unchanged.

Firecrawl Cloud JSON extraction counts as one scrape. Scrapes use the
page metadata charge when the response contains conflicting amounts. A
custom extract job counts its cumulative total once across polls.

Calls in flight count against the cap. Each one reserves the largest
cost per unit among the last 16 calls of its kind (the tool, the
provider, whether it searches or reads, the mode and
`extract_depth: advanced` of `web_extract`, the mode of
`context_web_extract`, and the Exa `search_type` of `web_search`)
times its own units: the distinct URLs of a `web_extract` or
`web_read` list, the hits a Firecrawl `web_extract` search may return
(`firecrawl_search_options.limit`, default 5, or 10 with
`extract_depth: advanced`), otherwise one. A call whose kind has no
cost seen yet since the restart is a probe; a start that returns a job
still running reports no cost, so its kind stays a probe. A result
assembled from several calls, such as a URL list where some pages came
from the cache, failed or reported no usage, counts what it cost but
teaches the estimate nothing, like a full cache replay. At most one
probe runs per account at a time; other calls of unknown cost on that
account wait for it, up to their own deadline or cancellation, while
calls of known cost go ahead. While calls of one kind cost about the
same per unit, recorded spend can exceed a cap by at most one call of
unknown cost plus one call of known cost. An option that makes a call
dearer per unit than the recent calls of its kind, such as a deeper
search mode, a larger `limit` or added contents, can overrun by the
difference.

A Firecrawl agent start reserves its `max_credits` (default 100, at
most `RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS`) and is refused when it
would not fit. The ledger keeps that reservation under the job id
until a status or cancel reports a final figure; a job that is never
polled keeps its reservation for the day and month it was started in.

Under a matching credit cap a new Tavily Research job needs room for
250 credits, the maximum for the most expensive model that automatic
selection can choose. This can block a cheaper job. The hold follows
the same period rules as the agent hold. Status checks stay available
and a reported terminal total, including zero, releases the hold.
Without a final total, the hold remains for the period even if the job
has finished.

Some paid work can go uncounted when no usage reaches the server.
Examples include a Tavily research job never polled to completion and
a provider cut off before its usage arrives. To block ordinary calls
that never report usage, set a cap of `0` on the corresponding
account.

Running totals persist in `spend-ledger.json` inside the result
directory (mode `0600`, atomic writes). If a write fails, on a full
disk for example, the server keeps counting in memory and combines
that with the file on every read, keeping the larger figure per
provider and period, until a write succeeds. A ledger that cannot be
parsed is moved aside as `spend-ledger.json.malformed-<UTC time>`,
which stderr names: the totals written before the damage are kept, and
a file with nothing readable starts a new ledger. Kept files are never
deleted automatically. When a cap is reached, every tool that would
start paid work on that account returns a `spend_cap` error naming the
account, cap and `reset_at`; nothing is rerouted, and job status or
cancel actions stay available. The `retriever://providers/status`
resource reports `spend_caps` with current totals, reservations still
held by started jobs (`reserved_usd`, `reserved_credits`), caps and
reset times per account, and under `ledger` whether this process's
last ledger write worked (`last_write_ok`, `last_write_at`,
`last_write_error`).

## Provider cooldown

When a provider call ends, after its retries, in a rate limit (HTTP
429, or a provider's own rate-limit signal) or a 5xx, that provider
enters a short in-memory cooldown. The window is the provider's reset
time when it sent one (`Retry-After`, or on a 429 without it an
unambiguous `X-RateLimit-Reset`), clamped to 15 minutes, otherwise
`RETRIEVER_PROVIDER_COOLDOWN_MS` (default 60000; `0` disables the
feature). Authentication, entitlement, validation, local timeouts,
empty outcomes (`no_content`, `no_results`) and policy refusals never
start one. While cooling, tools that would start new work for that
provider return a `provider_cooldown` error with `retry_at` and the
triggering `trigger_status`; nothing is rerouted, and job status or
cancel actions stay available. In `search_and_read` a cooling extract
provider is one failed source. The `retriever://providers/status`
resource shows `cooldown_until` per provider while a window is active.
A rate limit belongs to the credential, so it cools every provider of
the family (Brave search, news, media, LLM context and answers
together). When `BRAVE_ANSWERS_API_KEY` is set to a key other than
`BRAVE_API_KEY`, Brave answers is a credential of its own: its rate
limits cool only it, and Brave search's do not cool it. Spending caps
and concurrency still treat Brave as one family. A 5xx cools only the
category and provider pair that provider health tracks, so a failing
Tavily extract leaves Tavily search usable. A restart clears every
cooldown.

## HTTP response cache

`RETRIEVER_HTTP_CACHE_BYTES` turns on an in-memory cache of idempotent
provider responses. It is off when unset, empty, `0` or not a whole
number, and a value above 256 MiB is capped there. An identical
request within `RETRIEVER_HTTP_CACHE_TTL_MS` (default 300000, five
minutes; at most 24 hours; an invalid value keeps the default) reuses
the stored body instead of making another paid call. Only calls that
opt in are cached, never job creation, status or cancellation; the
Firecrawl rules are under
[Self-hosted Firecrawl](#self-hosted-firecrawl). Cache keys never
include credential headers, the cache lives only in the server
process, and a restart empties it. A cache hit adds nothing to the
spending caps.

Other providers are cached only when the outcome is complete. A
Context.dev page that failed or came back empty, a Tavily extract or
Exa contents batch with a failed URL, and a partial Context.dev answer
or search are returned once and requested again on the next call; an
Exa find-similar call with no results is a `no_results` error.
Context.dev lookups made with GET (scrape markdown, HTML and images,
sitemap, map, screenshot, brand, styleguide, fonts, classification and
transaction lookups) are cached too, unless `maxAgeMs` is below
`RETRIEVER_HTTP_CACHE_TTL_MS`. Its POST calls (crawl, web search,
news) are never cached.

## Call log

`RETRIEVER_CALL_LOG=1` (or `true`) writes one line to stderr per
provider call, for example
`retriever call tool=web_search provider=search/tavily outcome=ok ms=812 credits=1`.
`outcome` is `ok` or the error kind; `credits=` and `usd=` appear when
the provider reported usage, and `cached=1` marks a cache hit. The
line holds names and numbers only, never a query, URL, key or response
text. Any other value leaves the log off.

## Stdio limits

The patched stdio transport bounds both directions.
`RETRIEVER_STDIO_MAX_FRAME_BYTES` (default 4194304, 4 MiB) is the
longest request line it accepts. `RETRIEVER_STDIO_MAX_OUTPUT_BYTES`
(default 1048576, 1 MiB) bounds output a slow reader has not taken
yet. A request line or a pending response beyond its limit closes the
transport, and the server exits instead of buffering without bound.
Both take a positive integer up to 16777216 (16 MiB); an empty or
invalid value stops startup with `Invalid <NAME>`. The native and
Docker launchers pass both through.

## Error kinds

Structured errors carry `kind` and `retryable`. `no_content` means the
provider answered but the URL held no extractable content;
`no_results` means the query or site matched nothing. Both are
outcomes rather than failures: they are never retryable, show the
provider's fixed message, and leave provider health and cooldowns
alone. `rate_limit` errors carry `retry_at` when the provider sent a
usable `Retry-After` or, on a 429 without it, an `X-RateLimit-Reset`
that can mean only one thing: seconds until reset up to one day or an
epoch time within the next day. With one value per window, as Brave
sends, the reset that binds is the largest among the windows whose
`X-RateLimit-Remaining` is 0, or the smallest when none is; windows
that cannot be paired give no reset time. A retry whose wait would
outlast the call's total budget is not attempted; the rate limit is
reported at once. A damaged stored result read through `result_read`
is a `storage_failure`.

An HTTP 403 is `entitlement` only when the provider's structured error
says the key lacks access, or when the response carries no structured
message. A 403 with any other structured message, such as a scraper
refusing one site, is `upstream_failure` with `http_status: 403`, is
not retried, and reads `Provider rejected the request (HTTP 403)`. In
a Firecrawl scrape batch that page is one `blocked` entry and the
other pages are returned; as the only page of a call it marks the
provider's health `provider_error` until its next success. GitHub
search reads a 403 that names a secondary rate limit or abuse
detection as `rate_limit`, retrying after one minute unless
`Retry-After`, or `x-ratelimit-reset` with the primary quota spent,
says otherwise. It reads every other 403 that is not a rate limit as
`entitlement`: the token lacks the scope or access the search needs.

Reading `retriever://search/{provider}/info` for a provider that is
not configured, or a provider-info URI that names none, returns a
JSON-RPC invalid-params error (-32602) with fixed text.

## GitHub token

For public GitHub search, use a token limited to public repository
access. Do not grant private-repository scopes unless that access is
deliberately required by your deployment.

## SearXNG

Set `SEARXNG_URL` to the origin of a SearXNG instance you operate, for
example `http://127.0.0.1:8080`, and `web_search`, `web_search_fused`
and `search_and_read` gain the `searxng` provider. The variable is off
by default, needs no key, and is passed through the native launcher's
environment allowlist. The instance must enable its `json` output
format (`search.formats` in SearXNG's settings), or every call fails
with a `SearXNG refused JSON output` error. Point `SEARXNG_URL` at the
final origin; a redirecting alias (for example `http://` to
`https://`) fails. Results carry the engines that produced them;
`include_domains` and `exclude_domains` are sent to the instance as
`site:` and `-site:` terms and applied again locally after retrieval,
and `limit` truncates the instance's single result page. An empty
answer while the instance reports `unresponsive_engines` is a
retryable upstream failure ("SearXNG engines did not respond"), not
`no_results`. SearXNG reports no usage, so only a spending cap of `0`
or the request budget bounds it, and its health, cooldown and metrics
are keyed `search:searxng`.

## Self-hosted Firecrawl

Set `FIRECRAWL_BASE_URL` to a Firecrawl instance exposing the expected
v2 endpoints. The value must be an `http://` or `https://` URL without
credentials, query or fragment; a trailing slash is removed. An
invalid value disables Firecrawl with a logged reason instead of
falling back to the public API. An invalid `FIRECRAWL_AGENT_URL`
disables only `firecrawl_agent`. A `FIRECRAWL_API_KEY` is still
required. Use `FIRECRAWL_AGENT_URL` only when the Agent endpoint
differs from the base URL. An explicit Agent override is exclusive:
errors never retry against the public cloud. No provider request
follows a redirect, including Firecrawl create, polling, status, and
cancellation, so a redirect cannot silently forward a key or a private
prompt to another origin. A redirect fails with
`Provider redirected the request; redirects are not followed` and the
HTTP status. Configure the final API URL rather than a redirecting
alias.

`firecrawl_agent` starts a new paid job by default and is not
annotated read-only. Its default `max_credits` is **100**, or the
ceiling when that is lower. `RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS`
(default 1000) is the ceiling and the schema maximum; a larger value,
and zero, negative, fractional, or unsafe integer caps, are rejected
before networking. The default model is `spark-2`; legacy model
aliases remain accepted. MCP start returns a job ID immediately by
default (`wait_for_completion: false`). Use `action: "status"` or
`action: "cancel"` with that `job_id`, or opt into
`wait_for_completion: true` for a bounded wait. Repeating `start`
creates a new job. Creation is not automatically retried. Local
cancellation/deadlines stop waiting and polling, not necessarily the
remote paid job; use explicit `cancel` to request remote termination.
If creation fails before a job ID is received, its outcome is unknown.
Errors after an accepted start retain that ID and safe status/cancel
guidance.

Scrape batches keep going when one URL fails: a 400, 403, 404, 410,
408, 5xx, network error or empty page fails only that URL, listed in
`failed_urls` and in `metadata.failed` as `{ url, kind }` with `kind`
one of `blocked`, `not_found`, `timeout`, `upstream_error`,
`bad_request`, `no_content` or `network`. Authentication (401),
credits (402), rate limits, local request, queue and spend limits, a
missing endpoint or a malformed response stop the batch: no further
URL is sent, and requests already in flight finish. When pages were
delivered, they are returned; the URL that got a 429 is listed as
`rate_limited`, the URL that hit any other stop and every URL not sent
as `stopped`, and `metadata.warnings` names the reason (a rate limit,
the provider refusing further requests, or a local limit) and says to
retry those URLs. A 401, a stop before any page, and client
cancellation still fail the call. When every URL fails, a batch of 5xx
answers reports the upstream status and starts the cooldown, a batch
the key may not read reports `entitlement`, and anything else reports
`no_content`. Credits Firecrawl reports for a page, including an empty
one, are counted whenever the call fails after it. A single URL
reports its own typed error. A duplicate URL is scraped once and
returned at every position. The batch deadline is one request timeout
per wave of four concurrent scrapes, at most five minutes; when it
expires, finished pages are returned and the rest are marked
`timeout`.

On Firecrawl Cloud, explicit extract mode sends a single JSON scrape
with the prompt and a 60-second deadline. There is no job to poll or
retry. The result keeps the requested URL. Field-level source links
are unavailable. The server bypasses its own cache for this operation.
[Firecrawl's scrape defaults](https://docs.firecrawl.dev/api-reference/endpoint/scrape)
allow a cached page up to two days old. Custom endpoints keep the
extract job protocol.

Crawl, custom extract and agent status polls survive up to two
consecutive 5xx, network or malformed responses; the third ends the
wait. Any error after a job was accepted carries its `job_id` and is
not retryable, because a new call would start a second paid job. A
crawl that stops waiting before a terminal status is cancelled
remotely (best effort). Pages a crawl already delivered are returned
with `partial: true` and a `truncation_reason` of `poll_exhausted`,
`poll_failed`, `job_failed` or `job_cancelled`. Crawls fetch at most
ten result pages, each continuation with its own 30-second timeout,
and report `truncated`, `next`, and the provider's totals when more
remain. A continuation that fails returns the pages so far with
`truncation_reason: "continuation_failed"` and the failed `next`.
Custom extraction polls for its whole 60-second budget; when it
expires, the error keeps the `job_id` and says the job may still
finish at the provider, which cannot be resumed through this tool.

Status polls and cancels of accepted jobs use two slots of their own
per provider family, so a running scrape batch cannot hold back a
cancel or a status read. An agent status or cancel action has a
30-second timeout.

Scrape, search and map responses may be reused from the local HTTP
cache, except a scrape, or the hit scrapes of a search, that sets any
`maxAge`, `zeroDataRetention: true` or `storeInCache: false`. A local
entry cannot prove how old its page is, so a caller bounding the age
always reaches Firecrawl. A response is cached only after it passed
validation, so a failed, empty or malformed answer is never replayed:
a blank scrape, a target HTTP error, a search with no hits or a map
with no links reaches Firecrawl again on the next call. Tavily reads
keep nonblank pages and report blank pages as failed. A partial batch
is never replayed.

Extraction URL and Context domain/direct-URL checks reject literal
private/reserved addresses and local names. They are not an SSRF
sandbox: DNS, redirects, and discovered crawl URLs are resolved by the
remote provider, which must enforce retrieval-time destination policy.
