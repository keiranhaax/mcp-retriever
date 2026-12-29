# Bounded research

Set `RETRIEVER_TOOL_GROUPS=daily_bounded` to add the experimental
`research` tool to the daily catalog. Use
`RETRIEVER_TOOL_GROUPS=bounded` for just `research` and `result_read`.
Both presets apply to the whole process and expose `research` only
when a searcher (Brave or Tavily) and a reader (Exa or Tavily) have
keys.

The daily, full and ordinary research catalogs exclude this workflow.
Use the existing
[search and read workflow](structured-search-workflow.md) in those
catalogs.

## Collect evidence

Supply the research goal separately from the search strings. Set both
spending limits explicitly. This example allows one initial search and
further work only to fill a gap.

```json
{
	"objective": "Find the migration instructions and a versioned example",
	"queries": [
		"library v3 migration guide",
		"library v3 sample application"
	],
	"prefer_domains": ["docs.example.org"],
	"required_terms": ["v3"],
	"search_provider": "brave",
	"extract_provider": "exa",
	"max_cost_usd": 0.014,
	"max_tavily_credits": 0,
	"max_requests": 6,
	"target_sources": 2,
	"max_reads": 4,
	"queries_per_call": 1
}
```

- `objective` (1–2,000 characters) stays local. Supply one to three
  queries of up to 400 characters each. Only the queries go to the
  chosen searcher. Provider query limits still apply. The chosen
  reader receives one validated public URL at a time.
- Choose Brave or Tavily search and Exa or Tavily basic extraction.
  Retriever considers up to five hits per query. Site operators
  restrict the candidates. Optional `prefer_domains` (up to ten hosts
  or paths), missing terms and words from the objective affect rank.
  Ties keep the provider order. Canonical URL aliases are skipped.
  Each attempted page records its zero-based `query_index` and
  one-based `rank` among the filtered hits. `considered_hits`,
  `duplicates_removed` and `sources_omitted` describe the task. Empty
  or failed pages remain in the evidence. The next unused candidate is
  tried before another search. There is no alternate reader or
  automatic provider switch.
