<p align="center">
  <img src="./assets/logo.png" alt="HostShell Banner" width="100%" />
</p>

# HostShell

**HostShell** is a lightweight, self-hosted Platform-as-a-Service (PaaS) built to automate the path from a Git repository to a live, HTTPS-secured service with persistent database storage. It orchestrates Docker containers for application isolation, Caddy for dynamic reverse proxying and automatic TLS, and provides native provisioning for SQLite, PostgreSQL, and MySQL.

This platform is built for:

- Deploying containerized web applications and static websites directly from Git branches
- Running stateful SQLite applications with persistent volumes and zero code changes
- Provisioning isolated PostgreSQL and MySQL instances on an internal Docker network without extra per-service fees

## How HostShell Works in Practice

### 1. Zero-Config SQLite Persistence (Hardcoded & ENV-Based)

HostShell mounts a persistent host directory at `/data` for every SQLite-backed service. If an application uses a hardcoded relative path instead of an environment variable, HostShell detects it during the build stage and links it automatically to persistent storage:

```js
// Works out of the box without modifying application code
const Database = require('better-sqlite3');
const db = new Database('./db.db'); // Automatically symlinked -> /data/<service_db>.sqlite

// Also works with explicit environment variables
const db = new Database(process.env.DATABASE_URL); // Points to /data/<service_db>.sqlite
```

### 2. Isolated PostgreSQL & MySQL Provisioning

When provisioning PostgreSQL or MySQL, HostShell generates an isolated database, dedicated user credentials, and an internal network connection string without mutating your application's environment variables automatically:

```env
# Copy the generated connection string into your service's Environment Variables
DATABASE_URL=postgresql://u_pg_app_9f2a1c:secret@hostshell-postgres:5432/hs_pg_app_9f2a1c
```

### 3. Database Seed Imports on Deploy

Existing databases can be uploaded directly during service creation and are validated and imported before the container starts:

- **SQLite:** `.db`, `.sqlite`, `.sqlite3`, `.sql` (with integrity checks and safe SQL validation)
- **PostgreSQL:** `.sql`, `.sql.gz`, `.dump`, `.backup`
- **MySQL:** `.sql`, `.sql.gz`

## Installation

### Prerequisites

- **OS:** Linux Server (Ubuntu 22.04+ or Debian 12+ recommended)
- **Runtime:** Node.js v18+
- **Container Engine:** Docker Engine
- **Reverse Proxy:** Caddy
- **Optional CLI:** `sqlite3` (required on the host for importing `.sql` seed files into SQLite)

### Setup

```bash
# 1. Clone the repository
git clone [https://github.com/YOUR_USERNAME/hostshell.git](https://github.com/YOUR_USERNAME/hostshell.git)
cd hostshell

# 2. Install dependencies
npm install

# 3. Copy the environment template and configure your server settings
cp .env.example .env

# 4. Start HostShell
npm start
```

## Core Features

### Git-Based Application & Static Deployments

- **Branch Deployments:** Clones repositories by branch, builds Docker images, and manages container rollouts.
- **Static & Container Plans:** Supports both full backend Docker containers and static site hosting.
- **Startup Health Probes:** Verifies HTTP readiness on a configurable health check path before switching traffic.
- **Service Controls:** Manual redeploys, container restarts, service renaming (preserving volumes and routes), maintenance mode toggles, and full resource cleanup on deletion.

### Dynamic Routing & Automatic HTTPS

- **Subdomain & Custom Domain Routing:** Automatically generates and updates Caddy routes per service.
- **Managed TLS Certificates:** Provisions and renews HTTPS certificates automatically via Caddy.
- **Live Build & Runtime Logs:** Streams build pipeline stages and live container `stdout`/`stderr` directly in the dashboard.

### Database Management & Backups

| Engine | Storage & Network Isolation | Supported Seed Formats | Built-In Capabilities |
| :--- | :--- | :--- | :--- |
| **SQLite** | Host volume mounted at `/data` | `.db`, `.sqlite`, `.sqlite3`, `.sql` | Auto-detection & symlinking for hardcoded `.db`/`.sqlite` paths, WAL/SHM permission handling, and one-click `.sqlite` backup downloads. |
| **PostgreSQL** | Dedicated DB & user on internal Docker network | `.sql`, `.sql.gz`, `.dump`, `.backup` | Automated role/database creation, isolated privileges, and `pg_restore` / `psql` streaming imports. |
| **MySQL** | Dedicated DB & user on internal Docker network | `.sql`, `.sql.gz` | Automated user/database creation (`utf8mb4`), isolated grants, and streaming SQL imports. |
| **None / External** | Stateless container | — | Connect to external databases (Neon, Supabase, Atlas, etc.) via environment variables. |

## Architecture Overview

```text
Git Repository ──▶ Clone & Static Scan ──▶ Docker Build & Run ──▶ HTTP Health Probe ──▶ Caddy Route (HTTPS)
                         │                         │
                         ▼                         ▼
              Hardcoded SQLite Symlinks    Persistent /data Volume & Internal DB Network
```

## Known Limitations & Behavior Notes

- **Dynamic SQLite File Paths:** Automatic hardcoded path detection resolves static string literals (e.g., `'./db.db'`, `'./data/app.sqlite'`, `path.join(__dirname, 'db.db')`). Paths constructed dynamically at runtime from variables should be configured via `DATABASE_URL` or explicit persistent paths.
- **Explicit Environment Configuration:** HostShell does not inject `DATABASE_URL` into a service's environment automatically; credentials generated during database creation must be added explicitly in the service's environment configuration.
- **Single-Instance SQLite Volumes:** Because SQLite relies on host-mounted file storage (`/data`), SQLite-backed services are designed for single-container instances.
- **Seed Upload Limit:** Database seed uploads are subject to the configured `MAX_DB_SEED_BYTES` limit (default `50 MB`).

## Contributing

Contributions, bug reports, and feature suggestions are welcome. Feel free to open an issue or submit a pull request.

## License

MIT — see [LICENSE](LICENSE) for details.