#!/usr/bin/env bash
set -euo pipefail

# Emergency Isolated Staging Rollback
# Leaves production /root/lenstalk-beops, /root/lenstalk_ops, /var/www/lenstalk_ops,
# /root/deploy-backend.sh, /root/deploy-frontend.sh, lenstalk-backend, lenstalk-frontend,
# and lenstalk_os 100% untouched.

STAGING_DOMAIN="${STAGING_DOMAIN:-staging-ops.lenstalkmedia.com}"

echo "Stopping isolated PM2 process lenstalk-backend-staging..."
pm2 delete lenstalk-backend-staging 2>/dev/null || true
pm2 save || true

echo "Removing staging Nginx symlink..."
rm -f "/etc/nginx/sites-enabled/${STAGING_DOMAIN}"
nginx -t
systemctl reload nginx

echo "Staging stopped cleanly. Production ops.lenstalkmedia.com and public website are unaffected."
echo "Optional cleanup of staging artifacts (manual):"
echo "  rm -rf /root/lenstalk-beops-staging /root/lenstalk_ops_staging /var/www/lenstalk_ops_staging"
