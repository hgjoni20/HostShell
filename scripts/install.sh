#!/usr/bin/env bash
set -euo pipefail

# ==========================================
# HostShell - Automated Setup Script (FHS)
# Supported OS: Debian 12+ / Ubuntu 22.04+
# ==========================================
#
# Security & Privilege Model (#190):
# - Control-plane runs as a dedicated non-root system user (`hostshell:hostshell`)
#   bound strictly to 127.0.0.1:4000 behind Caddy reverse proxy.
# - Docker socket trade-off: `hostshell` is placed in the `docker` group so it can
#   build/manage app containers via /var/run/docker.sock. Membership in the `docker`
#   group is effectively host-root-equivalent for container operations; however,
#   running the Node.js control plane as non-root with systemd sandboxing
#   (NoNewPrivileges, ProtectSystem=strict, ProtectHome=true, restricted
#   ReadWritePaths, 0600 root-owned /etc/hostshell/.env) reduces OS-level blast
#   radius while deployed app containers retain `--cap-drop=ALL`,
#   `no-new-privileges:true`, ICC-disabled networks, and per-plan PidsLimit.

GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BOLD='\033[1m'
NC='\033[0m'

log_info()    { echo -e "${BLUE}[INFO]${NC} $1"; }
log_success() { echo -e "${GREEN}[OK]${NC} $1"; }
log_warn()    { echo -e "${YELLOW}[WARN]${NC} $1"; }
log_error()   { echo -e "${RED}[ERROR]${NC} $1"; exit 1; }

if [[ "$EUID" -ne 0 ]]; then
  log_error "This script must be run as root (use: sudo ./scripts/install.sh)"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "$(basename "$SCRIPT_DIR")" == "scripts" && -f "${SCRIPT_DIR}/../package.json" ]]; then
  SOURCE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
else
  SOURCE_DIR="$SCRIPT_DIR"
fi

# FHS Paths & Service Identity
SERVICE_NAME="hostshell.service"
SERVICE_USER="hostshell"
SERVICE_GROUP="hostshell"
INSTALL_DIR="/opt/hostshell"
CONFIG_DIR="/etc/hostshell"
ENV_FILE="${CONFIG_DIR}/.env"
CLI_BIN="/usr/local/bin/hostshell"

VAR_LIB_DIR="/var/lib/hostshell"
DATA_DIR="${VAR_LIB_DIR}/data"
DB_FILE="${DATA_DIR}/hostshell.db"
SQLITE_DIR="${VAR_LIB_DIR}/service-dbs"
BACKUP_DIR="${VAR_LIB_DIR}/backups"
SERVICES_BACKUP_DIR="${VAR_LIB_DIR}/services-backups"
STATIC_DIR="${VAR_LIB_DIR}/static"
BUILDS_DIR="${VAR_LIB_DIR}/builds"

CADDYFILE="/etc/caddy/Caddyfile"
CADDY_CONF_DIR="/etc/caddy/conf.d"
DOCKER_NET="hostshell-net"
DOCKER_DB_NET="hostshell-db-net"

# Optional interactive operator user (added to docker group for convenience)
OPERATOR_USER="${SUDO_USER:-}"

ensure_service_user() {
  if ! getent group "$SERVICE_GROUP" >/dev/null 2>&1; then
    groupadd --system "$SERVICE_GROUP"
  fi
  if ! id "$SERVICE_USER" >/dev/null 2>&1; then
    useradd \
      --system \
      --gid "$SERVICE_GROUP" \
      --no-create-home \
      --shell /usr/sbin/nologin \
      --comment "HostShell Control Plane Service" \
      "$SERVICE_USER"
    log_success "Created dedicated system user '${SERVICE_USER}:${SERVICE_GROUP}'."
  else
    log_info "Using existing system user '${SERVICE_USER}:${SERVICE_GROUP}'."
  fi
  SERVICE_UID="$(id -u "$SERVICE_USER")"
  SERVICE_GID="$(id -g "$SERVICE_USER")"
}

