# System Architecture & Security Model

HostShell separates traffic routing, build/runtime execution, and persistent data storage across distinct OS and Docker boundaries.

## Request Routing Flow

```text
Internet (HTTP/HTTPS)
   │
   ▼
Caddy Reverse Proxy (/etc/caddy/Caddyfile + /etc/caddy/conf.d/*.conf)
   ├──▶ Static Services     ──▶ /var/lib/hostshell/static/<service> (no container)
   ├──▶ Dynamic Services    ──▶ Docker Container (hostshell-net / allocated host_port)
   └──▶ Control Plane (UI/API) ──▶ HostShell Node.js server.js (port 4000)
                                        │
                                        ├──▶ /var/lib/hostshell/data/hostshell.db
                                        ├──▶ Docker Engine (containers, builds, networks)
                                        └──▶ Managed DBs (hostshell-postgres / hostshell-mysql)
```

### `/preview/:name` Proxy Hardening

- **Production Default:** When `ENABLE_CADDY=true`, `/preview/:name` returns `HTTP 404` unless explicitly overridden with `ALLOW_SAME_ORIGIN_PREVIEW=true`. Subdomain isolation via Caddy is the recommended production mode.
- **Defense-in-Depth Sandbox (when enabled):** Forces `Content-Security-Policy: sandbox allow-forms allow-scripts`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`, while stripping any upstream `Set-Cookie` and `Content-Security-Policy` headers from proxied responses so user apps cannot steal control-plane sessions.

## Control-Plane HTTP Security

`server.js` enforces strict defaults for the dashboard and API:
- **Proxy Awareness:** `app.set('trust proxy', 1)` ensures accurate client IP resolution behind Caddy for rate limiting and logging.
- **Security Headers:** Disables `X-Powered-By`, enforces `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and a strict CSP (`default-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'self'`). Enables HSTS (`max-age=31536000; includeSubDomains`) when `CADDY_HTTPS=true`.
- **CORS & Payload Limits:** Restricts credentialed CORS requests to origins listed in `ALLOWED_ORIGIN` / `CORS_ORIGIN` and caps JSON request bodies at `512kb`.

## Git Clone SSRF, DNS Rebinding & Subprocess Isolation

`src/services/gitService.js` protects repository cloning against SSRF, TOCTOU DNS rebinding, and malicious Git repositories:

1. **HTTPS-Only & Branch Validation:** Rejects non-`https:` schemes (`http://`, `file://`, `ssh://`, `git://`, `ext::`) and rejects branch names that start with `-` or contain path/refspec injection characters.
2. **IPv4 & IPv6 Range Blocking:** Resolves the hostname and fails closed if **any** returned record falls into loopback (`127.0.0.0/8`, `::1`), RFC1918 private (`10/8`, `172.16/12`, `192.168/16`), link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT / Tailscale (`100.64.0.0/10`), ULA (`fc00::/7`), NAT64, or IPv4-mapped IPv6 (`::ffff:127.0.0.1`) ranges.
3. **TOCTOU / DNS-Rebinding Prevention:** Starts an ephemeral local HTTP `CONNECT` proxy on `127.0.0.1` for the duration of the clone that accepts only the expected `hostname:port` and opens the upstream TCP socket directly to the pre-verified `pinnedIp`, preventing `git`/`libcurl` from performing a second DNS lookup while preserving HTTPS TLS SNI and certificate verification.
4. **Restricted Git Options & Sanitized Environment:**
   - Spawns `git` directly (without `simple-git`) with `-c protocol.allow=never`, `-c protocol.https.allow=always`, `-c core.hooksPath=/dev/null`, `-c core.symlinks=false`, `-c core.fsmonitor=false`, `-c core.sshCommand=/bin/false`, `-c credential.helper=`, `-c submodule.recurse=false`, `-c http.followRedirects=false`, and `--` before the repository URL.
   - Passes only 6 minimal environment keys (`PATH`, `HOME`, `LANG`, `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_LFS_SKIP_SMUDGE=1`) so host secrets from `/etc/hostshell/.env` are never leaked into `git` subprocesses.

## Container, Database & Filesystem Isolation

- **Container Hardening:** Application containers run with `--cap-drop=ALL`, isolated per-service Docker networks (`hs-s-<service>`), and controlled restart limits.
- **Filesystem Permissions:**
  - `/etc/hostshell` (`0700`) and `/etc/hostshell/.env` (`0600`) are readable only by `root`.
  - `/var/lib/hostshell/data` (`0700`) and `hostshell.db` / `-wal` / `-shm` (`0600`) restrict database access to the designated owner.
  - `/var/lib/hostshell/backups` and `/var/lib/hostshell/services-backups` are locked to `0700`.
- **SQLite Seed Validation:** Rejects unsafe SQL directives (such as `ATTACH DATABASE` and extension loading) before importing user-uploaded `.sql` seeds.

## Authentication, Sessions, OTP & Rate Limiting

- **Password Storage:** Passwords are hashed via `src/services/authService.js`; personal-mode seeding runs inside an isolated `env -i` subprocess pointing explicitly at `/var/lib/hostshell/data/hostshell.db`.
- **OTP Protections (`multiuser`):** OTP codes are stored hashed (`otp_code_hash`) with explicit expiration (`otp_expires_at`), attempt counters (`otp_attempts`), and resend throttling (`otp_last_sent_at`).
- **Rate Limiting:** Auth and API endpoints apply rate-limiting policies backed by Express `trust proxy` so individual clients behind Caddy are throttled accurately.
- **API Keys:** Automation endpoints accept `ADMIN_API_KEY` (64-char random hex generated during setup).

## Vulnerability Reporting

Please report security issues privately by following [SECURITY.md](../SECURITY.md).