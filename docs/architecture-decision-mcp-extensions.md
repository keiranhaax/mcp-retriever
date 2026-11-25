# Architecture decision: Skills over MCP, Tasks and Elicitation

- Date: 2026-11-25
- Status: proposed, for Keiran to approve or decline
- Builds on:
  [the 2026-07-28 transport decision](architecture-decision-mcp-2026-07-28.md)
  (Path A, August 2026), which stays as it is

## Context

On 2026-11-24 Anthropic announced Skills over MCP as a public beta in
Claude and Claude Code, and Tasks and Elicitation as generally
available. Claude Code on the production host (2.1.331) can use all
three. The server is the missing half.

This branch already ships what the current stack can carry: the usage
guide as the resource `skill://retriever-research/SKILL.md`, and
server instructions that point at it. The proxy patch now forwards
those instructions, so HTTP clients behind the guard receive them in
`initialize` and `server/discover`. A plain resource is not a skill: a
host must not treat a resource as a skill because of its URI scheme
alone.

This record answers what real Skills, Tasks and Elicitation would
need, what the stack can carry, and what to do.

## Requirements

### Skills extension

From modelcontextprotocol.io/extensions/skills/overview (read
2026-11-25):

- The server declares `resources` and
  `extensions["io.modelcontextprotocol/skills"]` in `server/discover`,
  and then MUST implement `skills/list` and `skills/get`. Skill files
  are served through `resources/read`. Clients call the skills methods
  only after they see the declaration.
- Entries keep the frontmatter unchanged and carry a complete manifest
  (URI, SHA-256 digest and size of every file) computed from the bytes
  served. `skills/get` must answer for every served skill, listed or
  not; an unknown URI is `-32602`.
- At most 512 files or 16 MiB per skill. The directory name equals the
  skill's `name`. The guide is one 113-line file, far inside this.

### Tasks extension

From modelcontextprotocol.io/extensions/tasks/overview and
code.claude.com/docs/en/mcp (read 2026-11-25):

- The client puts `io.modelcontextprotocol/tasks` in the per-request
  client capabilities in `_meta`, and the server advertises the same
  extension in `server/discover`. A server returns a task only to a
  request that declared it; otherwise Claude Code reports
  `Unsupported result type 'task' for tools/call`.
- The `tools/call` answer is `resultType: "task"` with a `taskId` (at
  most 128 printable ASCII characters), a `status`, `createdAt`,
  `lastUpdatedAt`, `ttlMs` and optionally `pollIntervalMs`. The task
  must be durably created before the response is sent.
- The server serves `tasks/get` (answers carry
  `resultType: "complete"`), `tasks/update` for answers to
  `inputRequests`, and `tasks/cancel`. Claude Code polls every 2
  seconds unless told otherwise (it clamps `pollIntervalMs` to 250 to
  30,000), never uses `tasks/result`, `tasks/list` or
  `notifications/tasks`, and reads `-32602` as an unknown task. It
  asks servers to keep a finished result for at least an hour, and
  recommends 10,000 to 30,000 ms between polls for jobs longer than a
  minute.
- Claude Code follows a task across `claude --resume`, so a task id
  must stay answerable on a new connection, and after a server
  restart.

### Elicitation

From the 2026-07-28 Elicitation page and the Claude Code docs:

- On `2026-07-28` there are no unsolicited server-to-client requests.
  A server asks for input by answering the request itself with an
  `InputRequiredResult` (`resultType: "input_required"`) whose
  `inputRequests` hold an `elicitation/create` request. The client
  retries the original request with `inputResponses` (and the server's
  `requestState`, if it sent one). Inside a task, the same
  `inputRequests` appear in `tasks/get` with status `input_required`,
  and the client answers with `tasks/update`.
- Form mode must not ask for secrets; URL mode is for those. A server
  must not use a mode the client did not declare. Claude Code declares
  `elicitation: {form: {}, url: {}}` on `2026-07-28` connections.
- Claude Code shows the question only in interactive terminal
  sessions. In `claude -p` and Agent SDK sessions it asks the server
  to cancel a task that asks. In the desktop app and VS Code it does
  the same unless an `Elicitation` hook accepts the request.

## What the current stack can carry

Checked on 2026-11-25 in the installed packages of this branch (`tmcp`
1.19.4, patched `mcp-proxy` 6.7.3, MCP SDK 2.3.1) and with a scratch
experiment: a small `tmcp` stdio server that declares
`extensions["io.modelcontextprotocol/skills"]` and has a tool whose
result carries `resultType: "task"`, behind the real patched proxy
started the way the guard starts it.

