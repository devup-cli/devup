# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0] - 2026-12-03

### Added
- **Node.js Runtime (`@devup-cli/devup`):** Zero-dependency Node.js 20+ implementation with `devup` / `devup-node` binaries and cross-runtime parity suite.
- **Broadened Discovery:** Added scanners for `Cargo.toml` (workspaces, bins, examples, metadata scripts), `go.mod` / `go.work` (`cmd/` entrypoints, build/test/vet), `Taskfile.yml`, and `mise.toml`.
- **Log Filtering & Capture:** Added `--only`, `--exclude`, bounded `--buffer group`, `--save-logs`, and `-v`/`--verbose`/`DEVUP_DEBUG=1` redacted trace output.
- **Release & CI Hardening:** Added `scripts/check_release.py` preflight version consistency check, `scripts/update_release_manifests.py` for post-publish Homebrew/Scoop checksum updates, verified npm tarball artifact handoff in `publish.yml`, and genuine integration fixtures in `tests/integration/`.

### Fixed
- **Readiness Lifecycle:** Prevented watch-mode restarts and early zero-code exits from prematurely releasing downstream dependencies before readiness checks pass; enforced `ready_timeout` universally across `ready_pattern`, `ready_url`, `ready_tcp`, and combined probes.
- **Logging & Error Handling:** Bounded `--buffer group` memory growth, hardened `--save-logs` error handling and Node.js writable stream error listeners, and redacted verbose/debug output.
- **Configuration & TOML Conformance:** Aligned `ready_url` validation across Python and Node.js (rejecting invalid ports, missing hosts, malformed IPv6, and embedded credentials) and fixed Node.js `toml.mjs` conformance gaps (prototype keys, table redefinition, inline table immutability, number underscores/leading zeros, and Unicode surrogates).

## [0.3.0] - 2026-11-27

### Added
- **Documentation & Branding:** Added `assets/logo.svg`, PyPI download stats badge, static GitHub Pages documentation site (`docs/`), 5-minute getting-started tutorial, complete CLI & `devup.toml` references, and troubleshooting/FAQ docs.
- **Examples & Onboarding:** Added `examples/` projects (`spring-boot-react`, `spring-boot-kafka-postgres`, `fastapi-react`, `node-monorepo`, `maven-multimodule`, `gradle-multimodule`, `docker-compose-multiservice`), reusable `devup.toml` templates (`examples/templates/`), and interactive/templated `devup init`.
- **CLI Diagnostics & Ergonomics:** Added `devup validate`, `devup doctor` (with redacted `--json` diagnostic report), shell autocompletion (`devup completion <bash|zsh|fish|powershell>`), `difflib` command typo suggestions, and opt-in cached PyPI update notifications (`--check-updates`).
- **Distribution & Release Automation:** Added Homebrew formula (`packaging/homebrew/devup-cli.rb`), Scoop manifest (`packaging/scoop/devup.json`), single-file `devup.pyz` zipapp builder (`scripts/build_zipapp.py`), standalone executable evaluation, `scripts/bump_version.py`, `.github/release.yml`, and post-publication PyPI installation smoke tests in `publish.yml`.
- **Open-Source Community:** Added `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `ROADMAP.md`, and GitHub issue/PR templates.

## [0.2.0] - 2026-11-27

### Added
- Native Maven (`pom.xml`, `mvnw` / `mvnw.cmd`, Spring Boot / Quarkus / Exec plugins, and `<modules>`) and Gradle (`build.gradle`, `build.gradle.kts`, `gradlew` / `gradlew.bat`, `settings.gradle(.kts)` subprojects, and custom tasks) discovery.
- HTTP (`ready_url`) and TCP (`ready_tcp` / `ready_port`) readiness probes with configurable `ready_timeout` for dependency startup ordering.
- Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) and Toolhelp32 descendant-tracking process-tree cleanup, plus full POSIX process-group (`os.killpg`) sweeping.
- Built-in zero-dependency `.env` loading (`auto_env`, `env_file`, `--env-file`, `--no-dotenv`).
- Pre-flight port availability checks (`port`, `ports`, `--strict-ports`, `--no-port-check`).
- Polling file watcher (`-w` / `--watch`, `watch` patterns) and interactive arrow-key TUI picker (`devup pick`).
- Regression tests covering streaming HTTP responses, Windows fallback process cleanup, `SIGINT` shutdown, Maven/Gradle discovery, and cross-platform behavior.

### Changed
- HTTP readiness probes now check response status headers without reading the full response body, preventing hangs on slow or streaming endpoints.
- Updated `README.md` introduction and configuration docs to cover Maven, Gradle, readiness probes, `.env` loading, port checks, and watch mode.

## [0.1.0] - 2026-11-27

### Added
- Initial release of `devup`: polyglot script discovery (`devup.toml`, `package.json`, `pyproject.toml`, `Justfile`, `Makefile`, `docker-compose.yml`), parallel colored prefixed log runner, `ready_pattern` dependency ordering, `--dry-run`, `devup list --json`, and `devup init`.
