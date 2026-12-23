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
(`RETRIEVER_HTTP_CACHE_BYTES=0`). The run's budgets are therefore its
real ceiling. It stops as soon as the reported spend reaches either
budget (ceilings 5 USD and 500 credits per run), bounds raw requests
with the same guard as `scripts/verify-live.mjs`, and records every
request in `requests.jsonl`. Providers that report no usage (Brave,
You.com) are bounded only by request count. Add `--fuse` to score the
fused `providers` list beside each single provider.
