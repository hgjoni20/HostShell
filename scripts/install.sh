#!/usr/bin/env bash
set -euo pipefail

# ==========================================
# HostShell - Automated Setup Script
# Supported OS: Debian 12+ / Ubuntu 22.04+
# ==========================================

GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

log_info()    { echo -e "${BLUE}[INFO]${NC} $1"; }
log_success() { echo -e "${GREEN}[OK]${NC} $1"; }
log_warn()    { echo -e "${YELLOW}[WARN]${NC} $1"; }
log_error()   { echo -e "${RED}[ERROR]${NC} $1"; exit 1; }

# 1. Root privilege check
if [[ "$EUID" -ne 0 ]]; then
  log_error "This script must be run as root (use: sudo ./install.sh)"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "$(basename "$SCRIPT_DIR")" == "scripts" && -f "${SCRIPT_DIR}/../package.json" ]]; then
  APP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
else
  APP_DIR="$SCRIPT_DIR"
fi
APP_USER="${SUDO_USER:-root}"

# Directories matching HostShell .env architecture
VAR_LIB_DIR="/var/lib/hostshell"
SQLITE_DIR="${VAR_LIB_DIR}/service-dbs"
BACKUP_DIR="${VAR_LIB_DIR}/backups"
SERVICES_BACKUP_DIR="${VAR_LIB_DIR}/services-backups"
STATIC_DIR="${VAR_LIB_DIR}/static"
BUILDS_DIR="${APP_DIR}/builds"
CADDY_CONF_DIR="/etc/caddy/conf.d"
DOCKER_NET="paas-net"

echo -e "${GREEN}"
echo "=========================================="
echo "         HostShell Setup Wizard           "
echo "=========================================="
echo -e "${NC}"

# 2. System update & base packages (build-essential/python3 for better-sqlite3, sqlite3 CLI, zip/gzip)
log_info "Installing base system packages..."
apt-get update -y
apt-get install -y \
  curl git ca-certificates gnupg lsb-release \
  build-essential python3 sqlite3 openssl gzip \
  debian-keyring debian-archive-keyring apt-transport-https

# 3. Install Node.js (v22 LTS)
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | cut -d'v' -f2 | cut -d'.' -f1)" -lt 18 ]]; then
  log_info "Installing Node.js 22 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
  log_success "Node.js $(node -v) installed."
else
  log_success "Node.js $(node -v) is already installed."
fi

# 4. Install Docker Engine
if ! command -v docker >/dev/null 2>&1; then
  log_info "Installing Docker Engine..."
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
  if [[ "$APP_USER" != "root" ]]; then
    usermod -aG docker "$APP_USER"
  fi
  log_success "Docker Engine installed."
else
  systemctl enable --now docker
  log_success "Docker Engine is already installed."
fi

# 5. Install & configure Caddy (Reverse Proxy + Dynamic conf.d imports)
if ! command -v caddy >/dev/null 2>&1; then
  log_info "Installing Caddy..."
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update -y
  apt-get install -y caddy
  log_success "Caddy installed."
else
  log_success "Caddy is already installed."
fi

mkdir -p "$CADDY_CONF_DIR"
if [[ -f /etc/caddy/Caddyfile ]]; then
  if grep -qE "import[[:space:]]+${CADDY_CONF_DIR}/\*\.caddy" /etc/caddy/Caddyfile; then
    log_info "Updating Caddyfile site import from *.caddy to *.conf..."
    sed -i "s|import[[:space:]]\+${CADDY_CONF_DIR}/\*\.caddy|import ${CADDY_CONF_DIR}/*.conf|g" /etc/caddy/Caddyfile
  elif ! grep -qE "import[[:space:]]+${CADDY_CONF_DIR}/\*\.conf" /etc/caddy/Caddyfile; then
    log_info "Adding dynamic site import to /etc/caddy/Caddyfile..."
    echo -e "\nimport ${CADDY_CONF_DIR}/*.conf" >> /etc/caddy/Caddyfile
  fi
fi
systemctl enable --now caddy
if systemctl is-active --quiet caddy; then
  systemctl reload caddy
fi

