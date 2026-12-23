# Upgrading from mcp-omnisearch

This project was called `mcp-omnisearch` until October 2026. It began
as a customized fork of Scott Spence's
[mcp-omnisearch](https://github.com/spences10/mcp-omnisearch) and grew
into fused multi-provider search, page extraction, archive fallback,
and stored-result read-back, so the new name says what it does and
stops it sharing a name with the project it came from. Old GitHub
links redirect here.

Tool names, tool arguments, and provider keys such as `TAVILY_API_KEY`
are unchanged. Everything that carried the old name changed in one
breaking step, with no aliases:

| Before                                                 | Now                              |
| ------------------------------------------------------ | -------------------------------- |
| `OMNISEARCH_*` environment variables                   | `RETRIEVER_*`, same suffixes     |
| `omnisearch://` resource URIs                          | `retriever://`                   |
| `_meta.omnisearch` in tool results                     | `_meta.retriever`                |
| `~/.cache/mcp-omnisearch/results` default result store | `~/.cache/mcp-retriever/results` |
| `mcp-omnisearch` package, bin, and Compose service     | `mcp-retriever`                  |
| `/omnisearch` MCPO route in the Docker image           | `/retriever`                     |
| `ApiKey realm="omnisearch"` in `WWW-Authenticate`      | `ApiKey realm="retriever"`       |

To move an existing installation:

1. Rename every `OMNISEARCH_*` setting in your environment or `.env`.
   `start-server.sh` exits and names any legacy variable it still
   finds, so a setting such as a spending cap cannot switch off
   unnoticed. The direct stdio and Docker launch paths ignore the old
   names without warning, so check those by hand.
2. If you use the default result store, move `~/.cache/mcp-omnisearch`
   to `~/.cache/mcp-retriever` to keep stored results and the
   spending-cap totals in `spend-ledger.json`.
3. Update clients that read `omnisearch://` resources or
   `_meta.omnisearch`, and any configured path to `dist/index.js`.
4. Optionally point an existing clone at the new URL with
   `git remote set-url origin https://github.com/keiranhaax/mcp-retriever.git`.
   The old URL redirects.

## Relationship to upstream

This is a maintained customization, not a drop-in mirror of upstream.
It preserves the original project's unified search foundation. Notable
differences include:

- Kagi is removed; You.com is retained as a search fallback.
- Brave, Firecrawl, Exa, and Context.dev capabilities are expanded.
- Result delivery uses private authenticated pagination rather than
  exposing local filesystem paths to remote clients.
- The fork retains its own provider dispatch, runtime-health model,
  validation, and deployment architecture.
- Upstream changes are reviewed and selectively ported instead of
  merged blindly when they conflict with the fork's contracts or
  production safeguards.

The original project and authorship remain credited to
[Scott Spence's mcp-omnisearch](https://github.com/spences10/mcp-omnisearch).
The rename does not change that: this project exists because of
mcp-omnisearch, and upstream changes are still reviewed and ported.
The Git history records provenance, and the
[provider synchronization matrix](provider-synchronization.md) tracks
which upstream changes were ported.
