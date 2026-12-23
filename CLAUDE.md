# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when
working with code in this repository.

## Orientation

`mcp-retriever` is a TypeScript MCP server, a maintained fork of
`spences10/mcp-omnisearch`, that fronts several web search, answer,
and page-extraction providers behind one tool set.
[AGENTS.md](AGENTS.md) owns working boundaries and the MCP/provider
invariants; [CONTRIBUTING.md](CONTRIBUTING.md) owns dependency
isolation and verification by change type. Read both before changing
behavior. This file adds the commands and the cross-file architecture.

`/opt/mcp-retriever` is the live PM2 checkout: `dist/` is the deployed
build, `.env` holds production keys, and `dist.bak-*` directories are
untracked rollback copies. Make changes in a worktree under
`/home/ubuntu/worktrees/`, commit them there, and merge the branch
into the one checked out here once its checks pass; the user has
approved both steps as standing practice. A merge is not a deployment:
building `dist/`, restarting PM2, and pushing each need a request.

## Commands

Toolchain: Node 22+, Corepack pnpm 11.9.0 (`packageManager`), and
Vite+ (`vp`), which owns formatting, lint, type checks, tests, and the
build through `vite.config.ts`. The lockfile is `pnpm-lock.yaml`;
`package-lock.json` is ignored. Never install with npm.

```bash
pnpm run check        # vp check: format, lint, types (non-fixing)
pnpm run check:fix    # vp check --fix; can change more than format
pnpm test             # vp test: every src/**/*.test.ts
pnpm run build        # vp pack: src/index.ts + src/guard.ts -> dist/
pnpm run test:smoke   # offline guard+proxy+stdio check; needs a build
```

One test file, or one test by name, through the local binary:

```bash
./node_modules/.bin/vitest run src/server/tools/web_search.test.ts
./node_modules/.bin/vitest run src/common/http.test.ts -t "rate limit"
```

`pnpm run` and `pnpm exec` can trigger an install when dependency
state differs. For read-only diagnostics call `./node_modules/.bin/vp`
and `./node_modules/.bin/vitest` directly. Install only in an isolated
checkout with a private store:

```bash
corepack pnpm install --frozen-lockfile --store-dir /path/to/private-store --package-import-method=copy
```

Checks by change type:

- Docs only: `./node_modules/.bin/vp fmt --check <changed.md>` and
  `git diff --check`. Markdown wraps at 70 columns.
- Shell: `shellcheck start-server.sh`; keep executable modes.
- Tool discovery:
  `node src/server/fixtures/evolution-discovery/capture.mjs` verifies
  the committed `tools/list` fixtures against a fresh build;
  `--update` recaptures them. `src/server/evolution_discovery.test.ts`
  and the `evolution_tools` snapshot compare against those fixtures,
  so any schema change needs both refreshed and reviewed.
- Docker launcher tests
  (`python3 -B -m unittest discover -s docker -p 'test_*.py' -v`) only
  when Docker is explicitly in scope. Production is native Node/PM2.
- `scripts/verify-live.mjs` and `scripts/eval-search.mjs --live` make
  paid provider calls and are never part of the default gate. The
  other `scripts/smoke-*.mjs` probes are offline.

Releases use changesets and ship `bundleDependencies` so the pnpm
patches reach npm consumers. Pack and publish only from a fresh
isolated checkout, never this one. `pnpm run sync-server-json` copies
the version into `server.json` for the MCP registry.

## Architecture

### Process topology

Three entry points, one per layer:

```
client -> dist/guard.js  (src/guard.ts)        Tailscale IP:8000
       -> mcp-proxy@6.7.3 (loopback :8002)     spawned by the guard
       -> dist/index.js  (src/index.ts, stdio)  tmcp server
```

- `start-server.sh` is what PM2 runs. It sources `.env`, refuses any
  legacy `OMNISEARCH_*` variable, maps `BRAVE_SEARCH_API_KEY` to
  `BRAVE_API_KEY`, takes the GitHub token from the file named by
  `RETRIEVER_GITHUB_ENV_FILE` (default `~/copilot-api/.env`) when it
  exists and from `.env` otherwise, requires an explicit `BIND_HOST`,
  un-exports every variable outside its `forwarded_variables` list,
  and `exec`s `node dist/guard.js`. A new runtime setting must be
  added to that list or it never reaches the server.
- `src/guard.ts` and `src/server/http_guard.ts` are the HTTP edge:
  Host/Origin allowlist, constant-time `X-API-Key` check before any
  body is buffered, routes limited to `POST /mcp` and `GET /ping` or
  `/ready`, body/connection/inflight/rate bounds, modern-envelope
  versus `MCP-Protocol-Version` consistency, and batch rejection. The
  guard spawns the pinned proxy (`--stateless --server stream`) and
  hands it the key as `MCP_PROXY_API_KEY` in the environment, never on
  argv.
- `src/index.ts` with arguments runs the CLI (`setup`, `keys`, `help`,
  `version`) and never starts a server. With none it loads the
  credentials file and only then imports the server. Order matters:
  `src/config/env.ts` captures `process.env` at import time, so
  anything that fills the environment must run before it is imported.
- `patches/` (tmcp, transport-stdio, mcp-proxy) are declared in
  `pnpm-workspace.yaml`. Transport tests depend on them, so a shared
  or hand-edited `node_modules` proves nothing.

### Server assembly (`src/server/create_server.ts`)

