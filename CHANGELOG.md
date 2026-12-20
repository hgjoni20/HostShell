# Changelog

All notable changes to HostShell will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Automated GitHub Actions CI workflow (`.github/workflows/ci.yml`) with tests, `npm audit`, smoke-test syntax check, and Gitleaks secret scanning.
- Dependabot weekly update configuration (`.github/dependabot.yml`) for `npm` and `github-actions`.
- Repository governance files: `SECURITY.md` and `CHANGELOG.md`.
- Security regression tests for `gitService.js` (`tests/gitService.security.test.js`).

### Security
- Removed unused `simple-git` dependency to resolve critical advisory `GHSA-v5rq-49vh-5v5c`.
- Hardened `src/services/gitService.js` against DNS rebinding, TOCTOU, and SSRF by pinning clone connections through an ephemeral local `CONNECT` proxy, blocking private/loopback/link-local/metadata/CGNAT (IPv4 & IPv6) ranges, validating branch names, and restricting Git protocols/options while preserving the minimal sanitized spawn `env`.

## [1.0.0] - 2026-12-18

### Added
- Initial stable release of HostShell self-hosted PaaS platform.
- Automated FHS installation (`scripts/install.sh`) and uninstallation (`scripts/uninstall.sh`) scripts.
- Support for Node.js web apps, static sites via Caddy, isolated SQLite databases, and optional PostgreSQL/MySQL containers.
- Automated backup schedulers, health monitoring, and CLI wrapper (`/usr/local/bin/hostshell`).