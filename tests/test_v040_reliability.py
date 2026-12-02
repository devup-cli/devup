from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from devup.cli import main as cli_main
from devup.diagnostics import redact_text
from devup.models import Task, WorkspaceConfig
from devup.readiness import validate_ready_url
from devup.runner import RunOptions, run_tasks


class V040ReliabilityTests(unittest.TestCase):
    def test_b1_watch_restart_before_readiness_does_not_release_dependents(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            trigger = root / "trigger.txt"
            trigger.write_text("v1\n", encoding="utf-8")
            marker = root / "downstream_ran.txt"

            up_script = root / "up.py"
            up_script.write_text(
                "import pathlib, time\n"
                "t = pathlib.Path('trigger.txt').read_text().strip()\n"
                "print('UP:' + t, flush=True)\n"
                "if t == 'v2':\n"
                "    print('SERVICE_READY', flush=True)\n"
                "time.sleep(10)\n",
                encoding="utf-8",
            )
            up_cmd = f'"{sys.executable}" "{up_script}"'
            down_cmd = (
                f'"{sys.executable}" -c "'
                "import pathlib; "
                "pathlib.Path('downstream_ran.txt').write_text('ran', encoding='utf-8'); "
                "print('DOWN_DONE', flush=True)"
                '"'
            )

            cfg = WorkspaceConfig(
                root=root,
                tasks={
                    "up": Task(
                        name="up",
                        command=up_cmd,
                        source="test",
                        cwd=root,
                        ready_pattern="SERVICE_READY",
                        ready_timeout=8.0,
                        watch=["trigger.txt"],
                        watch_enabled=True,
                    ),
                    "down": Task(
                        name="down",
                        command=down_cmd,
                        source="test",
                        cwd=root,
                        depends_on=["up"],
                    ),
                },
            )

            stop_sig = threading.Event()
            stream = io.StringIO()

            def driver() -> None:
                time.sleep(0.5)
                # Before v2, downstream must NOT have run.
                self.assertFalse(marker.exists(), "downstream ran before upstream became ready")
                trigger.write_text("v2\n", encoding="utf-8")
                deadline = time.monotonic() + 6.0
                while time.monotonic() < deadline and not marker.exists():
                    time.sleep(0.1)
                time.sleep(0.2)
                stop_sig.set()

            t = threading.Thread(target=driver, daemon=True)
            t.start()
            results = run_tasks(
                cfg,
                ["down"],
                RunOptions(color=False, port_check=False, watch_interval=0.15),
                stream=stream,
                stop_signal=stop_sig,
            )
            t.join(timeout=2.0)

            self.assertTrue(marker.exists(), f"downstream did not run after v2 became ready:\n{stream.getvalue()}")
            by_name = {r.name: r for r in results}
            self.assertEqual(by_name["down"].status, "ok")

    def test_b2_universal_ready_timeout_for_pattern_and_combined(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            down_marker = root / "down.txt"

            # 1. ready_pattern never emitted -> times out
            cfg = WorkspaceConfig(
                root=root,
                tasks={
                    "svc": Task(
                        name="svc",
                        command=f'"{sys.executable}" -c "import time; print(\'booting\', flush=True); time.sleep(10)"',
                        source="test",
                        cwd=root,
                        ready_pattern="NEVER_ARRIVES",
                        ready_timeout=0.5,
                    ),
                    "down": Task(
                        name="down",
                        command=f'"{sys.executable}" -c "import pathlib; pathlib.Path(\'down.txt\').write_text(\'x\')"',
                        source="test",
                        cwd=root,
                        depends_on=["svc"],
                    ),
                },
            )
            stream = io.StringIO()
            results = run_tasks(cfg, ["down"], RunOptions(color=False, port_check=False), stream=stream)
            by_name = {r.name: r for r in results}
            self.assertEqual(by_name["svc"].status, "failed")
            self.assertEqual(by_name["down"].status, "skipped")
            self.assertFalse(down_marker.exists())
            self.assertIn("readiness check timed out", stream.getvalue())

            # 2. Cancellation while waiting for readiness
            stop_sig = threading.Event()
            cfg2 = WorkspaceConfig(
                root=root,
                tasks={
                    "svc": Task(
                        name="svc",
                        command=f'"{sys.executable}" -c "import time; time.sleep(10)"',
                        source="test",
                        cwd=root,
                        ready_pattern="NEVER_ARRIVES",
                        ready_timeout=10.0,
                    ),
                    "down": Task(
                        name="down",
                        command=f'"{sys.executable}" -c "import pathlib; pathlib.Path(\'down.txt\').write_text(\'x\')"',
                        source="test",
                        cwd=root,
                        depends_on=["svc"],
                    ),
                },
            )
            threading.Timer(0.25, stop_sig.set).start()
            stream2 = io.StringIO()
            results2 = run_tasks(
                cfg2,
                ["down"],
                RunOptions(color=False, port_check=False),
                stream=stream2,
                stop_signal=stop_sig,
            )
            by_name2 = {r.name: r for r in results2}
            self.assertEqual(by_name2["svc"].status, "stopped")
            self.assertEqual(by_name2["down"].status, "skipped")
            self.assertFalse(down_marker.exists())

    def test_b3_early_exit_zero_with_unsatisfied_readiness_fails_and_skips_dependent(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            down_marker = root / "down_ran.txt"
            cfg = WorkspaceConfig(
                root=root,
                tasks={
                    "svc": Task(
                        name="svc",
                        command=f'"{sys.executable}" -c "print(\'exiting early\', flush=True)"',
                        source="test",
                        cwd=root,
                        ready_pattern="READY",
                        ready_timeout=5.0,
                    ),
                    "down": Task(
                        name="down",
                        command=f'"{sys.executable}" -c "import pathlib; pathlib.Path(\'down_ran.txt\').write_text(\'yes\')"',
                        source="test",
                        cwd=root,
                        depends_on=["svc"],
                    ),
                },
            )
            stream = io.StringIO()
            results = run_tasks(cfg, ["down"], RunOptions(color=False, port_check=False), stream=stream)
            by_name = {r.name: r for r in results}
            self.assertEqual(by_name["svc"].status, "failed")
            self.assertNotEqual(by_name["svc"].exit_code, 0)
            self.assertEqual(by_name["down"].status, "skipped")
            self.assertFalse(down_marker.exists())

    def test_c1_bounded_group_buffer_preserves_all_lines_and_save_logs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            log_path = root / "logs" / "run.log"
            cfg = WorkspaceConfig(
                root=root,
                tasks={
                    "chatty": Task(
                        name="chatty",
                        command=f'"{sys.executable}" -c "for i in range(25): print(f\'line-{{i}}\', flush=True)"',
                        source="test",
                        cwd=root,
                    ),
                },
            )
            stream = io.StringIO()
            results = run_tasks(
                cfg,
                ["chatty"],
                RunOptions(
                    color=False,
                    port_check=False,
                    buffer_mode="group",
                    group_buffer_limit=5,
                    save_logs=log_path,
                ),
                stream=stream,
            )
            self.assertEqual(results[0].status, "ok")
            out_text = stream.getvalue()
            log_text = log_path.read_text(encoding="utf-8")
            for i in range(25):
                self.assertIn(f"line-{i}", out_text)
                self.assertIn(f"line-{i}", log_text)

            # Byte-bounded group buffer & oversized single line
            big_line = "X" * 300
            cfg_bytes = WorkspaceConfig(
                root=root,
                tasks={
                    "big": Task(
                        name="big",
                        command=f'"{sys.executable}" -c "print(\'a\'*40); print(\'b\'*40); print({big_line!r})"',
                        source="test",
                        cwd=root,
                    ),
                },
            )
            stream_bytes = io.StringIO()
            res_bytes = run_tasks(
                cfg_bytes,
                ["big"],
                RunOptions(
                    color=False,
                    port_check=False,
                    buffer_mode="group",
                    group_buffer_limit=100,
                    group_buffer_max_bytes=120,
                ),
                stream=stream_bytes,
            )
            self.assertEqual(res_bytes[0].status, "ok")
            self.assertIn(big_line, stream_bytes.getvalue())

            # Very large newline-free output (150 KiB)
            cfg_no_nl = WorkspaceConfig(
                root=root,
                tasks={
                    "nonl": Task(
                        name="nonl",
                        command=f'"{sys.executable}" -c "import sys; sys.stdout.write(\'Z\' * 150000); sys.stdout.flush()"',
                        source="test",
                        cwd=root,
                    ),
                },
            )
            stream_no_nl = io.StringIO()
            res_no_nl = run_tasks(
                cfg_no_nl,
                ["nonl"],
                RunOptions(color=False, port_check=False, buffer_mode="group", group_buffer_max_bytes=4096),
                stream=stream_no_nl,
            )
            self.assertEqual(res_no_nl[0].status, "ok")
            self.assertGreaterEqual(stream_no_nl.getvalue().count("Z"), 150000)

    def test_c2_invalid_save_logs_path_returns_error_cleanly(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            blocker = root / "not_a_dir"
            blocker.write_text("file", encoding="utf-8")
            bad_log = blocker / "child.log"
            cfg = WorkspaceConfig(
                root=root,
                tasks={
                    "ok": Task(name="ok", command=f'"{sys.executable}" -c "print(1)"', source="test", cwd=root),
                },
            )
            stream = io.StringIO()
            results = run_tasks(
                cfg,
                ["ok"],
                RunOptions(color=False, port_check=False, save_logs=bad_log),
                stream=stream,
            )
            self.assertEqual(len(results), 1)
            self.assertEqual(results[0].status, "error")
            self.assertNotEqual(results[0].exit_code, 0)
            self.assertIn("Failed to open log file", stream.getvalue())

    def test_c3_redaction_covers_json_secrets_and_debug_output(self) -> None:
        sample = '{"api_key": "sk-secret-123456"} Authorization: Bearer tok_abc123 https://admin:pw123@example.com/api'
        redacted = redact_text(sample)
        self.assertNotIn("sk-secret-123456", redacted)
        self.assertNotIn("tok_abc123", redacted)
        self.assertNotIn("pw123", redacted)

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "devup.toml").write_text(
                '[tasks.api]\ncommand = "echo ok"\n',
                encoding="utf-8",
            )
            out = io.StringIO()
            os.environ["DEVUP_TEST_API_KEY"] = "supersecretvalue999"
            try:
                rc = cli_main(["-C", str(root), "list", "-v"], stream=out)
            finally:
                os.environ.pop("DEVUP_TEST_API_KEY", None)
            self.assertEqual(rc, 0)
            self.assertNotIn("supersecretvalue999", out.getvalue())

    def test_d1_validate_ready_url_parity(self) -> None:
        valid_urls = [
            "http://127.0.0.1:8000/health",
            "https://localhost:8443/api?ready=1",
            "http://[::1]:8080/status",
            "http://example.com",
        ]
        for u in valid_urls:
            self.assertEqual(validate_ready_url(u), u)

        invalid_urls = [
            "",
            "ftp://localhost:21/file",
            "http://localhost:99999/health",
            "http://localhost:0/health",
            "http://localhost:abc/health",
            "http://:8000/health",
            "http://[::1/health",
            "http://user:pass@localhost:8000/health",
            "not a url",
        ]
        for u in invalid_urls:
            with self.assertRaises(ValueError, msg=f"Expected ValueError for {u!r}"):
                validate_ready_url(u)

    def test_d3_differential_toml_parser_parity(self) -> None:
        valid_docs = [
            'default = ["api"]\n[tasks.api]\ncommand = "echo hi"\nport = 8_000\n',
            'a.b.c = 42\ninline = { x = 1, y = "two" }\narr = [1, 2, 3]\n',
            '[[items]]\nname = "one"\n[[items]]\nname = "two"\n',
        ]
        invalid_docs = [
            "a.b = 1\n[a]\nc = 2\n",
            "a = { b = 1 }\na.c = 2\n",
            "x = 01\n",
            "x = 1__000\n",
            's = "\\uD800"\n',
        ]

        script = """
import { parseToml } from "./packages/npm/src/toml.mjs";
const payload = JSON.parse(process.argv[1]);
const out = { valid: [], invalid: [] };
for (const doc of payload.valid) {
  out.valid.push(parseToml(doc));
}
for (const doc of payload.invalid) {
  let threw = false;
  try { parseToml(doc); } catch { threw = true; }
  out.invalid.push(threw);
}
console.log(JSON.stringify(out));
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", script, json.dumps({"valid": valid_docs, "invalid": invalid_docs})],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            check=True,
        )
        node_res = json.loads(proc.stdout)
        for i, doc in enumerate(valid_docs):
            self.assertEqual(node_res["valid"][i], tomllib.loads(doc))
        for i, doc in enumerate(invalid_docs):
            with self.assertRaises(tomllib.TOMLDecodeError):
                tomllib.loads(doc)
            self.assertTrue(node_res["invalid"][i], f"Node parseToml should reject invalid TOML:\n{doc}")


if __name__ == "__main__":
    unittest.main()
