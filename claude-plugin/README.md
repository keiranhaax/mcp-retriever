# MCP Retriever

MCP Retriever gives Claude web search, page extraction, site crawling,
and cited answers through one local MCP server. You choose the
providers and bring your own API keys: Tavily, Brave, Exa, You.com,
Linkup, Firecrawl, Context.dev, GitHub, and a SearXNG instance you
run. Each provider is used only when its key or URL is set.

## Requirements

- Claude Code. The server is a local process and gets its API keys
  from the plugin's settings prompts. Chat, on the web and in the
  desktop and mobile apps, ignores local MCP servers, and Cowork skips
  this one because it does not prompt for plugin settings.
- Node.js 22 or later, with `npx` on your `PATH`.
- An API key for at least one provider, or the URL of a SearXNG
  instance you run. With neither, the server starts with no search
  providers.

## Setup

When you enable the plugin, Claude Code asks for each provider
setting. Every field is optional: fill in the providers you use and
leave the rest empty. API keys are marked sensitive, so Claude Code
keeps them in your system's secure credential store rather than in
`settings.json`.

- **Tavily API key**: search, page extraction, and research answers.
- **Brave Search API key**: web, news, image and video search, Brave
  Answers, and LLM context.
- **Brave Answers API key**: a separate key for Brave Answers. When
  empty, Brave Answers uses the Brave Search key.
- **Exa API key**: search, page contents, similar pages, answers, and
  deep research.
- **You.com API key**: web search.
- **Linkup API key**: sourced answers.
- **GitHub token**: code, repository and user search, plus file reads
  at a tag or commit. Limit access to the repositories you want Claude
  to read.
- **Firecrawl API key**: page scraping with optional browser actions,
  search, crawling, site maps, structured extraction, and the research
  agent.
- **Context.dev API key**: web search, news, answers, page reading,
  and business data such as brand, style guide, classification, and
  transaction lookups.
- **SearXNG URL**: search through an instance you run.

Run `claude plugin configure mcp-retriever` to see which settings are
set. The same command with `--values-stdin` saves new values.

## What the plugin runs

Claude Code starts the server with `npx -y mcp-retriever@0.3.0`. On
first use, npx downloads exactly that version of the `mcp-retriever`
package from the npm registry (registry.npmjs.org), caches it, and
runs it as a local stdio process. The package's source is in the
[mcp-retriever repository][repo]. This plugin adds one skill,
`retriever-research` (tool and provider guidance, text only), and no
hooks, commands, or agents.

## What it sends and where

The server sends your search queries, the URLs you ask it to read, and
the options of each request to the providers you configured, and to no
others:

| Provider    | Host                 |
| ----------- | -------------------- |
| Tavily      | api.tavily.com       |
| Brave       | api.search.brave.com |
| Exa         | api.exa.ai           |
| You.com     | api.you.com          |
| Linkup      | api.linkup.so        |
| GitHub      | api.github.com       |
| Firecrawl   | api.firecrawl.dev    |
| Context.dev | api.context.dev      |
| SearXNG     | The URL you set      |

Each provider handles that data under its own terms and privacy
policy, and some bill your account per request or per credit.
Firecrawl crawls, scrapes, and agent jobs consume Firecrawl credits.

When a `web_extract` call sets `archive_fallback` and the provider
reports the page as gone (HTTP 404 or 410), the server asks
archive.org for the closest Wayback Machine snapshot and has the same
provider read it from web.archive.org. Without that option, nothing is
sent to the Internet Archive.

Error reporting is off by default. If the server inherits a
`SENTRY_DSN`, it can send error types, code locations and release
metadata to that Sentry project. Reports exclude exception messages,
tool inputs, results and credentials.

## What it stores

- Large results, research evidence and reads saved with `retain: true`
  are stored privately under `~/.cache/mcp-retriever/results`. Use
  `result_read` to page them, find text and verify quotes locally.
  Results expire after 24 hours by default and can be evicted sooner.
- API keys stay in Claude Code's secure credential store and the
  SearXNG URL in its settings. Both reach the server only as
  environment variables of its process.
- The plugin sets `RETRIEVER_CREDENTIALS_FILE=none`, so the server
  doesn't read `~/.config/mcp-retriever/credentials.env`. It also
  passes every provider setting explicitly, empty when unset, so
  provider keys already exported in your shell are not used.
- Other `RETRIEVER_*` settings exported in your shell still apply. For
  example, `RETRIEVER_RESULT_DIR` moves that folder, and
  `RETRIEVER_SPEND_CAPS` turns on spending caps, which keep a
  `spend-ledger.json` file in it.

## Tools

The tools depend on the providers you configure. They include
`web_search`, `web_search_fused` (merged results from two or three
providers), `search_and_read`, `web_extract`, `github_search`, and
`result_read`.

### Optional bounded research

To use the experimental `research` tool, start Claude Code with
`RETRIEVER_TOOL_GROUPS=daily_bounded` in its environment. This selects
the daily tools plus `research`. It excludes other full-catalog tools
such as `web_crawl` and `ai_search`. Use `bounded` for just `research`
and `result_read`. Leave the setting unset for the full catalog, which
excludes `research`.

Configure a searcher (Brave or Tavily) and a reader (Exa or Tavily).
Research requires built-in Node.js SQLite and stores task balances in
`research.sqlite` in the result directory. Each task requires both
`max_cost_usd` and `max_tavily_credits`. A new start gets a new
allowance. See the [research guide][research] for continuations, price
expiry and storage requirements.

## License

MIT, as in [LICENSE](LICENSE). MCP Retriever is a maintained fork of
Scott Spence's [mcp-omnisearch][upstream], published under its own
name.

[repo]: https://github.com/keiranhaax/mcp-retriever
[research]:
	https://github.com/keiranhaax/mcp-retriever/blob/main/docs/bounded-research.md
[upstream]: https://github.com/spences10/mcp-omnisearch
