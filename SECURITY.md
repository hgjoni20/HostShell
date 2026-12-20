# Security Policy

## Supported Versions

Only the latest release line receives security fixes:

| Version | Supported          |
| ------- | ------------------ |
| 1.0.x   | :white_check_mark: |
| < 1.0.0 | :x:                |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately using one of the following methods:
1. **GitHub Security Advisories** (preferred): Open a private advisory under the repository's **Security → Advisories → Report a vulnerability** tab.
2. Include as much detail as possible to help reproduce and assess the issue:
   - Affected file(s), route(s), or configuration option(s)
   - Steps to reproduce or a minimal proof of concept
   - Expected vs. actual behavior and potential impact

You should receive an initial acknowledgment within **72 hours**, followed by a triage update and fix timeline once verified.

## Scope & Security Practices

When reporting or hardening HostShell deployments, pay particular attention to:
- Remote code execution, command injection, or container escape vectors
- SSRF / DNS rebinding / TOCTOU issues during Git repository cloning
- Authentication, session cookies, API key handling, and rate limiting
- File path traversal and FHS directory permissions (`/etc/hostshell/.env`, `/var/lib/hostshell/data/hostshell.db`)