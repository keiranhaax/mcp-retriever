---
name: verify
description:
  'Prove that a Retriever (mcp-retriever) change works. Picks the
  checks for the kind of change, runs the offline gate, calls the
  changed tool on the built server with made-up provider answers, and
  reports VERIFIED, FAILED or UNVERIFIED with evidence. Use after
  every change to the source, scripts, patches, launchers or docs,
  before a commit or any claim that something is done or fixed, when
  asked to check or test Retriever, when a check is red, and after a
  deployment.'
---

# Verify a Retriever change

A change is verified when the built server, behind its guard and
proxy, did the thing you changed and you read the answer. Passing
types and unit tests are needed, but they are not that.

`AGENTS.md` and `CONTRIBUTING.md` hold the project rules. If this
skill differs from them, they win: say so in your report. The folder
is `.agents/skills/verify`; Claude Code reaches it through a link in
`.claude/skills`.

## Rules

1. **Never build or test in the live checkout.** `vp pack` replaces
   `dist/` under the running server. `gate.sh` refuses to run where a
   server is running. No other command checks this for you.
2. **Nothing here spends money, except calls to real providers.**
   Calls to Retriever's own search, read and crawl tools through your
   MCP connection go to the live server and use real provider credits.
   They also test the deployed code, not your change.
3. **Use the installed binaries,** `./node_modules/.bin/vp` and
   `./node_modules/.bin/vitest`. `pnpm run` and `pnpm exec` can start
   an install.
4. **Red first for a fix.** Its test must fail without the fix, for
   the reason you expect. A fix without a test is not finished: write
   one beside the code, or in a throwaway clone if you were only asked
   to verify.
5. **Never get to green by weakening a check.** No skipped test,
   looser assertion, `vitest -u` or `capture.mjs --update` to silence
   a difference you did not intend.
6. **Never print keys, `.env` values or raw `pm2 jlist` output.**

## 1. Get to the right place

- **The checkout** is the isolated worktree that holds your change.
  Without one, use a throwaway clone
  (`git clone --no-hardlinks <checkout> <new folder>`), which holds
  committed work only.
- **Dependencies:** if `pnpm-lock.yaml` and `patches/` are the same as
  in a checkout that already has them, copy them with
  `cp -a <that checkout>/node_modules .`. Otherwise they need a frozen
  install into a private store (`CONTRIBUTING.md`), and an install
  needs approval.
- **Node:** use the version production runs. Its start-up line names
  it, see `references/after-deployment.md`. Put that `node` first on
  `PATH`. On the VPS it is under `~/.local/opt/`, and the default
  `node` is an older one.
- **The build without the change,** for comparing in step 3: a
  throwaway clone at the commit before the change, with `node_modules`
  copied in and `./node_modules/.bin/vp pack` run.

## 2. Choose the checks and run them

| Change                                  | While you work                                                                                                         | Before you call it done                                                                  |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Only Markdown or comments               | `./node_modules/.bin/vp fmt --check <files>` and `git diff --check`. Check links, paths and commands                   | Nothing more. Say that no runtime check was needed                                       |
| `skills/retriever-research/SKILL.md`    | `node scripts/sync-skill.mjs`. The text is compiled into the server, so this is a code change                          | Gate, and the plugin copy below                                                          |
| `claude-plugin/`                        | `claude plugin validate claude-plugin`                                                                                 | The plugin copy below                                                                    |
| Provider, tool logic, `src/common`      | The `*.test.ts` beside the file                                                                                        | Gate, then step 3                                                                        |
| Tool name, schema, description or group | `src/server/evolution_discovery.test.ts` and the tool's own tests                                                      | Gate, step 3, and the discovery difference below                                         |
| Guard, proxy, transport                 | `src/server/*guard*`, `*proxy*`, `transport_*` and `protocol_audit` tests                                              | Gate, then step 3                                                                        |
| `patches/` or dependencies              |                                                                                                                        | Gate after a fresh frozen install. A copied or edited `node_modules` proves nothing here |
| Launcher, or a new setting              | `src/server/launcher_groups.test.ts`. A setting must be in the allowlist of `start-server.sh` and of `docker/start.py` | Gate. A real start of `start-server.sh` reads production settings: ask first             |
| Error reports, Sentry                   | `src/error_reports.test.ts`, by "Sentry privacy" in `AGENTS.md`. Never a real DSN                                      | Gate                                                                                     |
| Command line (`src/cli`)                | `src/cli` tests                                                                                                        | Gate, then run the command: `HOME=$(mktemp -d) node dist/index.js keys list`             |
| Speed or memory                         |                                                                                                                        | Gate, then `scripts/bench-tool-call.mjs` on both builds in turn, by `docs/benchmark.md`  |
| A package for npm                       |                                                                                                                        | "npm release packaging" in `CONTRIBUTING.md`                                             |

**One test file or one test:**
`./node_modules/.bin/vitest run src/common/http.test.ts -t "rate limit"`

**The gate** runs the checks of `ci.yml` offline, on one Node version,
in about two minutes. Run it from your checkout when the change is
finished:

```sh
.agents/skills/verify/scripts/gate.sh
```

It prints a line per check, the test counts and `GATE PASSED` or
`GATE NOT PASSED`. A check that was not run, or a file that changed
during the run, is not a pass. At `e879c81` the tests read
`4149 passed | 21 expected fail`. The 21 are known bugs written as
`it.fails`: when your fix turns one red, make it a plain `it`. A check
added to `ci.yml` belongs in `gate.sh` too.

