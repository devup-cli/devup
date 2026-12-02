"""Preflight release check verifying version consistency across all project manifests."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def check_release_consistency(
    root: Path = ROOT,
    tag: str | None = None,
    check_manifests: bool = False,
) -> list[str]:
    """Return a list of version/packaging consistency errors (empty if all checks pass)."""
    errors: list[str] = []

    pyproject_data = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))
    py_proj_ver = str(pyproject_data.get("project", {}).get("version", "")).strip()
    if not py_proj_ver:
        errors.append("Missing project.version in pyproject.toml")

    init_text = (root / "src" / "devup" / "__init__.py").read_text(encoding="utf-8")
    m_init = re.search(r'(?m)^__version__\s*=\s*"([^"]+)"', init_text)
    init_ver = m_init.group(1) if m_init else ""
    if init_ver != py_proj_ver:
        errors.append(f"src/devup/__init__.py __version__ ({init_ver!r}) != pyproject.toml ({py_proj_ver!r})")

    pkg_data = json.loads((root / "packages" / "npm" / "package.json").read_text(encoding="utf-8"))
    npm_ver = str(pkg_data.get("version", "")).strip()
    if npm_ver != py_proj_ver:
        errors.append(f"packages/npm/package.json version ({npm_ver!r}) != pyproject.toml ({py_proj_ver!r})")

    scoop_path = root / "packaging" / "scoop" / "devup.json"
    if scoop_path.is_file():
        scoop_data = json.loads(scoop_path.read_text(encoding="utf-8"))
        scoop_ver = str(scoop_data.get("version", ""))
        if f"/v{scoop_ver}/" not in str(scoop_data.get("url", "")):
            errors.append(f"packaging/scoop/devup.json url does not match its own version {scoop_ver!r}")
        if check_manifests and scoop_ver != py_proj_ver:
            errors.append(f"packaging/scoop/devup.json version ({scoop_ver!r}) != {py_proj_ver!r}")

    formula_path = root / "packaging" / "homebrew" / "devup-cli.rb"
    if formula_path.is_file():
        rb_text = formula_path.read_text(encoding="utf-8")
        if check_manifests and f"devup_cli-{py_proj_ver}.tar.gz" not in rb_text:
            errors.append(f"packaging/homebrew/devup-cli.rb does not reference devup_cli-{py_proj_ver}.tar.gz")

    changelog_path = root / "CHANGELOG.md"
    if changelog_path.is_file():
        cl_text = changelog_path.read_text(encoding="utf-8")
        if f"## [{py_proj_ver}]" not in cl_text:
            errors.append(f"CHANGELOG.md is missing section '## [{py_proj_ver}]'")

    if tag:
        clean_tag = tag.lstrip("v")
        if clean_tag != py_proj_ver:
            errors.append(f"Release tag {tag!r} does not match project version {py_proj_ver!r}")

    # Verify Python CLI --version
    py_cli = subprocess.run(
        [sys.executable, "-m", "devup", "--version"],
        cwd=str(root),
        env={**dict(__import__("os").environ), "PYTHONPATH": str(root / "src")},
        capture_output=True,
        text=True,
        check=False,
    )
    if py_cli.returncode != 0 or py_proj_ver not in py_cli.stdout:
        errors.append(f"Python CLI --version mismatch: rc={py_cli.returncode}, out={py_cli.stdout.strip()!r}")

    # Verify Node CLI --version if node is available
    npm_bin = root / "packages" / "npm" / "bin" / "devup.js"
    if __import__("shutil").which("node") and npm_bin.is_file():
        nd_cli = subprocess.run(
            ["node", str(npm_bin), "--version"],
            cwd=str(root),
            capture_output=True,
            text=True,
            check=False,
        )
        if nd_cli.returncode != 0 or py_proj_ver not in nd_cli.stdout:
            errors.append(f"Node CLI --version mismatch: rc={nd_cli.returncode}, out={nd_cli.stdout.strip()!r}")

    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify release version consistency.")
    parser.add_argument("--tag", default=None, help="Optional git release tag (e.g. v0.4.0) to validate against.")
    parser.add_argument(
        "--check-manifests",
        action="store_true",
        help="Also require Homebrew/Scoop manifests to match project.version (post-publication).",
    )
    args = parser.parse_args()
    errs = check_release_consistency(ROOT, tag=args.tag, check_manifests=args.check_manifests)
    if errs:
        for err in errs:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    print("Release preflight check passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
