# Benchmark: one MCP tool call through the production stack

This is the yardstick for the speed, memory and size work: one MCP
`tools/call` through the same three processes production runs, with
the real providers replaced by loopback fakes. It measures what this
repository and the proxy it ships cost per call, and nothing that a
provider's latency would drown out.

The numbers below are **provisional** (2026-12-07): they were taken on
the production host while other work was running (load average about 4
on 4 vCPUs). Take official numbers on a quiet host, interleaving the
builds to compare. Run-to-run spread is reported so a change can be
judged against the noise.

## Workload

What a user waits on is one `tools/call` through the production
topology:

```
client -> dist/guard.js (HTTP edge)
       -> mcp-proxy (loopback, spawned by the guard, stateless)
       -> dist/index.js (stdio server)
       -> provider (loopback fake)
```

The two most used tools are measured:

- `web_search` with `provider: "searxng"`. `SEARXNG_URL` points at a
  fake SearXNG that returns an 18-result JSON page (16.5 KB). The tool
  returns the default 10 results (about 16 KB over the wire).
- `web_extract` with `provider: "firecrawl"` (scrape).
  `FIRECRAWL_BASE_URL` points at a fake Firecrawl that returns a 155
  KB JSON body holding about 150 KB of markdown: headings, links, code
  fences, tables and non-ASCII text. The page is over the inline
  limit, so the tool stores it and returns a result handle (about 7
  KB: id, section index, preview). That exercises the result store.

Both fake bodies are generated once from a fixed seed, so every run
and every build sees the same bytes. All other providers get a fixture
key so the full 20-tool registry is built, as in production. Nothing
leaves the machine: before measuring, the script makes one call per
tool through a server whose `fetch` is fenced to loopback, and
requires that the fakes saw exactly those calls.

Every call uses a fresh query or URL, so no cache can answer it. The
guard's rate limit (600 per minute by default) is raised to one
million so the throughput phase is not throttled; every other setting
keeps its default.

## How to run

Use Node 26 and a built checkout (`./node_modules/.bin/vp pack`).

```bash
node scripts/bench-tool-call.mjs --json > result.json
node scripts/bench-tool-call.mjs --root /path/to/other/checkout --json
```

The JSON goes to stdout (with `--json`) and a human summary to stderr.
Options:

| Option                     | Default | Meaning                                        |
| -------------------------- | ------- | ---------------------------------------------- |
| `--root <dir>`             | this    | checkout whose `dist/` and `node_modules/` run |
| `--iterations <n>`         | 200     | measured calls per tool and phase              |
| `--warmup <n>`             | 30      | discarded calls per tool                       |
| `--concurrency <n>`        | 8       | concurrency of the throughput phase            |
| `--tools <list>`           | both    | `web_search`, `web_extract`                    |
| `--layer <name>`           | `full`  | `full`, `proxy`, `stdio`, `fake` (see below)   |
| `--protocol <name>`        | legacy  | `legacy` (2025-11-25) or `modern` (2026-07-28) |
| `--cold-runs <n>`          | 5       | cold starts to time per kind (0 skips)         |
| `--cpu-prof-dir <dir>`     | off     | write V8 CPU profiles; numbers are not valid   |
| `--cpu-prof-interval <us>` | 500     | profile sampling interval in microseconds      |

The script starts the guard itself with fixture credentials, a
temporary `HOME` and result directory, loopback ports it found unused,
and a random API key that exists only in its memory. It stops every
process group it started and removes its temporary files when it ends,
also on failure and on SIGINT or SIGTERM. Linux only: CPU time and
memory come from `/proc`.

### What is measured

Per tool, after the warmup:

- **Latency** at concurrency 1: p50, p95, p99 (nearest rank) of the
  time from writing the request to reading the last response byte.
- **Throughput** at the chosen concurrency (closed loop, same number
  of calls), with its own latency percentiles.
- **CPU per call**: utime plus stime from `/proc/<pid>/stat` for the
  guard, the proxy and the stdio server, read before and after each
  phase and divided by the calls. The clock ticks at 10 ms, so a phase
  of 200 calls resolves to about 0.05 ms per call. Native threads
  (garbage collection, the libuv pool) are included.
- **Peak RSS** (`VmHWM`) of each process at the end.
- **Cold start**: guard spawn until `/ready` answers 200, and a bare
  `node dist/index.js` over stdio until the first `tools/list`
  response (after `initialize`). Each is timed `--cold-runs` times.

The headline pair for the speed work is the geometric mean of the two
tools' p50 at concurrency 1, and the CPU milliseconds per call (mean
of the two tools, summed over the three processes).

