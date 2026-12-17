/**
 * Reversible & Idempotent Permission Migration:
 * Splits "Operations" into "Operations (Without Influencer Campaign)" (safe default)
 * and "Ads & Creators" into "Ads Manager" without automatically granting
 * "Operations (With Influencer Campaign)".
 *
 * Usage:
 *   node scripts/migrate-influencer-ops-access-v1.js --dry-run
 *   node scripts/migrate-influencer-ops-access-v1.js --apply [--backup-file=/path/to/snapshot.json]
 *   node scripts/migrate-influencer-ops-access-v1.js --revert=/path/to/snapshot.json
 */
require('dotenv').config();
const fs = require('fs');
const mongoose = require('mongoose');
const User = require('../src/modules/users/user.model');
const auditLog = require('../src/middleware/auditLogger');

const APPLY = process.argv.includes('--apply');
const REVERT_ARG = process.argv.find((a) => a.startsWith('--revert='));
const BACKUP_ARG = process.argv.find((a) => a.startsWith('--backup-file='));

function computeMigratedAccessRoles(user) {
  const orig = Array.isArray(user.accessRoles) ? [...user.accessRoles] : [];
  const nextSet = new Set();

  const alreadyHasWith = orig.includes('Operations (With Influencer Campaign)');
  const alreadyHasWithout = orig.includes('Operations (Without Influencer Campaign)');

  for (const r of orig) {
    if (r === 'Operations') {
      nextSet.add(alreadyHasWith ? 'Operations (With Influencer Campaign)' : 'Operations (Without Influencer Campaign)');
    } else if (r === 'Ads & Creators') {
      nextSet.add('Ads Manager');
    } else {
      nextSet.add(r);
    }
  }

  // Enforce mutual exclusivity: With takes precedence only if already explicitly assigned With
  if (nextSet.has('Operations (With Influencer Campaign)') && nextSet.has('Operations (Without Influencer Campaign)')) {
    nextSet.delete('Operations (Without Influencer Campaign)');
  }

  // Ensure legacy unconfigured ops/smm/ads users have explicit module entries (without escalating influencer access)
  if (!alreadyHasWith && !alreadyHasWithout && !nextSet.has('Operations (Without Influencer Campaign)')) {
    if (user.primaryRole === 'operations_head' || user.primaryRole === 'smm') {
      nextSet.add('Operations (Without Influencer Campaign)');
    }
  }
  if (!nextSet.has('Ads Manager') && user.primaryRole === 'ads_manager_creators') {
    nextSet.add('Ads Manager');
  }

  const next = Array.from(nextSet);
  const changed = next.length !== orig.length || next.some((v, i) => v !== orig[i]);
  return { orig, next, changed };
}

(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/lenstalk_os');

    if (REVERT_ARG) {
      const snapPath = REVERT_ARG.slice('--revert='.length);
      const snapshot = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
      let restored = 0;
      for (const row of snapshot.users || []) {
        await User.updateOne({ _id: row._id }, { $set: { accessRoles: row.previousAccessRoles } });
        restored++;
      }
      auditLog.write({
        action: 'PERMISSION_MIGRATION_REVERTED',
        actor: 'migration-script',
        details: `Reverted accessRoles for ${restored} user(s) from ${snapPath}`,
        module: 'Access Control',
        ip: 'migration-script',
      });
      console.log(JSON.stringify({ mode: 'REVERT', restored, snapshotFile: snapPath }, null, 2));
      await mongoose.disconnect();
      return;
    }

    const users = await User.find({}).select('name loginId primaryRole accessRoles status isActive linkedEmployeeId linkedClientId').lean();
    const plannedChanges = [];
    const reassignmentReview = [];
    const backupUsers = [];

    for (const u of users) {
      const orig = Array.isArray(u.accessRoles) ? u.accessRoles : [];
      const hadAdsCreators = orig.includes('Ads & Creators');
      const isOpsHead = u.primaryRole === 'operations_head' || u.primaryRole === 'ads_manager_creators';

      const { next, changed } = computeMigratedAccessRoles(u);
      if (hadAdsCreators || isOpsHead) {
        reassignmentReview.push({
          _id: String(u._id),
          name: u.name,
          loginId: u.loginId,
          primaryRole: u.primaryRole,
          status: u.status,
          isActive: u.isActive,
          previousAccessRoles: orig,
          migratedAccessRoles: next,
          reason: hadAdsCreators
            ? 'Previously had "Ads & Creators" (migrated to "Ads Manager" only; assign "Operations (With Influencer Campaign)" manually if still manages influencers)'
            : `primaryRole="${u.primaryRole}" defaulted to non-influencer variant`,
        });
      }

      if (changed) {
        plannedChanges.push({
          _id: String(u._id),
          name: u.name,
          loginId: u.loginId,
          primaryRole: u.primaryRole,
          status: u.status,
          isActive: u.isActive,
          previousAccessRoles: orig,
          newAccessRoles: next,
        });
        backupUsers.push({
          _id: String(u._id),
          loginId: u.loginId,
          previousAccessRoles: orig,
        });
      }
    }

    const result = {
      mode: APPLY ? 'APPLY' : 'DRY_RUN',
      totalUsersScanned: users.length,
      changesPlanned: plannedChanges.length,
      reassignmentReviewCount: reassignmentReview.length,
      plannedChanges,
      reassignmentReview,
    };

    if (APPLY) {
      if (BACKUP_ARG && backupUsers.length > 0) {
        const snapPath = BACKUP_ARG.slice('--backup-file='.length);
        fs.writeFileSync(snapPath, JSON.stringify({ createdAt: new Date().toISOString(), users: backupUsers }, null, 2));
        result.snapshotFile = snapPath;
      }

      let updated = 0;
      for (const ch of plannedChanges) {
        await User.updateOne(
          { _id: ch._id },
          { $set: { accessRoles: ch.newAccessRoles } }
        );
        updated++;
      }
      result.appliedUpdatedCount = updated;

      auditLog.write({
        action: 'PERMISSION_MIGRATION_INFLUENCER_SPLIT',
        actor: 'migration-script',
        details: `Migrated accessRoles for ${updated} user(s): split Operations/Ads & Creators without auto-granting Influencer access (${reassignmentReview.length} flagged for manual review).`,
        module: 'Access Control',
        ip: 'migration-script',
      });
    }

    console.log(JSON.stringify(result, null, 2));
    await mongoose.disconnect();
  } catch (err) {
    console.error('Migration error:', err);
    process.exit(1);
  }
})();
