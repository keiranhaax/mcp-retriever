# Documentation handoff

## Local integration (2026-12-29)

Local `main` advanced from `e883608` to `d631451` by fast-forward.
This brought in three commits from the evidence branch through
`3582b7e` and twelve follow-up fixes. The merge left the production
build unchanged. There was no push, publication, deployment or service
restart.

- [Saved evidence](tools.md#saving-and-checking-evidence) supports
  local source listing, phrase searches and exact quote checks.
  [GitHub file reads](tools.md#pinned-github-files) return a link to
  the resolved commit and line range.
- [Search and read](structured-search-workflow.md) checks page
  identity, skips redundant Python documentation highlights and offers
  per-account receipts.
  [Spending caps](configuration.md#spending-caps) include reported
  charges from retries and rejected responses, even when the workflow
  times out or is cancelled.
- [Bounded research](bounded-research.md) has a separate preset, task
  limits and single-use continuations. Check the stop reason before
  starting more paid work.

The offline gate passed on Node.js 26.13.0. Across 224 files, 4,043
tests passed and nine expected failures remained from `e883608`.
Built-server checks used synthetic responses through the guard and
proxy on MCP `2025-11-25` and `2026-07-28`. Live provider behavior and
billing were outside those checks.

### Preserved worktrees

Cleanup removed seven merged local branch names. The four linked
worktrees stayed at their original commits with detached HEADs. Remote
branches were unchanged.

- `mcp-omnisearch-workflows-20260912` at `1248955` had 43 modified
  files and four untracked entries. Compare this work with current
  `main` before carrying any changes forward.
- `mcp-retriever-030` at `3582b7e` had six modified files. At cleanup,
  their diff matched `39f1cf1` byte for byte. That change is already
  on `main`.
- `mcp-retriever-remediation-20261224` and
  `mcp-retriever-fixes-20261229` were clean at cleanup.

Before resuming work, check `git worktree list` and run
`git status --short --branch` in the relevant checkout. The September
notes below describe the worktrees and checks at that earlier date.

## Guidance reconciliation (2026-09-07)

Documentation-only update based on canonical source commit `047a7e1`.
The checkout was on `main`; this is a source snapshot, not deployed
artifact identity. No runtime inspection or deployment is implied.

- `AGENTS.md` now owns project invariants and targeted navigation,
  deferring shared approval/preservation rules to host guidance.
- `CONTRIBUTING.md` owns current Vite+/Corepack commands,
  private-store safety, and validation by change type.
- The Copilot adapter points to those files instead of adding global
  installations, blanket formatting, or automatic release steps.
- README links to authoritative contributor instructions rather than
  repeating the gate. The deployment runbook distinguishes historical
  verification from current state and excludes Docker from the
  selected native deployment's gate.

The documentation was prepared in
`/home/ubuntu/worktrees/mcp-omnisearch-docs-guidance-20260907`. The
September checks covered an uncommitted draft. The guidance later
landed in `af9a86b`.

### Separate unfinished work

At inspection, these existing worktrees contained uncommitted docs:

- `/home/ubuntu/worktrees/mcp-omnisearch-agent-architecture`, branch
  `docs/agent-architecture-20260831`, based on `37e19fe`: architecture
  and operability drafts plus edits across project documentation.
- `/home/ubuntu/worktrees/mcp-omnisearch-reliability-20260905`, branch
  `fix/reliability-audit-20260905`, at `047a7e1`: earlier guidance
  cleanup and an untracked `docs/agent-handoff.md`.

The September cleanup preserved both worktrees and their untracked
files. It drew on their guidance without merging the drafts or
verifying their architecture and checkpoint claims.

### Verification

The prepared snapshot passed Vite+ formatting on all six changed
Markdown files, 22 local-link checks, referenced source-path and
package-script checks, instruction-consistency review, and
`git diff --check`. The complete diff and new handoff were reviewed.
Pre-existing modified/untracked files in the canonical checkout and
both existing documentation worktrees matched their fingerprints.

The documentation worktree had no dependencies. Formatting used the
installed Vite+ binary from the reliability worktree, running there
against explicit target paths with its byte-identical formatter
configuration. No dependency installation was needed.

Runtime tests were not rerun for this prose-only update; historical
provider/runtime results remain in their existing records. Behavioral
improvement in future agent sessions is not established by formatting
and document checks alone.
