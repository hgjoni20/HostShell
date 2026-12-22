#!/usr/bin/env bash
set -euo pipefail

# HostShell safe updater (#172)
INSTALL_DIR="${INSTALL_DIR:-/opt/hostshell}"
ENV_FILE="${ENV_FILE:-/etc/hostshell/.env}"
DATA_DIR="${DATA_DIR:-/var/lib/hostshell/data}"
BACKUP_DIR="${BACKUP_DIR:-/var/lib/hostshell/backups}"
DB_FILE="${DB_FILE:-${DATA_DIR}/hostshell.db}"
SERVICE_NAME="${SERVICE_NAME:-hostshell.service}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:4000/api/health}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-30}"
SOURCE_DIR="${SOURCE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
TARGET_TAG="${1:-}"

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

log_info() { echo -e "${GREEN}[INFO]${NC} $*"; }
log_warn() { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_err()  { echo -e "${RED}[ERROR]${NC} $*" >&2; }

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  log_err "Run as root: sudo hostshell update [tag]"
  exit 1
fi

mkdir -p "$BACKUP_DIR"

TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
CURRENT_VER="unknown"
if [[ -f "${INSTALL_DIR}/package.json" ]]; then
  CURRENT_VER="$(node -p "require('${INSTALL_DIR}/package.json').version" 2>/dev/null || echo 'unknown')"
fi

DB_BACKUP="${BACKUP_DIR}/pre-update-${CURRENT_VER}-${TIMESTAMP}.db"
ENV_BACKUP="${BACKUP_DIR}/pre-update-${CURRENT_VER}-${TIMESTAMP}.env"

# 1. Pre-update SQLite & .env backup
if [[ -f "$DB_FILE" ]]; then
  log_info "Backing up SQLite DB to ${DB_BACKUP}..."
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$DB_FILE" ".backup '${DB_BACKUP}'"
  else
    cp -a "$DB_FILE" "$DB_BACKUP"
  fi
  chmod 0600 "$DB_BACKUP"
fi

if [[ -f "$ENV_FILE" ]]; then
  cp -a "$ENV_FILE" "$ENV_BACKUP"
  chmod 0600 "$ENV_BACKUP"
fi

# 2. Record previous Git ref for rollback
PREV_REF="$(git -C "$SOURCE_DIR" rev-parse --verify HEAD)"
log_info "Recorded PREV_REF=${PREV_REF}"

sync_files() {
  local src="$1"
  if [[ "$src" != "$INSTALL_DIR" ]]; then
    rsync -a --delete \
      --exclude='.git/' \
      --exclude='.env' \
      --exclude='data/' \
      --exclude='builds/' \
      --exclude='node_modules/' \
      --exclude='docs/' \
      --exclude='tests' \
      --exclude='test' \
      --exclude='*.test.js' \
      --exclude='scripts/smoke-test.js' \
      "${src}/" "${INSTALL_DIR}/"
  fi
}

sync_env_keys() {
  local example="${INSTALL_DIR}/.env.example"
  if [[ ! -f "$example" || ! -f "$ENV_FILE" ]]; then
    return 0
  fi

  local added=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    local key="${line%%=*}"
    key="$(echo "$key" | xargs)"
    [[ -z "$key" ]] && continue
    if ! grep -qE "^[[:space:]]*${key}=" "$ENV_FILE"; then
      echo "$line" >> "$ENV_FILE"
      log_info "Appended new env key: ${key}"
      added=$((added + 1))
    fi
  done < "$example"

  chmod 0600 "$ENV_FILE"
  log_info "Env sync complete (${added} new key(s) added)."
}

apply_permissions() {
  if [[ -d "$DATA_DIR" ]]; then
    chmod 0700 "$DATA_DIR"
    find "$DATA_DIR" -maxdepth 1 -type f -exec chmod 0600 {} +
  fi
}

rollback() {
  log_err "Update failed healthcheck. Starting rollback to ${PREV_REF}..."
  git -C "$SOURCE_DIR" checkout --force "$PREV_REF" || true
  sync_files "$SOURCE_DIR"
  (cd "$INSTALL_DIR" && npm ci --omit=dev) || true

  if [[ -f "$ENV_BACKUP" ]]; then
    cp -a "$ENV_BACKUP" "$ENV_FILE"
    chmod 0600 "$ENV_FILE"
  fi

  if [[ -f "$DB_BACKUP" ]]; then
    cp -a "$DB_BACKUP" "$DB_FILE"
    chmod 0600 "$DB_FILE"
  fi

  apply_permissions
  systemctl restart "$SERVICE_NAME" || true
  log_warn "Rollback completed. Verify service with: systemctl status ${SERVICE_NAME}"
  exit 1
}

# 3. Fetch tags & checkout target release
log_info "Fetching tags..."
git -C "$SOURCE_DIR" fetch --tags

if [[ -z "$TARGET_TAG" ]]; then
  TARGET_TAG="$(git -C "$SOURCE_DIR" tag -l 'v*' --sort=-v:refname | head -n 1)"
fi

if [[ -z "$TARGET_TAG" ]]; then
  log_err "No release tag found."
  exit 1
fi

log_info "Checking out ${TARGET_TAG}..."
git -C "$SOURCE_DIR" checkout "$TARGET_TAG"

sync_files "$SOURCE_DIR"
sync_env_keys

log_info "Installing production dependencies..."
(cd "$INSTALL_DIR" && npm ci --omit=dev)
apply_permissions

# 4. Restart & healthcheck with automatic rollback
log_info "Restarting ${SERVICE_NAME}..."
systemctl restart "$SERVICE_NAME"

log_info "Waiting for healthcheck at ${HEALTH_URL} (timeout ${HEALTH_TIMEOUT}s)..."
deadline=$((SECONDS + HEALTH_TIMEOUT))
healthy=0
while (( SECONDS < deadline )); do
  if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 1
done

if [[ "$healthy" -ne 1 ]]; then
  rollback
fi

log_info "HostShell updated successfully to ${TARGET_TAG}!"