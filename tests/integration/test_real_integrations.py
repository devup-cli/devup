from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "src"
NPM_BIN = ROOT / "packages" / "npm" / "bin" / "devup.js"
FIXTURES = ROOT / "tests" / "fixtures" / "integrations"
REQUIRE_INTEGRATIONS = os.environ.get("DEVUP_REQUIRE_INTEGRATIONS") == "1"


def _run_py(args: list[str], cwd: Path, timeout: int = 45) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["PYTHONPATH"] = str(SRC)
    return subprocess.run(
        [sys.executable, "-m", "devup", *args],
        cwd=str(cwd),
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def _run_node(args: list[str], cwd: Path, timeout: int = 45) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["node", str(NPM_BIN), *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


class IntegrationFixtureTests(unittest.TestCase):
    def test_all_new_fixtures_discover_validate_and_dry_run_parity(self) -> None:
        expected = {
            "cargo_app": "build",
            "go_mod_app": "run:api",
            "go_work_app": "svc_a:build",
            "taskfile_app": "hello",
            "mise_app": "hello",
            "makefile_app": "hello",
            "justfile_app": "hello",
        }
        for name, expected_task in expected.items():
            proj = FIXTURES / name
            with self.subTest(fixture=name):
                py_list = _run_py(["list", "--json"], proj)
                nd_list = _run_node(["list", "--json"], proj)
                self.assertEqual(py_list.returncode, 0, py_list.stderr)
                self.assertEqual(nd_list.returncode, 0, nd_list.stderr)
                py_tasks = json.loads(py_list.stdout)["tasks"]
                nd_tasks = json.loads(nd_list.stdout)["tasks"]
                self.assertEqual(set(py_tasks.keys()), set(nd_tasks.keys()))
                self.assertIn(expected_task, py_tasks)

                py_val = _run_py(["validate", "--json"], proj)
                nd_val = _run_node(["validate", "--json"], proj)
                self.assertEqual(py_val.returncode, 0, py_val.stdout)
                self.assertEqual(nd_val.returncode, 0, nd_val.stdout)

                py_dry = _run_py(["--no-color", "--dry-run", expected_task], proj)
                nd_dry = _run_node(["--no-color", "--dry-run", expected_task], proj)
                self.assertEqual(py_dry.returncode, 0)
                self.assertEqual(nd_dry.returncode, 0)
                self.assertEqual(py_dry.stdout, nd_dry.stdout)

    def _require_tool(self, binary: str, label: str) -> None:
        if shutil.which(binary):
            return
        if REQUIRE_INTEGRATIONS:
            self.fail(f"Required toolchain '{binary}' ({label}) not found on PATH while DEVUP_REQUIRE_INTEGRATIONS=1")
        self.skipTest(f"{label} not installed")

    def test_cargo_real_execution(self) -> None:
        self._require_tool("cargo", "cargo toolchain")
        proj = FIXTURES / "cargo_app"
        for label, runner in (("python", _run_py), ("node", _run_node)):
            with self.subTest(runtime=label):
                res = runner(["--no-color", "run", "run"], proj, timeout=120)
                self.assertEqual(res.returncode, 0, f"{label}: {res.stdout}\n{res.stderr}")
                self.assertIn("CARGO_FIXTURE_READY", res.stdout)

    def test_go_mod_and_go_work_real_execution(self) -> None:
        self._require_tool("go", "go toolchain")
        for label, runner in (("python", _run_py), ("node", _run_node)):
            with self.subTest(runtime=label):
                res_mod = runner(["--no-color", "run:api"], FIXTURES / "go_mod_app", timeout=60)
                self.assertEqual(res_mod.returncode, 0, f"{label}: {res_mod.stdout}\n{res_mod.stderr}")
                self.assertIn("GO_MOD_FIXTURE_READY", res_mod.stdout)

                res_work = runner(["--no-color", "svc_a:build", "svc_b:build"], FIXTURES / "go_work_app", timeout=60)
                self.assertEqual(res_work.returncode, 0, f"{label}: {res_work.stdout}\n{res_work.stderr}")

    def test_taskfile_real_execution(self) -> None:
        self._require_tool("task", "task (Taskfile) binary")
        for label, runner in (("python", _run_py), ("node", _run_node)):
            with self.subTest(runtime=label):
                res = runner(["--no-color", "hello"], FIXTURES / "taskfile_app")
                self.assertEqual(res.returncode, 0, f"{label}: {res.stdout}\n{res.stderr}")
                self.assertIn("TASKFILE_HELLO_OK", res.stdout)

    def test_mise_real_execution(self) -> None:
        self._require_tool("mise", "mise binary")
        for label, runner in (("python", _run_py), ("node", _run_node)):
            with self.subTest(runtime=label):
                res = runner(["--no-color", "hello"], FIXTURES / "mise_app")
                self.assertEqual(res.returncode, 0, f"{label}: {res.stdout}\n{res.stderr}")
                self.assertIn("MISE_HELLO_OK", res.stdout)

    def test_makefile_real_execution(self) -> None:
        self._require_tool("make", "make binary")
        for label, runner in (("python", _run_py), ("node", _run_node)):
            with self.subTest(runtime=label):
                res = runner(["--no-color", "hello"], FIXTURES / "makefile_app")
                self.assertEqual(res.returncode, 0, f"{label}: {res.stdout}\n{res.stderr}")
                self.assertIn("MAKEFILE_HELLO_OK", res.stdout)

    def test_justfile_real_execution(self) -> None:
        self._require_tool("just", "just binary")
        for label, runner in (("python", _run_py), ("node", _run_node)):
            with self.subTest(runtime=label):
                res = runner(["--no-color", "hello"], FIXTURES / "justfile_app")
                self.assertEqual(res.returncode, 0, f"{label}: {res.stdout}\n{res.stderr}")
                self.assertIn("JUSTFILE_HELLO_OK", res.stdout)


if __name__ == "__main__":
    unittest.main()
