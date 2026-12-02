#!/usr/bin/env bash
set -euo pipefail

# Safe deployment script for Hostinger KVM2
# Only operates inside /opt/seo-matrix-pipeline and NEVER touches synthplay-* containers.

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$APP_DIR"

echo "[seo-auto] Deploying from: $APP_DIR"

if [ ! -f ".env" ]; then
  echo "[ERROR] .env not found. Run: cp .env.example .env && nano .env"
  exit 1
fi

if [ ! -f "config/targets.json" ]; then
  echo "[ERROR] config/targets.json not found. Run: cp config/targets.example.json config/targets.json && nano config/targets.json"
  exit 1
fi

echo "[seo-auto] Building and starting isolated containers..."
docker compose up -d --build --remove-orphans

echo "[seo-auto] Waiting for healthchecks..."
sleep 5
docker compose ps

echo "[seo-auto] Done. Access Bull Board / API safely via SSH tunnel:"
echo "  ssh -L 3100:127.0.0.1:3100 root@<YOUR_VPS_IP>"
echo "  Then open: http://localhost:3100/admin/queues"
