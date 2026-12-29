# mcp-retriever

One MCP server for web search, page extraction, and cited research.
Use your own providers, combine their results, and keep API keys out
of client configs.

- **Search together:** query two or three providers, deduplicate URLs,
  and merge rankings with `web_search_fused`.
- **Read more:** extract pages, crawl sites, and recover 404/410 pages
  from Wayback Machine snapshots when archive fallback is enabled.
- **Control usage:** optional spending caps for provider-reported
  usage, cooldowns, and paged access to large results.

Supports Tavily, Brave, Exa, You.com, SearXNG, GitHub, Linkup,
Firecrawl, and Context.dev. Configure only what you use.

Context.dev covers web search, researched answers through `ai_search`,
news search with `context_news`, scraping, and brand tools. Its
highlights are available in the search and read tools. Exa search adds
a `lite` type, and Firecrawl search categories are `developer`, `gov`,
`research`, and `pdf`. See
[Configuration](https://github.com/keiranhaax/mcp-retriever/blob/main/docs/configuration.md#provider-notes)
for details verified on 2026-10-19.

## Quickstart

Requires **Node.js 22+** and a provider key, or your own SearXNG
instance.

```bash
npx -y mcp-retriever setup
```

Choose providers, save keys privately, and connect your MCP client.
The wizard writes Claude Desktop and Cursor entries, or shows the
command/configuration for Claude Code and Codex. Billable key checks
require consent.

![Setup wizard and provider selection](https://raw.githubusercontent.com/keiranhaax/mcp-retriever/main/docs/images/setup-welcome.png)

Keys are stored in `~/.config/mcp-retriever/credentials.env`, not in
client configs. Restart your client after setup.

<details>
<summary>Client connection and key management</summary>

![Connecting MCP clients](https://raw.githubusercontent.com/keiranhaax/mcp-retriever/main/docs/images/setup-connect.png)

Add, test, or remove keys:

```bash
npx mcp-retriever keys
```

![Key management menu](https://raw.githubusercontent.com/keiranhaax/mcp-retriever/main/docs/images/keys-menu.png)

Screenshots show a demo session with fixture credentials and a mocked
key-check response, not a live provider validation.

</details>

## Example

Call `web_search_fused` with two configured search providers:

```json
{
	"query": "reciprocal rank fusion hybrid search",
	"providers": ["brave", "exa"],
	"limit": 3
}
```

Results include source providers and merged rankings. Each provider is
asked for at least 10 hits, so pages they agree on just below `limit`
can still rank. Top-level `site:` and `-site:` operators apply to
every provider and to the merged list. If a provider fails, or is
still running 3 seconds (or three times the first answer's time, if
longer) after the first answer, available results are returned with
per-provider status.

In `web_search`, `include_domains` and `exclude_domains` reach the
provider as bare hosts. A path is enforced on the results, and an
excluded path never excludes its whole host. For Exa, Context.dev and
You.com, top-level `site:` and `-site:` operators move into those
lists; Brave, Tavily and SearXNG read them from the query.

## Check a citation

Check `tools/list` for the options your server exposes. For a web
page, set `retain: true` on `web_read` or `search_and_read`. Use the
returned `result_id` with `result_read` to list sources, find a phrase
and verify the quote at the returned offsets. These
[evidence checks](https://github.com/keiranhaax/mcp-retriever/blob/main/docs/tools.md#saving-and-checking-evidence)
run locally. A match confirms the wording in the saved text. The live
page may have changed.

For code,
[read a file at a fixed revision](https://github.com/keiranhaax/mcp-retriever/blob/main/docs/tools.md#pinned-github-files)
with `github_search` and `search_type: "file"`. Set `query` to
`owner/repo`, `path` to the file and `ref` to an exact tag or full
commit SHA. Cite the returned `url` for a link to those lines at that
commit.

## Track usage

Set `usage_receipt: true` on `search_and_read` to see HTTP attempts,
cache hits and reported charges by account. Ordinary spending caps
track provider-reported usage. For task limits across queries, the
experimental
[bounded research workflow](https://github.com/keiranhaax/mcp-retriever/blob/main/docs/bounded-research.md)
reserves estimated costs before each provider request, including
retries. Set `RETRIEVER_TOOL_GROUPS=daily_bounded` to add `research`
to the daily tools, or use `bounded` for just `research` and
`result_read`. Both presets require a configured searcher and reader
to expose `research`.

## Guidance for agents

The server ships its own usage guide: which tool and provider to pick,
how to page large results, and how to avoid repeating paid jobs. Any
client can read it as the resource
`skill://retriever-research/SKILL.md`. The
[full guide](https://github.com/keiranhaax/mcp-retriever/blob/main/skills/retriever-research/SKILL.md)
covers the general catalog. The `daily`, `bounded` and `daily_bounded`
presets serve shorter guides for their tools.

The server also sends short instructions that point at the guide: in
its `initialize` result, over stdio and through the HTTP guard, and in
its `server/discover` answer through the guard.

## Documentation

- [Configuration](https://github.com/keiranhaax/mcp-retriever/blob/main/docs/configuration.md):
  keys, manual client setup, providers, and spending controls.
- See the
  [tool reference](https://github.com/keiranhaax/mcp-retriever/blob/main/docs/tools.md)
  for inputs, limits and examples.
- [Search and read](https://github.com/keiranhaax/mcp-retriever/blob/main/docs/structured-search-workflow.md):
  retrieving pages and handling large results.
- [Tool groups](https://github.com/keiranhaax/mcp-retriever/blob/main/docs/focused-tools-and-groups.md):
  choose which capabilities to expose.
- [Deployment](https://github.com/keiranhaax/mcp-retriever/blob/main/docs/deployment.md):
  remote HTTP access and operations.
- [Contributing](https://github.com/keiranhaax/mcp-retriever/blob/main/CONTRIBUTING.md):
  build from source and run checks.

Each server instance shares one trust boundary. Do not use its result
store for mutually untrusted clients.

## License and origins

[MIT](https://github.com/keiranhaax/mcp-retriever/blob/main/LICENSE).
Formerly named `mcp-omnisearch`; a maintained fork of Scott Spence's
[mcp-omnisearch](https://github.com/spences10/mcp-omnisearch). When
upgrading this fork, rename `OMNISEARCH_*` settings to `RETRIEVER_*`,
`omnisearch://` resources to `retriever://`, and `_meta.omnisearch` to
`_meta.retriever`. Preserve the old result store and spending ledger
when moving to `~/.cache/mcp-retriever/results`; Docker/MCPO clients
must also change `/omnisearch` to `/retriever`.
