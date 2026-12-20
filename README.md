<p align="center">
  <img src="./assets/logo.jpg" alt="HostShell Banner" width="100%" />
</p>

# HostShell

**HostShell** is a lightweight, self-hosted Platform-as-a-Service (PaaS) built to automate the path from a Git repository to a live, HTTPS-secured service with persistent database storage. It orchestrates Docker containers on an isolated network (`hostshell-net`) for application runtimes, serves static sites directly through Caddy without runtime containers, and provides native provisioning for SQLite, PostgreSQL, and MySQL.

This platform is built for:

- Deploying containerized web applications and static websites directly from Git branches
- Running stateful SQLite applications with persistent volumes under `/var/lib/hostshell/service-dbs`
- Provisioning isolated PostgreSQL and MySQL instances on an internal Docker network without extra per-service fees

## Key Features

- **Git-Based Application & Static Deployments:** Clones HTTPS repositories by branch with SSRF and DNS-rebinding protection, builds Docker images, and manages container rollouts.
- **Static & Container Plans:** Serves static sites directly via Caddy from `/var/lib/hostshell/static` (no runtime container required) and runs backend apps in isolated Docker containers on `hostshell-net`.
- **Managed Databases & Seed Imports:** Built-in provisioning for SQLite, PostgreSQL (`hostshell-postgres`), and MySQL (`hostshell-mysql`), with `.sql`, `.sqlite`, and `.dump` seed validation on deploy.
- **Dynamic Routing & Automatic HTTPS:** Dynamically generates Caddy site configs under `/etc/caddy/conf.d` and provisions/renews TLS certificates automatically.
- **Operations, Controls & Recovery:** Startup HTTP health probes, manual redeploys, container restarts, service renaming (preserving volumes and routes), maintenance mode (`503`), live build/runtime logs, automated backups, and full resource cleanup on deletion.

## Quick Start (Debian 12+ / Ubuntu 22.04+)

HostShell ships with an automated FHS setup wizard that installs and configures base packages, Node.js 22 LTS (if v18+ is not present), Docker Engine, Caddy, the `hostshell-net` network, `/etc/hostshell/.env`, the `hostshell.service` systemd unit, and the global `/usr/local/bin/hostshell` CLI wrapper.

```bash
# 1. Clone the repository into a temporary directory
git clone [https://github.com/hgjoni20/HostShell.git](https://github.com/hgjoni20/HostShell.git)
cd HostShell

# 2. Run the automated FHS setup wizard (as root)
sudo ./scripts/install.sh

# 3. Once installation completes, safely remove the temporary clone
cd ..
rm -rf HostShell
```

During installation, the wizard prompts for:

- **Server IP & Base Domain:** Used for dashboard access (`http://<SERVER_IP>:4000`) and generated app domains (default: `<SERVER_IP>.nip.io`).
- **HostShell Mode:** Choose between `personal` and `multiuser`.
- **Optional Managed Databases:** Whether to deploy `hostshell-postgres` (PostgreSQL 16) and/or `hostshell-mysql` (MySQL 8.0) containers on `hostshell-net` with auto-generated credentials saved to `/etc/hostshell/.env`.

### Installation Modes: `personal` vs `multiuser`

| Mode | Intended Use | Authentication & Registration |
| :--- | :--- | :--- |
| **`personal`** (default) | Single-operator servers | Creates a single admin account (`admin@hostshell.local`) with a random 8-character password printed once at the end of setup. Public registration and SMTP OTP are disabled (`ALLOW_REGISTRATION=false`). |
| **`multiuser`** | Teams or multiple users | Enables user registration (`ALLOW_REGISTRATION=true`) with email OTP verification. During setup, you will be prompted for `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM`. |

## CLI & Service Management

The installer creates a global CLI wrapper at `/usr/local/bin/hostshell` for controlling `hostshell.service` and lifecycle scripts:

| Command | Root Required | Description |
| :--- | :---: | :--- |
| `hostshell status` | No | Displays `systemctl status hostshell.service --no-pager`. |
| `hostshell logs [args...]` | No | Streams live logs via `journalctl -u hostshell.service -f` (or passes custom `journalctl` flags, e.g. `hostshell logs -n 100`). |
| `sudo hostshell start` | Yes | Starts `hostshell.service`. |
| `sudo hostshell stop` | Yes | Stops `hostshell.service`. |
| `sudo hostshell restart` | Yes | Restarts `hostshell.service`. |
| `sudo hostshell update` | Yes | Runs the updater (`scripts/update.sh`) from `/opt/hostshell`. |
| `sudo hostshell uninstall` | Yes | Runs the interactive uninstaller (`scripts/uninstall.sh`) to remove the runtime, config, Caddy site files, and CLI wrapper, with a separate double-confirmation prompt before deleting `/var/lib/hostshell` and managed DB containers/volumes. |

You can also manage the daemon directly with standard systemd commands (`systemctl status|start|stop|restart hostshell.service` and `journalctl -u hostshell.service`).

## Filesystem Layout (FHS)