apply_runtime_permissions() {
  mkdir -p \
    "$DATA_DIR" "$SQLITE_DIR" "$BACKUP_DIR" \
    "$SERVICES_BACKUP_DIR" "$BUILDS_DIR" "$STATIC_DIR" \
    "$CADDY_CONF_DIR" "${VAR_LIB_DIR}/.docker" "${VAR_LIB_DIR}/.config/git"

  chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "$VAR_LIB_DIR" "$CADDY_CONF_DIR"

  # 755 on VAR_LIB_DIR, STATIC_DIR, CADDY_CONF_DIR so Caddy can traverse/read static sites & *.conf
  # 755 on SQLITE_DIR and BUILDS_DIR for container mounts/build staging
  chmod 755 "$VAR_LIB_DIR" "$SQLITE_DIR" "$BUILDS_DIR" "$STATIC_DIR" "$CADDY_CONF_DIR"

  # 700 on sensitive control-plane DB, backup, and CLI config directories
  chmod 700 "$DATA_DIR" "$BACKUP_DIR" "$SERVICES_BACKUP_DIR" "${VAR_LIB_DIR}/.docker" "${VAR_LIB_DIR}/.config"

  if [[ -f "$DB_FILE" ]]; then
    chown "${SERVICE_USER}:${SERVICE_GROUP}" "$DB_FILE"
    chmod 600 "$DB_FILE"
  fi
  for wal_part in "${DB_FILE}-wal" "${DB_FILE}-shm"; do
    if [[ -f "$wal_part" ]]; then
      chown "${SERVICE_USER}:${SERVICE_GROUP}" "$wal_part" || true
      chmod 600 "$wal_part" || true
    fi
  done

  if [[ -f "$CADDYFILE" ]]; then
    chmod 644 "$CADDYFILE"
  fi
}