The result directory is emptied before each phase. The result store
rescans its directory on every write, so without this the cost of
`web_extract` would depend on how many earlier runs left files behind.
Within a phase the store still grows, from about 30 files at the first
measured call to about 230 at the last (mean about 130).

### Layers

`--layer` moves the client closer to the provider, so the cost of a
layer is the difference between two runs: `full` (guard, proxy,
server), `proxy` (proxy, server; no guard), `stdio` (the server over a
pipe) and `fake` (the client straight to the fake: the loopback
floor).

### Profiles

`--cpu-prof-dir <dir>` starts every process with `--cpu-prof` (and a
SIGTERM handler so the profile is written). Profiling adds overhead,
so use it to find where time goes and never for the numbers. Each
phase records `window_us`, its start and end on the clock V8 stamps
samples with (`process.hrtime`, microseconds), so a profile can be cut
down to one phase. `meta.pids` maps profile files
(`CPU.<date>.<pid>...`) to roles. The V8 line numbers are positions in
`dist/`; the source maps next to it map them back to `src/`.

## Machine

| Item     | Value                                                    |
| -------- | -------------------------------------------------------- |
| Host     | Oracle Cloud VM, ARM64 (Neoverse-N1), 4 vCPU, 23 GiB RAM |
| OS       | Ubuntu 24.04, Linux 7.0.0-1013-oracle                    |
| Node     | v26.13.0 (production)                                    |
| Build    | `vp pack` of commit 5573d70, 1.69 MB `dist/` with maps   |
| Load     | 1-minute load average 3.8 to 5.4 during the runs         |
| Protocol | legacy `2025-11-25`, stateless proxy                     |

## Provisional numbers, 2026-12-07

Six runs of the same code (three of this worktree, three of the
separate baseline worktree, interleaved), default options. Each cell
is the median of the six with the range in brackets; the individual
runs come first.

| Run                 | Load | web_search p50 | web_extract p50 | Geomean p50 | CPU per call | search c=8 | extract c=8 |
| ------------------- | ---- | -------------- | --------------- | ----------- | ------------ | ---------- | ----------- |
| this worktree 1     | 3.81 | 5.766 ms       | 12.099 ms       | 8.352 ms    | 9.875 ms     | 398.1/s    | 93.9/s      |
| this worktree 2     | 4.07 | 5.569 ms       | 13.363 ms       | 8.627 ms    | 9.975 ms     | 394.8/s    | 101.4/s     |
| this worktree 3     | 5.18 | 8.237 ms       | 12.662 ms       | 10.213 ms   | 10.225 ms    | 306.9/s    | 99.7/s      |
| baseline worktree 1 | 4.57 | 5.889 ms       | 11.432 ms       | 8.205 ms    | 9.9 ms       | 417.4/s    | 111.8/s     |
| baseline worktree 2 | 3.99 | 6.245 ms       | 12.742 ms       | 8.92 ms     | 9.925 ms     | 278.2/s    | 70.4/s      |
| baseline worktree 3 | 5.38 | 5.294 ms       | 11.402 ms       | 7.769 ms    | 9.625 ms     | 405/s      | 124.1/s     |

| Metric                   | web_search            | web_extract            |
| ------------------------ | --------------------- | ---------------------- |
| c=1 p50 (ms)             | 5.83 [5.29 to 8.24]   | 12.38 [11.40 to 13.36] |
| c=1 p95 (ms)             | 10.88 [8.94 to 16.62] | 17.96 [15.17 to 25.70] |
| c=1 p99 (ms)             | 17.46 [9.95 to 28.07] | 25.62 [19.09 to 33.89] |
| c=8 throughput (calls/s) | 397 [278 to 417]      | 101 [70 to 124]        |
| c=8 p50 (ms)             | 18.3 [17.4 to 23.2]   | 76.0 [64.0 to 99.8]    |
| CPU per call, total (ms) | 6.72 [6.30 to 7.40]   | 13.03 [12.90 to 13.35] |
| of which guard           | 1.27                  | 1.05                   |
| of which proxy           | 3.00                  | 2.55                   |
| of which stdio server    | 2.48                  | 9.45                   |
| Response size (bytes)    | 16,493                | 7,075                  |

| Headline (c=1)                 | Median [range]          |
| ------------------------------ | ----------------------- |
| Geometric mean of the two p50s | 8.49 ms [7.77 to 10.21] |
| CPU per call, mean of the two  | 9.91 ms [9.63 to 10.22] |

| Peak RSS | guard      | proxy         | stdio server  |
| -------- | ---------- | ------------- | ------------- |
| MB       | 78 [78-79] | 227 [224-229] | 253 [248-262] |

