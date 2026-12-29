# Production deployment: MCP 2026-07-28 via pinned proxy (Path A)

This runbook describes the native guard/proxy topology and records
historical reliability-candidate verification. It is not proof of the
currently deployed revision. Recheck Git, generated artifacts, process
ownership, and endpoints separately before a cutover. See
[the agent handoff](agent-handoff.md) for documentation reconciliation
and [the transport ADR](architecture-decision-mcp-2026-07-28.md) for
historical architecture evidence.

The project was renamed from `mcp-omnisearch` to `mcp-retriever` in
October 2026: PM2 process `mcp-retriever` in `/opt/mcp-retriever`,
`RETRIEVER_*` environment variables, `retriever://` resources,
`_meta.retriever`, and the public `/retriever/` route. The launcher
refuses to start while any legacy `OMNISEARCH_*` variable is set.
Historical sections and linked evidence records keep the names in use
when they were written.

The selected deployment is native Node/PM2. Docker is outside this
path unless separately requested; historical Docker verification gaps
are not native-deployment blockers.

The candidate was exercised on Node.js 22.23.2 with Corepack pnpm
11.9.0. The table below describes the original deployment baseline.

## Versions

| Component                                 | Version  |
| ----------------------------------------- | -------- |
| Node.js                                   | v22.23.1 |
| pnpm (Corepack, repo `packageManager`)    | 11.9.0   |
| mcp-proxy (project-local, exact pin)      | 6.7.3    |
| `@modelcontextprotocol/*` (via mcp-proxy) | ^2.0.0   |
| Valibot                                   | ^1.4.2   |
| tmcp (stdio registration layer)           | ^1.19.4  |

The global `mcp-proxy@6.4.4` installation is deliberately left
untouched as the rollback runtime; production no longer executes it.

## Topology

```
client
  -> http_guard (100.84.79.102:8000)      # src/guard.ts, dist/guard.js
  -> mcp-proxy@6.7.3 (127.0.0.1:8002)     # loopback only, spawned child
  -> node dist/index.js (stdio)           # tmcp registration layer
```