configure_caddyfile() {
  mkdir -p "$CADDY_CONF_DIR"

  if [[ ! -f "$CADDYFILE" ]] || ! grep -qE 'reverse_proxy[[:space:]]+(127\.0\.0\.1|localhost):4000' "$CADDYFILE"; then
    if [[ -f "$CADDYFILE" ]]; then
      local backup_path="${CADDYFILE}.bak.$(date +%Y%m%d%H%M%S)"
      cp "$CADDYFILE" "$backup_path"
      log_warn "Backed up existing ${CADDYFILE} to ${backup_path}."
    fi

    log_info "Writing HostShell reverse-proxy configuration to ${CADDYFILE}..."
    cat <<EOF > "$CADDYFILE"
# HostShell Control Plane & Dynamic App Proxy
# Managed by HostShell install.sh (proxies port 80 -> 127.0.0.1:4000)

:80 {
	handle {
		reverse_proxy 127.0.0.1:4000
	}

	handle_errors {
		@down expression \`{err.status_code} in [502, 503]\`
		handle @down {
			header Content-Type "text/html; charset=utf-8"
			respond "<!doctype html><html><head><title>503 Service Unavailable</title></head><body><h1>503 - Service Temporarily Unavailable</h1><p>The service is currently restarting, deploying, or in maintenance.</p></body></html>" 503
		}
	}
}

import ${CADDY_CONF_DIR}/*.conf
EOF
    log_success "Configured ${CADDYFILE} to proxy :80 -> 127.0.0.1:4000."
  else
    log_info "Preserving existing HostShell proxy rules in ${CADDYFILE}."
    if ! grep -qE "import[[:space:]]+${CADDY_CONF_DIR}/\*\.conf" "$CADDYFILE"; then
      log_info "Adding dynamic site import to ${CADDYFILE}..."
      echo -e "\nimport ${CADDY_CONF_DIR}/*.conf" >> "$CADDYFILE"
    fi
  fi

  chmod 644 "$CADDYFILE"

  if ! caddy validate --config "$CADDYFILE" >/dev/null 2>&1; then
    log_error "Caddyfile validation failed for ${CADDYFILE}. Run 'caddy validate --config ${CADDYFILE}' to inspect."
  fi
}

migrate_db_container_network() {
  local container="$1"
  docker network connect "$DOCKER_DB_NET" "$container" 2>/dev/null || true
  if docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$container" 2>/dev/null | grep -qw "$DOCKER_NET"; then
    docker network disconnect "$DOCKER_NET" "$container" 2>/dev/null || true
    log_info "Detached '${container}' from '${DOCKER_NET}' and attached to '${DOCKER_DB_NET}'."
  fi
}

echo -e "${GREEN}"
echo "=========================================="
echo "         HostShell Setup Wizard           "
echo "=========================================="
echo -e "${NC}"

# 0. Dedicated non-root service user
ensure_service_user

# 1. Base system packages
log_info "Installing base system packages..."
apt-get update -y
apt-get install -y \
  curl git rsync ca-certificates gnupg lsb-release \
  build-essential python3 sqlite3 openssl gzip

# 2. Node.js (skip if already installed with v18+, ensure binary is outside /home & /root)
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | cut -d'v' -f2 | cut -d'.' -f1)" -lt 18 ]]; then
  log_info "Installing Node.js 22 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
  log_success "Node.js $(node -v) installed."
else
  log_success "Node.js $(node -v) is already installed."
fi

SERVICE_NODE_BIN="$(command -v node)"
if [[ "$SERVICE_NODE_BIN" == /home/* || "$SERVICE_NODE_BIN" == /root/* ]]; then
  log_info "Node binary detected under user home (${SERVICE_NODE_BIN}); copying to /usr/local/bin/node for systemd ProtectHome=true compatibility..."
  cp -f "$SERVICE_NODE_BIN" /usr/local/bin/node
  chmod 755 /usr/local/bin/node
  SERVICE_NODE_BIN="/usr/local/bin/node"
  log_success "System-accessible Node binary ready at ${SERVICE_NODE_BIN}."
fi

# 3. Docker Engine (skip install if already present)
if ! command -v docker >/dev/null 2>&1; then
  log_info "Installing Docker Engine..."
  curl -fsSL https://get.docker.com | sh
  log_success "Docker Engine installed."
else
  log_success "Docker Engine is already installed."
fi

usermod -aG docker "$SERVICE_USER"
if [[ -n "$OPERATOR_USER" && "$OPERATOR_USER" != "root" && "$OPERATOR_USER" != "$SERVICE_USER" ]]; then
  usermod -aG docker "$OPERATOR_USER" || true
fi
systemctl enable --now docker

# 4. Caddy Reverse Proxy (skip install if already present)
if ! command -v caddy >/dev/null 2>&1; then
  log_info "Installing Caddy..."
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update -y
  apt-get install -y caddy
  log_success "Caddy installed."
else
  log_success "Caddy is already installed."
fi

configure_caddyfile
chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "$CADDY_CONF_DIR"
chmod 755 "$CADDY_CONF_DIR"
systemctl enable --now caddy
if systemctl is-active --quiet caddy; then
  systemctl reload caddy
fi

# Stop existing service before syncing files or migrating SQLite
if systemctl is-active --quiet "$SERVICE_NAME"; then
  log_info "Stopping running ${SERVICE_NAME} before deployment/migration..."
  systemctl stop "$SERVICE_NAME"
fi

# 5. Deploy application runtime into /opt/hostshell
log_info "Syncing HostShell runtime files to ${INSTALL_DIR}..."
mkdir -p "$INSTALL_DIR"
if [[ "$SOURCE_DIR" != "$INSTALL_DIR" ]]; then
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
    --exclude='tests/' \
    --exclude='test/' \
    --exclude='*.test.js' \
    --exclude='*.md' \
    --exclude='docker-compose.test.yml' \
    --exclude='scripts/smoke-test.js' \
    "${SOURCE_DIR}/" "${INSTALL_DIR}/"
fi
chown -R root:root "$INSTALL_DIR"
if [[ -d "${INSTALL_DIR}/scripts" ]]; then
  chown root:root "${INSTALL_DIR}/scripts/"*.sh 2>/dev/null || true
  chmod 0700 "${INSTALL_DIR}/scripts/"*.sh 2>/dev/null || true
fi
chmod 0700 "${INSTALL_DIR}/"*.sh 2>/dev/null || true
log_success "Application files synced to ${INSTALL_DIR} (read-only to ${SERVICE_USER}; scripts root-only 0700)."

# 6. HostShell FHS directories, permissions & legacy DB migration
log_info "Creating HostShell FHS directories under ${VAR_LIB_DIR}..."
mkdir -p "$DATA_DIR" "$SQLITE_DIR" "$BACKUP_DIR" "$SERVICES_BACKUP_DIR" "$BUILDS_DIR" "$STATIC_DIR"

LEGACY_DB="${SOURCE_DIR}/data/hostshell.db"
if [[ "$SOURCE_DIR" != "$INSTALL_DIR" && -f "$LEGACY_DB" && ! -f "$DB_FILE" ]]; then
  log_info "Migrating existing database from ${LEGACY_DB} to ${DB_FILE}..."
  sqlite3 "$LEGACY_DB" ".backup '${DB_FILE}'"
  INTEGRITY="$(sqlite3 "$DB_FILE" "PRAGMA integrity_check;" 2>/dev/null || echo "failed")"
  if [[ "$INTEGRITY" != "ok" ]]; then
    rm -f "$DB_FILE"
    log_error "Migrated database failed integrity check (${INTEGRITY}). Original untouched at ${LEGACY_DB}."
  fi
  log_success "Database migrated cleanly (integrity: ok). Original kept at ${LEGACY_DB}."
fi

apply_runtime_permissions
log_success "Directories configured (${VAR_LIB_DIR} and ${CADDY_CONF_DIR} owned by ${SERVICE_USER}:${SERVICE_GROUP})."

# 7. Dedicated Docker networks (ICC disabled)
if ! docker network inspect "$DOCKER_NET" >/dev/null 2>&1; then
  log_info "Creating Docker network '${DOCKER_NET}' (ICC disabled)..."
  docker network create \
    --driver bridge \
    --opt com.docker.network.bridge.enable_icc=false \
    "$DOCKER_NET"
  log_success "Network '${DOCKER_NET}' created with ICC disabled."
else
  ICC_SETTING="$(docker network inspect -f '{{index .Options "com.docker.network.bridge.enable_icc"}}' "$DOCKER_NET" 2>/dev/null || echo "")"
  if [[ "$ICC_SETTING" == "false" ]]; then
    log_success "Network '${DOCKER_NET}' already exists (ICC disabled)."
  else
    log_warn "Network '${DOCKER_NET}' already exists WITHOUT enable_icc=false. Recreate it when safe to enforce inter-container isolation."
  fi
fi

if ! docker network inspect "$DOCKER_DB_NET" >/dev/null 2>&1; then
  log_info "Creating internal Docker DB network '${DOCKER_DB_NET}' (ICC disabled)..."
  docker network create \
    --driver bridge \
    --internal \
    --opt com.docker.network.bridge.enable_icc=false \
    "$DOCKER_DB_NET"
  log_success "Network '${DOCKER_DB_NET}' created."
else
  log_success "Network '${DOCKER_DB_NET}' already exists."
fi

# 8. Server IP, Mode (Personal / Multi-User) & /etc/hostshell/.env configuration
DETECTED_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo ""
read -rp "Enter Server IP [${DETECTED_IP:-127.0.0.1}]: " INPUT_IP
SERVER_IP="${INPUT_IP:-${DETECTED_IP:-127.0.0.1}}"

read -rp "Enter Base Domain [${SERVER_IP}.nip.io]: " INPUT_DOMAIN
BASE_DOMAIN="${INPUT_DOMAIN:-${SERVER_IP}.nip.io}"

echo ""
echo "Select HostShell mode:"
echo "  1) personal  - Single personal admin account (admin@hostshell.local), no OTP needed"
echo "  2) multiuser - Multi-user registration with Resend email OTP verification"
read -rp "Choose mode [1=personal / 2=multiuser] (default: 1): " MODE_CHOICE

case "${MODE_CHOICE:-1}" in
  2|multiuser|MULTIUSER|multi-user|MULTI-USER)
    APP_MODE="multiuser"
    PERSONAL_MODE_FLAG="false"
    ALLOW_REGISTRATION_FLAG="true"
    ;;
  *)
    APP_MODE="personal"
    PERSONAL_MODE_FLAG="true"
    ALLOW_REGISTRATION_FLAG="false"
    ;;
esac

RESEND_API_KEY_INPUT=""
MAIL_FROM_INPUT=""

if [[ "$APP_MODE" == "multiuser" ]]; then
  echo ""
  log_info "Configure Resend email delivery for OTP verification (https://resend.com):"
  read -rsp "Resend API Key (re_...) [leave blank to keep existing]: " RESEND_API_KEY_INPUT
  echo ""
  read -rp "Mail From Address [HostShell <noreply@${BASE_DOMAIN}>]: " INPUT_MAIL_FROM
  MAIL_FROM_INPUT="${INPUT_MAIL_FROM:-HostShell <noreply@${BASE_DOMAIN}>}"
fi

mkdir -p "$CONFIG_DIR"
chown root:root "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"

LEGACY_ENV="${SOURCE_DIR}/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  if [[ "$SOURCE_DIR" != "$INSTALL_DIR" && -f "$LEGACY_ENV" ]]; then
    cp "$LEGACY_ENV" "$ENV_FILE"
    log_success "Migrated existing .env from ${LEGACY_ENV} to ${ENV_FILE}."
  elif [[ -f "${INSTALL_DIR}/.env.example" ]]; then
    cp "${INSTALL_DIR}/.env.example" "$ENV_FILE"
    log_success "Created ${ENV_FILE} from .env.example."
  else
    touch "$ENV_FILE"
    log_warn ".env.example not found; created a fresh ${ENV_FILE}."
  fi
fi
chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"

get_env_var() {
  local key="$1"
  if [[ ! -f "$ENV_FILE" ]]; then
    echo ""
    return
  fi
  grep -E "^${key}=" "$ENV_FILE" | tail -n 1 | cut -d'=' -f2- | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^["'\'']//' -e 's/["'\'']$//'
}

is_missing_or_placeholder() {
  local val="$1"
  [[ -z "$val" || "$val" =~ ^(change_me|changeme|your_|replace_|example|placeholder|secret) ]]
}

set_env_var() {
  local key="$1"
  local val="$2"
  local escaped_val
  escaped_val="$(printf '%s' "$val" | sed -e 's/[\\&|]/\\&/g')"
  if grep -qE "^#?\s*${key}=" "$ENV_FILE"; then
    sed -i "s|^#\?\s*${key}=.*|${key}=${escaped_val}|" "$ENV_FILE"
  else
    echo "${key}=${val}" >> "$ENV_FILE"
  fi
}

EXISTING_ADMIN_KEY="$(get_env_var "ADMIN_API_KEY")"
if is_missing_or_placeholder "$EXISTING_ADMIN_KEY"; then
  set_env_var "ADMIN_API_KEY" "$(openssl rand -hex 32)"
  log_success "Generated new ADMIN_API_KEY."
else
  log_info "Preserving existing ADMIN_API_KEY in ${ENV_FILE}."
fi

EXISTING_OTP_SECRET="$(get_env_var "OTP_SECRET")"
if is_missing_or_placeholder "$EXISTING_OTP_SECRET"; then
  set_env_var "OTP_SECRET" "$(openssl rand -hex 32)"
  log_success "Generated new OTP_SECRET."
else
  log_info "Preserving existing OTP_SECRET in ${ENV_FILE}."
fi

EXISTING_ENCRYPTION_KEY="$(get_env_var "ENCRYPTION_KEY")"
if is_missing_or_placeholder "$EXISTING_ENCRYPTION_KEY"; then
  set_env_var "ENCRYPTION_KEY" "$(openssl rand -hex 32)"
  log_success "Generated new ENCRYPTION_KEY."
else
  log_info "Preserving existing ENCRYPTION_KEY in ${ENV_FILE}."
fi

set_env_var "NODE_ENV" "production"
set_env_var "PORT" "4000"
set_env_var "HOST" "127.0.0.1"
set_env_var "TRUST_PROXY" "loopback"
set_env_var "SERVER_IP" "$SERVER_IP"
set_env_var "BASE_DOMAIN" "$BASE_DOMAIN"
set_env_var "CORS_ORIGIN" "http://${SERVER_IP}"
set_env_var "ALLOWED_ORIGIN" "http://${SERVER_IP}"
set_env_var "APP_MODE" "$APP_MODE"
set_env_var "PERSONAL_MODE" "$PERSONAL_MODE_FLAG"
set_env_var "ALLOW_REGISTRATION" "$ALLOW_REGISTRATION_FLAG"
set_env_var "SKIP_DEFAULT_USER_SEED" "true"
set_env_var "DB_PATH" "$DB_FILE"
set_env_var "DB_FILE" "$DB_FILE"
set_env_var "SQLITE_DB_PATH" "$DB_FILE"
set_env_var "DB_OWNER_UID" "$SERVICE_UID"
set_env_var "DB_OWNER_GID" "$SERVICE_GID"
set_env_var "ENABLE_CADDY" "true"
set_env_var "CADDY_IN_DOCKER" "false"
set_env_var "CADDY_CONF_DIR" "$CADDY_CONF_DIR"
set_env_var "BUILDS_DIR" "$BUILDS_DIR"
set_env_var "STATIC_DIR" "$STATIC_DIR"
set_env_var "DOCKER_NETWORK" "$DOCKER_NET"
set_env_var "DOCKER_DB_NETWORK" "$DOCKER_DB_NET"
set_env_var "SQLITE_DATA_DIR" "$SQLITE_DIR"
set_env_var "SQLITE_UID" "1000"
set_env_var "SQLITE_GID" "$SERVICE_GID"
set_env_var "BACKUP_DIR" "$BACKUP_DIR"
set_env_var "SERVICES_BACKUP_DIR" "$SERVICES_BACKUP_DIR"

if [[ "$APP_MODE" == "multiuser" ]]; then
  if [[ -n "$RESEND_API_KEY_INPUT" ]]; then
    set_env_var "RESEND_API_KEY" "$RESEND_API_KEY_INPUT"
  fi
  if [[ -n "$MAIL_FROM_INPUT" ]]; then
    MAIL_FROM_CLEAN="${MAIL_FROM_INPUT#\"}"
    MAIL_FROM_CLEAN="${MAIL_FROM_CLEAN%\"}"
    MAIL_FROM_CLEAN="${MAIL_FROM_CLEAN#\'}"
    MAIL_FROM_CLEAN="${MAIL_FROM_CLEAN%\'}"
    set_env_var "MAIL_FROM" "\"${MAIL_FROM_CLEAN}\""
  fi

  FINAL_RESEND_KEY="$(get_env_var "RESEND_API_KEY")"
  FINAL_MAIL_FROM="$(get_env_var "MAIL_FROM")"
  if [[ -z "$FINAL_RESEND_KEY" || -z "$FINAL_MAIL_FROM" ]]; then
    log_warn "RESEND_API_KEY or MAIL_FROM is not configured. Multi-user registration will fail closed (HTTP 503) until both are set in ${ENV_FILE}."
  fi
fi

# 9. Optional PostgreSQL container
PG_ENABLED="no"
PG_PASS=""
echo ""
read -rp "Do you want to install and configure PostgreSQL in a container? (y/n): " INSTALL_PG
if [[ "$INSTALL_PG" =~ ^[Yy]$ ]]; then
  PG_ENABLED="yes"
  if docker ps -a --format '{{.Names}}' | grep -q '^hostshell-postgres$'; then
    log_warn "Container 'hostshell-postgres' already exists. Starting and migrating network..."
    docker start hostshell-postgres >/dev/null
    migrate_db_container_network "hostshell-postgres"
  else
    PG_PASS="$(openssl rand -hex 24)"
    log_info "Starting 'hostshell-postgres' container..."
    docker volume create hostshell-pg-data >/dev/null
    docker run -d \
      --name hostshell-postgres \
      --network "$DOCKER_DB_NET" \
      --restart unless-stopped \
      -e POSTGRES_USER=postgres \
      -e POSTGRES_PASSWORD="$PG_PASS" \
      -v hostshell-pg-data:/var/lib/postgresql/data \
      postgres:16-alpine >/dev/null

    set_env_var "POSTGRES_CONTAINER" "hostshell-postgres"
    set_env_var "POSTGRES_HOST" "hostshell-postgres"
    set_env_var "POSTGRES_PORT" "5432"
    set_env_var "POSTGRES_ADMIN_USER" "postgres"
    set_env_var "POSTGRES_ADMIN_PASSWORD" "$PG_PASS"
    log_success "PostgreSQL installed and attached to '${DOCKER_DB_NET}'."
  fi
fi

# 10. Optional MySQL container
MYSQL_ENABLED="no"
MYSQL_PASS=""
echo ""
read -rp "Do you want to install and configure MySQL in a container? (y/n): " INSTALL_MYSQL
if [[ "$INSTALL_MYSQL" =~ ^[Yy]$ ]]; then
  MYSQL_ENABLED="yes"
  if docker ps -a --format '{{.Names}}' | grep -q '^hostshell-mysql$'; then
    log_warn "Container 'hostshell-mysql' already exists. Starting and migrating network..."
    docker start hostshell-mysql >/dev/null
    migrate_db_container_network "hostshell-mysql"
  else
    MYSQL_PASS="$(openssl rand -hex 24)"
    log_info "Starting 'hostshell-mysql' container..."
    docker volume create hostshell-mysql-data >/dev/null
    docker run -d \
      --name hostshell-mysql \
      --network "$DOCKER_DB_NET" \
      --restart unless-stopped \
      -e MYSQL_ROOT_PASSWORD="$MYSQL_PASS" \
      -v hostshell-mysql-data:/var/lib/mysql \
      mysql:8.0 >/dev/null

    set_env_var "MYSQL_CONTAINER" "hostshell-mysql"
    set_env_var "MYSQL_HOST" "hostshell-mysql"
    set_env_var "MYSQL_PORT" "3306"
    set_env_var "MYSQL_ADMIN_USER" "root"
    set_env_var "MYSQL_ADMIN_PASSWORD" "$MYSQL_PASS"
    log_success "MySQL installed and attached to '${DOCKER_DB_NET}'."
  fi
fi

chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"

# 11. Install production Node.js dependencies in /opt/hostshell
log_info "Installing production npm dependencies in ${INSTALL_DIR}..."
cd "$INSTALL_DIR"
if [[ -f "${INSTALL_DIR}/package-lock.json" ]]; then
  npm ci --omit=dev
else
  npm install --omit=dev
fi
log_success "npm dependencies installed."

# 12. Initialize hostshell.db & seed personal admin if personal mode selected
PERSONAL_EMAIL="admin@hostshell.local"
PERSONAL_PASS=""

if [[ "$APP_MODE" == "personal" ]]; then
  PERSONAL_PASS="$("$SERVICE_NODE_BIN" -e 'const c="ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"; const r=require("crypto"); let s=""; for(let i=0;i<8;i++) s+=c[r.randomInt(0,c.length)]; console.log(s);')"
  log_info "Initializing database '${DB_FILE}' and writing personal account '${PERSONAL_EMAIL}'..."

  env -i \
    PATH="$PATH" \
    HOME="${HOME:-/root}" \
    NODE_ENV="production" \
    SKIP_DEFAULT_USER_SEED="true" \
    DB_PATH="$DB_FILE" \
    DB_FILE="$DB_FILE" \
    SQLITE_DB_PATH="$DB_FILE" \
    DB_OWNER_UID="$SERVICE_UID" \
    DB_OWNER_GID="$SERVICE_GID" \
    "$SERVICE_NODE_BIN" - "$INSTALL_DIR" "$DB_FILE" "$PERSONAL_EMAIL" "$PERSONAL_PASS" <<'NODE_EOF'
const fs = require('fs');
const path = require('path');

(async () => {
  const [appDir, dbPath, email, plainPass] = process.argv.slice(2);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const candidatePaths = [
    path.join(appDir, 'src/services/authService.js'),
    path.join(appDir, 'services/authService.js'),
    path.join(appDir, 'backend/src/services/authService.js')
  ];
  const authServicePath = candidatePaths.find((p) => fs.existsSync(p));
  if (!authServicePath) {
    console.error('Could not locate authService.js in', appDir);
    process.exit(1);
  }

  const { hashPassword } = require(authServicePath);
  const passwordHash = await hashPassword(plainPass);

  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  db.pragma('busy_timeout = 5000');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      username TEXT UNIQUE,
      full_name TEXT NOT NULL DEFAULT '',
      surname TEXT NOT NULL DEFAULT '',
      hash TEXT NOT NULL,
      email_verified INTEGER NOT NULL DEFAULT 0,
      otp_code_hash TEXT,
      otp_expires_at TEXT,
      otp_attempts INTEGER NOT NULL DEFAULT 0,
      otp_last_sent_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_unique
      ON users(LOWER(username)) WHERE username IS NOT NULL;
  `);

  const existing = db.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)').get(email);
  if (existing) {
    db.prepare(`
      UPDATE users
      SET username = 'admin', full_name = 'admin', surname = 'admin', hash = ?, email_verified = 1
      WHERE id = ?
    `).run(passwordHash, existing.id);
  } else {
    db.prepare(`
      INSERT INTO users (email, username, full_name, surname, hash, email_verified)
      VALUES (?, 'admin', 'admin', 'admin', ?, 1)
    `).run(email, passwordHash);
  }
  db.close();
})().catch((err) => {
  console.error('Failed to seed personal admin account:', err);
  process.exit(1);
});
NODE_EOF

  log_success "Personal account written to ${DB_FILE}."
