# Environment & `.env` Reference

In production, HostShell loads its configuration from `/etc/hostshell/.env` via the `EnvironmentFile=` directive in `/etc/systemd/system/hostshell.service`.

- **Directory:** `/etc/hostshell` (`root:root`, `0700`)
- **File:** `/etc/hostshell/.env` (`root:root`, `0600`)

After modifying `/etc/hostshell/.env`, restart the service to apply changes:

```bash
sudo hostshell restart
```

## Core Server & Networking

| Variable | Default / Installer Value | Description |
| :--- | :--- | :--- |
| `NODE_ENV` | `production` | Runtime environment (`production`, `development`, `test`). |
| `PORT` | `4000` | HTTP port the control-plane server listens on. |
| `HOST` | `0.0.0.0` (installer) / `127.0.0.1` (when unset & `ENABLE_CADDY=true` in production) | Bind address for `server.js`. |
| `SERVER_IP` | Detected host IP | Public or LAN IP used for dashboard access and default `nip.io` domain. |
| `BASE_DOMAIN` | `<SERVER_IP>.nip.io` | Base domain used to generate service subdomains (`<service>.<BASE_DOMAIN>`). |
| `CORS_ORIGIN` | `http://<SERVER_IP>:4000` | Comma-separated allowed browser origins for CORS with credentials. |
| `ALLOWED_ORIGIN` | `http://<SERVER_IP>:4000` | Primary override for `CORS_ORIGIN` (comma-separated list). |
| `CADDY_HTTPS` | *(unset / `false`)* | Set to `true` when serving the control panel behind HTTPS to enable HSTS (`Strict-Transport-Security`). |
| `ALLOW_SAME_ORIGIN_PREVIEW` | *(unset / `false`)* | Enables the sandboxed `/preview/:name` proxy even when Caddy is active. Keep disabled in production. |

## Authentication, Modes & Secrets

| Variable | Default / Installer Value | Description |
| :--- | :--- | :--- |
| `APP_MODE` | `personal` | Operating mode: `personal` or `multiuser`. |
| `PERSONAL_MODE` | `true` / `false` | Boolean flag matching `APP_MODE=personal`. |
| `ALLOW_REGISTRATION` | `false` (personal) / `true` (multiuser) | Controls whether new users can self-register. |
| `SKIP_DEFAULT_USER_SEED` | `true` | Prevents runtime startup from seeding a fallback user when `install.sh` already handled account setup. |
| `ADMIN_API_KEY` | Generated 64-char hex | High-privilege API key accepted via `x-api-key` for automation and smoke tests. |
| `OTP_SECRET` | Generated 64-char hex | Secret key used for hashing/signing email OTP verification codes. |

## FHS Paths & Storage

| Variable | Installer Value | Description |
| :--- | :--- | :--- |
| `DB_PATH` | `/var/lib/hostshell/data/hostshell.db` | Primary path to the HostShell control-plane SQLite database. |
| `DB_FILE` | `/var/lib/hostshell/data/hostshell.db` | Alias read by installer/tools to ensure consistent DB resolution. |
| `SQLITE_DB_PATH` | `/var/lib/hostshell/data/hostshell.db` | Alias read by DB connection helpers. |
| `DB_OWNER_UID` | Resolved owner UID | UID enforced on `/var/lib/hostshell/data` and SQLite WAL/SHM files. |
| `DB_OWNER_GID` | Resolved owner GID | GID enforced on `/var/lib/hostshell/data` and SQLite WAL/SHM files. |
| `SQLITE_DATA_DIR` | `/var/lib/hostshell/service-dbs` | Host directory holding persistent SQLite databases mounted into services at `/data`. |
| `BUILDS_DIR` | `/var/lib/hostshell/builds` | Workspace directory for Git clones and Docker build contexts. |
| `STATIC_DIR` | `/var/lib/hostshell/static` | Output directory for static sites served directly by Caddy. |
| `BACKUP_DIR` | `/var/lib/hostshell/backups` | Destination for control-plane database backups. |
| `SERVICES_BACKUP_DIR` | `/var/lib/hostshell/services-backups` | Destination for deployed service database backups. |
| `BACKUP_INTERVAL_HOURS` | `24` | Interval (in hours) for the automated control-plane backup scheduler. |
| `MAX_DB_SEED_BYTES` | `52428800` (`50 MB`) | Maximum allowed upload size for database seed files. |

## Caddy, Docker & Git

| Variable | Installer Value | Description |
| :--- | :--- | :--- |
| `ENABLE_CADDY` | `true` | Enables dynamic Caddy site configuration and reloads. |
| `CADDY_IN_DOCKER` | `false` | Indicates whether Caddy runs natively on the host (`false`) or inside Docker (`true`). |
| `CADDY_CONF_DIR` | `/etc/caddy/conf.d` | Directory where HostShell writes per-service `.conf` files. |
| `DOCKER_NETWORK` | `hostshell-net` | Shared internal Docker bridge network connecting managed databases and services. |
| `GIT_CLONE_TIMEOUT_MS` | `90000` | Maximum duration (ms) allowed for a `git clone` before terminating the process. |
| `DOCKER_PRUNE_ON_DEPLOY` | *(unset / `true`)* | Controls automated Docker image/build cleanup (set to `false` in CI tests). |

## Managed Database Admin Credentials

Written automatically by `scripts/install.sh` when you opt into the managed PostgreSQL or MySQL containers:

| Variable | Default / Example | Description |
| :--- | :--- | :--- |
| `POSTGRES_CONTAINER` | `hostshell-postgres` | Docker container name for the managed PostgreSQL server. |
| `POSTGRES_HOST` | `hostshell-postgres` | Hostname reachable over `hostshell-net`. |
| `POSTGRES_PORT` | `5432` | PostgreSQL port inside `hostshell-net`. |
| `POSTGRES_ADMIN_USER` | `postgres` | Superuser role used by HostShell to provision isolated service DBs/roles. |
| `POSTGRES_ADMIN_PASSWORD` | Generated 48-char hex | Admin password set during container creation. |
| `MYSQL_CONTAINER` | `hostshell-mysql` | Docker container name for the managed MySQL server. |
| `MYSQL_HOST` | `hostshell-mysql` | Hostname reachable over `hostshell-net`. |
| `MYSQL_PORT` | `3306` | MySQL port inside `hostshell-net`. |
| `MYSQL_ADMIN_USER` | `root` | Admin user used by HostShell to create service DBs and scoped grants. |
| `MYSQL_ADMIN_PASSWORD` | Generated 48-char hex | Root password set during container creation. |

## SMTP Settings (`multiuser` Mode)

Required when `APP_MODE=multiuser` so HostShell can deliver OTP verification emails:

| Variable | Example | Description |
| :--- | :--- | :--- |
| `SMTP_HOST` | `smtp.gmail.com` | Outgoing SMTP server hostname. |
| `SMTP_PORT` | `587` | SMTP port (`587` for STARTTLS, `465` for implicit SSL/TLS). |
| `SMTP_SECURE` | `false` | Set to `true` for port `465`, `false` for STARTTLS on `587`. |
| `SMTP_USER` | `noreply@example.com` | SMTP authentication username / email. |
| `SMTP_PASS` | `app-password` | SMTP password or provider app password. |
| `SMTP_FROM` | `noreply@example.com` | Sender address displayed on outgoing OTP emails. |