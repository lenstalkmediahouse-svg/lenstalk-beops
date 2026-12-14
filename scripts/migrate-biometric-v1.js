#!/usr/bin/env node
/**
 * Lenstalk Phase 3C/3E — Safe, Idempotent Biometric Backend Migration
 * ===================================================================
 * Matches Lenstalk OPS Deploy Handoff sequence:
 *   backup -> node scripts/migrate-biometric-v1.js --dry-run
 *          -> node scripts/migrate-biometric-v1.js --apply
 *          -> node scripts/migrate-biometric-v1.js --dry-run (pendingActionsCount: 0)
 *
 * - Default mode (and --dry-run) writes ZERO changes.
 * - Pass --apply to execute safe additive migration.
 * - Pass --rollback --apply to revert biometric activation flags cleanly
 *   WITHOUT deleting existing attendance_records, salary slips, or historical logs.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const config = require('../src/config');
const getModel = require('../src/modules/generic/generic.model');
const {
  BiometricDevice,
  BiometricDeviceUser,
  BiometricConfigSettings,
  ensureBiometricIndexes,
} = require('../src/modules/biometric/biometric.models');

async function inspectExistingAttendance(Att) {
  const total = await Att.countDocuments({});
  const missingArchived = await Att.countDocuments({ isArchived: { $exists: false } });
  const missingOverrideFlag = await Att.countDocuments({ isManualOverride: { $exists: false } });
  const archivedCount = await Att.countDocuments({ isArchived: true });

  const dupSample = await Att.aggregate([
    { $match: { isArchived: { $ne: true }, date: { $exists: true, $ne: '' }, userId: { $exists: true, $ne: null } } },
    { $group: { _id: { userId: '$userId', date: '$date' }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 10 },
  ]);

  const [hasGlobalCfg, hasDefaultDevice, missingDeviceUserStatus] = await Promise.all([
    BiometricConfigSettings.exists({ key: 'global' }),
    BiometricDevice.exists({ deviceSerial: '2404021927' }),
    BiometricDeviceUser.countDocuments({ deviceStatus: { $exists: false } }),
  ]);

  return {
    total,
    missingArchived,
    missingOverrideFlag,
    archivedCount,
    legacyDuplicateUserDatePairs: dupSample.length,
    missingGlobalConfig: hasGlobalCfg ? 0 : 1,
    missingDefaultDevice: hasDefaultDevice ? 0 : 1,
    missingDeviceUserStatus,
  };
}

async function runMigration({ mongoUri, apply = false, rollback = false, closeConnection = true } = {}) {
  const uri = mongoUri || process.env.MONGO_URI || config.mongoUri;
  if (!uri) throw new Error('MONGO_URI is required.');

  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(uri);
  }

  try {
    const Att = getModel('attendance_records');
    const preStats = await inspectExistingAttendance(Att);

    if (rollback) {
      if (!apply) {
        return {
          mode: 'DRY_RUN_ROLLBACK',
          preStats,
          plannedActions: ['Would set shadowModeOnly=true and biometricAttendanceEnabled=false while preserving all attendance & raw punch records'],
        };
      }
      await BiometricConfigSettings.updateOne(
        { key: 'global' },
        { $set: { shadowModeOnly: true, biometricAttendanceEnabled: false } },
        { upsert: true }
      );
      return {
        mode: 'APPLIED_ROLLBACK',
        preStats,
        message: 'Biometric attendance disabled; all historical attendance_records & raw punches preserved.',
      };
    }

    if (!apply) {
      const plannedActions = [];
      if (preStats.missingArchived > 0) plannedActions.push(`Backfill isArchived=false on ${preStats.missingArchived} attendance_records`);
      if (preStats.missingOverrideFlag > 0) plannedActions.push(`Backfill isManualOverride=false on ${preStats.missingOverrideFlag} attendance_records`);
      if (preStats.missingGlobalConfig > 0) plannedActions.push('Seed global biometric_config_settings (shadowModeOnly: true, biometricAttendanceEnabled: false)');
      if (preStats.missingDefaultDevice > 0) plannedActions.push('Register default Secureye S-B8CB device record (SN 2404021927 @ 192.168.29.11:5005)');
      if (preStats.missingDeviceUserStatus > 0) plannedActions.push(`Backfill deviceStatus=ACTIVE on ${preStats.missingDeviceUserStatus} biometric_device_users`);

      return {
        mode: 'DRY_RUN',
        note: 'DRY-RUN — no changes written',
        preStats,
        pendingActionsCount: plannedActions.length,
        plannedActions,
      };
    }

    // Step 1: Safe additive backfills only (zero overwrites)
    const archivedRes = await Att.updateMany(
      { isArchived: { $exists: false } },
      { $set: { isArchived: false } }
    );
    const overrideRes = await Att.updateMany(
      { isManualOverride: { $exists: false } },
      { $set: { isManualOverride: false } }
    );

    // Non-unique performance lookup index on attendance_records (preserves any legacy dup rows)
    await Att.collection.createIndex({ employeeId: 1, date: 1, isArchived: 1 });
    await Att.collection.createIndex({ userId: 1, date: 1, isArchived: 1 });

    // Step 2: Shadow-mode safe settings
    await BiometricConfigSettings.updateOne(
      { key: 'global' },
      {
        $setOnInsert: {
          key: 'global',
          shadowModeOnly: true,
          biometricAttendanceEnabled: false,
          historicalImportCutoffDate: '',
          fullDayMinutes: 480,
          halfDayMinutes: 240,
          minCheckoutGapMinutes: 30,
          debounceMinutes: 2,
          syncIntervalSeconds: 300,
          heartbeatIntervalSeconds: 15,
          dashboardRefreshSeconds: 15,
          timezone: 'Asia/Kolkata',
        },
      },
      { upsert: true }
    );

    // Step 3: Register baseline physical device non-destructively
    await BiometricDevice.updateOne(
      { deviceSerial: '2404021927' },
      {
        $setOnInsert: {
          deviceSerial: '2404021927',
          brand: 'Secureye',
          model: 'S-B8CB',
          softwareVersion: 'WS450C1 ST v2.00',
          firmware: 'EASY A1',
          firmwareRelease: '2024-04-08',
          deviceIp: '192.168.29.11',
          devicePort: 5005,
          machineNumber: 1,
          pollIntervalSeconds: 300,
          heartbeatIntervalSeconds: 15,
          capacityEstimate: 100000,
          capacityWarnThresholdPercent: 80,
          status: 'ACTIVE',
          isArchived: false,
        },
      },
      { upsert: true }
    );

    // Step 3b: Backfill lifecycle status safely on existing device users
    await BiometricDeviceUser.updateMany(
      { deviceStatus: { $exists: false } },
      { $set: { deviceStatus: 'ACTIVE', identityReviewRequired: false } }
    );

    // Step 4: Build biometric schema indexes
    await ensureBiometricIndexes();

    const postStats = await inspectExistingAttendance(Att);

    return {
      mode: 'APPLIED',
      preStats,
      postStats,
      backfilledIsArchived: archivedRes.modifiedCount || 0,
      backfilledIsManualOverride: overrideRes.modifiedCount || 0,
    };
  } finally {
    if (closeConnection && mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const dryRunExplicit = args.includes('--dry-run');
  const apply = !dryRunExplicit && args.includes('--apply');
  const rollback = args.includes('--rollback');
  runMigration({ apply, rollback })
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}

module.exports = { runMigration };