fi

apply_runtime_permissions

# 13. Install global CLI wrapper (/usr/local/bin/hostshell)
log_info "Installing CLI wrapper at ${CLI_BIN}..."
cat <<'EOF' > "$CLI_BIN"
#!/usr/bin/env bash
set -euo pipefail

SERVICE_NAME="hostshell.service"
INSTALL_DIR="/opt/hostshell"

require_root() {
  if [[ "$EUID" -ne 0 ]]; then
    echo "This command must be run as root (try: sudo hostshell ${1:-})" >&2
    exit 1
  fi
}

find_script() {
  local name="$1"
  if [[ -x "${INSTALL_DIR}/${name}" ]]; then
    echo "${INSTALL_DIR}/${name}"
  elif [[ -x "${INSTALL_DIR}/scripts/${name}" ]]; then
    echo "${INSTALL_DIR}/scripts/${name}"
  else
    return 1
  fi
}

cmd="${1:-help}"
shift || true

case "$cmd" in
  status)
    systemctl status "$SERVICE_NAME" --no-pager "$@"
    ;;
  logs)
    if [[ "$#" -eq 0 ]]; then
      journalctl -u "$SERVICE_NAME" -f
    else
      journalctl -u "$SERVICE_NAME" "$@"
    fi
    ;;
  start|stop|restart)
    require_root "$cmd"
    systemctl "$cmd" "$SERVICE_NAME"
    ;;
  update)
    require_root "update"
    if script_path="$(find_script "update.sh")"; then
      exec "$script_path" "$@"
    else
      echo "Update script not found in ${INSTALL_DIR}." >&2
      echo "Pull the latest repository and re-run: sudo ./scripts/install.sh" >&2
      exit 1
    fi
    ;;
  uninstall)
    require_root "uninstall"
    if script_path="$(find_script "uninstall.sh")"; then
      exec "$script_path" "$@"
    else
      echo "Uninstall script not found in ${INSTALL_DIR}." >&2
      exit 1
    fi
    ;;
  help|-h|--help)
    cat <<USAGE