# 6. Create HostShell, SQLite, Builds, Static & Backup directories
log_info "Creating data, build, static, and backup directories..."
mkdir -p "$SQLITE_DIR" "$BACKUP_DIR" "$SERVICES_BACKUP_DIR" "$BUILDS_DIR" "$STATIC_DIR"
chown -R root:root "$VAR_LIB_DIR"
chmod 755 "$VAR_LIB_DIR" "$SQLITE_DIR" "$BUILDS_DIR" "$STATIC_DIR"
chmod 700 "$BACKUP_DIR" "$SERVICES_BACKUP_DIR"
log_success "Directories created with secure permissions."

# 7. Create internal Docker network
if ! docker network inspect "$DOCKER_NET" >/dev/null 2>&1; then
  log_info "Creating Docker network '${DOCKER_NET}'..."
  docker network create "$DOCKER_NET"
  log_success "Network '${DOCKER_NET}' created."
else
  log_success "Network '${DOCKER_NET}' already exists."
fi

# 8. Detect Server IP & Prepare .env
DETECTED_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo ""
read -rp "Enter Server IP [${DETECTED_IP:-127.0.0.1}]: " INPUT_IP
SERVER_IP="${INPUT_IP:-${DETECTED_IP:-127.0.0.1}}"

read -rp "Enter Base Domain [${SERVER_IP}.nip.io]: " INPUT_DOMAIN
BASE_DOMAIN="${INPUT_DOMAIN:-${SERVER_IP}.nip.io}"

ENV_FILE="${APP_DIR}/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  if [[ -f "${APP_DIR}/.env.example" ]]; then
    cp "${APP_DIR}/.env.example" "$ENV_FILE"
    log_success "Created .env from .env.example."
  else
    touch "$ENV_FILE"
    log_warn ".env.example not found; created a fresh .env file."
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
  if grep -qE "^#?\s*${key}=" "$ENV_FILE"; then
    sed -i "s|^#\?\s*${key}=.*|${key}=${val}|" "$ENV_FILE"
  else
    echo "${key}=${val}" >> "$ENV_FILE"
  fi
}

# Core server & network settings (idempotent secrets)
EXISTING_ADMIN_KEY="$(get_env_var "ADMIN_API_KEY")"
if is_missing_or_placeholder "$EXISTING_ADMIN_KEY"; then
  ADMIN_KEY="$(openssl rand -hex 32)"
  set_env_var "ADMIN_API_KEY" "$ADMIN_KEY"
  log_success "Generated new ADMIN_API_KEY."
else
  log_info "Preserving existing ADMIN_API_KEY in .env."
fi

EXISTING_OTP_SECRET="$(get_env_var "OTP_SECRET")"
if is_missing_or_placeholder "$EXISTING_OTP_SECRET"; then
  OTP_SECRET="$(openssl rand -hex 32)"
  set_env_var "OTP_SECRET" "$OTP_SECRET"
  log_success "Generated new OTP_SECRET."
else
  log_info "Preserving existing OTP_SECRET in .env."
fi

set_env_var "NODE_ENV" "production"
set_env_var "PORT" "4000"
set_env_var "HOST" "0.0.0.0"
set_env_var "SERVER_IP" "$SERVER_IP"
set_env_var "BASE_DOMAIN" "$BASE_DOMAIN"
set_env_var "CORS_ORIGIN" "http://${SERVER_IP}:4000"
set_env_var "ALLOWED_ORIGIN" "http://${SERVER_IP}:4000"

# Caddy & canonical paths
set_env_var "ENABLE_CADDY" "true"
set_env_var "CADDY_IN_DOCKER" "false"
set_env_var "CADDY_CONF_DIR" "$CADDY_CONF_DIR"
set_env_var "BUILDS_DIR" "$BUILDS_DIR"
set_env_var "STATIC_DIR" "$STATIC_DIR"
set_env_var "DOCKER_NETWORK" "$DOCKER_NET"
set_env_var "SQLITE_DATA_DIR" "$SQLITE_DIR"
set_env_var "BACKUP_DIR" "$BACKUP_DIR"
set_env_var "SERVICES_BACKUP_DIR" "$SERVICES_BACKUP_DIR"

