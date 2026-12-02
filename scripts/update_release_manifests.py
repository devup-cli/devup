"""Update Homebrew formula and Scoop manifest with verified post-publish URLs and SHA-256 hashes."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def fetch_pypi_sdist_info(version: str) -> tuple[str, str]:
    """Fetch the published sdist URL and SHA-256 digest from PyPI JSON API."""
    api_url = f"https://pypi.org/pypi/devup-cli/{version}/json"
    with urllib.request.urlopen(api_url, timeout=20) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    for entry in data.get("urls", []):
        if entry.get("packagetype") == "sdist":
            url = entry["url"]
            sha = entry["digests"]["sha256"]
            return url, sha
    raise RuntimeError(f"No sdist found on PyPI for devup-cli=={version}")


def fetch_github_pyz_sha256(version: str) -> tuple[str, str]:
    """Fetch devup.pyz from GitHub Releases and compute/verify its SHA-256."""
    pyz_url = f"https://github.com/devup-cli/devup/releases/download/v{version}/devup.pyz"
    with urllib.request.urlopen(pyz_url, timeout=30) as resp:
        digest = hashlib.sha256(resp.read()).hexdigest()
    return pyz_url, digest


def update_manifests(
    version: str,
    homebrew_url: str,
    homebrew_sha256: str,
    scoop_url: str,
    scoop_sha256: str,
    root: Path = ROOT,
) -> list[Path]:
    updated: list[Path] = []

    formula = root / "packaging" / "homebrew" / "devup-cli.rb"
    if formula.is_file():
        rb = formula.read_text(encoding="utf-8")
        rb = re.sub(r'(?m)^(\s*url\s+)"[^"]+"', rf'\1"{homebrew_url}"', rb, count=1)
        rb = re.sub(r'(?m)^(\s*sha256\s+)"[^"]+"', rf'\1"{homebrew_sha256}"', rb, count=1)
        formula.write_text(rb, encoding="utf-8")
        updated.append(formula)

    scoop = root / "packaging" / "scoop" / "devup.json"
    if scoop.is_file():
        data = json.loads(scoop.read_text(encoding="utf-8"))
        data["version"] = version
        data["url"] = scoop_url
        data["hash"] = scoop_sha256
        scoop.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        updated.append(scoop)

    return updated


def main() -> int:
    parser = argparse.ArgumentParser(description="Update Homebrew & Scoop manifests from published artifacts.")
    parser.add_argument("version", help="Published semantic version (e.g. 0.4.0)")
    args = parser.parse_args()
    ver = args.version.lstrip("v")
    hb_url, hb_sha = fetch_pypi_sdist_info(ver)
    sc_url, sc_sha = fetch_github_pyz_sha256(ver)
    for p in update_manifests(ver, hb_url, hb_sha, sc_url, sc_sha):
        print(f"Updated {p}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