The native PM2 entry defaults to `RETRIEVER_TOOL_GROUPS=daily` for up
to twelve tools. The launcher loads the project `.env` after the PM2
environment, so setting `RETRIEVER_TOOL_GROUPS=daily_bounded` there
adds `research` to the daily catalog on restart when its providers are
configured. Other launch methods still default to all configured
groups. See the
[startup presets](focused-tools-and-groups.md#startup-capability-selection).

PM2 manages exactly one foreground process (`start-server.sh` ->
`node ./dist/guard.js`); the guard spawns the proxy, which spawns the
stdio server, and signals propagate down the chain.

## Protocol support

- Modern `2026-07-28`: full envelope validation
  (`io.modelcontextprotocol/protocolVersion`,
  `io.modelcontextprotocol/clientInfo`, and
  `io.modelcontextprotocol/clientCapabilities` in `params._meta`),
  `MCP-Protocol-Version` and `Mcp-Method` headers required.
- Legacy `2025-11-25`: stateless streamable HTTP on `/mcp`, no session
  headers, no envelope required. This is what Hermes and the other
  local clients speak.
- `/sse` is retired (404). All known clients already use `/mcp`.

## Edge policy (enforced by the guard)

- `Host` allowlist: `100.84.79.102:8000` (direct Tailscale) and
  `mcp.keiranh.cloud` (via Caddy). Anything else: 403. Userinfo or
  malformed Host: 403 (never 500).
- `Origin`: validated against the same allowlist when present; absent
  Origin (non-browser clients) is allowed. No CORS headers are ever
  emitted.
- An explicit default port in the allowlist matches a client that
  sends it, including HTTP port 80 and HTTPS Origin port 443. For
  clients that omit the port, list the bare host.
- Routes: `POST /mcp`, `GET /ping` and `GET /ready` only. Everything
  else 404/405. `/ready` is the proxy's readiness check, which pings
  the stdio server. A query string on the two health routes is
  ignored: the guard forwards the path alone, because the proxy
  matches those routes exactly.
- Body: 4 MiB pre-dispatch bound (declared and chunked), 30 s intake
  deadline; the proxy enforces the same bound again downstream. Slow
  uploads receive 408 before their socket closes. The health routes
  cannot carry a body. JSON-RPC batches are rejected before
  forwarding.
- Connections: request headers must arrive within 15 s; a silent or
  slow-header peer then gets 408 and its socket is destroyed, and a
  malformed request gets 400 and the same. There is no total request
  deadline, so long tool responses keep streaming. After an
  authenticated `/mcp` response an idle connection stays open for 125
  s (`Keep-Alive: timeout=125`), longer than Caddy's two-minute
  upstream pool, so Caddy never reuses a connection the guard is
  closing. Guard rejections and health responses close the connection,
  so unauthenticated peers cannot hold idle slots. Hop-by-hop headers
  from the proxy (`Connection`, `Keep-Alive`, `Transfer-Encoding`,
  `Upgrade`, `Proxy-Authenticate` and any named in `Connection`) are
  not passed on.
- Global bounds: 256 connections, 16 concurrent work requests and 600
  work requests per 60-second window by default. These are shared
  instance-wide limits, not per-client quotas. Rate and concurrency
  rejection returns 429 with `Retry-After`; raw connection overflow
  closes excess sockets. Each kind of traffic has its own rate lane in
  the same window, so one cannot exhaust another: authenticated work
  (`GUARD_RATE_LIMIT_REQUESTS`), rejected requests (the same count),
  and health probes, cancellations and listen streams (at most 120
  each). Health probes and cancellations also have 4 concurrent slots
  each.
- Work slots: the default of 16 is the stdio server's
  `RETRIEVER_MAX_INFLIGHT` (default 16), and follows it when that is
  set. Keep `GUARD_MAX_INFLIGHT_REQUESTS` no higher than
  `RETRIEVER_MAX_INFLIGHT`: requests above the stdio limit pass the
  guard only to get a JSON-RPC "Server busy" error instead of a 429
  with `Retry-After`.
- Saturation: while every work slot is taken (or the work rate is
  spent), only a small `notifications/cancelled` (8 KiB, read within 1
  s) is forwarded. Anything else gets 429 with `Retry-After: 1`,
  whatever its size or upload speed; a declared length above 8 KiB is
  refused before any body is read.
- Listen streams: a modern `subscriptions/listen` request (by its
  `Mcp-Method` header) holds one of `GUARD_MAX_LISTEN_STREAMS` (4)
  slots for as long as the stream is open, never a work slot. The
  guard spends the listen rate before it reads the body and reads that
  body under the control bounds (8 KiB, within 1 s): a larger body
  gets 413, a slower one 408. A listen header on any other method is
  refused with 400. The server's tool and resource lists are fixed at
  startup, so it does not advertise `listChanged` for either.
- `#2589` guard: a modern envelope without `MCP-Protocol-Version` gets
  400 with JSON-RPC `-32020`; legacy no-envelope requests pass.
- The candidate authenticates `X-API-Key` in constant time in the
  guard before buffering MCP bodies, and again in the proxy. The
  launcher passes `MCP_API_KEY` to the proxy as `MCP_PROXY_API_KEY` in
  its environment, not on the command line. The existing Caddy
  Bearer-to-key translation is unchanged. Do not log either header.
  Neither `MCP_API_KEY` nor any `GUARD_*` setting reaches the proxy or
  the stdio server, and the stdio server removes `MCP_PROXY_API_KEY`
  (and `MCP_API_KEY`, should it be present) from its environment
  before any server code loads.

## Ingress paths

- Direct Tailscale: `http://100.84.79.102:8000/mcp`
- Public: `https://mcp.keiranh.cloud/retriever/mcp` (Caddy
  `handle_path /retriever/*`, 4 MB `request_body`, Bearer translation,
  `flush_interval -1` for SSE)

## Configuration

`start-server.sh` sources `.env` in place, withdraws every exported
variable and function that is not on its allowlist, and `exec`s node
on `dist/guard.js`. Values reach the guard only through its
environment, never through any process's arguments. Bash adds `SHLVL`
itself; an inherited environment entry whose name is not a valid shell
identifier cannot be withdrawn by bash and reaches the guard, which
drops it before it starts the proxy and the stdio server.

The launcher runs `RETRIEVER_NODE_BIN` when it is set (in `.env` or
the PM2 environment), otherwise the first `node` on `PATH`. It refuses
a runtime older than Node.js 22 and logs the one it chose, for example
`start-server: Node.js v26.13.0 at /usr/local/bin/node`. Pin it in
production rather than relying on PM2's `PATH`. The guard starts the
proxy and the stdio server with the same binary. The stdio server then
logs one identity line, for example
`mcp-retriever 0.0.25 (commit 531dddd) on Node.js v26.13.0, running on stdio`.
The version and commit are embedded by `vp pack`, so a `dist/` built
from older source reports its own version even after `package.json`
changes; `-dirty` marks a build from modified tracked files, and the
commit is `unknown` without Git (for example in the Docker build).

`vp pack` splits the guard into `dist/guard.js` and chunks whose names
carry a content hash (the guard loads its HTTP code after it has
spawned the proxy), so replace `dist/` as a whole: a `guard.js` copied
alone from another build stops at start-up with
`guard: Cannot find module ...`.

The launcher reads an external GitHub token file only when
`RETRIEVER_GITHUB_ENV_FILE` is set in the launcher environment. Set it
before rollout if the server relied on the previous implicit shared
file. A missing named file stops startup. The launcher checks
`GH_TOKEN`, `GITHUB_TOKEN` and `GITHUB_API_KEY` in that order. A token
from the file takes precedence over the project `.env`. Without one,
the launcher uses its environment after loading the project `.env`.
Token rotation takes effect on restart.

Before spawning the proxy, the guard fails with
`guard: upstream port 127.0.0.1:8002 is already in use; ...` when
something already listens there, typically an orphaned proxy. It then
waits up to 15 s for the proxy's `/ready` to answer 200 before it
opens the public socket; a bare TCP accept does not count.

Guard settings:

| Variable              | Default                              | Purpose                        |
| --------------------- | ------------------------------------ | ------------------------------ |
| `GUARD_LISTEN_HOST`   | `$BIND_HOST`                         | Public socket bind             |
| `GUARD_LISTEN_PORT`   | `$PORT`                              | Public socket port             |
| `GUARD_ALLOWED_HOSTS` | `$BIND_HOST:$PORT,mcp.keiranh.cloud` | Host/Origin allowlist          |
| `GUARD_UPSTREAM_PORT` | `8002`                               | Loopback proxy port            |
| `GUARD_PUBLIC_HOSTS`  | `mcp.keiranh.cloud`                  | TLS hostname(s) Caddy forwards |

The launcher fails closed on a wildcard `BIND_HOST` (the guard needs
an explicit address to build the allowlist).

The launcher also passes `RETRIEVER_CREDENTIALS_FILE=none` unless
`.env` sets that variable; the Docker launcher (`docker/start.py`)
does the same, and passes the same provider and `RETRIEVER_*` settings
as `start-server.sh` (`docker/test_start.py` fails when the two lists
drift). The stdio server would otherwise fill unset provider settings
from the per-user file that `mcp-retriever setup` writes
(`~/.config/mcp-retriever/credentials.env`), which could enable a
provider the allowlist left out. Set it to a path only when this
deployment should read that file. Like `start-server.sh`, the Docker
launcher passes `BRAVE_SEARCH_API_KEY` as `BRAVE_API_KEY` when
`BRAVE_API_KEY` is unset. `docker-compose.yml` keeps the result store
and the spend ledger in the named volume `retriever-results` at
`/var/lib/mcp-retriever/results`, and sets `RETRIEVER_RESULT_DIR` to
that path over any `.env` value.

Candidate controls, positive integers unless noted, and passed through
the launcher allowlist:

- `GUARD_MAX_BODY_BYTES`: 4194304.
- `GUARD_BODY_READ_TIMEOUT_MS`: 30000.
- `GUARD_MAX_CONNECTIONS`: 256.
- `GUARD_MAX_INFLIGHT_REQUESTS`: `RETRIEVER_MAX_INFLIGHT`, else 16.
- `GUARD_MAX_LISTEN_STREAMS`: 4.
- `GUARD_RATE_LIMIT_REQUESTS`: 600.
- `GUARD_RATE_LIMIT_WINDOW_MS`: 60000.
- `GUARD_MAX_TREE_RSS_MB`: 1024 from `start-server.sh`; `0` (or unset,
  when the guard is started by hand) turns it off, and a value that is
  not a whole number up to 1048576 stops the guard at start. On Linux
  the guard sums the resident memory of itself, the proxy and the
  stdio server from `/proc` every 30 s once the proxy is ready. After
  two consecutive samples above the limit it logs one line, shuts the
  tree down and exits 1, so PM2 restarts it. PM2's
  `max_memory_restart` (512M) sees only the guard.

A Brave key pool rotates the key the server receives (`BRAVE_API_KEY`)
by one position per start: the first of `BRAVE_API_KEYS`,
`BRAVE_API_KEYS_FILE`, `BRAVE_SEARCH_API_KEYS` and
`BRAVE_SEARCH_API_KEYS_FILE` that is set, as a comma-separated list or
a file with one key per line (blank lines and `#` comments ignored). A
pool takes precedence over a single `BRAVE_API_KEY` or
`BRAVE_SEARCH_API_KEY`. The position is kept in
`${XDG_STATE_HOME:-$HOME/.local/state}/mcp-retriever` (mode 0700). A
configured pool file that is missing stops the launcher. Without a
pool nothing changes and no state is written. The pool variables
themselves never reach the server.

`pnpm-workspace.yaml` declares patches for `mcp-proxy@6.7.3`,
`@tmcp/transport-stdio@0.4.3`, and `tmcp@1.19.4`; their hashes and
package snapshots are locked. The proxy patch covers source and the
published runtime bundle. A fresh frozen install must pass the
transport tests, not rely on a previously edited `node_modules`.

Legacy HTTP disconnects do not mean explicit cancellation. A
`notifications/cancelled` request is routed only to an unambiguous
in-flight ID under the same API key. Concurrent ID collisions are
ignored rather than cancelling an arbitrary caller; a shared key is
one security principal, not per-client isolation. Custom-auth
stateless cancellation is intentionally not routed by this patch.
Modern subscriptions acquire upstream leases only after SDK validation
succeeds. Stdio forwards cancellation into provider requests.

## Verification commands

Run these in the isolated candidate worktree, never the live checkout:

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm run check
corepack pnpm test
corepack pnpm run build
node src/server/fixtures/evolution-discovery/capture.mjs
corepack pnpm run test:smoke
python3 -B -m unittest discover -s docker -p 'test_*.py' -v
shellcheck start-server.sh brave-key-rotation.sh
git diff --check
```

The smoke script starts and tears down its own loopback-only guard,
proxy, and stdio server using random unused ports, a temporary home
and result store, fixture credentials, and blocked provider fetches.
It checks ping, readiness, authentication, Host/Origin/routes, both
protocol eras, 20 tools with all fixture providers enabled, modern
discovery, resource-template reads, lossless UTF-8 pagination,
envelope/header mismatch rejection, batch rejection, and
invalid-budget rejection. No provider job is created. Real configured
deployments may expose fewer tools; fixture discovery is not a
live-provider entitlement test.

The Docker launcher/Compose tests do not require a daemon. Image build
and real MCPO runtime checks are separate gates and remain unverified
when Docker is unavailable; do not start a system daemon just to make
this check pass:

```bash
docker build --check .
```

Read-only production health probes (not deployment authorization).
Probe `/ready`: it is the only route that reaches the stdio server,
and answers 200 with `{"status":"ready"}` when the proxy's ping to the
server succeeds, otherwise 503 with `{"status":"unavailable"}`.
`/ping` gets `pong` from the proxy alone, so it shows the guard and
the proxy are up, not the server.

```bash
curl --max-time 10 -fsS http://100.84.79.102:8000/ready
curl --max-time 10 -fsS https://mcp.keiranh.cloud/retriever/ready
```

Before and after isolated checks, compare the exact PM2 process PID,
restart count, production source/build hashes, listeners, and result
file metadata. Never print raw `pm2 jlist`, environments, or
credential configuration. Capture only the relevant non-secret fields.

## Isolated verification snapshot (2026-09-06)

At the time of this verification, the reliability candidate was
uncommitted and **not deployed**. The results below are historical,
not a statement about the current checkout or running process.

- Fresh registry install into an empty private pnpm store: passed; all
  three dependency patches applied without manual edits.
- Final clean-copy frozen install, formatting, lint, and types:
  passed.
- Vitest: 477 tests passed across 46 files.
- Build and isolated MCP smoke: passed, 10 smoke groups.
- Docker launcher/Compose: 9 tests passed; ShellCheck and diff checks
  passed. `pnpm audit` reported zero advisories.
- Production guard PID 3153 and proxy PID 3189 remained unchanged,
  with zero PM2 restarts. Source/build hashes and metadata for the 12
  stored production results were unchanged across final verification.
  Direct and public `/ping` both returned `pong`.

At this initial snapshot, Docker image/runtime, Node.js 24, and live
provider behavior were unverified. Node 24 and selected live checks
were subsequently exercised in the separately approved follow-up
below. Docker still requires a daemon. No deployment, commits, or
pushes were performed.

`pnpm store status` reported modified cached dependencies. The shared
store was not repaired or purged. Verification used a separately
created private store with `--package-import-method=copy`; use the
same fresh-store isolation for release preparation rather than
trusting a pre-existing manually edited dependency tree.

## Node 24 and live-provider follow-up

The separately approved Node 24.20.0 check passed the frozen install,
lint/types, all 477 tests, build, and 10 offline MCP smoke groups.
Selected live-provider checks also ran against the isolated candidate.
See [Node 24 and live-provider evidence](verification-node24-live.md)
for exact coverage, cancellation-status caveats, skipped unbounded
operations, and incomplete final billing attribution. This follow-up
does not deploy the candidate or establish Docker runtime behavior.
Docker verification is relevant only if that deployment path is
separately requested.

## Cutover and rollback boundary

No cutover, restart, commit, or merge is included in isolated
verification. Before separately approved deployment, preserve and
verify the current launcher, frozen dependency tree, source/build
artifacts, and configuration privately; establish a restore point for
that actual release. Never overwrite a dirty production checkout.

The rollback below is the **historical 2026-08 protocol migration**,
not a current reliability-release rollback. Do not execute it blindly.

## Rollback

The release commit is `21dd09d` on
`feature/omnisearch-mcp-2026-07-28`; the pre-upgrade baseline is
`e33186d` (`keiran/production-fork-baseline-20260717`).

```bash
cd /opt/mcp-omnisearch
git checkout keiran/production-fork-baseline-20260717
corepack pnpm install --frozen-lockfile
corepack pnpm run build
pm2 restart mcp-omnisearch
```

The baseline launcher uses the global `mcp-proxy@6.4.4`, which was
never modified. If the global binary itself is ever damaged, offline
restore material lives in
`~/backups/mcp-proxy-6.4.4-rollback-20260815T020944Z/` (tarball with
verified sha512 integrity plus `ROLLBACK.md` with a rehearsed
restore).

## Fork metadata policy

The fork is published to npm as `mcp-retriever` and listed in the MCP
registry as `io.github.keiranhaax/mcp-retriever`; the first release
under this name was `0.0.24` on 2026-10-06. `package.json` owns the
version. `pnpm run sync-server-json` copies it into `server.json`
before `mcp-publisher publish`, and `vp check --fix server.json`
restores the tab indentation afterwards; `websiteUrl` and other
registry fields are maintained by hand.

Publishing a version and deploying it here are separate events. Pack
and test release tarballs in an isolated checkout as described in the
contributor guide, never from this live service checkout, and follow
the staging and rollback procedure above when the running server is
updated.
