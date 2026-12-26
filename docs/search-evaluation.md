# Search evaluation

`src/common/fixtures/eval-queries/manifest.json` holds 25 fixed
queries across docs, code, news and general topics, each with anchor
URLs or domains that count as correct. `scripts/eval-search.mjs`
scores a run per provider: hit@1, hit@5, mean reciprocal rank, latency
and provider-reported cost, overall and per category, as `report.json`
and `report.md` under the ignored `reports/eval/` directory.

```bash
# Offline: score a recorded run; no network.
node scripts/eval-search.mjs --input reports/eval/<run>/run.json

# Live: explicit flag, explicit per-run budgets, built server required.
node scripts/eval-search.mjs --live --providers tavily,exa \
  --budget-usd 0.50 --budget-credits 50 --env .env
```

Live mode calls `web_search` on `dist/index.js` through MCP, so
spending caps, cooldowns, metrics and request budgets apply as in
production, with two differences. The server starts with a fresh
result directory, so its spend ledger is empty:
`RETRIEVER_SPEND_CAPS`, passed through from the environment or the
credentials file, counts only this run's spend, not what the account
already spent this day or month. The HTTP cache is off
(`RETRIEVER_HTTP_CACHE_BYTES=0`). Before each search the evaluator
checks that the budget can cover all its providers. The request guard
reserves the full allowance before every actual attempt, including
retries. A failed or unpriced attempt keeps its allowance. The report
separates these reservations (`reserved`, including completed
attempts) from provider-reported totals (`spent`). A retained search
still counts, and scoring reads up to 512 local `result_read` pages to
recover its URLs. A larger result gives a scoring error without
releasing the reservation.

The limits of 5 USD and 500 credits per run assume the default search
options and these published rates. Recheck them before running with
different terms or an alternate build.

- [Tavily](https://docs.tavily.com/documentation/api-credits) basic
  search uses one credit.
- [Exa](https://exa.ai/pricing) auto search costs $0.007 for up to ten
  results plus $0.001 for each additional result requested.
- [Brave](https://brave.com/search/api/) and
  [You.com](https://you.com/pricing/web-search-apis) search each cost
  $0.005 per request.

The guard records requests in `requests.jsonl`. Add `--fuse` to score
the fused `providers` list beside each single provider.

## Offline routing comparison

Run `node scripts/eval-routing.mjs --synthetic` to compare manual
selection with a fixed category preference on the 25 queries. The
command writes JSON to stdout and makes no provider calls. A hit means
an anchor appeared in the first five URLs. It says nothing about the
quality of the page or the accuracy of a quotation.

For a recorded comparison, use
`node scripts/eval-routing.mjs --stdin < annotated-run.json`. Supply
`mode` (`recorded` or `synthetic`), `preferred` (ordered provider
names by category), and `records` in evaluation format. Each record
can include `attempts` and must include the same pre-request `context`
as its peers for that query. See the
[paired input examples](../src/common/eval_routing.test.ts).

- Set `objective` to the exact manifest query. Include `as_of_ms`,
  `timeout_ms`, `top_k`, `output_budget_bytes`, `budget` with `usd`
  and `credits_by_family`, and the `manual` provider. Set `override`
  to require one provider on both routes.
- Each entry in `providers` needs `configured`, `supports_request`,
  `family` and a `cost` upper bound with `usd` and `credits`. Include
  `age_ms` when imposing `max_age_ms` on cached results. Record active
  cooldown deadlines in `family_until_ms` and `endpoint_until_ms`. Use
  only information known before selection.
- Missing or skipped eligible captures exclude the query. Errors count
  as misses. Compare latency for failures and answers separately. The
  report distinguishes unknown usage from zero and keeps provider
  credit balances separate. Synthetic wins alone do not justify a
  change to live routing.
