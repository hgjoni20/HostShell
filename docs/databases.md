# Managed Databases & Seed Imports

HostShell supports three managed database engines—**SQLite**, **PostgreSQL**, and **MySQL**—as well as stateless containers connecting to external providers (Neon, Supabase, MongoDB Atlas, etc.).

## Engine Overview

| Engine | Isolation & Storage | Internal Endpoint | Supported Seed Formats |
| :--- | :--- | :--- | :--- |
| **SQLite** | Host directory `/var/lib/hostshell/service-dbs` mounted at `/data` | Local file (`/data/<service_db>.sqlite`) | `.db`, `.sqlite`, `.sqlite3`, `.sql` |
| **PostgreSQL** | Dedicated DB + role inside `hostshell-postgres` (`postgres:16-alpine`) | `hostshell-postgres:5432` on `hostshell-net` | `.sql`, `.sql.gz`, `.dump`, `.backup` |
| **MySQL** | Dedicated DB (`utf8mb4`) + user inside `hostshell-mysql` (`mysql:8.0`) | `hostshell-mysql:3306` on `hostshell-net` | `.sql`, `.sql.gz` |
| **None / External** | None (stateless container) | External connection string | — |

## 1. SQLite (Zero-Config Persistence)

For SQLite-backed services, HostShell mounts persistent host storage under `/var/lib/hostshell/service-dbs` directly to `/data` inside the container and handles WAL/SHM file permissions automatically.

Both environment-based paths and hardcoded relative paths work out of the box:

```js
// Automatically symlinked during build -> /data/<service_db>.sqlite
const Database = require('better-sqlite3');
const db = new Database('./db.db');

// Explicit environment variable approach (recommended for dynamic paths)
const dbEnv = new Database(process.env.DATABASE_URL);
```

**Operational Notes:**
- **Static vs. Dynamic Paths:** Auto-symlinking detects static string literals (e.g., `'./db.db'`, `'./data/app.sqlite'`, `path.join(__dirname, 'db.db')`). Paths constructed dynamically at runtime must use `DATABASE_URL` or point directly to `/data/...`.
- **Single-Instance Design:** Because SQLite uses host-mounted file storage, SQLite services are intended for single-container deployments.
- **Backups:** Supports one-click `.sqlite` backup downloads and scheduled backups under `/var/lib/hostshell/services-backups/`.

## 2. Managed PostgreSQL (`hostshell-postgres`)

When enabled during `scripts/install.sh`, HostShell runs a shared `postgres:16-alpine` container attached to `hostshell-net` with data persisted in the `hostshell-pg-data` Docker volume.

Provisioning PostgreSQL for a service:
1. Creates an isolated database (`hs_pg_<service>_<id>`) and dedicated role (`u_pg_<service>_<id>`) with a generated password.
2. Restricts privileges so the role can only access its own database.
3. Returns an internal `hostshell-net` connection string:

```env
DATABASE_URL=postgresql://u_pg_app_9f2a1c:secret@hostshell-postgres:5432/hs_pg_app_9f2a1c
```

## 3. Managed MySQL (`hostshell-mysql`)

When enabled during `scripts/install.sh`, HostShell runs `mysql:8.0` on `hostshell-net` with data persisted in the `hostshell-mysql-data` Docker volume.

Provisioning MySQL for a service creates a `utf8mb4` database, a dedicated user with scoped grants on that database only, and returns a `mysql://` connection string targeting `hostshell-mysql:3306`.

## Injecting Connection Strings into Services

HostShell intentionally avoids mutating your service's environment automatically when creating a database. To connect your application:

1. Provision the database during service creation or from the service's Database panel.
2. Copy the generated `DATABASE_URL` (or individual host/user/password values).
3. Paste it into the service's **Environment Variables** and deploy or restart the service.

## Seed Imports & Security Restrictions

You can upload an existing database dump during service creation. HostShell validates and imports the seed **before** starting the application container.

- **Upload Limit:** Controlled by `MAX_DB_SEED_BYTES` in `/etc/hostshell/.env` (default `50 MB`).
- **Host Requirement for SQLite `.sql` Seeds:** Requires the `sqlite3` CLI on the host (installed automatically by `scripts/install.sh`).
- **SQLite Security Restrictions:**
  - Binary `.db`/`.sqlite`/`.sqlite3` uploads undergo SQLite integrity checks (`PRAGMA integrity_check;`).
  - Plain `.sql` seed scripts are scanned and rejected if they contain unsafe directives such as `ATTACH DATABASE`, `DETACH DATABASE`, `LOAD_EXTENSION`, or shell dot-commands (`.shell`, `.system`, `.read`, `.output`, etc.) that could read or write arbitrary host files during import.
- **PostgreSQL & MySQL Imports:** Streamed directly into the target database inside the managed container using `psql`/`pg_restore` (PostgreSQL) or `mysql` (MySQL) scoped to the newly created database.