`create_server` wraps `server.receive` in `run_with_request_context`
(an AsyncLocalStorage store carrying the abort signal, an aggregate
response-byte budget, and an optional HTTP request budget), then runs
in order: `validate_config`, `configured_spend_caps`,
`initialize_providers`, `register_tools(groups)`, and `setup_handlers`
(resources `retriever://providers/status`,
`retriever://search/{provider}/info`, and
`skill://retriever-research/SKILL.md`). All logging goes to stderr;
stdout is the protocol.

### Tool layer (`src/server/tools/`)

Each tool module exports `initialize_*` (instantiate only providers
whose config is valid), `get_available*`, and `register_*`.
`tools/index.ts` holds the registration table and the
`available_providers` sets the status resource reports.
`src/server/capability_groups.ts` maps every tool name to its groups
(`RETRIEVER_TOOL_GROUPS` is `all`, `none`, or a list of `research`,
`media`, `business`, `automation`). A tool missing from `tool_groups`
is never registered; `result_read` needs no group.

`define_tool.ts` owns the per-call lifecycle so handlers stay thin:

- `define_presented_tool`: structured `{ ok, data | error }` envelope
  from `common/tool_output.ts`, the `response_mode` (`legacy`,
  `compact`, `full`) and `output_budget_bytes` controls from
  `common/presentation.ts`, spend-cap and cooldown assertions, timing,
  and provider health marking.
- `define_legacy_tool`: text-only envelope with `handle_large_result`.

Both take a `ToolContract` whose `category` and `provider` (fixed, or
derived from validated input) key health, cooldown, metrics, and spend
tracking. Descriptions live in `descriptions.ts`. Adding a tool
touches the module, `tool_groups`, the registration table,
`descriptions.ts`, `toolNames` in `scripts/smoke-mcp.mjs`, and the
discovery fixtures.

### Provider layer (`src/providers/{search,ai_response,processing}/`)

Providers implement `SearchProvider` or `ProcessingProvider` from
`common/types.ts` and read key, base URL, and timeout from
`config/env.ts`. The standard call path is `provider_json_request` in
`common/provider_request.ts`: `http_json` (bounded body read,
rate-limit and entitlement detection, optional in-process cache)
inside `retry_with_backoff`, a Valibot response schema through
`parse_provider_response`, `handle_provider_error` wrapping, and
`mark_response_cached` so replayed usage is not charged twice. Attach
provider usage and request ids with `set_response_metadata`; spend
caps and metrics read them from there.

Credit-consuming operations (Firecrawl crawl/scrape/extract/actions,
Exa deep research) pass `max_retries: 0`. The HTTP cache is opt-in per
call: `provider_json_request` defaults it on for idempotent lookups,
while the Firecrawl helpers in `common/firecrawl_utils.ts` default it
off and only scrape, search, and map opt in.

`common/search_operators.ts` parses `site:`, `before:`, `after:`,
`location:` and similar operators once. Each search provider decides
which to map onto native parameters and which stay in the query.

### Results and bounds (`src/common/`)

- `results.ts` turns anything over roughly 20k estimated tokens into a
  stored handle. `result_store.ts` writes private, gzip-framed,
  expiring files named by opaque UUID under `RETRIEVER_RESULT_DIR`,
  and the `result_read` tool pages them by line.
- `validation.ts` enforces public HTTP(S) URLs without credentials, at
  most 20 per request. This is syntactic; providers own DNS and
  redirect policy.
- `errors.ts` maps `ProviderError` into the public error kinds and
  sanitizes messages. Raw provider errors and secret-bearing URLs must
  not pass through.
- `spend_caps.ts`, `provider_cooldown.ts`, `provider_health.ts`, and
  `provider_metrics.ts` under `src/server/`, plus `http_cache.ts` in
  `src/common/`, are the operator controls behind
  `RETRIEVER_SPEND_CAPS`, `RETRIEVER_PROVIDER_COOLDOWN_MS`, and
  `RETRIEVER_HTTP_CACHE_*`.

### CLI and credentials (`src/cli/`, `src/config/credentials_file.ts`)

`setup` and `keys` write `~/.config/mcp-retriever/credentials.env`,
refusing a file readable by group or others. On a plain start the
server fills only the `LOADABLE_SETTINGS` names from it, and real
environment variables always win. `RETRIEVER_CREDENTIALS_FILE=none`
disables the file; the production launcher sets that by default so the
per-user file cannot add a provider the allowlist left out.

## Conventions

- ESM with NodeNext: relative imports carry a `.js` extension even
  from `.ts` files.
- snake_case for functions, variables, and file names; PascalCase for
  classes and types. Tabs, single quotes, 70-column width, trailing
  commas.
- Tool and provider schemas are Valibot with `v.description` on every
  input field; tmcp validates them at runtime, and the JSON schema
  clients see is the public contract.
- Tests sit beside their modules as `*.test.ts`, use fixture
  credentials with blocked networking, and the `*_audit.test.ts` files
  pin guard, proxy, stdio, and protocol behavior. Fixture directories
  under `src/**/fixtures` carry READMEs explaining their capture.
- The project was renamed from `mcp-omnisearch` in October 2026:
  `RETRIEVER_*` settings, `retriever://` resources, `_meta.retriever`,
  and the `/retriever/` public route. Historical docs keep the old
  names on purpose; do not rewrite dated evidence.
