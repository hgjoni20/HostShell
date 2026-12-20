# Operations, Backups, Updates & Troubleshooting

HostShell follows the Linux Filesystem Hierarchy Standard (FHS) so application code, secrets, and mutable data remain cleanly separated.

## FHS Directory Map

| Path | Role | Ownership / Permissions |
| :--- | :--- | :--- |
| `/opt/hostshell` | Application runtime, `node_modules`, and operational scripts | `root:root` |
| `/etc/hostshell/.env` | Production config, secrets, SMTP, and DB admin credentials | `root:root` (`0600` file, `0700` dir) |
| `/usr/local/bin/hostshell` | Global CLI wrapper | `root:root` (`0755`) |
| `/etc/systemd/system/hostshell.service` | systemd unit file | `root:root` |
| `/etc/caddy/conf.d/` | Dynamically generated Caddy site configs | Managed by HostShell & Caddy |
| `/var/lib/hostshell/data/hostshell.db` | Control-plane SQLite database (+ `-wal`/`-shm`) | Codebase owner (`0600` file, `0700` dir) |
| `/var/lib/hostshell/service-dbs/` | Persistent SQLite databases for deployed services | `root:root` (`0755`) |
| `/var/lib/hostshell/backups/` | Control-plane SQLite backups | `root:root` (`0700`) |
| `/var/lib/hostshell/services-backups/` | Deployed service database backups | `root:root` (`0700`) |
| `/var/lib/hostshell/static/` | Built static websites served directly by Caddy | `root:root` (`0755`) |
| `/var/lib/hostshell/builds/` | Temporary Git clone and Docker build workspaces | `root:root` (`0755`) |

## Global CLI Reference (`/usr/local/bin/hostshell`)

| Command | Sudo | Action |
| :--- | :---: | :--- |
| `hostshell status` | No | Shows `systemctl status hostshell.service --no-pager`. |
| `hostshell logs [args...]` | No | Streams live logs (`journalctl -u hostshell.service -f`) or forwards custom `journalctl` flags (e.g., `hostshell logs -n 200 --since "1 hour ago"`). |
| `sudo hostshell start` | Yes | Starts `hostshell.service`. |
| `sudo hostshell stop` | Yes | Stops `hostshell.service`. |
| `sudo hostshell restart` | Yes | Restarts `hostshell.service`. |
| `sudo hostshell update` | Yes | Runs `/opt/hostshell/scripts/update.sh` (if installed). |
| `sudo hostshell uninstall` | Yes | Runs `/opt/hostshell/scripts/uninstall.sh`. |

## Upgrading (`sudo hostshell update`)

HostShell updates are designed to protect `/etc/hostshell/.env` and `/var/lib/hostshell/` from accidental loss:

1. **Pre-Update Backup:** Takes a consistent online snapshot of `/var/lib/hostshell/data/hostshell.db` using SQLite `VACUUM INTO` into `/var/lib/hostshell/backups/` before replacing runtime files.
2. **Runtime Sync & Dependencies:** Stages the new release into `/opt/hostshell` and installs production dependencies (`npm ci --omit=dev`).
3. **Healthcheck & Automatic Rollback:** Restarts `hostshell.service` and verifies health. If the new release fails to come up healthy, the updater restores the previous runtime snapshot and pre-update database backup automatically.

If `scripts/update.sh` is not present on an older installation, pull the latest release and re-run `sudo ./scripts/install.sh` (which preserves `/etc/hostshell/.env` secrets and `/var/lib/hostshell/`).

## Automated & Manual Backups

- **Control-Plane DB:** Backed up automatically every `BACKUP_INTERVAL_HOURS` (default `24`) to `/var/lib/hostshell/backups/`.
- **Service DBs:** Managed by the client backup scheduler under `/var/lib/hostshell/services-backups/`.
- **Manual SQLite Snapshot:**
  ```bash
  sudo sqlite3 /var/lib/hostshell/data/hostshell.db "VACUUM INTO '/var/lib/hostshell/backups/manual-$(date +%F-%H%M).db';"
  ```

> For production resilience, sync `/var/lib/hostshell/backups/`, `/var/lib/hostshell/services-backups/`, and an encrypted copy of `/etc/hostshell/.env` off-server regularly, and test restores periodically.

## Troubleshooting

### Inspecting Service & Proxy Logs

```bash
# HostShell control plane (last 100 lines)
hostshell logs -n 100 --no-pager

# Follow live logs
hostshell logs

# Caddy reverse proxy & TLS logs
sudo journalctl -u caddy -n 100 --no-pager
sudo caddy validate --config /etc/caddy/Caddyfile
```

### Checking Containers & Network

```bash
# Running and stopped containers
docker ps -a

# Verify internal network and attached DB containers
docker network inspect hostshell-net

# Check control-plane database permissions
ls -la /var/lib/hostshell/data/
```

### Common Issues

- **Dashboard unreachable on port 4000:** Check `hostshell status` and confirm firewall rules allow TCP `4000` (or verify your Caddy reverse proxy config if `HOST=127.0.0.1`).
- **SQLite `SQLITE_READONLY` or permission errors:** Ensure `/var/lib/hostshell/data` is `0700` and `hostshell.db` (+ `-wal`/`-shm`) is `0600` owned by `DB_OWNER_UID:DB_OWNER_GID`.
- **Caddy route not updating:** Confirm `/etc/caddy/Caddyfile` contains `import /etc/caddy/conf.d/*.conf` and `systemctl is-active caddy` is `active`.

## Uninstalling (`sudo hostshell uninstall`)

Uninstallation uses a two-stage interactive flow to prevent accidental data loss:

1. **Runtime Removal (Stage 1):** Stops and deletes `hostshell.service`, removes `/opt/hostshell`, `/etc/hostshell`, `/usr/local/bin/hostshell`, and cleans HostShell Caddy configs in `/etc/caddy/conf.d`.
2. **Optional Data Wipe (Stage 2):** Prompts separately—and requires typing `DELETE HOSTSHELL`—before permanently deleting `/var/lib/hostshell/`, the `hostshell-postgres` and `hostshell-mysql` containers, their Docker volumes (`hostshell-pg-data`, `hostshell-mysql-data`), and the `hostshell-net` Docker network.

Docker Engine, Caddy, and Node.js remain installed on the system.