| Question                                                          | Answer                                                                                                                                                                                                                                                                                                         | How it was checked                           |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Can `tmcp` register a custom method (`skills/list`, `tasks/get`)? | No. Its JSON-RPC methods are a fixed list added on a private server; the public API has `tool`, `prompt`, `resource`, `template` and helpers only.                                                                                                                                                             | `node_modules/tmcp/src/index.js`             |
| Does a `tmcp` tool result keep `resultType: "task"` and `task`?   | No. `tmcp` drops both and returns a plain result with `content`.                                                                                                                                                                                                                                               | Experiment, over stdio and through the proxy |
| Does an `extensions` entry reach clients?                         | Yes. `tmcp` copies its `capabilities` option into `initialize` unchanged, and the proxy copies the upstream capabilities into its `initialize` and `server/discover` answers.                                                                                                                                  | Experiment                                   |
| Does the proxy forward `skills/list`, `skills/get`, `tasks/get`?  | No. It registers handlers only for methods the upstream's standard capabilities imply and answers every other method `-32601` itself.                                                                                                                                                                          | Experiment; `src/proxyServer.ts`             |
| Would the proxy forward a task result if the upstream sent one?   | No. Its upstream link runs in the legacy era (the guard passes no `--upstreamProtocol`); the SDK's legacy decoder drops `resultType`, and the proxy's server stamps `complete` on the way out. On a modern upstream link, SDK 2.3.1 refuses `task` as an unsupported result type.                              | Experiment; SDK client codec                 |
| Can the server ask for input today?                               | No. `tmcp` 1.19.4 only sends the 2025-era `elicitation/create` request, the proxy's upstream client declares no client capabilities (so `tmcp` refuses with "Client doesn't support elicitation", which `src/server/handlers.ts` relies on to obtain `McpError`), and the proxy has no elicitation forwarding. | Source of all three                          |

One consequence matters now: declaring the Skills extension in the
server's capabilities would reach clients through the proxy while
`skills/list` still fails with `-32601`. Do not declare an extension
before its methods are served end to end.

## Options

### A. Patch `tmcp` and `mcp-proxy`

`tmcp` would need a way to register methods and to return
non-`complete` result types. The proxy would need handlers for the
skills and task methods, and a modern upstream link that keeps
`resultType`, which `tmcp` 1.19.4 cannot speak (it negotiates at most
`2025-06-18`). That is three deep patches against pinned releases, on
top of the proxy patch this repo already carries, with no upstream to
hand them to. Not recommended.

### B. Native `@modelcontextprotocol/server` 2.4.x behind the guard (Path B)

Read from the 2.4.0 tarball (integrity
`sha512-rgR9yxSaAJ+bcsi/XroT/S2AfPiIWloXAnrdfYSCms9ivVju0ishu/wW0J21Ho6+ZOR1r7RyeRbjiRuF87ix5Q==`,
in the session scratchpad, not installed):

- **Skills: ready.** `@modelcontextprotocol/server/ext/skills` ships
  `SkillsExtension`, `SkillCatalog`, `memorySkillFiles` and
  `skillEntry`; `attach(mcp)` registers the resource template and the
  skills methods and declares the capability. The embedded guide can
  be served from memory, digests included.
- **Tasks: not in this package.** Its declarations carry the
  2025-11-25 task types (`tasks/get`, `tasks/result`, `tasks/list`,
  `tasks/cancel`, `notifications/tasks/status`), and its runtime names
  `tasks/update` only in the `Mcp-Name` header binding. There is no
  `io.modelcontextprotocol/tasks` capability and no `task` result
  handling, so the server would implement `tasks/get`, `tasks/update`
  and `tasks/cancel` with `setRequestHandler` on the underlying
  `Server`. Whether `@modelcontextprotocol/core` 2.4.0 adds more was
  not checked; its tarball was not downloaded.
- **Elicitation: available.** The SDK has `inputRequired` and
  `inputResponse` helpers, and its server lets `tools/call` return
  `input_required`.
- **Tool schemas.** `registerTool` takes Zod shapes or a
  `StandardSchemaWithJSON`. The tools are Valibot; `fromJsonSchema`
  can wrap the JSON Schema the Valibot adapter already produces, so
  the published `tools/list` stays as captured in the discovery
  fixtures. Proving that is the first task of a spike.

Size of the port, counted in this branch:

- Registration: seven `server.tool` call sites. Two are in
  `src/server/tools/define_tool.ts` (`define_presented_tool` and
  `define_legacy_tool`, which most tools use). Five modules register
  their tools directly: `ai_search.ts`, `firecrawl_agent.ts`,
  `result_read.ts`, `search_and_read.ts` and `web_search_fused.ts` in
  `src/server/tools/`. Add two resources and one template in
  `src/server/handlers.ts`, the server in
  `src/server/create_server.ts` and the stdio start in `src/index.ts`.
  17 source files import `tmcp` or `@tmcp/*` statically, most only for
  types.
- Tests: 16 test files import `tmcp`, including the stdio, proxy and
  protocol audit tests that pin the edge.
- The HTTP side: the SDK's `createMcpHandler` would replace
  `mcp-proxy` and both of its patches, with `src/guard.ts` and
  `src/server/http_guard.ts` kept in front. That retires the proxy
  patch, and with it the reason the August record chose Path A. It
  also moves every edge test from the proxy to the SDK handler, which
  is the larger part of the work.

### C. Wait for upstream

`tmcp` 1.20 added `2026-07-28`, `server/discover` and `extensions` in
its capability schemas, and its migration plan names Tasks as a
possible later `@tmcp/tasks` package. `mcp-proxy` 6.11.0 has no skills
or task handling. No date is announced for either.

