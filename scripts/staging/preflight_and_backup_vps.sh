#!/usr/bin/env bash
set -euo pipefail

# Phase 3E Pre-Flight Verification & Production Backup (Run on VPS as root)
# Matches Lenstalk OPS Oct 9 Deploy Handoff. Makes ZERO edits to production code or processes.

STAMP="$(date -u +%Y%m%d_%H%M%S)"
BACKUP_ROOT="/root/backups/pre-staging-${STAMP}"
mkdir -p "$BACKUP_ROOT"

echo "=== 1. Verifying Existing VPS Architecture (Oct 9 Handoff) ==="
df -h /
free -m
uptime
echo "--- Active PM2 Processes ---"
pm2 ls --no-color
echo "--- Nginx Enabled Sites ---"
ls -la /etc/nginx/sites-enabled/
echo "--- Existing Deploy Scripts ---"
ls -la /root/deploy-*.sh /root/lenstalk-beops /root/lenstalk_ops /var/www/lenstalk_ops /root/lenstalk-media 2>&1 || true
echo "--- Listening Ports (Confirm 5005/7005 NOT exposed publicly) ---"
ss -tlnp | grep -E ":(80|443|3000|4000|4100|5005|7005|27017)\b" || true
echo "--- Local MongoDB Check ---"
systemctl status mongod --no-pager -l 2>&1 | head -n 12 || true

echo "=== 2. Backing Up Production Files, Config, Deploy Scripts & Nginx ==="
tar -czf "$BACKUP_ROOT/prod_backend_src_env.tar.gz" -C /root \
  --exclude="lenstalk-beops/node_modules" \
  --exclude="lenstalk-beops/backups" lenstalk-beops
tar -czf "$BACKUP_ROOT/prod_frontend_repo_and_dist.tar.gz" -C / \
  --exclude="root/lenstalk_ops/node_modules" \
  root/lenstalk_ops var/www/lenstalk_ops
tar -czf "$BACKUP_ROOT/prod_deploy_scripts_and_nginx.tar.gz" \
  /root/deploy-*.sh /etc/nginx/sites-available /etc/nginx/sites-enabled 2>/dev/null || true

echo "=== 3. Running Production MongoDB Backup (Handoff Section 4 mongodump) ==="
ENVF="/root/lenstalk-beops/.env"
if [ ! -f "$ENVF" ]; then
  echo "[ERROR] Missing $ENVF"
  exit 1
fi

mongodump --uri="$(grep -m1 '^MONGO_URI=' "$ENVF" | cut -d= -f2-)" --out="$BACKUP_ROOT/mongodump"
echo "--- Verifying Production mongodump BSON sizes ---"
ls -lh "$BACKUP_ROOT/mongodump/lenstalk_os" | head -n 20

tar -tzf "$BACKUP_ROOT/prod_backend_src_env.tar.gz" >/dev/null
tar -tzf "$BACKUP_ROOT/prod_frontend_repo_and_dist.tar.gz" >/dev/null
echo "PREFLIGHT_AND_BACKUP_VERIFIED:$BACKUP_ROOT"