**The discovery difference.** A changed tool name, schema or
description makes the `discovery` check fail and name the first
difference. That is the public contract. If the difference is the one
you meant, run
`node src/server/fixtures/evolution-discovery/capture.mjs --update` on
a fresh build, refresh the snapshot with
`./node_modules/.bin/vitest run src/server/tools/evolution_tools.test.ts -u`,
read the whole diff of both and put it in your report. A new tool also
belongs in `src/server/capability_groups.ts`, the lists in
`scripts/smoke-mcp.mjs` and `scripts/smoke-tool-groups.mjs`, the
picker in `skills/retriever-research/SKILL.md` and `docs/tools.md`.

**The plugin copy.**
`claude-plugin/skills/retriever-research/SKILL.md` is a second copy of
the guide. No script or test keeps the two the same. The plugin starts
the npm version pinned in `claude-plugin/.mcp.json`, so its copy must
describe that version: copy the new text over when the pinned version
has everything it names, and otherwise report that the two differ.

## 3. See the changed tool work

A green gate can hide a broken tool. In a trial of this skill, a
planted edit that emptied some You.com results passed all 4,149 tests
and every smoke script. Only this step showed it.

**Choose the inputs from the diff.** Name those where the old and the
new code answer differently: missing, empty, blank, zero, one too
many. For a refactor there should be none: choose inputs that reach
every branch you touched. Run each of them, not only the example from
the request.

Write the provider's answer to a file outside the checkout. Take its
shape from the provider's documentation or from the test beside the
provider, not from what your code would like to read. If neither says
whether a case can happen, test it anyway and list its live shape
under "Not checked". Write a GET address without its query string.

```json
[
	{
		"request": "POST https://api.tavily.com/search",
		"body": {
			"results": [
				{
					"title": "Page",
					"url": "https://example.test/a",
					"content": "needle one",
					"score": 0.9
				}
			]
		}
	}
]
```

Build, then call the tool. The script goes through guard, proxy and
server, once in each protocol version:

```sh
./node_modules/.bin/vp pack
node .agents/skills/verify/scripts/call-built-tool.mjs --tool web_search \
  --args '{"provider":"tavily","query":"needle site:example.test","limit":3}' \
  --fixtures /tmp/tavily.json --expect 'needle one'
```

- **It fails** when the build is older than the source, the call
  fails, the text does not match, a request has no made-up answer, or
  an answer was never asked for. `--expect` is one pattern over the
  whole text, so use one result for each file. `--help` lists the
  rest.
- **Read the output yourself.** `provider_requests` is what your code
  sent: address, query, body and header names. `text` is what the
  client got. `server` names the commit and Node version. `-dirty` is
  right for uncommitted work.
- **Run the same calls on the build without the change.** Start the
  script of your checkout, by its full path, inside the clone.
  - A fix or a feature must give a different answer there. If the old
    build gives the same one, your change did not cause it: report
    that, it is not VERIFIED.
  - A refactor or a speed change must give the same requests and the
    same text there. A difference is a FAILED refactor.
- **Then try a failure.** Answer with `"status": 429` and pass
  `--expect-error rate_limit`, or send bad input without `--fixtures`
  and pass `--expect-error bad_input`. Tools without a structured
  result take `--expect-error any`.
- **Jobs:** list the same request twice, first with the running
  answer, then with the finished one. The last answer to a request
  repeats, so retries are answered too.

## 4. Real providers and deployments

- **Real providers** cost money and need Keiran's yes to a budget for
  this change. If the change depends on what a provider really sends,
  read `references/live-providers.md`.
- **After a deployment,** which is its own request, run the free
  checks in `references/after-deployment.md`.

## When a check is red

1. Read the first error in the log that `gate.sh` names.
2. Run the same check on the last commit in a throwaway clone. Red
   there too: your change is not the cause.
3. Name the cause: code, test or machine, and what proves it. A test
   that failed once and passes alone is not green. Report both runs.
4. Fix the cause with the smallest change, then run everything that
   touches it again.

`Guard exited during startup` from a smoke script usually means that
`dist/` is missing. If a permission check or a hook refuses a step,
leave it, list it under "Not checked" and go on with the rest.

## 5. Report

One verdict for each change. Copy numbers from the output, not from
memory.

```text
VERIFIED | FAILED | UNVERIFIED: <the change in one sentence>
Checkout: <path>, <commit>, <changed files or clean>, Node <version>
Ran: <commands> → <GATE line, tests passed, or the first error>
Saw: <tool called, what it sent, what the client got, success and failure>
Without the change: <what the old build does with the same calls, and the test that fails there>
Contract: <discovery diff> or "unchanged"
Not checked: <what, why, and the command that would check it>
```

- **VERIFIED** needs every check from step 2 and, for code that a tool
  runs through, your own look at step 3.
- **FAILED** separates what you observed, what you think and what you
  have proven.
- **UNVERIFIED** means that a check this skill requires was not run.
  "It builds", "the change is small" and "it passed before my last
  edit" are UNVERIFIED.
- **"Not checked" does not change the verdict.** What real providers
  send and what the running server does go there, always, unless you
  checked them. The verdict covers the code against the answers you
  made up, and the report says so.
- `AGENTS.md` says what you may commit and merge afterwards. Push,
  publish and deploy only when Keiran asks.