Usage: hostshell <command>

Commands:
  status              Show systemd service status
  logs [args...]      Stream live logs (or pass journalctl flags)
  start|stop|restart  Control the hostshell service (requires sudo)
  update              Run HostShell updater (requires sudo)
  uninstall           Run HostShell uninstaller (requires sudo)
USAGE
    ;;
  *)
    echo "Unknown command: ${cmd}" >&2
    echo "Run 'hostshell help' for usage." >&2
    exit 1
    ;;
esac
EOF
chown root:root "$CLI_BIN"
chmod 755 "$CLI_BIN"
log_success "CLI wrapper installed at ${CLI_BIN}."

# 14. Create and start hardened systemd service (hostshell.service)
log_info "Configuring hardened systemd service '${SERVICE_NAME}'..."
cat <<EOF > "/etc/systemd/system/${SERVICE_NAME}"
[Unit]
Description=HostShell Self-Hosted PaaS
After=network.target docker.service caddy.service
Requires=docker.service

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=${ENV_FILE}
Environment=HOME=${VAR_LIB_DIR}
Environment=DOCKER_CONFIG=${VAR_LIB_DIR}/.docker
Environment=XDG_CONFIG_HOME=${VAR_LIB_DIR}/.config
ExecStart=${SERVICE_NODE_BIN} ${INSTALL_DIR}/server.js
Restart=always
RestartSec=5
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
SupplementaryGroups=docker
AmbientCapabilities=CAP_CHOWN CAP_FOWNER
CapabilityBoundingSet=CAP_CHOWN CAP_FOWNER
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${VAR_LIB_DIR} ${CADDY_CONF_DIR}

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now "$SERVICE_NAME"
apply_runtime_permissions

