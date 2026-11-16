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
value a space followed by `#` starts a comment. Rewrites keep your
comments and any lines they cannot parse, and a symlinked file is
written through to its target. Lines that are not `NAME=value` are
ignored and reported by line number at startup and in
`mcp-retriever keys list`. At startup, the server loads provider keys
and URLs, `RETRIEVER_SPEND_CAPS`,
`RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS`, and `RETRIEVER_TOOL_GROUPS`
from this file. Other controls in the table below must be set in the
environment. Nonempty environment values take precedence; an empty
provider key can be filled from the file. An explicitly empty
`RETRIEVER_*` control keeps its meaning. On non-Windows systems, a
file accessible to other users is ignored with a warning.

When setup rewrites a JSON client config it first saves a private
(`0600`) backup beside it as `.bak`, then `.bak.1`, `.bak.2` and so
on; an existing backup is never replaced. Keys that were inline in the
old entry remain in that backup, and setup names them. If an inline
key differs from the saved one, setup asks which to keep.
`RETRIEVER_*` controls set inline in a client entry stay there and
override the credentials file for that client.

`RETRIEVER_CREDENTIALS_FILE` moves the file, and the value `none`
disables it. The native HTTP launcher sets it to `none` unless `.env`
names a file, so a deployment's providers come only from its
environment allowlist.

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
  tools.
- **Exa:** `web_search` `search_type` accepts `lite`, a cheapest
  cache-only type that rejects `additional_queries`, `output_schema`,
  `system_prompt`, and content options other than `text`,
  `highlights`, and `snapshotAsOf`. `instant`, `fast`, and
  `deep-reasoning` are legacy types. Provider warnings and notices are
  returned as bounded `provider_warnings` and `provider_notices`
  metadata.
- **Firecrawl:** search `categories` are `developer`, `gov`,
  `research`, and `pdf`; `github` is no longer accepted. Paper records
  under `data.research` are parsed ahead of Firecrawl's 2026-11-16
  change to the `research` category, and provider warnings are
  returned as `provider_warnings`.
- **Credits:** HTTP 402 from any provider is reported as credits
  exhausted or payment required. It is not retried and the provider
  body is not echoed.

## Result store

The result directory is created with mode `0700`; stored results use
mode `0600`. `result_read` returns at most 500 lines and 12,000 UTF-8
content bytes per request, including when a single line is longer. Use
`next_offset` as the next `offset`, and `next_byte_offset` as the next
`byte_offset` (reset to zero when absent). Line-limited pages omit
their separator newline; byte-limited pages preserve it. The stored
`FULL RESULT JSON` section retains every original field; the preceding
text and bounded section outline are navigation aids. The
inline/offload threshold is 80,000 UTF-8 bytes including JSON escaping
in the MCP text payload. Near the storage quota, only the canonical
JSON view is stored; optional readable copies are omitted.

## Optional capability groups

`RETRIEVER_TOOL_GROUPS` selects process-wide startup groups:
`research`, `media`, `business`, and `automation`. Unset/`all`
preserves the full configured catalog; `none` leaves only
`result_read`. Excluded tools cannot be discovered or called.
Mixed-purpose legacy tools require every relevant group. Empty/invalid
values reject startup. See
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
no reported usage can reach, which can only block at `0`.

Only provider-reported usage from real requests counts. Exa returns
USD. Tavily search and extract request usage explicitly and return
credits. Firecrawl scrape, search and agent return credits; Firecrawl
crawl, extract, map and actions report none. HTTP cache hits and
repeated job status reads add nothing. Usage is recorded as soon as
the provider answers, so a later local failure does not lose it.

Calls in flight count against the cap. Each one reserves the largest
cost per unit seen so far for its kind of call (the tool, the
provider, and whether it searches or reads) times its own units: the
distinct URLs of a `web_extract` or `web_read` list, otherwise one. A
call whose kind has no cost seen yet since the restart is a probe; a
start that returns a job still running reports no cost, so its kind
stays a probe. At most one probe runs per account at a time; other
calls of unknown cost on that account wait for it, up to their own
deadline or cancellation, while calls of known cost go ahead. While
calls of one kind cost about the same per unit, recorded spend can
exceed a cap by at most one call of unknown cost plus one call of
known cost. An option that makes a call dearer per unit than any seen
since the restart, such as a deeper search mode, a larger `limit` or
added contents, can overrun by the difference.

