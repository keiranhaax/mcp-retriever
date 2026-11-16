#!/usr/bin/env bash
# Sourced by start-server.sh before it derives BRAVE_API_KEY.
#
# A Brave key pool rotates BRAVE_API_KEY, the key the server receives,
# by one position per start. The pool is the first of BRAVE_API_KEYS,
# BRAVE_API_KEYS_FILE, BRAVE_SEARCH_API_KEYS and
# BRAVE_SEARCH_API_KEYS_FILE that is set: a comma-separated list, or a
# file with one key per line (blank lines and '#' comments ignored).
# The position is kept in ${XDG_STATE_HOME:-$HOME/.local/state}/
# mcp-retriever (mode 0700). Without a pool nothing changes and no
# state is written. Keys are never printed.
set -euo pipefail

brave_key_pool() {
	local name file_variable
	for name in BRAVE_API_KEYS BRAVE_SEARCH_API_KEYS; do
		if [[ -n "${!name:-}" ]]; then
			printf '%s\n' "${!name}" | tr ',' '\n'
			return 0
		fi
		file_variable="${name}_FILE"
		if [[ -n "${!file_variable:-}" ]]; then
			if [[ ! -f "${!file_variable}" || ! -r "${!file_variable}" ]]; then
				printf '%s is not a readable file\n' "${file_variable}" >&2
				return 1
			fi
			cat -- "${!file_variable}"
			return 0
		fi
	done
}

rotate_brave_key() {
	local pool state_dir index_file lock_fd index=0
	local -a keys=()
	pool="$(brave_key_pool)"
	mapfile -t keys < <(
		printf '%s\n' "${pool}" |
			sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' \
				-e '/^#/d' -e '/^$/d'
	)
	if [[ ${#keys[@]} -eq 0 ]]; then
		return 0
	fi

	state_dir="${XDG_STATE_HOME:-${HOME}/.local/state}/mcp-retriever"
	(umask 077 && mkdir -p -- "${state_dir}")
	chmod 700 -- "${state_dir}"
	index_file="${state_dir}/brave-key.index"

	exec {lock_fd}>"${state_dir}/brave-key.lock"
	flock -x "${lock_fd}"
	if [[ -f "${index_file}" ]]; then
		index="$(<"${index_file}")"
	fi
	if [[ ! "${index}" =~ ^[0-9]{1,9}$ ]]; then
		index=0
	fi
	export BRAVE_API_KEY="${keys[$((index % ${#keys[@]}))]}"
	(umask 077 && printf '%s\n' "$(((index + 1) % ${#keys[@]}))" >"${index_file}")
	flock -u "${lock_fd}"
	exec {lock_fd}>&-
}

rotate_brave_key