# 15. Post-start smoke check
log_info "Running post-start smoke check..."
sleep 2
if ! systemctl is-active --quiet "$SERVICE_NAME"; then
  journalctl -u "$SERVICE_NAME" -n 25 --no-pager >&2 || true
  log_error "Service '${SERVICE_NAME}' failed to stay active after startup."
fi

if command -v ss >/dev/null 2>&1; then
  if ss -tln | grep -qE '127\.0\.0\.1:4000[[:space:]]'; then
    log_success "Verified control plane is bound strictly to 127.0.0.1:4000."
  else
    log_warn "Port 4000 was not observed on 127.0.0.1 yet; verify with 'ss -tlnp | grep 4000'."
  fi
fi

if curl -fsS -o /dev/null --max-time 5 "http://127.0.0.1:4000/"; then
  log_success "Smoke check passed: HTTP 200 from http://127.0.0.1:4000/."
else
  log_warn "Smoke check did not receive 200 from http://127.0.0.1:4000/; check 'hostshell logs'."
fi

log_success "Service '${SERVICE_NAME}' started successfully!"

echo ""
echo -e "${GREEN}==========================================${NC}"
echo -e "${GREEN}   HostShell Setup Completed Successfully ${NC}"
echo -e "${GREEN}==========================================${NC}"
echo "Dashboard URL    : http://${SERVER_IP} (via Caddy -> 127.0.0.1:4000)"
echo "Base Domain      : ${BASE_DOMAIN}"
echo "App Mode         : ${APP_MODE}"
echo "Service Identity : ${SERVICE_USER}:${SERVICE_GROUP} (SupplementaryGroups=docker)"
echo "Runtime Dir      : ${INSTALL_DIR} (root:root, read-only to service)"
echo "Config File      : ${ENV_FILE} (root:root 0600)"
echo "Database File    : ${DB_FILE} (${SERVICE_USER}:${SERVICE_GROUP} 0600)"
echo "Persistent Data  : ${VAR_LIB_DIR} (${SERVICE_USER}:${SERVICE_GROUP})"
echo "Caddy Config     : ${CADDYFILE} + ${CADDY_CONF_DIR}"
echo "CLI Entrypoint   : hostshell status | logs | update | uninstall"

