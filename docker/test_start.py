"""Credential-free checks for the Docker/MCPO launcher."""

import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import types
import unittest
from unittest.mock import patch

import start


LAUNCHER = Path(__file__).with_name("start.py")
NATIVE_LAUNCHER = Path(__file__).resolve().parent.parent / "start-server.sh"


def native_forwarded_variables():
    """The allowlist start-server.sh hands the native guard and server."""
    text = NATIVE_LAUNCHER.read_text()
    block = re.search(r"^forwarded_variables=\(\n(.*?)\n\)$", text, re.S | re.M)
    if block is None:
        raise AssertionError("start-server.sh has no forwarded_variables list")
    return {line.strip() for line in block.group(1).splitlines() if line.strip()}


class LauncherTests(unittest.TestCase):
    def test_missing_api_key_fails_before_importing_mcpo(self):
        for value in (None, "", " \t\n"):
            with self.subTest(value=value):
                env = {"PATH": os.defpath}
                if value is not None:
                    env["MCP_API_KEY"] = value
                result = subprocess.run(
                    [sys.executable, str(LAUNCHER)],
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertEqual(
                    result.stderr.strip(),
                    "MCP_API_KEY must be set to a non-blank value",
                )

    def test_invalid_port_fails_before_importing_mcpo(self):
        for port in ("0", "65536", "not-a-port", "", "-1", "80.5"):
            with self.subTest(port=port):
                result = subprocess.run(
                    [sys.executable, str(LAUNCHER)],
                    env={"PATH": os.defpath, "MCP_API_KEY": "fixture-token", "PORT": port},
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stderr.strip(), "PORT must be an integer from 1 to 65535")

    def test_explicit_binding_and_port_with_error_cleanup(self):
        paths = []
        mcpo_main = types.ModuleType("mcpo.main")

        async def fail_run(**kwargs):
            self.assertEqual(kwargs["host"], "0.0.0.0")
            self.assertEqual(kwargs["port"], 8123)
            self.assertEqual(kwargs["cors_allow_origins"], ["http://127.0.0.1:8123"])
            paths.append(Path(kwargs["config_path"]))
            raise RuntimeError("fixture startup failure")

        setattr(mcpo_main, "run", fail_run)
        with patch.dict(os.environ, {"MCP_API_KEY": "fixture-token", "MCPO_HOST": "0.0.0.0", "PORT": "8123"}, clear=True), patch.dict(
            sys.modules, {"mcpo": types.ModuleType("mcpo"), "mcpo.main": mcpo_main}
        ):
            with self.assertRaisesRegex(RuntimeError, "fixture startup failure"):
                start.main()
        self.assertEqual(len(paths), 1)
        self.assertFalse(paths[0].parent.exists())

    def test_private_config_round_trips_provider_values(self):
        api_key = "fixture-proxy-token"
        provider_value = 'fixture-"quoted"\\value\n$NOT_EXPANDED=✓'
        env = {
            "MCP_API_KEY": api_key,
            "YOU_API_KEY": provider_value,
            "FIRECRAWL_BASE_URL": "http://127.0.0.1:9999/v2",
            "RETRIEVER_RESULT_DIR": "/tmp/fixture-results",
            "RETRIEVER_RESULT_MAX_BYTES": "4096",
        }
        config_paths = []
        mcpo_main = types.ModuleType("mcpo.main")

        async def inspect_run(**kwargs):
            self.assertEqual(kwargs["api_key"], api_key)
            self.assertTrue(kwargs["strict_auth"])
            self.assertEqual(kwargs.get("host"), "127.0.0.1")
            self.assertEqual(kwargs["port"], 8000)
            self.assertEqual(kwargs["cors_allow_origins"], ["http://127.0.0.1:8000"])
            self.assertNotIn("MCP_API_KEY", os.environ)
            path = Path(kwargs["config_path"])
            config_paths.append(path)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o700)
            config = json.loads(path.read_text())
            self.assertEqual(list(config["mcpServers"]), ["retriever"])
            server = config["mcpServers"]["retriever"]
            self.assertEqual(server["command"], "node")
            self.assertEqual(server["args"], [str(LAUNCHER.resolve().parent.parent / "dist/index.js")])
            expected = {k: v for k, v in env.items() if k != "MCP_API_KEY"}
            expected["RETRIEVER_CREDENTIALS_FILE"] = "none"
            self.assertEqual(server["env"], expected)
            self.assertNotIn(api_key, path.read_text())

        mcpo_main.run = inspect_run
        with patch.dict(os.environ, env, clear=True), patch.dict(
            sys.modules, {"mcpo": types.ModuleType("mcpo"), "mcpo.main": mcpo_main}
        ):
            start.main()
        self.assertEqual(len(config_paths), 1)
        self.assertFalse(config_paths[0].parent.exists())

    def test_server_settings_match_the_native_launcher(self):
        # Same provider and RETRIEVER_* settings as start-server.sh. The
        # guard's GUARD_* settings and MCP_API_KEY (MCPO's own key) stay
        # out; the launcher passes the two RETRIEVER_* names it handles
        # outside its list as well.
        native = native_forwarded_variables()
        self.assertIn("RETRIEVER_SPEND_CAPS", native)
        expected = {
            name
            for name in native
            if name != "MCP_API_KEY" and not name.startswith("GUARD_")
        } | {"RETRIEVER_TOOL_GROUPS", "RETRIEVER_CREDENTIALS_FILE"}
        self.assertEqual(set(start.PROVIDER_ENV), expected)
        self.assertEqual(len(start.PROVIDER_ENV), len(set(start.PROVIDER_ENV)))

    def run_with_env(self, env):
        captured = []
        mcpo_main = types.ModuleType("mcpo.main")

        async def capture(**kwargs):
            captured.append(json.loads(Path(kwargs["config_path"]).read_text()))

        mcpo_main.run = capture
        with patch.dict(os.environ, {"MCP_API_KEY": "fixture-token", **env}, clear=True), patch.dict(
            sys.modules, {"mcpo": types.ModuleType("mcpo"), "mcpo.main": mcpo_main}
        ):
            start.main()
        return captured[0]["mcpServers"]["retriever"]["env"]

    def test_credentials_file_is_off_unless_named(self):
        self.assertEqual(self.run_with_env({})["RETRIEVER_CREDENTIALS_FILE"], "none")
        named = self.run_with_env({"RETRIEVER_CREDENTIALS_FILE": "/run/secrets/retriever.env"})
        self.assertEqual(named["RETRIEVER_CREDENTIALS_FILE"], "/run/secrets/retriever.env")

    def test_operator_controls_and_empty_groups_reach_the_server(self):
        env = self.run_with_env(
            {
                "RETRIEVER_SPEND_CAPS": "exa:daily:usd=1",
                "RETRIEVER_TOOL_GROUPS": "",
                "SEARXNG_URL": "http://127.0.0.1:8888",
                "GUARD_MAX_CONNECTIONS": "9",
                "UNRELATED_SECRET": "fixture",
            }
        )
        self.assertEqual(env["RETRIEVER_SPEND_CAPS"], "exa:daily:usd=1")
        self.assertEqual(env["RETRIEVER_TOOL_GROUPS"], "")
        self.assertEqual(env["SEARXNG_URL"], "http://127.0.0.1:8888")
        self.assertNotIn("GUARD_MAX_CONNECTIONS", env)
        self.assertNotIn("UNRELATED_SECRET", env)
        self.assertNotIn("MCP_API_KEY", env)

    def test_brave_search_key_maps_like_the_native_launcher(self):
        # start-server.sh: BRAVE_API_KEY="${BRAVE_API_KEY:-${BRAVE_SEARCH_API_KEY:-}}"
        mapped = self.run_with_env({"BRAVE_SEARCH_API_KEY": "brave-fixture"})
        self.assertEqual(mapped["BRAVE_API_KEY"], "brave-fixture")
        self.assertNotIn("BRAVE_SEARCH_API_KEY", mapped)
        both = self.run_with_env(
            {"BRAVE_API_KEY": "primary-fixture", "BRAVE_SEARCH_API_KEY": "secondary-fixture"}
        )
        self.assertEqual(both["BRAVE_API_KEY"], "primary-fixture")
        empty = self.run_with_env({"BRAVE_API_KEY": "", "BRAVE_SEARCH_API_KEY": "fallback-fixture"})
        self.assertEqual(empty["BRAVE_API_KEY"], "fallback-fixture")
        self.assertNotIn("BRAVE_API_KEY", self.run_with_env({"BRAVE_SEARCH_API_KEY": ""}))

    def test_empty_values_stay_out_like_the_native_launcher(self):
        # start-server.sh forwards a setting only with a value; an empty
        # RETRIEVER_MAX_INFLIGHT would stop the stdio server.
        env = self.run_with_env(
            {
                "RETRIEVER_MAX_INFLIGHT": "",
                "TAVILY_API_KEY": "",
                "RETRIEVER_TOOL_GROUPS": "",
                "RETRIEVER_CREDENTIALS_FILE": "",
            }
        )
        self.assertNotIn("RETRIEVER_MAX_INFLIGHT", env)
        self.assertNotIn("TAVILY_API_KEY", env)
        # An explicitly empty group list must still reach the server.
        self.assertEqual(env["RETRIEVER_TOOL_GROUPS"], "")
        self.assertEqual(env["RETRIEVER_CREDENTIALS_FILE"], "none")


if __name__ == "__main__":
    unittest.main()
