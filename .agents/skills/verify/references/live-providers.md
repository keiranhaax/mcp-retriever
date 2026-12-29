# Real providers, only with a yes and a budget

Made-up answers show that your code fits the shape you believe in, not
that the provider still sends it. If the change depends on that, list
the live behavior under "Not checked" and name the calls and their
highest cost.

Run them only when Keiran has said yes to that budget for this change.
`RETRIEVER_LIVE_APPROVED=5` in `scripts/verify-live.mjs` is a switch,
not a yes: setting it yourself approves nothing.

- **`scripts/verify-live.mjs`** takes a built checkout, a credentials
  file, a plan with a cost for each case and a ledger, and never
  repeats a case. `docs/verification-node24-live.md` shows a run. It
  passes on no keys for GitHub and Linkup.
- **Search quality** has its own script, `scripts/eval-search.mjs`:
  see `docs/search-evaluation.md`.
- **Paid jobs:** never repeat a call that starts one.