if [[ "$APP_MODE" == "personal" ]]; then
  echo ""
  echo -e "${YELLOW}########################################################${NC}"
  echo -e "${YELLOW}#          HOSTSHELL PERSONAL ACCOUNT CREDENTIALS       #${NC}"
  echo -e "${YELLOW}########################################################${NC}"
  echo -e "  ${BOLD}Name / Surname${NC} : admin admin"
  echo -e "  ${BOLD}Email         ${NC} : ${PERSONAL_EMAIL}"
  echo -e "  ${BOLD}Password      ${NC} : ${PERSONAL_PASS}"
  echo -e "${YELLOW}########################################################${NC}"
fi

if [[ "$PG_ENABLED" == "yes" && -n "$PG_PASS" ]]; then
  echo ""
  echo -e "${YELLOW}[PostgreSQL Credentials - saved to ${ENV_FILE}]${NC}"
  echo "  Container/Host: hostshell-postgres | Port: 5432 | User: postgres | Pass: ${PG_PASS}"
fi

if [[ "$MYSQL_ENABLED" == "yes" && -n "$MYSQL_PASS" ]]; then
  echo ""
  echo -e "${YELLOW}[MySQL Credentials - saved to ${ENV_FILE}]${NC}"
  echo "  Container/Host: hostshell-mysql | Port: 3306 | User: root | Pass: ${MYSQL_PASS}"
fi
echo ""