| Path | Purpose | Ownership / Permissions |
| :--- | :--- | :--- |
| `/opt/hostshell` | Deployed application runtime, `node_modules`, and scripts | `root:root` |
| `/etc/hostshell/.env` | Production config, generated secrets (`ADMIN_API_KEY`, `OTP_SECRET`), and DB credentials | `root:root` (`0600` file, `0700` dir) |
| `/usr/local/bin/hostshell` | Global CLI entrypoint | `root:root` (`0755`) |
| `/etc/systemd/system/hostshell.service` | systemd service unit (`EnvironmentFile=/etc/hostshell/.env`) | `root:root` |
| `/etc/caddy/conf.d/` | Dynamically generated Caddy site configs imported by `/etc/caddy/Caddyfile` | Managed by HostShell & Caddy |
| `/var/lib/hostshell/data/hostshell.db` | Control-plane SQLite database | Codebase owner (`0600` file, `0700` dir) |
| `/var/lib/hostshell/service-dbs/` | Persistent host-mounted SQLite databases for deployed services | `root:root` (`0755`) |
| `/var/lib/hostshell/backups/` | Control-plane database backups | `root:root` (`0700`) |
| `/var/lib/hostshell/services-backups/` | Deployed service database backups | `root:root` (`0700`) |
| `/var/lib/hostshell/static/` | Built static websites served directly by Caddy | `root:root` (`0755`) |
| `/var/lib/hostshell/builds/` | Temporary workspaces for Git clones and Docker builds | `root:root` (`0755`) |

## How HostShell Works in Practice

### 1. Zero-Config SQLite Persistence (Hardcoded & ENV-Based)

HostShell mounts a persistent host directory from `/var/lib/hostshell/service-dbs` at `/data` inside every SQLite-backed container. If an application uses a hardcoded relative path instead of an environment variable, HostShell detects it during the build stage and symlinks it automatically to persistent storage:

```js
// Works out of the box without modifying application code
const Database = require('better-sqlite3');
const db = new Database('./db.db'); // Automatically symlinked -> /data/<service_db>.sqlite

// Also works with explicit environment variables
const db = new Database(process.env.DATABASE_URL); // Points to /data/<service_db>.sqlite
```

### 2. Isolated PostgreSQL & MySQL Provisioning

When provisioning PostgreSQL or MySQL, HostShell generates an isolated database, dedicated user credentials, and an internal `hostshell-net` connection string without mutating your application's environment variables automatically:

```env
# Copy the generated connection string into your service's Environment Variables
DATABASE_URL=postgresql://u_pg_app_9f2a1c:secret@hostshell-postgres:5432/hs_pg_app_9f2a1c
```

### 3. Database Management & Seed Imports

Existing databases can be uploaded directly during service creation and are validated and imported before the container starts:

| Engine | Storage & Network Isolation | Supported Seed Formats | Built-In Capabilities |
| :--- | :--- | :--- | :--- |
| **SQLite** | Host volume mounted at `/data` (`/var/lib/hostshell/service-dbs`) | `.db`, `.sqlite`, `.sqlite3`, `.sql` | Auto-detection & symlinking for hardcoded `.db`/`.sqlite` paths, WAL/SHM permission handling, integrity checks, and one-click `.sqlite` backup downloads. |
| **PostgreSQL** | Dedicated DB & user on `hostshell-net` (`hostshell-postgres`) | `.sql`, `.sql.gz`, `.dump`, `.backup` | Automated role/database creation, isolated privileges, and `pg_restore` / `psql` streaming imports. |
| **MySQL** | Dedicated DB & user on `hostshell-net` (`hostshell-mysql`) | `.sql`, `.sql.gz` | Automated user/database creation (`utf8mb4`), isolated grants, and streaming SQL imports. |
| **None / External** | Stateless container | — | Connect to external databases (Neon, Supabase, Atlas, etc.) via environment variables. |

## Architecture Overview

```text
Git Repository ──▶ Clone & SSRF Check ──▶ Static Site ───────────────────────────▶ Caddy (/var/lib/hostshell/static, HTTPS)
                          │
                          └──▶ Docker Build & Run (hostshell-net) ──▶ Health Probe ──▶ Caddy Reverse Proxy (HTTPS)
                                            │
                                            ▼
                         /var/lib/hostshell/service-dbs & Managed DB Containers
```

## Known Limitations & Behavior Notes

- **Dynamic SQLite File Paths:** Automatic hardcoded path detection resolves static string literals (e.g., `'./db.db'`, `'./data/app.sqlite'`, `path.join(__dirname, 'db.db')`). Paths constructed dynamically at runtime from variables should be configured via `DATABASE_URL` or explicit persistent paths.
- **Explicit Environment Configuration:** HostShell does not inject `DATABASE_URL` into a service's environment automatically; credentials generated during database creation must be added explicitly in the service's environment configuration.
- **Single-Instance SQLite Volumes:** Because SQLite relies on host-mounted file storage (`/data`), SQLite-backed services are designed for single-container instances.
- **Seed Upload Limit:** Database seed uploads are subject to the configured `MAX_DB_SEED_BYTES` limit (default `50 MB`).

## Documentation

- [Installation & Modes](./docs/installation.md) — OS prerequisites, `install.sh` walkthrough, `personal` vs `multiuser` setup.
- [Configuration & `.env` Reference](./docs/configuration.md) — Complete reference for `/etc/hostshell/.env`.
- [Deploying Static & Dynamic Services](./docs/deployments.md) — Static builds vs. containers, env vars, custom domains, and 503 maintenance mode.
- [Managed Databases & Seed Imports](./docs/databases.md) — SQLite, PostgreSQL, MySQL provisioning and `.sql` seed rules.
- [Operations, Backups & CLI](./docs/operations-and-cli.md) — FHS layout, `hostshell` CLI, `update` rollbacks, logs, and `uninstall`.
- [Architecture & Security Model](./docs/architecture-and-security.md) — Routing flow, `/preview` sandboxing, Git SSRF/TOCTOU protection, and permissions.
- [Security Policy (`SECURITY.md`)](./SECURITY.md)
- [Changelog (`CHANGELOG.md`)](./CHANGELOG.md)


Contributions, bug reports, and feature suggestions are welcome via GitHub Issues and Pull Requests. Please report security vulnerabilities privately as outlined in [`SECURITY.md`](./SECURITY.md).

## License

PolyForm Noncommercial License 1.0.0 — see [LICENSE](LICENSE) for details.