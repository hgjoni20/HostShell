#!/usr/bin/env bash
set -euo pipefail

# HostShell safe updater (#172)
INSTALL_DIR="${INSTALL_DIR:-/opt/hostshell}"
CONFIG_DIR="${CONFIG_DIR:-/etc/hostshell}"
ENV_FILE="${ENV_FILE:-${CONFIG_DIR}/.env}"
VAR_LIB_DIR="${VAR_LIB_DIR:-/var/lib/hostshell}"
DATA_DIR="${DATA_DIR:-${VAR_LIB_DIR}/data}"
SQLITE_DIR="${SQLITE_DIR:-${VAR_LIB_DIR}/service-dbs}"
BACKUP_DIR="${BACKUP_DIR:-${VAR_LIB_DIR}/backups}"
SERVICES_BACKUP_DIR="${SERVICES_BACKUP_DIR:-${VAR_LIB_DIR}/services-backups}"
BUILDS_DIR="${BUILDS_DIR:-${VAR_LIB_DIR}/builds}"
STATIC_DIR="${STATIC_DIR:-${VAR_LIB_DIR}/static}"
CADDY_CONF_DIR="${CADDY_CONF_DIR:-/etc/caddy/conf.d}"
DB_FILE="${DB_FILE:-${DATA_DIR}/hostshell.db}"
SERVICE_NAME="${SERVICE_NAME:-hostshell.service}"
SERVICE_UNIT_FILE="${SERVICE_UNIT_FILE:-/etc/systemd/system/${SERVICE_NAME}}"
SERVICE_USER="${SERVICE_USER:-hostshell}"
SERVICE_GROUP="${SERVICE_GROUP:-hostshell}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:4000/}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-30}"
SOURCE_DIR="${SOURCE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
GITHUB_REPO="${GITHUB_REPO:-hgjoni20/HostShell}"
GITHUB_API_BASE="${GITHUB_API_BASE:-https://api.github.com}"
GITHUB_ARCHIVE_BASE="${GITHUB_ARCHIVE_BASE:-https://github.com}"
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

if [[ -n "$TARGET_TAG" && ! "$TARGET_TAG" =~ ^[A-Za-z0-9._-]+$ ]]; then
  log_err "Invalid release tag format: ${TARGET_TAG}"
  exit 1
fi

TMP_DIR=""
APP_BACKUP_DIR=""
UNIT_MODIFIED=0
ROLLBACK_IN_PROGRESS=0

