# Roadmap

## Phase 1 (v0.2.0) — Reliability & Core Polyglot Support [Completed]
- Native Maven & Gradle discovery (`pom.xml`, `build.gradle(.kts)`)
- HTTP (`ready_url`) and TCP (`ready_tcp` / `ready_port`) readiness probes
- Windows Job Objects + Toolhelp32 fallback and POSIX `os.killpg` cleanup
- `.env` loading, port availability pre-checks, `--watch`, and arrow-key `devup pick`
- Cross-platform CI across Windows, macOS, and Linux (Python 3.11–3.14)

## Phase 2 (v0.3.0) — Onboarding, Diagnostics & Community [Completed]
- Documentation website on GitHub Pages, logo, 5-minute tutorial, CLI & config references
- Ready-to-run `examples/` and interactive `devup init --template`
- `devup doctor` (with redacted `--json`), `devup validate`, shell completions (`bash`, `zsh`, `fish`, `powershell`), and update checks
- Homebrew, Scoop, portable `devup.pyz` zipapp, and automated release pipeline

## Phase 3 (v0.4.0) — Cross-Runtime Parity, Broadened Discovery & Hardening [In Progress]
- Zero-dependency Node.js 20+ implementation (`@devup-cli/devup`) with cross-runtime parity tests
- Discovery for Cargo (`Cargo.toml`), Go (`go.mod` / `go.work`), `Taskfile.yml`, and `mise.toml`
- Log filtering (`--only`, `--exclude`), bounded `--buffer group`, and `--save-logs`
- Readiness lifecycle hardening, universal `ready_timeout`, strict `ready_url` validation, and TOML 1.0 parser conformance

## Phase 4 — Next Ideas
- Service restart-on-failure policies (`restart = "on-failure"`, backoff)
- Continuous health monitoring
- Split-pane TUI viewer mode as an opt-in interface
