#!/usr/bin/env bash
set -euo pipefail

echo "🔧 Duke konfiguruar mjedisin Debian për Mini-PaaS..."

APP_USER="${SUDO_USER:-$USER}"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILDS_DIR="/home/${APP_USER}/minipaas/builds"

# 1. Sigurohu që direktoria e build-eve dhe e Caddy-t ekzistojnë
sudo mkdir -p "$BUILDS_DIR"
sudo chown -R "${APP_USER}:${APP_USER}" "/home/${APP_USER}/minipaas"

sudo mkdir -p /etc/caddy/conf.d
sudo chown -R "${APP_USER}:caddy" /etc/caddy/conf.d
sudo chmod 775 /etc/caddy/conf.d

# 2. Shto direktivën 'import /etc/caddy/conf.d/*.conf' në /etc/caddy/Caddyfile nëse mungon
if ! grep -q "import /etc/caddy/conf.d/\*.conf" /etc/caddy/Caddyfile 2>/dev/null; then
    echo -e "\nimport /etc/caddy/conf.d/*.conf" | sudo tee -a /etc/caddy/Caddyfile > /dev/null
fi

# 3. Jepi përdoruesit akses te Docker socket pa sudo
sudo usermod -aG docker "$APP_USER"

# 4. Lejo përdoruesin të bëjë reload VETËM Caddy-n pa fjalëkalim (parimi Least Privilege)
SUDOERS_FILE="/etc/sudoers.d/minipaas-caddy"
echo "${APP_USER} ALL=(ALL) NOPASSWD: /usr/bin/systemctl reload caddy, /bin/systemctl reload caddy" | sudo tee "$SUDOERS_FILE" > /dev/null
sudo chmod 0440 "$SUDOERS_FILE"

# 5. Instalo varësitë e Node.js
cd "$APP_DIR"
sudo -u "$APP_USER" npm install

# 6. Krijo shërbimin systemd për Mini-PaaS që të ndizet vetë me serverin
cat <<EOF | sudo tee /etc/systemd/system/minipaas.service > /dev/null
[Unit]
Description=Mini-PaaS Control Plane Engine
After=network.target docker.service caddy.service
Requires=docker.service

[Service]
Type=simple
User=${APP_USER}
WorkingDirectory=${APP_DIR}
Environment=NODE_ENV=production
Environment=PORT=4000
Environment=SERVER_IP=192.168.1.21
ExecStart=/usr/bin/node ${APP_DIR}/server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable caddy docker minipaas
sudo systemctl restart caddy minipaas

echo "✅ Mini-PaaS u instalua dhe është aktiv në portën 4000!"