A Firecrawl agent start reserves its `max_credits` (default 100, at
most `RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS`) and is refused when it
would not fit. The ledger keeps that reservation under the job id
until a status or cancel reports a final figure; a job that is never
polled keeps its reservation for the day and month it was started in.

Some paid work is never counted, because nothing reports its usage: a
Tavily research job that is started and never polled to its end, a
`web_search_fused` provider cut off by the grace period or the
deadline, and the pages a call had already received when the client
cancelled it. Providers that report no usage can only be stopped with
a cap of `0`.

Running totals persist in `spend-ledger.json` inside the result
directory (mode `0600`, atomic writes). When a cap is reached, every
tool that would start paid work on that account returns a `spend_cap`
error naming the account, cap and `reset_at`; nothing is rerouted, and
job status or cancel actions stay available. The
`retriever://providers/status` resource reports `spend_caps` with
current totals, reservations still held by started jobs
(`reserved_usd`, `reserved_credits`), caps and reset times per
account.

## Provider cooldown

When a provider call ends, after its retries, in a rate limit (HTTP
429, or a provider's own rate-limit signal) or a 5xx, that provider
enters a short in-memory cooldown. The window is the provider's
`Retry-After` when present, clamped to 15 minutes, otherwise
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
together). A 5xx cools only the category and provider pair that
provider health tracks, so a failing Tavily extract leaves Tavily
search usable. A restart clears every cooldown.

## Error kinds

Structured errors carry `kind` and `retryable`. `no_content` means the
provider answered but the URL held no extractable content;
`no_results` means the query or site matched nothing. Both are
outcomes rather than failures: they are never retryable, show the
provider's fixed message, and leave provider health and cooldowns
alone. `rate_limit` errors carry `retry_at` when the provider sent a
usable `Retry-After`. A damaged stored result read through
`result_read` is a `storage_failure`.

An HTTP 403 is `entitlement` only when the provider's structured error
says the key lacks access, or when the response carries no structured
message. A 403 with any other structured message, such as a scraper
refusing one site, is `upstream_failure` with `http_status: 403`, is
not retried, and reads `Provider rejected the request (HTTP 403)`. In
a Firecrawl scrape batch that page is one `blocked` entry and the
other pages are returned; as the only page of a call it marks the
provider's health `provider_error` until its next success. GitHub
search reads every 403 that is not a rate limit as `entitlement`: the
token lacks the scope or access the search needs.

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
and `limit` truncates the instance's single result page. SearXNG
reports no usage, so only a spending cap of `0` or the request budget
bounds it, and its health, cooldown and metrics are keyed
`search:searxng`.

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

Crawl and extract status polls survive up to two consecutive 5xx,
network or malformed responses; the third ends the wait. Any error
after a job was accepted carries its `job_id` and is not retryable,
because a new call would start a second paid job. A crawl that stops
waiting before a terminal status is cancelled remotely (best effort).
Pages a crawl already delivered are returned with `partial: true` and
a `truncation_reason` of `poll_exhausted`, `poll_failed`, `job_failed`
or `job_cancelled`. Crawls fetch at most ten result pages, each
continuation with its own 30-second timeout, and report `truncated`,
`next`, and the provider's totals when more remain. A continuation
that fails returns the pages so far with
`truncation_reason: "continuation_failed"` and the failed `next`.
Extraction polls for its whole 60-second budget; when it expires, the
error keeps the `job_id` and says the job may still finish at the
provider, which cannot be resumed through this tool.

Scrape, search and map responses may be reused from the local HTTP
cache, except a scrape, or the hit scrapes of a search, that sets
`maxAge: 0`, `zeroDataRetention: true` or `storeInCache: false`. A
response is cached only after it passed validation, so a failed, empty
or malformed answer is never replayed: an empty scrape, a search with
no hits or a map with no links reaches Firecrawl again on the next
call.

Extraction URL and Context domain/direct-URL checks reject literal
private/reserved addresses and local names. They are not an SSRF
sandbox: DNS, redirects, and discovered crawl URLs are resolved by the
remote provider, which must enforce retrieval-time destination policy.
