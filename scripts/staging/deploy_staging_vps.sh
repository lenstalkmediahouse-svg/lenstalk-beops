#!/usr/bin/env bash
set -euo pipefail

# Phase 3E — Isolated Staging Deployment on Existing VPS (Run as root AFTER preflight_and_backup_vps.sh)
# Uses:
#   - Dedicated branch: staging/biometric-phase3e (NEVER main, avoiding webhook auto-deploy)
#   - Isolated backend dir: /root/lenstalk-beops-staging (PM2: lenstalk-backend-staging, port: 4100)
#   - Isolated frontend dir: /root/lenstalk_ops_staging -> /var/www/lenstalk_ops_staging
#   - Isolated local MongoDB database: lenstalk_os_staging with dedicated user lenstalk_staging_user
#   - Leaves /root/lenstalk-beops, /root/lenstalk_ops, /var/www/lenstalk_ops, /root/lenstalk-media,
#     /root/deploy-backend.sh, /root/deploy-frontend.sh, lenstalk-backend, lenstalk-frontend 100% untouched.

STAGING_DOMAIN="${STAGING_DOMAIN:-staging-ops.lenstalkmedia.com}"
STAGING_BRANCH="${STAGING_BRANCH:-staging/biometric-phase3e}"
BE_REPO_URL="${BE_REPO_URL:-git@github.com:lenstalkmediahouse-svg/lenstalk-beops.git}"
FE_REPO_URL="${FE_REPO_URL:-git@github.com:lenstalkmediahouse-svg/lenstalk_ops.git}"

STAGING_BE_DIR="/root/lenstalk-beops-staging"
STAGING_FE_REPO_DIR="/root/lenstalk_ops_staging"
STAGING_FE_WEB_DIR="/var/www/lenstalk_ops_staging"
STAGING_PORT="4100"
STAGING_DB="lenstalk_os_staging"
STAGING_DB_USER="lenstalk_staging_user"
CERTBOT_EMAIL="${CERTBOT_EMAIL:-acc@lenstalkmedia.com}"

PROD_ENVF="/root/lenstalk-beops/.env"
if [ ! -f "$PROD_ENVF" ]; then
  echo "[ERROR] Cannot locate $PROD_ENVF for local MongoDB bootstrap."
  exit 1
fi

echo "=== 1. Cloning / Pulling Dedicated Staging Branch ($STAGING_BRANCH) ==="
if [ ! -d "$STAGING_BE_DIR/.git" ]; then
  git clone --branch "$STAGING_BRANCH" --single-branch "$BE_REPO_URL" "$STAGING_BE_DIR"
else
  (cd "$STAGING_BE_DIR" && git fetch origin "$STAGING_BRANCH" && git checkout "$STAGING_BRANCH" && git pull --ff-only origin "$STAGING_BRANCH")
fi

if [ ! -d "$STAGING_FE_REPO_DIR/.git" ]; then
  git clone --branch "$STAGING_BRANCH" --single-branch "$FE_REPO_URL" "$STAGING_FE_REPO_DIR"
else
  (cd "$STAGING_FE_REPO_DIR" && git fetch origin "$STAGING_BRANCH" && git checkout "$STAGING_BRANCH" && git pull --ff-only origin "$STAGING_BRANCH")
fi

echo "=== 2. Installing Staging Backend & Frontend Dependencies ==="
(cd "$STAGING_BE_DIR" && npm ci --omit=dev)
(cd "$STAGING_FE_REPO_DIR" && npm ci)

echo "=== 3. Creating Isolated Staging DB User & .env (Local MongoDB 127.0.0.1:27017/$STAGING_DB) ==="
STAGING_ENV="$STAGING_BE_DIR/.env"
if [ ! -f "$STAGING_ENV" ]; then
  STAGING_DB_PW="$(openssl rand -hex 16)"
  JWT_VAL="$(openssl rand -hex 32)"
  MASTER_KEY="$(openssl rand -hex 32)"

  # Create least-privilege user scoped strictly to lenstalk_os_staging
  ADMIN_URI="$(grep -m1 '^MONGO_URI=' "$PROD_ENVF" | cut -d= -f2-)"
  mongosh "$ADMIN_URI" --quiet --eval "
    const adminDb = db.getSiblingDB('admin');
    const existing = adminDb.getUser('${STAGING_DB_USER}');
    if (existing) {
      adminDb.changeUserPassword('${STAGING_DB_USER}', '${STAGING_DB_PW}');
    } else {
      adminDb.createUser({
        user: '${STAGING_DB_USER}',
        pwd: '${STAGING_DB_PW}',
        roles: [{ role: 'readWrite', db: '${STAGING_DB}' }]
      });
    }
  " >/dev/null

  cat > "$STAGING_ENV" <<EOF