## Durable task state

Candidates for tasks: `firecrawl_agent` (already returns a provider
`job_id` with status and cancel), `web_crawl` (waits for its own job
today, up to its timeout) and `ai_search` with `tavily_research`
(resumes with a `request_id`).

- **Where:** a task file in `RETRIEVER_RESULT_DIR` beside
  `spend-ledger.json`. The ledger is the precedent: one JSON file
  written with `writeFileSync` and `renameSync`, a damaged file kept
  aside, and paid jobs already tracked in its `jobs` list. A PM2
  restart or the guard's memory watchdog (`GUARD_MAX_TREE_RSS_MB`)
  restarts the whole tree, so nothing may live only in memory.
- **What:** task id, tool, provider, the provider's own job or request
  id, creation and update times, status, and, once finished, the
  result in a file the task owns. The provider keeps the job; the task
  maps to it, so `tasks/get` after a restart asks the provider again.
- **How long:** a finished result must stay readable for as long as
  `ttlMs` promises, and at least the hour Claude Code asks for. The
  shared `result_store` cannot promise that: an operator can set
  `RETRIEVER_RESULT_TTL_MS` below an hour, and `prune_to_fit` deletes
  the oldest results, expired or not, when the store reaches
  `RETRIEVER_RESULT_STORE_MAX_BYTES`. So the task keeps its result in
  its own file beside the task record, outside the result store's
  expiry and pruning, under a separate size cap, for at least one
  hour. `ttlMs` reports the longest run plus that retention, and the
  server removes the task and its result together only after `ttlMs`
  has passed; `tasks/get` then answers `-32602`. A result over the
  task cap fails the task with an error, so a task never points at a
  result that is gone.
- **Who:** results are private to the server's single trust boundary,
  as stored results are today; task ids must be unguessable, like
  result ids.

## Elicitation for paid work

`web_crawl` and `firecrawl_agent` spend the operator's credits, and
today only the guide's wording keeps an agent from starting them
twice. A confirmation before the spend is possible on a native server
(option B):

- **Without a task:** the first `tools/call` answers `input_required`
  with a form-mode `elicitation/create` (no secrets in it) naming the
  tool, the provider and the credit cap. The client retries with the
  answer; `requestState` carries the pending call, so the guard and
  server stay stateless.
- **Inside a task:** the task starts in `input_required` and Claude
  Code answers through `tasks/update`.
- **A client without elicitation:** the server must not ask. It either
  proceeds as today or refuses with a `bad_input` error that names an
  explicit confirmation field. The second changes the tool schemas and
  the discovery fixtures, and breaks non-interactive callers.
- **Headless Claude Code** (`claude -p`, Agent SDK) cancels a task
  that asks. A required confirmation would make paid jobs unusable
  there, so it should be an operator setting, off by default.

## Names and duplicates

Claude Code names a served skill `<server>:<skill>`: here
`retriever:retriever-research`, once the Macs use the name `retriever`
too. For plugin users the plugin's server is
`plugin_mcp-retriever_retriever`, so the served copy would be
`plugin_mcp-retriever_retriever:retriever-research`, next to the
plugin's own `mcp-retriever:retriever-research` from Phase 2 of the
guidance plan.

The served copy stays. It is versioned with the tools it describes,
while the plugin copy has to be copied by hand on every change. Remove
the plugin copy in the plugin release that pins the first server
version serving the skill. Headless sessions (`claude -p`, Agent SDK)
then lose the skill but keep the instructions, which carry the rules
that cost money when ignored.

## Recommendation

**Wait (C) for Skills, and take Path B (B) only when Tasks are worth
it.** The guide already reaches every client through the resource and
the instructions, and plugin users get it as a skill, so real Skills
add little now. Tasks and a confirmation before paid jobs are the real
gain, and only a native server can carry them; patching three layers
(A) is the costlier and more fragile route to the same place.

Task list for Keiran to approve or decline, in order:

1. **Now, no code:** keep `skill://retriever-research/SKILL.md` as the
   guide's address, and declare no extension until its methods are
   served end to end.
2. **Spike, isolated worktree, time-boxed to one session:** a native
   SDK 2.4.x server behind the existing guard through
   `createMcpHandler`. Port all seven `server.tool` call sites
   (`define_tool.ts` and the five modules that register directly) and
   `handlers.ts`, attach `SkillsExtension` with the embedded guide,
   prove `tools/list` byte-equal to the discovery fixtures, and count
   which of the 16 `tmcp` test files and which edge tests must be
   rewritten. Output: a sized migration plan, nothing deployed.
3. **If the spike holds:** tasks for `firecrawl_agent` first (the
   provider already keeps the job), then `ai_search` with
   `tavily_research`, then `web_crawl`, with the task file from
   "Durable task state".
4. **Optional, after 3:** the paid-job confirmation, behind an
   operator setting that is off by default.
5. **Recheck monthly** whether `tmcp` or `mcp-proxy` gained method
   registration or the extensions, which would reopen option C.
