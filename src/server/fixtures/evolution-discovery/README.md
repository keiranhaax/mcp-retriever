# MCP discovery fixtures

The reviewed client-visible discovery state of four synthetic
configurations, in three layers:

- `all-providers.json`, `no-providers.json`, `no-github.json`,
  `tavily-only.json`: the P0 tools, captured from the built
  `dist/index.js` at `047a7e1e3fce8451753e0e8bcffef6dcd13b4554` with
  synthetic keys and separate temporary homes/results, without output
  schemas and without the optional fields added later. They are
  observed local MCP output, not fabricated schemas or live
  entitlement evidence.
- `../evolution-p1a`, `../evolution-p1b`, `../evolution-p4`
  `schema-additions.json`: the optional input fields each later phase
  added to P0 tools.
- `since-p0.json`, per profile: the server capabilities from
  `initialize`, every tool added since P0 in full (`search_and_read`,
  `web_search_fused`, `web_read`, `web_crawl`, `web_map` where the
  profile registers them), and the output schemas of P0 tools.

These profiles exercise the default catalog. The separate `bounded`
preset and its denial of direct unbudgeted calls are checked by
`src/server/capability_groups.test.ts` and
`scripts/smoke-tool-groups.mjs`. Its `research` tool is excluded from
all four default fixtures.

On 2026-10-19 the P0 files were amended by hand for provider-contract
updates: the Exa `lite` search type, the Firecrawl `developer`/`gov`
categories, the `context_answers` `ai_search` provider, the
`context_web_extract` `map` mode and search options, the
`context_news` tool, and the Context.dev `context` search/read
provider. On 2026-11-15 `capture.mjs --update` recaptured all layers
from a fresh build of `531dddd` plus the WS5 audit fixes; the P0 files
and phase additions came out unchanged and `since-p0.json` was added.

On 2026-12-24 the isolated evidence build based on `e883608`
recaptured the four P0 profiles with the optional local operations and
description changes on `result_read`. The `since-p0.json` layer adds
optional `retain` on `web_read` and `search_and_read` plus the three
optional inline receipt fields on the complete workflow variant. The
required fields and tool sets are unchanged.

On 2026-12-25 the isolated build based on `59420e6` added a `file`
choice and four optional fields to `github_search` in the all-provider
profile. In `since-p0.json`, every profile with `search_and_read`
gained an optional `usage_receipt` flag. Tool sets, required inputs
and output schemas stayed the same.

## Checking a build

Run from an approved isolated worktree after `vp pack`:

```bash
node src/server/fixtures/evolution-discovery/capture.mjs
node src/server/fixtures/evolution-discovery/capture.mjs --update
```

The default starts the built server once per profile and fails on any
difference from the reviewed layers: a tool added or removed, or any
change to a tool's schema, annotations, description or output schema,
to a reviewed optional field, or to the server capabilities. The
message names the profile, tool and JSON path. The expected tool set
is whatever the fixture files list; there are no hard-coded counts.

`--update` rewrites all layers from the build and formats them with
`vp fmt`: the P0 files (tools that are in them stay there), the values
of the fields each phase recorded (which fields belong to which phase
does not change), and `since-p0.json` (everything else). It refuses
when a reviewed field disappeared, became required, or differs between
profiles. Review every resulting diff before committing it.

The old phase flags `--p1a`, `--p1b`, `--workflow` and `--focused` now
run the same full verification; they still cannot be combined with
each other or with `--update`.

The script uses fixture credentials only, sets
`RETRIEVER_CREDENTIALS_FILE=none`, blocks child `fetch` and
`net.Socket.connect`, bounds output and RPC deadlines, and tears down
its own processes and result directories. This is a test harness, not
an OS network sandbox or Defuddle safety proof.

Direct tmcp stdio negotiates `2025-06-18` when the fixture requests
`2025-11-25`. Modern/legacy HTTP behavior is separately covered by
`scripts/smoke-mcp.mjs`. Do not infer direct stdio protocol support
from proxy discovery.

## Tests

`src/server/discovery_check.test.ts` runs the same checks
(`discovery_check.mjs`) against the source server in process, so
fixture drift fails before a build.
`src/server/evolution_discovery.test.ts` compares source-server
`tools/list` against the P0 layer and phase additions and checks
registration schemas using the installed `ValibotJsonSchemaAdapter`.
Cold-start cases reset the module graph. A separate characterization
test records stale singleton registration after in-process key
removal; this is a baseline gap, not desired reload behavior.