cleanup() {
  if [[ -n "${TMP_DIR:-}" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
  if [[ -n "${APP_BACKUP_DIR:-}" && -d "$APP_BACKUP_DIR" ]]; then
    rm -rf "$APP_BACKUP_DIR"
  fi
}
trap cleanup EXIT

mkdir -p "$BACKUP_DIR"

TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
CURRENT_VER="unknown"
if [[ -f "${INSTALL_DIR}/package.json" ]]; then
  CURRENT_VER="$(node -e "console.log(require(process.argv[1]).version || 'unknown')" "${INSTALL_DIR}/package.json" 2>/dev/null || echo 'unknown')"
fi

DB_BACKUP="${BACKUP_DIR}/pre-update-${CURRENT_VER}-${TIMESTAMP}.db"
ENV_BACKUP="${BACKUP_DIR}/pre-update-${CURRENT_VER}-${TIMESTAMP}.env"
UNIT_BACKUP="${BACKUP_DIR}/pre-update-${CURRENT_VER}-${TIMESTAMP}.service"

# 1. Pre-update SQLite, .env & systemd unit backup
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

if [[ -f "$SERVICE_UNIT_FILE" ]]; then
  cp -a "$SERVICE_UNIT_FILE" "$UNIT_BACKUP"
  chmod 0600 "$UNIT_BACKUP"
fi

# 2. Detect update mode (Git checkout vs GitHub release tarball fallback)
HAS_GIT=0
if [[ -d "${SOURCE_DIR}/.git" ]] && command -v git >/dev/null 2>&1; then
  if git -C "$SOURCE_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    HAS_GIT=1
  fi
fi

PREV_REF="v${CURRENT_VER}"
if [[ "$HAS_GIT" -eq 1 ]]; then
  PREV_REF="$(git -C "$SOURCE_DIR" rev-parse --verify HEAD)"
  log_info "Git repository detected at ${SOURCE_DIR} (PREV_REF=${PREV_REF})."
else
  log_info "No .git directory found in ${SOURCE_DIR}; using GitHub release tarball fallback (current: v${CURRENT_VER})."
  if ! command -v curl >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then
    log_err "Both 'curl' and 'tar' are required for non-Git updates."
    exit 1
  fi
  if [[ -d "$INSTALL_DIR" ]]; then
    APP_BACKUP_DIR="$(mktemp -d)"
    log_info "Creating pre-update application backup of ${INSTALL_DIR}..."
    rsync -a \
      --exclude='.git/' \
      --exclude='.env' \
      --exclude='data/' \
      --exclude='caddy-conf/' \
      --exclude='builds/' \
      --exclude='node_modules/' \
      "${INSTALL_DIR}/" "${APP_BACKUP_DIR}/"
  fi
fi

sync_files() {
  local src="$1"
  if [[ "$src" != "$INSTALL_DIR" ]]; then
    rsync -a --delete \
      --exclude='.git/' \
      --exclude='.github/' \
      --exclude='.gitattributes' \
      --exclude='.env' \
      --exclude='data/' \
      --exclude='caddy-conf/' \
      --exclude='builds/' \
      --exclude='node_modules/' \
      --exclude='assets/' \
      --exclude='docs/' \
      --exclude='tests' \
      --exclude='test' \
      --exclude='*.test.js' \
      --exclude='*.md' \
      --exclude='docker-compose.test.yml' \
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
ensure_encryption_key() {
  if [[ ! -f "$ENV_FILE" ]]; then
    return 0
  fi

  local current_key=""
  current_key="$(grep -E '^[[:space:]]*ENCRYPTION_KEY=' "$ENV_FILE" | tail -n 1 | cut -d'=' -f2- | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^["'\'']//' -e 's/["'\'']$//' || true)"

  if [[ -n "$current_key" && ! "$current_key" =~ ^(change_me|changeme|your_|replace_|example|placeholder|secret) ]]; then
    log_info "Preserving existing ENCRYPTION_KEY in ${ENV_FILE}."
    return 0
  fi

  local new_key=""
  if command -v openssl >/dev/null 2>&1; then
    new_key="$(openssl rand -hex 32)"
  else
    new_key="$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
  fi

  if grep -qE '^[[:space:]]*#?[[:space:]]*ENCRYPTION_KEY=' "$ENV_FILE"; then
    sed -i "s|^[[:space:]]*#\?[[:space:]]*ENCRYPTION_KEY=.*|ENCRYPTION_KEY=${new_key}|" "$ENV_FILE"
  else
    echo "ENCRYPTION_KEY=${new_key}" >> "$ENV_FILE"
  fi

  chmod 0600 "$ENV_FILE"
  log_info "Generated new ENCRYPTION_KEY in ${ENV_FILE}."
}

sync_systemd_unit() {
  if [[ ! -f "$SERVICE_UNIT_FILE" ]]; then
    return 0
  fi

  local unit_status
  unit_status="$(node - "$SERVICE_UNIT_FILE" <<'NODE_EOF'
const fs = require('fs');
const unitPath = process.argv[2];
const original = fs.readFileSync(unitPath, 'utf8');
const lines = original.split(/\r?\n/);

const requiredCaps = ['CAP_CHOWN', 'CAP_FOWNER'];
const desiredKeys = ['AmbientCapabilities', 'CapabilityBoundingSet'];

let hasService = false;
let inService = false;
let serviceEndIdx = -1;
const found = new Set();

for (let i = 0; i < lines.length; i++) {
  const trimmed = lines[i].trim();
  if (/^\[.*\]$/.test(trimmed)) {
    if (inService && serviceEndIdx === -1) serviceEndIdx = i;
    inService = trimmed === '[Service]';
    if (inService) hasService = true;
    continue;
  }
  if (!inService) continue;

  for (const key of desiredKeys) {
    if (new RegExp(`^${key}\\s*=`).test(trimmed)) {
      const valPart = trimmed.slice(trimmed.indexOf('=') + 1).trim();
      const tokens = valPart ? valPart.split(/\s+/).filter(Boolean) : [];
      for (const cap of requiredCaps) {
        if (!tokens.includes(cap)) tokens.push(cap);
      }
      lines[i] = `${key}=${tokens.join(' ')}`;
      found.add(key);
    }
  }
}

if (!hasService) {
  process.stdout.write('unchanged');
  process.exit(0);
}

const toInsert = desiredKeys
  .filter((k) => !found.has(k))
  .map((k) => `${k}=${requiredCaps.join(' ')}`);

if (toInsert.length > 0) {
  let insertAt = serviceEndIdx === -1 ? lines.length : serviceEndIdx;
  while (insertAt > 0 && lines[insertAt - 1].trim() === '') {
    insertAt--;
  }
  lines.splice(insertAt, 0, ...toInsert);
}

const updated = lines.join('\n');
if (updated !== original) {
  fs.writeFileSync(unitPath, updated, { mode: 0o644 });
  process.stdout.write('changed');
} else {
  process.stdout.write('unchanged');
}
NODE_EOF
  )"

  if [[ "$unit_status" == "changed" ]]; then
    UNIT_MODIFIED=1
    chmod 0644 "$SERVICE_UNIT_FILE"
    log_info "Updated ${SERVICE_UNIT_FILE} with CAP_CHOWN/CAP_FOWNER capabilities; reloading systemd..."
    systemctl daemon-reload
  fi
}

install_dependencies() {
  if [[ -f "${INSTALL_DIR}/package-lock.json" ]]; then
    (cd "$INSTALL_DIR" && npm ci --omit=dev)
  else
    (cd "$INSTALL_DIR" && npm install --omit=dev)
  fi
}

apply_permissions() {
  local has_service_user=0
  if id "$SERVICE_USER" >/dev/null 2>&1; then
    has_service_user=1
  fi

  # Runtime code directory (root-owned, read-only to service user; scripts 0700)
  if [[ -d "$INSTALL_DIR" ]]; then
    chown -R root:root "$INSTALL_DIR"
    if [[ -d "${INSTALL_DIR}/scripts" ]]; then
      chown root:root "${INSTALL_DIR}/scripts/"*.sh 2>/dev/null || true
      chmod 0700 "${INSTALL_DIR}/scripts/"*.sh 2>/dev/null || true
    fi
    chmod 0700 "${INSTALL_DIR}/"*.sh 2>/dev/null || true
  fi

  # Configuration directory & .env
  if [[ -d "$CONFIG_DIR" ]]; then
    chown root:root "$CONFIG_DIR"
    chmod 0700 "$CONFIG_DIR"
  fi
  if [[ -f "$ENV_FILE" ]]; then
    chown root:root "$ENV_FILE"
    chmod 0600 "$ENV_FILE"
  fi

  # FHS persistent runtime directories under /var/lib/hostshell
  if [[ -d "$VAR_LIB_DIR" ]]; then
    mkdir -p \
      "$DATA_DIR" "$SQLITE_DIR" "$BACKUP_DIR" \
      "$SERVICES_BACKUP_DIR" "$BUILDS_DIR" "$STATIC_DIR" \
      "${VAR_LIB_DIR}/.docker" "${VAR_LIB_DIR}/.config/git"

    if [[ "$has_service_user" -eq 1 ]]; then
      # Non-recursive on VAR_LIB_DIR and SQLITE_DIR to preserve per-app SQLite UIDs (e.g. 1000:1000)
      chown "${SERVICE_USER}:${SERVICE_GROUP}" "$VAR_LIB_DIR" "$SQLITE_DIR"
      chown -R "${SERVICE_USER}:${SERVICE_GROUP}" \
        "$DATA_DIR" "$BACKUP_DIR" "$SERVICES_BACKUP_DIR" \
        "$BUILDS_DIR" "$STATIC_DIR" \
        "${VAR_LIB_DIR}/.docker" "${VAR_LIB_DIR}/.config"
    fi

    chmod 0755 "$VAR_LIB_DIR" "$SQLITE_DIR" "$BUILDS_DIR" "$STATIC_DIR"
    chmod 0700 "$DATA_DIR" "$BACKUP_DIR" "$SERVICES_BACKUP_DIR" \
      "${VAR_LIB_DIR}/.docker" "${VAR_LIB_DIR}/.config"
  elif [[ -d "$DATA_DIR" ]]; then
    if [[ "$has_service_user" -eq 1 ]]; then
      chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "$DATA_DIR"
    fi
    chmod 0700 "$DATA_DIR"
  fi

  if [[ -d "$DATA_DIR" ]]; then
    find "$DATA_DIR" -maxdepth 1 -type f -exec chmod 0600 {} +
  fi

  for db_part in "$DB_FILE" "${DB_FILE}-wal" "${DB_FILE}-shm"; do
    if [[ -f "$db_part" ]]; then
      if [[ "$has_service_user" -eq 1 ]]; then
        chown "${SERVICE_USER}:${SERVICE_GROUP}" "$db_part" || true
      fi
      chmod 0600 "$db_part" || true
    fi
  done

  # Caddy dynamic site config directory
  if [[ -d "$CADDY_CONF_DIR" ]]; then
    if [[ "$has_service_user" -eq 1 ]]; then
      chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "$CADDY_CONF_DIR"
    fi
    chmod 0755 "$CADDY_CONF_DIR"
  fi
}

resolve_latest_github_tag() {
  local tag=""
  local release_json=""

  if release_json="$(curl -fsSL \
    -H 'Accept: application/vnd.github+json' \
    -H 'User-Agent: HostShell-Updater' \
    "${GITHUB_API_BASE}/repos/${GITHUB_REPO}/releases/latest" 2>/dev/null)"; then
    tag="$(printf '%s' "$release_json" | node -e "
      const fs = require('fs');
      try {
        const d = JSON.parse(fs.readFileSync(0, 'utf8'));
        if (d && typeof d.tag_name === 'string') process.stdout.write(d.tag_name.trim());
      } catch (_) {}
    " 2>/dev/null || true)"
  fi

  if [[ -z "$tag" ]]; then
    local tags_json=""
    if tags_json="$(curl -fsSL \
      -H 'Accept: application/vnd.github+json' \
      -H 'User-Agent: HostShell-Updater' \
      "${GITHUB_API_BASE}/repos/${GITHUB_REPO}/tags?per_page=100" 2>/dev/null)"; then
      tag="$(printf '%s' "$tags_json" | node -e "
        const fs = require('fs');
        const parse = (v) => {
          const m = /^v(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(v);
          if (!m) return null;
          return { maj: +m[1], min: +m[2], pat: +m[3], pre: m[4] || '' };
        };
        try {
          const tags = JSON.parse(fs.readFileSync(0, 'utf8'));
          if (!Array.isArray(tags)) process.exit(0);
          const vTags = tags
            .map((t) => (t && typeof t.name === 'string' ? t.name.trim() : ''))
            .filter((n) => /^v[0-9]/.test(n));
          vTags.sort((a, b) => {
            const pa = parse(a);
            const pb = parse(b);
            if (pa && pb) {
              if (pb.maj !== pa.maj) return pb.maj - pa.maj;
              if (pb.min !== pa.min) return pb.min - pa.min;
              if (pb.pat !== pa.pat) return pb.pat - pa.pat;
              if (!pa.pre && pb.pre) return -1;
              if (pa.pre && !pb.pre) return 1;
              return pb.pre.localeCompare(pa.pre, undefined, { numeric: true });
            }
            return b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' });
          });
          if (vTags[0]) process.stdout.write(vTags[0]);
        } catch (_) {}
      " 2>/dev/null || true)"
    fi
  fi

  printf '%s' "$tag"
}

fetch_tarball_source() {
  local tag="$1"
  local tarball_url="${GITHUB_ARCHIVE_BASE}/${GITHUB_REPO}/archive/refs/tags/${tag}.tar.gz"
  TMP_DIR="$(mktemp -d)"
  local archive_path="${TMP_DIR}/release.tar.gz"
  local extract_dir="${TMP_DIR}/src"
  mkdir -p "$extract_dir"

  log_info "Downloading ${tag} archive from ${tarball_url}..."
  if ! curl -fsSL -H 'User-Agent: HostShell-Updater' "$tarball_url" -o "$archive_path"; then
    log_err "Failed to download release tarball for ${tag}."
    exit 1
  fi

  if ! tar -xzf "$archive_path" -C "$extract_dir" --strip-components=1; then
    log_err "Failed to extract release tarball for ${tag}."
    exit 1
  fi

  if [[ ! -f "${extract_dir}/package.json" ]]; then
    log_err "Extracted release archive for ${tag} is missing package.json."
    exit 1
  fi

  UPDATE_SOURCE_DIR="$extract_dir"
}

rollback() {
  if [[ "$ROLLBACK_IN_PROGRESS" -eq 1 ]]; then
    exit 1
  fi
  ROLLBACK_IN_PROGRESS=1

  log_err "Update failed. Starting rollback to ${PREV_REF}..."
  systemctl stop "$SERVICE_NAME" || true

  if [[ "$HAS_GIT" -eq 1 ]]; then
    git -C "$SOURCE_DIR" checkout --force "$PREV_REF" || true
    sync_files "$SOURCE_DIR" || true
  elif [[ -n "${APP_BACKUP_DIR:-}" && -d "$APP_BACKUP_DIR" ]]; then
    sync_files "$APP_BACKUP_DIR" || true
  else
    log_warn "No pre-update application backup available; skipping code restore."
  fi

  install_dependencies || true

  if [[ -f "$ENV_BACKUP" ]]; then
    cp -a "$ENV_BACKUP" "$ENV_FILE"
    chmod 0600 "$ENV_FILE"
  fi

  if [[ -f "$DB_BACKUP" ]]; then
    rm -f "${DB_FILE}-wal" "${DB_FILE}-shm"
    cp -a "$DB_BACKUP" "$DB_FILE"
    chmod 0600 "$DB_FILE"
  fi

  if [[ "$UNIT_MODIFIED" -eq 1 && -f "$UNIT_BACKUP" ]]; then
    cp -a "$UNIT_BACKUP" "$SERVICE_UNIT_FILE"
    chmod 0644 "$SERVICE_UNIT_FILE"
    systemctl daemon-reload || true
  fi

  apply_permissions
  systemctl restart "$SERVICE_NAME" || true
  log_warn "Rollback completed. Verify service with: systemctl status ${SERVICE_NAME}"
  exit 1
}

# 3. Resolve target release & prepare update source
UPDATE_SOURCE_DIR=""
if [[ "$HAS_GIT" -eq 1 ]]; then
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
  UPDATE_SOURCE_DIR="$SOURCE_DIR"
else
  if [[ -z "$TARGET_TAG" ]]; then
    log_info "Resolving latest release tag from GitHub (${GITHUB_REPO})..."
    TARGET_TAG="$(resolve_latest_github_tag)"
  fi

  if [[ -z "$TARGET_TAG" ]]; then
    log_err "Could not resolve latest release tag from GitHub (${GITHUB_REPO})."
    exit 1
  fi

  if [[ ! "$TARGET_TAG" =~ ^[A-Za-z0-9._-]+$ ]]; then
    log_err "Resolved tag has invalid format: ${TARGET_TAG}"
    exit 1
  fi

  fetch_tarball_source "$TARGET_TAG"
fi

log_info "Syncing ${TARGET_TAG} into ${INSTALL_DIR}..."
if ! sync_files "$UPDATE_SOURCE_DIR"; then
  rollback
fi
sync_env_keys
ensure_encryption_key
if ! sync_systemd_unit; then
  rollback
fi

log_info "Installing production dependencies..."
if ! install_dependencies; then
  rollback
fi
apply_permissions

# 4. Restart & healthcheck with automatic rollback
log_info "Restarting ${SERVICE_NAME}..."
if ! systemctl restart "$SERVICE_NAME"; then
  rollback
fi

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