#!/usr/bin/env bash
# Installs the connector on a fresh Ubuntu/Debian VPS (run as root): ./deploy/install.sh
set -euo pipefail
command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh
[ -f .env ] || { cp .env.example .env; echo "Created .env: fill it in (nano .env), then run this script again."; exit 0; }
grep -q '^ADMIN_TOKEN=.\+' .env || sed -i "s/^ADMIN_TOKEN=.*/ADMIN_TOKEN=$(openssl rand -hex 32)/" .env
grep -q '^JEWELY_WEBHOOK_URL_TOKEN=.\+' .env || sed -i "s/^JEWELY_WEBHOOK_URL_TOKEN=.*/JEWELY_WEBHOOK_URL_TOKEN=$(openssl rand -hex 24)/" .env
echo "Outgoing IP to give to Jewely (allowlist): $(curl -fsS https://api.ipify.org)"
domain=$(grep '^PUBLIC_URL=' .env | sed 's#.*://##; s#/.*##')
grep -q '^CONNECTOR_DOMAIN=' .env && sed -i "s/^CONNECTOR_DOMAIN=.*/CONNECTOR_DOMAIN=$domain/" .env || echo "CONNECTOR_DOMAIN=$domain" >> .env
docker compose up -d --build
docker compose ps