NODE_ENV=production
APP_ENV=staging
PORT=${STAGING_PORT}
APP_URL=https://${STAGING_DOMAIN}
FRONTEND_URL=https://${STAGING_DOMAIN}
MONGO_URI=mongodb://${STAGING_DB_USER}:${STAGING_DB_PW}@127.0.0.1:27017/${STAGING_DB}?authSource=admin
JWT_SECRET=${JWT_VAL}
JWT_EXPIRES_IN=12h
COOKIE_NAME=lenstalk_staging_session
COOKIE_SECURE=true
BIOMETRIC_MASTER_KEY=${MASTER_KEY}
DISABLE_SCHEDULED_JOBS=true
DISABLE_OUTGOING_NOTIFICATIONS=true
EOF
  chmod 600 "$STAGING_ENV"
  echo "Created isolated $STAGING_ENV (0600, crons & emails disabled, dedicated DB user)."
else
  echo "Preserving existing $STAGING_ENV cleanly."
fi

echo "=== 4. Running Staging Migration Sequence (Dry-Run -> Apply -> Post-Migration Dry-Run) ==="
(cd "$STAGING_BE_DIR" && node scripts/migrate-biometric-v1.js --dry-run)
(cd "$STAGING_BE_DIR" && node scripts/migrate-biometric-v1.js --apply)
(cd "$STAGING_BE_DIR" && node scripts/migrate-biometric-v1.js --dry-run)

echo "=== 5. Building Isolated Staging Frontend -> $STAGING_FE_WEB_DIR ==="
mkdir -p "$STAGING_FE_WEB_DIR"
(cd "$STAGING_FE_REPO_DIR" && NODE_OPTIONS="--max-old-space-size=1024" VITE_API_URL="https://${STAGING_DOMAIN}/api" npm run build)
rm -rf "${STAGING_FE_WEB_DIR:?}/"*
cp -r "$STAGING_FE_REPO_DIR/dist/"* "$STAGING_FE_WEB_DIR/"

echo "=== 6. Starting Isolated PM2 Staging Process (lenstalk-backend-staging on port $STAGING_PORT) ==="
if pm2 describe lenstalk-backend-staging >/dev/null 2>&1; then
  pm2 reload lenstalk-backend-staging --update-env
else
  (cd "$STAGING_BE_DIR" && pm2 start src/server.js --name lenstalk-backend-staging)
fi
pm2 save

echo "=== 7. Configuring Isolated Nginx Virtual Host & HTTPS ==="
NGINX_AVAIL="/etc/nginx/sites-available/${STAGING_DOMAIN}"
NGINX_ENAB="/etc/nginx/sites-enabled/${STAGING_DOMAIN}"
sed "s|__STAGING_DOMAIN__|${STAGING_DOMAIN}|g" "$STAGING_BE_DIR/scripts/staging/nginx_staging.conf.template" > "$NGINX_AVAIL"
ln -sf "$NGINX_AVAIL" "$NGINX_ENAB"
nginx -t
systemctl reload nginx

certbot --nginx -d "$STAGING_DOMAIN" --non-interactive --agree-tos -m "$CERTBOT_EMAIL" --redirect

echo "=== 8. Verifying Staging API Health & Port Safety ==="
curl -fsS "https://${STAGING_DOMAIN}/api/health"
echo ""
ss -tlnp | grep -E ":(5005|7005)\b" && echo "[WARN] Unexpected biometric port open!" || echo "Confirmed: Ports 5005 and 7005 are NOT exposed publicly."
pm2 ls --no-color
echo "STAGING_DEPLOY_OK:https://${STAGING_DOMAIN}"
