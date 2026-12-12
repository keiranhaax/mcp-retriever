"""Run the pinned MCPO without putting its API key on the command line."""

import asyncio
import json
import os
from pathlib import Path
import tempfile


# Provider and RETRIEVER_* settings the server may receive: the
# start-server.sh allowlist without the guard's GUARD_* settings and
# MCP_API_KEY, which is MCPO's own key. docker/test_start.py fails when
# the two lists drift.
PROVIDER_ENV = (
    "TAVILY_API_KEY",
    "BRAVE_API_KEY",
    "BRAVE_ANSWERS_API_KEY",
    "GITHUB_API_KEY",
    "EXA_API_KEY",
    "YOU_API_KEY",
    "LINKUP_API_KEY",
    "CONTEXT_DEV_API_KEY",
    "SEARXNG_URL",
    "FIRECRAWL_API_KEY",
    "FIRECRAWL_BASE_URL",
    "FIRECRAWL_AGENT_URL",
    "RETRIEVER_TOOL_GROUPS",
    "RETRIEVER_CREDENTIALS_FILE",
    "RETRIEVER_MAX_INFLIGHT",
    "RETRIEVER_STDIO_MAX_FRAME_BYTES",
    "RETRIEVER_STDIO_MAX_OUTPUT_BYTES",
    "RETRIEVER_RESULT_DIR",
    "RETRIEVER_RESULT_TTL_MS",
    "RETRIEVER_RESULT_MAX_BYTES",
    "RETRIEVER_RESULT_STORE_MAX_BYTES",
    "RETRIEVER_HTTP_CACHE_BYTES",
    "RETRIEVER_HTTP_CACHE_TTL_MS",
    "RETRIEVER_CALL_LOG",
    "RETRIEVER_SPEND_CAPS",
    "RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS",
    "RETRIEVER_PROVIDER_COOLDOWN_MS",
    "SENTRY_DSN",
)


def main():
    api_key = os.environ.pop("MCP_API_KEY", "")
    if not api_key.strip():
        raise SystemExit("MCP_API_KEY must be set to a non-blank value")

    try:
        port = int(os.environ.get("PORT", "8000"))
        if not 1 <= port <= 65535:
            raise ValueError
    except ValueError:
        raise SystemExit("PORT must be an integer from 1 to 65535") from None

    # Like start-server.sh: a setting passes only with a value, except
    # that an explicitly empty group list must reach the server and fail
    # closed.
    server_env = {
        key: os.environ[key]
        for key in PROVIDER_ENV
        if os.environ.get(key) or (key == "RETRIEVER_TOOL_GROUPS" and key in os.environ)
    }
    # Like start-server.sh: a local .env may name the Brave key
    # BRAVE_SEARCH_API_KEY, but the server reads BRAVE_API_KEY.
    brave_key = os.environ.get("BRAVE_API_KEY") or os.environ.get("BRAVE_SEARCH_API_KEY")
    if brave_key:
        server_env["BRAVE_API_KEY"] = brave_key
    # The image's providers are the ones configured here; a per-user
    # credentials file stays out unless the operator names one.
    server_env.setdefault("RETRIEVER_CREDENTIALS_FILE", "none")
    config = {
        "mcpServers": {
            "retriever": {
                "command": "node",
                "args": [str(Path(__file__).resolve().parent.parent / "dist/index.js")],
                "env": server_env,
            }
        }
    }
    # mcpo 0.0.20 has no native environment binding for --api-key.
    # Its Python entry point keeps the key out of argv and the JSON file.
    from mcpo.main import run

    with tempfile.TemporaryDirectory(prefix="retriever-mcpo-") as directory:
        config_path = Path(directory) / "config.json"
        with config_path.open("x", encoding="utf-8") as file:
            os.chmod(config_path, 0o600)
            json.dump(config, file)
        asyncio.run(
            run(
                host=os.environ.get("MCPO_HOST", "127.0.0.1"),
                port=port,
                api_key=api_key,
                strict_auth=True,
                cors_allow_origins=[f"http://127.0.0.1:{port}"],
                config_path=str(config_path),
            )
        )


if __name__ == "__main__":
    main()
