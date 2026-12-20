# Installation & Modes

HostShell ships with an automated FHS (Filesystem Hierarchy Standard) installer (`scripts/install.sh`) that deploys the runtime into `/opt/hostshell`, stores configuration under `/etc/hostshell/.env`, and places persistent data under `/var/lib/hostshell/`.

## Supported Operating Systems & Prerequisites

- **OS:** Debian 12+ or Ubuntu 22.04+ (fresh or dedicated Linux host recommended)
- **Privileges:** Root access (`sudo`)
- **Network:** Open ports `80` / `443` for Caddy (if using automatic HTTPS) and `4000` for the HostShell dashboard

### Dependencies Installed Automatically

Running `scripts/install.sh` checks for and installs the following components if missing:

- **Base packages:** `curl`, `git`, `rsync`, `ca-certificates`, `gnupg`, `lsb-release`, `build-essential`, `python3`, `sqlite3`, `openssl`, `gzip`
- **Node.js:** Installs **Node.js 22 LTS** if Node.js is missing or below v18
- **Docker Engine:** Installed via `get.docker.com`, enabled via systemd, and configured with the `hostshell-net` Docker network
- **Caddy:** Official stable APT package, configured with `import /etc/caddy/conf.d/*.conf` in `/etc/caddy/Caddyfile`

## Quick Start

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

Deleting the cloned repository after installation is safe because:
- The runtime and production `node_modules` are copied to `/opt/hostshell`.
- Configuration and secrets live in `/etc/hostshell/.env`.
- Databases, builds, static sites, and backups live under `/var/lib/hostshell/`.

## Interactive Installer Walkthrough

During execution, `scripts/install.sh` walks through the following prompts:

1. **Server IP (`SERVER_IP`):** Defaults to the host's primary IP (`hostname -I`) or `127.0.0.1`. Used for the control-plane URL (`http://<SERVER_IP>:4000`) and CORS origin.
2. **Base Domain (`BASE_DOMAIN`):**
   - **Default (`<SERVER_IP>.nip.io`):** Zero-DNS wildcard domain for quick testing and internal deployments.
   - **Custom domain (e.g., `paas.example.com`):** Point a wildcard `A` record (`*.paas.example.com`) to your server IP so deployed services receive automatic subdomains and Caddy TLS certificates.
3. **HostShell Mode (`APP_MODE`):** Choose `1` (`personal`) or `2` (`multiuser`).
4. **SMTP Configuration (`multiuser` only):** Prompts for `SMTP_HOST`, `SMTP_PORT` (default `587`), `SMTP_SECURE` (`true` for SSL/TLS on 465, default `false`), `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM`.
5. **Optional PostgreSQL Container:** Optionally starts `hostshell-postgres` (`postgres:16-alpine`) on `hostshell-net` with persistent volume `hostshell-pg-data` and a generated 48-character hex password saved to `/etc/hostshell/.env`.
6. **Optional MySQL Container:** Optionally starts `hostshell-mysql` (`mysql:8.0`) on `hostshell-net` with persistent volume `hostshell-mysql-data` and a generated 48-character hex root password saved to `/etc/hostshell/.env`.

## Installation Modes: `personal` vs `multiuser`

| Feature | `personal` (Default) | `multiuser` |
| :--- | :--- | :--- |
| **Use Case** | Single-operator server / homelab | Multi-tenant or team server |
| **Public Registration** | Disabled (`ALLOW_REGISTRATION=false`) | Enabled (`ALLOW_REGISTRATION=true`) |
| **Email Verification** | Not required (no SMTP needed) | Required via SMTP OTP codes |
| **Initial Account** | Seeds `admin@hostshell.local` with a random 8-character password printed once at the end of setup | Users register through the dashboard and verify via email |

> **Important:** In `personal` mode, save the generated password printed in the terminal banner immediately after setup finishes.

## Legacy Migration Behavior

If you run `scripts/install.sh` from a legacy repository clone containing `./data/hostshell.db` or `./.env`:
- **Database:** Migrated to `/var/lib/hostshell/data/hostshell.db` using `sqlite3 .backup` followed by `PRAGMA integrity_check;`. The original file is left untouched.
- **Environment:** Copied to `/etc/hostshell/.env` (`0600`) if no `/etc/hostshell/.env` exists yet, preserving existing `ADMIN_API_KEY` and `OTP_SECRET` values.

## Next Steps

- Review all environment options in [Configuration Reference](./configuration.md).
- Deploy your first app or static site with [Deploying Static & Dynamic Services](./deployments.md).