#!/bin/bash
set -euo pipefail
umask 077

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "${script_dir}"

# Read only GitHub credentials from the shared copilot-api environment, or
# from the file RETRIEVER_GITHUB_ENV_FILE names. Do not inherit unrelated
# secrets into the Retriever process. The file is read once, here at start:
# a rotated token reaches the server with the next restart. Set the override
# in the launcher's own environment (PM2), not in .env, which is read later.
github_env_file="${RETRIEVER_GITHUB_ENV_FILE:-/home/ubuntu/copilot-api/.env}"
if [[ -n "${RETRIEVER_GITHUB_ENV_FILE:-}" && ! -f "${github_env_file}" ]]; then
	printf 'RETRIEVER_GITHUB_ENV_FILE is not a file: %s\n' "${github_env_file}" >&2
	exit 1
fi
copilot_github_api_key=''
if [[ -f "${github_env_file}" ]]; then
	copilot_github_api_key="$(
		set +u
		set -a
		# shellcheck source=/dev/null
		source "${github_env_file}"
		printf '%s' "${GH_TOKEN:-${GITHUB_TOKEN:-${GITHUB_API_KEY:-}}}"
	)"
fi

set -a
if [[ -f .env ]]; then
	# shellcheck source=/dev/null
	source .env
fi
set +a

# The project was renamed from Omnisearch. Refuse legacy OMNISEARCH_*
# settings instead of silently dropping them, which would switch off
# controls such as spending caps. Print names only, never values.
legacy_variables="$(compgen -v OMNISEARCH_ || true)"
if [[ -n "${legacy_variables}" ]]; then
	printf 'Rename legacy settings to RETRIEVER_*: %s\n' "${legacy_variables//$'\n'/ }" >&2
	exit 1
fi

# Pick the runtime deliberately rather than whatever node PM2's PATH
# happens to find first. The guard starts the proxy and the stdio server
# with the same binary.
if [[ -n "${RETRIEVER_NODE_BIN:-}" ]]; then
	node_bin="$(command -v -- "${RETRIEVER_NODE_BIN}" || true)"
	if [[ -z "${node_bin}" || ! -x "${node_bin}" ]]; then
		printf 'RETRIEVER_NODE_BIN is not an executable: %s\n' "${RETRIEVER_NODE_BIN}" >&2
		exit 1
	fi
else
	node_bin="$(command -v node || true)"
	if [[ -z "${node_bin}" ]]; then
		printf 'No node on PATH; set RETRIEVER_NODE_BIN\n' >&2
		exit 1
	fi
fi
node_version="$("${node_bin}" --version 2>/dev/null || true)"
node_major="${node_version#v}"
node_major="${node_major%%.*}"
if [[ ! "${node_major}" =~ ^[0-9]+$ ]] || ((node_major < 22)); then
	printf 'Node.js 22 or newer is required; %s reports %s\n' "${node_bin}" "${node_version:-no version}" >&2
	exit 1
fi
printf 'start-server: Node.js %s at %s\n' "${node_version}" "${node_bin}" >&2

# Keep GitHub auth centralized so retriever follows the token used by
# copilot-api after rotation (and a restart) without inheriting its full
# environment.
export GITHUB_API_KEY="${copilot_github_api_key:-${GH_TOKEN:-${GITHUB_TOKEN:-${GITHUB_API_KEY:-}}}}"

# A configured key pool sets BRAVE_API_KEY first; without one this
# changes nothing.
if [[ -f ./brave-key-rotation.sh ]]; then
	# shellcheck source=/dev/null
	source ./brave-key-rotation.sh
fi

# Upstream expects BRAVE_API_KEY; local .env uses BRAVE_SEARCH_API_KEY
export BRAVE_API_KEY="${BRAVE_API_KEY:-${BRAVE_SEARCH_API_KEY:-}}"

: "${MCP_API_KEY:?MCP_API_KEY must be set}"
: "${PORT:=8000}"
: "${BIND_HOST:=0.0.0.0}"

# PM2 can start before Tailscale has restored its interface during boot. Wait
# briefly for an explicitly configured interface address instead of falling
# back to every network interface.
if [[ "${BIND_HOST}" != "0.0.0.0" && "${BIND_HOST}" != "::" ]]; then
	bind_ready=false
	for _ in {1..30}; do
		# Read the whole listing before matching: grep -q stops at the first
		# match, and ip, killed by SIGPIPE, would fail the pipeline.
		addresses="$(ip -o address show || true)"
		if [[ "${addresses}" == *" ${BIND_HOST}/"* ]]; then
			bind_ready=true
			break
		fi
		sleep 2
	done
	if [[ "${bind_ready}" != true ]]; then
		printf 'BIND_HOST is not assigned after 60 seconds: %s\n' "${BIND_HOST}" >&2
		exit 1
	fi
fi

# The guard owns the public socket and needs an explicit bind address to
# build its Host allowlist; refusing a wildcard bind keeps the edge
# fail-closed. GUARD_PUBLIC_HOSTS names the TLS hostname Caddy forwards
# with the original Host header preserved.
if [[ "${BIND_HOST}" == "0.0.0.0" || "${BIND_HOST}" == "::" ]]; then
	printf 'BIND_HOST must be an explicit address when the guard fronts the server: %s\n' "${BIND_HOST}" >&2
	exit 1