# 9. Optional PostgreSQL container setup
PG_ENABLED="no"
PG_PASS=""
echo ""
read -rp "Do you want to install and configure PostgreSQL in a container? (y/n): " INSTALL_PG
if [[ "$INSTALL_PG" =~ ^[Yy]$ ]]; then
  PG_ENABLED="yes"
  if docker ps -a --format '{{.Names}}' | grep -q '^hostshell-postgres$'; then
    log_warn "Container 'hostshell-postgres' already exists. Ensuring it is running..."
    docker start hostshell-postgres >/dev/null
  else
    PG_PASS="$(openssl rand -hex 24)"
    log_info "Starting 'hostshell-postgres' container..."
    docker volume create hostshell-pg-data >/dev/null
    docker run -d \
      --name hostshell-postgres \
      --network "$DOCKER_NET" \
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
    log_success "PostgreSQL installed and attached to '${DOCKER_NET}'."
  fi
fi

# 10. Optional MySQL container setup
MYSQL_ENABLED="no"
MYSQL_PASS=""
echo ""
read -rp "Do you want to install and configure MySQL in a container? (y/n): " INSTALL_MYSQL
if [[ "$INSTALL_MYSQL" =~ ^[Yy]$ ]]; then
  MYSQL_ENABLED="yes"
  if docker ps -a --format '{{.Names}}' | grep -q '^hostshell-mysql$'; then
    log_warn "Container 'hostshell-mysql' already exists. Ensuring it is running..."
    docker start hostshell-mysql >/dev/null
  else
    MYSQL_PASS="$(openssl rand -hex 24)"
    log_info "Starting 'hostshell-mysql' container..."
    docker volume create hostshell-mysql-data >/dev/null
    docker run -d \
      --name hostshell-mysql \
      --network "$DOCKER_NET" \
      --restart unless-stopped \
      -e MYSQL_ROOT_PASSWORD="$MYSQL_PASS" \
      -v hostshell-mysql-data:/var/lib/mysql \
      mysql:8.0 >/dev/null

    set_env_var "MYSQL_CONTAINER" "hostshell-mysql"
    set_env_var "MYSQL_HOST" "hostshell-mysql"
    set_env_var "MYSQL_PORT" "3306"
    set_env_var "MYSQL_ADMIN_USER" "root"
    set_env_var "MYSQL_ADMIN_PASSWORD" "$MYSQL_PASS"
    log_success "MySQL installed and attached to '${DOCKER_NET}'."
  fi
fi

chmod 600 "$ENV_FILE"

# 11. Install HostShell Node.js dependencies
log_info "Installing npm dependencies in ${APP_DIR}..."
cd "$APP_DIR"
npm install --omit=dev
log_success "npm dependencies installed."

# 12. Create and start systemd service (hostshell.service)
log_info "Configuring systemd service 'hostshell.service'..."
cat <<EOF > /etc/systemd/system/hostshell.service
[Unit]
Description=HostShell Self-Hosted PaaS
After=network.target docker.service caddy.service
Requires=docker.service

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=$(command -v node) ${APP_DIR}/server.js
Restart=always
RestartSec=5
User=root

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now hostshell.service
log_success "Service 'hostshell.service' started successfully!"

# 13. Final summary
echo ""
echo -e "${GREEN}==========================================${NC}"
echo -e "${GREEN}   HostShell Setup Completed Successfully ${NC}"
echo -e "${GREEN}==========================================${NC}"
echo "Dashboard URL    : http://${SERVER_IP}:4000"
echo "Base Domain      : ${BASE_DOMAIN}"
echo "App Directory    : ${APP_DIR}"
echo "Environment File : ${ENV_FILE}"
echo "Static Assets    : ${STATIC_DIR}"
echo "SQLite Volumes   : ${SQLITE_DIR}"
echo "Backups (0700)   : ${BACKUP_DIR} & ${SERVICES_BACKUP_DIR}"
echo "Docker Network   : ${DOCKER_NET}"
echo "Service Status   : systemctl status hostshell"
echo "Live Logs        : journalctl -u hostshell -f"

if [[ "$PG_ENABLED" == "yes" && -n "$PG_PASS" ]]; then
  echo ""
  echo -e "${YELLOW}[PostgreSQL Credentials - saved to .env]${NC}"
  echo "  Container/Host: hostshell-postgres | Port: 5432 | User: postgres | Pass: ${PG_PASS}"
fi

if [[ "$MYSQL_ENABLED" == "yes" && -n "$MYSQL_PASS" ]]; then
  echo ""
  echo -e "${YELLOW}[MySQL Credentials - saved to .env]${NC}"
  echo "  Container/Host: hostshell-mysql | Port: 3306 | User: root | Pass: ${MYSQL_PASS}"
fi
echo ""