- For
  [documentation versions](structured-search-workflow.md#documentation-versions),
  name the release in the query, objective or required terms. A
  preferred path can select an edition when no named version matches.
  The tool considers successful pages from earlier queries, including
  after a pause, when they meet the current site restrictions. A saved
  page can already cover a requested edition even if its directory
  changes from `/v2/` to `/2/` in a later result. A saved Python
  documentation page also covers the same page with or without a
  single search highlight. The saved URL and rank stay intact. A
  skipped edition keeps its original position in the hit count and
  uses no read. If a failed page appears again, it still participates
  in version selection. Neither the failed read nor a change in Python
  search highlighting triggers a retry. Only successful reads count
  toward coverage. If the source target remains unmet, the task can
  pause, try the next supplied query or end with a gap under the
  existing limits.
- `target_sources` defaults to one distinct nonblank text. Texts
  differing only in surrounding whitespace count once. Up to eight
  `required_terms` of 100 characters each are checked literally and
  case-sensitively across saved text, including its original
  whitespace. An agent still has to assess relevance, agreement and
  freshness.
- `max_reads` limits page attempts including failures (1–5, default
  5). The target must fit. `max_requests` limits total HTTP attempts
  including retries (2–20, default 8). Both limits span continuations.
  `queries_per_call` defaults to one. Increase it to two or three only
  when additional searches in the same call are acceptable.
- `timeout_ms` (100–60,000, default 30,000) and `output_budget_bytes`
  (2,048–80,000, default 12,000) apply per call. Output includes both
  text and structured copies and reserves proxy overhead, excluding
  JSON-RPC framing. The [result store](configuration.md) also applies
  its usual file and capacity limits.

## Check progress and follow up

On success inspect `metadata.research`. It includes `stop_reason`,
`queries_used`, `useful_sources`, `needed_sources`, zero-based
`missing_terms` indices, `remaining` and `can_resume`. A partial
result can contain useful pages even after a timeout or a refused
read. With no usable pages, the tool sets `isError`. Parse its JSON
text for the stop reason, usage receipt and any saved `result_id`.
Task errors report `retryable=false` even for transient provider
failures. The server already applies bounded retries within the task.
Never automatically repeat a start or reuse a claimed continuation.

- `coverage_met` ends the task once the saved text meets the source
  and term targets. A selected reply keeps the objective-based preview
  unless another selection shows more distinct `required_terms`. The
  preview can still omit matches, especially across several sources or
  large code blocks. `selection_method: "query"` means the saved
  source matched the objective or a required term. Its preview may
  show only the start of the source or omit the matching text. Use
  `result_read` locally to list sources, find a phrase and verify an
  exact quote. Require `operation=verify` and `verified=true`. A
  changed quote fails.
- Only a `query_pause` with `can_resume=true` lets you continue.
  Repeat the same arguments and add `"continuation": "<result_id>"`.
  The first caller claims the handle. A duplicate, changed request,
  changed or unavailable saved result, or expired task returns
  `invalid_continuation` before dispatch. An interrupted claimant
  cannot spend again with the old handle. Local paging of the old
  document remains available until expiry or eviction. A request
  already sent can finish after task expiry. Its evidence is retained
  and the result is terminal. Check for `coverage_met` or, if work
  remains, `task_expired`. No further paid request can start.
- `read_limit`, `request_budget`, `task_budget`, `account_cap` and
  `queries_exhausted` end the task with any remaining gaps.
  `unpriced`, `price_expired`, `price_mismatch` and `storage_failure`
  require operator attention. Check provider errors, cancellation or a
  deadline before deciding on new work. Omitting the continuation
  starts a **new paid task** with a new allowance.

Each successful source stores at most the first 24,000 UTF-16 units of
provider text, ending at a Unicode code point boundary. When a source
is clipped, `metadata.complete` is false and
`metadata.research.truncated_sources` counts the clipped sources, even
in a reply that contains only a handle. The count is absent when no
source was clipped. Each clipped source has `truncated=true` and
appears as partial in local lookups. Terms beyond the cutoff do not
count toward coverage. For Exa, `research` saves the matching page's
`provider_text`, while `search_and_read` saves a formatted
`aggregate`.

Research saves this bounded evidence even for inline replies. Page the
saved JSON for source failures, the current invocation's
`metadata.usage_receipt` and the full task's per-attempt
`metadata.attempts`. A shorter inline selection can omit them. If
storage fails after a dispatch, the error receipt still accounts for
the call. No resumable handle is promised in that case.

When a reader cooldown blocks a search before dispatch, the receipt
and tool metrics count one refusal. No search or read starts.

## Prices and accounting

These are conservative list-price estimates for the specified shapes,
checked on 25 December 2026. They expire at 00:00 UTC on 25
January 2027. They cannot guarantee the provider's invoice. The two
caller ceilings are independent. Use 0–1 USD with up to six decimal
places and 0–20 whole Tavily credits. No exchange rate is assumed.

| Request                                                                               | Reservation per HTTP attempt                          |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| [Brave web search](https://brave.com/search/api/)                                     | 5,000 microdollars                                    |
| [Exa Contents](https://exa.ai/pricing), one URL, text only                            | 1,000 microdollars                                    |
| [Tavily basic search](https://docs.tavily.com/documentation/api-credits)              | 1 credit                                              |
| [Tavily basic extraction](https://docs.tavily.com/documentation/api-credits), one URL | 1 credit, conservatively rounding a single request up |

The server checks the actual endpoint and request shape before each
dispatch. A paid search must leave room for one read under the task
and account limits. The read reserves its own cost when dispatched. A
cache hit spends no task allowance. A dispatched attempt consumes its
entire bound even if it later fails, times out, costs less or is
cancelled. `remaining.usd_micros` uses millionths of a dollar.
`unknown_attempts` counts outstanding or unconfirmed charges,
including ordinary Brave searches. Keep estimated exposure separate
from reported usage. A report above the bound or a conflicting unit
suspends that route across restarts. If the response also names the
other unit, the saved attempt records `unit_conflict=true`. The
receipt preserves any recognized amount in the expected unit and flags
the uncertainty. The account keeps at least the larger of the estimate
and that amount.

Use a private local result directory with one owner and a Node build
with [built-in SQLite](https://nodejs.org/api/sqlite.html). On SQLite
3.51.3 and later the budget uses
[write-ahead logging](https://sqlite.org/wal.html) with a sync on each
commit. Older versions use a rollback journal. Both request
[`synchronous=EXTRA`](https://sqlite.org/pragma.html#pragma_synchronous).
Keep the database and its journal files together on local storage.
`research.sqlite` stores task fingerprints, single-use identifiers,
balances, route suspensions and UTC account totals. It stores no
queries, page text, URLs or keys. Each claim or reservation commits
before the corresponding paid work. SQLite locks are released before
network I/O. After committing, the server rechecks the elapsed
deadline, task lifetime and UTC day before dispatch. It refunds an
unsent hold if a limit expired and repeats admission under the new day
and month on a UTC rollover. Missing SQLite or an unavailable budget
ledger stops new dispatches. Task rows expire after 24 hours from the
initial start, even when evidence lasts longer. The next opening
prunes expired rows. The limit is 4,096 unexpired task rows, including
completed tasks and tasks refused after creation with no dispatch.
Account holds survive task expiry and result eviction through their
applicable UTC periods.

[Operator caps](configuration.md#spending-caps) still apply. Bounded
research checks outstanding holds and records charges per attempt,
including billed retries. With caps enabled, the shared spend ledger
also receives recognized amounts if SQLite settlement fails. It keeps
a separate subtotal of ordinary activity so a preset change counts
each report once. Bounded admission counts each search and read in the
UTC period when it starts, even if it remains in flight across a
reset. Ordinary reservations and pending jobs still count. The regular
ledger and status resource use the time the report is recorded, which
can follow a brief wait for the SQLite writer. A charge can appear in
a later day's total there, even when that day has room for new bounded
work. The regular ledger omits outstanding bounded holds. Account
limits retain six decimal places for either unit. Finer charges round
up to the next millionth in the budget ledger. Unknown amounts remain
reserved until the accounting period ends. Separate result directories
have independent ledgers. Do not duplicate a paid allowance across
services or rely on these checks to constrain another client using the
same credentials.

When a report contradicts a price, the server creates a private
`research-<account>.pending` file before publishing the charge in the
regular ledger. It removes its own file only after SQLite commits the
suspension. If it cannot create the file, it tries to commit the
suspension first. If the transaction fails without that marker, the
server tries to write `research-<account>.blocked`. Either file stops
bounded searches and reads on that account across restarts.

Preserve any remaining markers with the ledger. Stop bounded work and
reconcile the report, original hold and account totals before
operator-approved recovery. Ordinary tools enforce their regular caps.
The regular ledger and SQLite are separate writes. An interruption can
leave the regular ledger incomplete. If neither SQLite nor a marker
can record the contradiction, the original hold survives but recovery
may require the caller's receipt.

Before renewing prices, compare the linked provider terms with the
adapter payloads, update the date and bounds together in
`src/server/research_budget.ts`, and rerun the offline checks. Review
any suspended route and reconcile outstanding costs before an
operator-approved recovery. Restarting the server never clears a
suspension. Preserve the ledger and existing result files.