fi
: "${GUARD_PUBLIC_HOSTS:=mcp.keiranh.cloud}"
: "${GUARD_UPSTREAM_PORT:=8002}"
# PM2's max_memory_restart sees only the guard. The guard's watchdog stops
# the whole tree (guard, proxy and stdio server) for a restart once it stays
# above this many MiB; 0 turns it off.
: "${GUARD_MAX_TREE_RSS_MB:=1024}"
GUARD_LISTEN_HOST="${BIND_HOST}"
GUARD_LISTEN_PORT="${PORT}"
GUARD_ALLOWED_HOSTS="${GUARD_ALLOWED_HOSTS:-${BIND_HOST}:${PORT},${GUARD_PUBLIC_HOSTS}}"
export GUARD_LISTEN_HOST GUARD_LISTEN_PORT GUARD_ALLOWED_HOSTS GUARD_UPSTREAM_PORT

# Credentials and runtime controls the server may receive, one per line
# (docker/test_start.py compares this list with the Docker launcher).
# Anything else stays out, so PM2 or an interactive deployment shell
# cannot leak unrelated model secrets into the MCP process.
forwarded_variables=(
  TAVILY_API_KEY
  BRAVE_API_KEY
  BRAVE_ANSWERS_API_KEY
  GITHUB_API_KEY
  EXA_API_KEY
  YOU_API_KEY
  LINKUP_API_KEY
  CONTEXT_DEV_API_KEY
  SEARXNG_URL
  FIRECRAWL_API_KEY
  FIRECRAWL_BASE_URL
  FIRECRAWL_AGENT_URL
  MCP_API_KEY
  GUARD_LISTEN_HOST
  GUARD_LISTEN_PORT
  GUARD_ALLOWED_HOSTS
  GUARD_UPSTREAM_PORT
  GUARD_MAX_BODY_BYTES
  GUARD_BODY_READ_TIMEOUT_MS
  GUARD_MAX_CONNECTIONS
  GUARD_MAX_INFLIGHT_REQUESTS
  GUARD_MAX_LISTEN_STREAMS
  GUARD_RATE_LIMIT_REQUESTS
  GUARD_RATE_LIMIT_WINDOW_MS
  GUARD_MAX_TREE_RSS_MB
  RETRIEVER_MAX_INFLIGHT
  RETRIEVER_STDIO_MAX_FRAME_BYTES
  RETRIEVER_STDIO_MAX_OUTPUT_BYTES
  RETRIEVER_RESULT_DIR
  RETRIEVER_RESULT_TTL_MS
  RETRIEVER_RESULT_MAX_BYTES
  RETRIEVER_RESULT_STORE_MAX_BYTES
  RETRIEVER_HTTP_CACHE_BYTES
  RETRIEVER_HTTP_CACHE_TTL_MS
  RETRIEVER_CALL_LOG
  RETRIEVER_SPEND_CAPS
  RETRIEVER_FIRECRAWL_AGENT_MAX_CREDITS
  RETRIEVER_PROVIDER_COOLDOWN_MS
  SENTRY_DSN
)

USER="${USER:-ubuntu}"
LANG="${LANG:-C.UTF-8}"
NODE_ENV=production
# This deployment's providers are exactly the ones allowlisted above. The
# per-user file written by `mcp-retriever setup` stays out unless the
# operator names one, so it cannot add a provider this launcher left out.
RETRIEVER_CREDENTIALS_FILE="${RETRIEVER_CREDENTIALS_FILE:-none}"
export HOME PATH USER LANG NODE_ENV RETRIEVER_CREDENTIALS_FILE
declare -A allowed=(
  [HOME]=1 [PATH]=1 [USER]=1 [LANG]=1 [NODE_ENV]=1
  [RETRIEVER_CREDENTIALS_FILE]=1
)

# An explicitly empty group setting must reach the server and fail closed,
# rather than becoming an unset value that enables the default full catalog.
if [[ -v RETRIEVER_TOOL_GROUPS ]]; then
  export RETRIEVER_TOOL_GROUPS
  allowed[RETRIEVER_TOOL_GROUPS]=1
fi

# Other settings pass only with a value.
for variable in "${forwarded_variables[@]}"; do
  if [[ -n "${!variable:-}" ]]; then
    export "${variable?}"
    allowed["${variable}"]=1
  fi
done

# Withdraw every other exported variable and function from the server's
# environment. The values travel in the environment of the exec'd node
# only, never in any process's arguments, which other local users can
# read (env -i VAR=value would put them there).
while IFS= read -r variable; do
  if [[ -z "${allowed["${variable}"]:-}" ]]; then
    export -n "${variable?}"
  fi
done < <(compgen -e)
while read -r _ _ function_name; do
  export -nf "${function_name?}"
done < <(declare -Fx)

# The guard spawns the pinned project-local mcp-proxy on loopback and the
# stdio server beneath it; PM2 keeps managing this single process.
exec "${node_bin}" ./dist/guard.js