| Cold start                                 | Median [range]       |
| ------------------------------------------ | -------------------- |
| Guard spawn to `/ready` 200                | 884 ms [827 to 1102] |
| Proxy (no guard) spawn to `/ready` 200     | 654 ms [623 to 777]  |
| `node dist/index.js` to first `tools/list` | 182 ms [161 to 215]  |

Reading the spread: CPU per call is stable (3 to 18 percent between
runs, the larger figures at the 0.05 ms tick), memory is stable (1 to
5 percent), latency is not (the same code gave p50 5.3 to 8.2 ms for
`web_search` because the host was busy). Latency differences below
about 30 percent need interleaved runs on a quiet host to mean
anything; CPU differences above about 5 percent are usable already.

### Where the wall time goes (c=1, p50)

Three interleaved rounds of `--layer fake`, `stdio`, `proxy` and
`full`; each layer's cost is its run minus the next shallower one, and
the median of the three rounds is shown.

| Layer                                       | web_search | web_extract |
| ------------------------------------------- | ---------- | ----------- |
| Client to fake provider and back (floor)    | 0.42 ms    | 0.53 ms     |
| Stdio server itself (our code and its deps) | 1.39 ms    | 8.15 ms     |
| Proxy (`mcp-proxy`, stateless)              | 2.81 ms    | 2.37 ms     |
| Guard                                       | 0.79 ms    | 1.32 ms     |
| Whole stack                                 | 4.93 ms    | 11.75 ms    |

The guard difference is the noisiest (rounds ranged from about 0 to
1.5 ms); its CPU cost (1.0 to 1.3 ms per call) is the steadier figure.
The stack's CPU per call splits the same way: the proxy and the guard
together cost 4.3 of the 6.7 ms for `web_search` (63 percent) and 3.6
of the 13.0 ms for `web_extract` (28 percent).

### Where the stdio server's time goes

CPU profiles of all three processes under the benchmark load (three
profiled runs, 600 calls per tool and process, c=1 window only). The
shares are of the main thread's busy time; the milliseconds scale each
share to the wall time of the stdio server above.

| Cost in the server                              | web_search    | web_extract   |
| ----------------------------------------------- | ------------- | ------------- |
| Output shaping (`present_result`, `results.ts`) | 7% (0.10 ms)  | 37% (3.00 ms) |
| Result storage (`result_store.ts`)              | 0%            | 32% (2.62 ms) |
| MCP protocol (tmcp, stdio transport, JSON-RPC)  | 26% (0.36 ms) | 8% (0.62 ms)  |
| Provider HTTP plumbing (fetch, slots, retry)    | 19% (0.26 ms) | 7% (0.60 ms)  |
| Provider-response parsing and validation        | 6% (0.09 ms)  | 2% (0.20 ms)  |
| Provider code, tool lifecycle                   | 8% (0.11 ms)  | 2% (0.18 ms)  |
| Runtime (GC, event loop, native)                | 33% (0.46 ms) | 11% (0.93 ms) |

Two measured facts matter more than the percentages:

- The result store lists and `stat`s every stored file twice on every
  write (`cleanup_expired_results` and `prune_to_fit`). Server CPU per
  `web_extract` call, measured with N files already stored: 10.2 ms at
  0, 12.8 ms at 300, 20.8 ms at 1000, 41.9 ms at 3000, about 10
  microseconds per stored file per call. The benchmark averages about
  130 files; the production result directory held 2 files on
  2026-12-07, so production does not pay this today.
- The proxy and guard are mostly dependency and runtime code. The
  guard's own source is under 10 percent of its busy time. The proxy's
  busy time for `web_search` is about 20 percent `zod`, 23 percent MCP
  SDK and `mcp-proxy` code, and 57 percent Node runtime work (sockets,
  streams, UTF-8, GC) that they drive; stateless mode builds a new SDK
  server and its schemas for every request.

## Caveats

- The client, the fakes and the three processes share the same four
  vCPUs, and other work was running. Latency percentiles carry that
  noise; CPU per call carries much less.
- `web_extract` throughput at c=8 (about 100 calls/s) is the stdio
  server's single thread (9 to 10 ms of CPU per call), not the client.
- The fakes answer in microseconds, so provider latency is absent by
  design. Real provider time adds to every number here.
- One stdio server, one proxy and one guard are measured; production
  clients that reuse sessions or batch are not modelled.
- Profile milliseconds are main-thread busy time under profiling,
  which adds overhead (the server's sampled busy time per call is
  about 40 percent above its unprofiled CPU time), so read them as
  shares, not as the CPU figures above.
