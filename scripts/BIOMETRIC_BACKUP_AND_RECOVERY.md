# Biometric Integration — Server Backup, Migration & Rollback Runbook

## 1. Environment Secrets Required on VPS
Set in VPS `.env` (never commit to Git or include in USB Recovery Kit):
- `JWT_SECRET` (existing)
- `MONGO_URI` (existing)
- `BIOMETRIC_MASTER_KEY` — 64-character hex secret (`openssl rand -hex 32`) used by AES-256-GCM to encrypt/decrypt active Windows Sync Agent HMAC keys.
  - Keep an offline encrypted copy of `BIOMETRIC_MASTER_KEY` alongside VPS credentials.
  - If `BIOMETRIC_MASTER_KEY` is lost, re-issue one-time provisioning tokens in Super Admin -> Biometric Management to re-activate office Windows PCs cleanly without losing attendance or mapping data.

## 2. Pre-Migration Backup (Mandatory)
Before running any database migration:
```bash
cd lenstalk-beops
npm run backup
```
Confirm `./backups/<timestamp>/_manifest.json` and `attendance_records.json` exist and are non-empty.

## 3. Safe Migration Execution Order (Staging Copy First!)
1. Dry-run inspection (zero writes):
   ```bash
   node scripts/migrate-biometric-v1.js
   ```
2. Apply migration (`--apply`):
   ```bash
   node scripts/migrate-biometric-v1.js --apply
   ```
   - Never drops collections or resets data.
   - Only adds missing `isArchived: false` / `isManualOverride: false` defaults, creates safe indexes, and seeds `biometric_config_settings` with `shadowModeOnly: true` & `biometricAttendanceEnabled: false`.

## 4. Collections Included in Daily `backup.js`
Because `backup.js` enumerates all database collections dynamically via `db.listCollections()`, daily snapshots automatically back up:
- `biometric_devices`
- `biometric_agents`
- `biometric_provisioning_tokens`
- `biometric_device_users`
- `biometric_employee_mappings`
- `raw_biometric_punches`
- `biometric_shadow_daily`
- `biometric_sync_runs`
- `biometric_config_settings`
- `attendance_records`

## 5. Emergency Rollback
If an issue occurs:
1. Disable biometric-only lock immediately (keeps all historical data intact):
   ```bash
   node scripts/migrate-biometric-v1.js --rollback --apply
   ```
2. Optionally revoke any compromised/malfunctioning Windows agent from Super Admin API:
   `POST /api/biometric/agents/:agentId/revoke`
3. Stop `LenstalkBiometricSyncAgent` Windows Service cleanly (`sc stop LenstalkBiometricSyncAgent`) without uninstalling queued local punches.
