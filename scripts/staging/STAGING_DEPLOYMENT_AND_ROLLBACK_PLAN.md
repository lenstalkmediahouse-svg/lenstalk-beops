# Phase 3E — Revised Staging Deployment, Isolation & Rollback Plan (Aligned with Oct 9 Handoff)

## 1. Existing Live Architecture (Verified Against `lenstalk-ops-handoff-2026-10-09.md`)

| Component | Production Path / Port / Process | Staging Isolated Path / Port / Process | Public Website (Untouched) |
| --- | --- | --- | --- |
| **Domain / URL** | `https://ops.lenstalkmedia.com` | `https://staging-ops.lenstalkmedia.com` | `https://lenstalkmedia.com` |
| **Backend Dir** | `/root/lenstalk-beops` (`4000`, PM2 `lenstalk-backend`) | `/root/lenstalk-beops-staging` (`4100`, PM2 `lenstalk-backend-staging`) | `/root/lenstalk-media` (`3000`, PM2 `lenstalk-frontend`) |
| **Frontend Dir** | `/root/lenstalk_ops` → `/var/www/lenstalk_ops` | `/root/lenstalk_ops_staging` → `/var/www/lenstalk_ops_staging` | `/root/lenstalk-media` |
| **Deploy Mechanism** | Backend manual `/root/deploy-backend.sh`; Frontend webhook auto-deploy on `main` push | Dedicated branch **`staging/biometric-phase3e`** (ZERO pushes to `main`) | `/root/deploy-lenstalk-media.sh` (untouched) |
| **Database** | Local MongoDB `127.0.0.1:27017/lenstalk_os` | Local MongoDB `127.0.0.1:27017/lenstalk_os_staging` (user `lenstalk_staging_user`, scoped `readWrite` to `lenstalk_os_staging` ONLY) | Separate |
| **Background Jobs & Email** | Active | `DISABLE_SCHEDULED_JOBS=true`, `DISABLE_OUTGOING_NOTIFICATIONS=true` | Active |
| **Biometric Config** | Not deployed yet | `shadowModeOnly: true`, `biometricAttendanceEnabled: false` | N/A |

---

## 2. Production Isolation & Webhook Safety Rules
- **Branch Isolation:** Never push biometric commits to `main` during staging (`lenstalk_ops` has a webhook `/hooks/` that auto-deploys `main` to `/var/www/lenstalk_ops`). All staging work commits ONLY to `staging/biometric-phase3e`.
- **Database Credential Isolation:** Staging connects with dedicated least-privilege MongoDB user `lenstalk_staging_user` restricted exclusively to `lenstalk_os_staging` (cannot access `lenstalk_os`).
- **Migration Sequence (Handoff Section 4):** `mongodump` backup → `--dry-run` → `--apply` → post-migration `--dry-run` (`pendingActionsCount: 0`).
- **Source Code Hygiene:** Zero edits directly on VPS, zero `.env` commits, never run `git add -A` or `git clean`.
- **Security Recommendation (from Handoff Section 8):** Rotate the leaked `lenstalk_admin` MongoDB password using `set-mongo-pw.sh` on VPS before going live.

---

## 3. Manual Prerequisites Required From User Before Staging Launch

1. **Authorize SSH Key Login to VPS (`87.76.191.112`):**
   In your Mac Terminal (will ask once for your VPS root password):
   ```bash
   ssh-copy-id -i ~/.ssh/id_ed25519.pub root@87.76.191.112
   ```
   *(Optional convenience alias from Handoff Section 4.4)*: Add `Host lenstalk` (`HostName 87.76.191.112`, `User root`) to `~/.ssh/config`.
2. **Add Staging DNS `A` Record:**
   In your domain DNS control panel for `lenstalkmedia.com`, add:
   - **Type:** `A` | **Host:** `staging-ops` | **Points to:** `87.76.191.112` | **TTL:** Auto / 300s
3. **Push Dedicated Staging Branch (`staging/biometric-phase3e`) to GitHub (`lenstalkmediahouse-svg`):**
   Once you approve, create & push branch `staging/biometric-phase3e` (never `main`) by naming the exact changed files (`git add <explicit-paths>` — never `git add -A`).

---

## 4. Rollback Procedure
Run `scripts/staging/rollback_staging_vps.sh` on VPS to immediately delete PM2 `lenstalk-backend-staging` and remove `/etc/nginx/sites-enabled/staging-ops.lenstalkmedia.com`, leaving production `ops.lenstalkmedia.com`, `lenstalk-backend`, `lenstalk-frontend`, `/root/deploy-*.sh`, and `lenstalk_os` 100% untouched.
