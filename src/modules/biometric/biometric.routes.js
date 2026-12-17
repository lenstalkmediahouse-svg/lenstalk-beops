const crypto = require('crypto');
const express = require('express');
const mongoose = require('mongoose');
const { authenticate, restrictTo } = require('../../middleware/auth');
const auditLog = require('../../middleware/auditLogger');
const getGenericModel = require('../generic/generic.model');
const Employee = require('../employees/employee.model');
const { isCanonicalActiveEmployee } = require('../employees/employee.eligibility');
const {
  BiometricDevice,
  BiometricAgent,
  BiometricProvisioningToken,
  BiometricDeviceUser,
  BiometricEmployeeMapping,
  RawBiometricPunch,
  BiometricShadowDaily,
  BiometricSyncRun,
  BiometricConfigSettings,
  BiometricSyncCoverage,
} = require('./biometric.models');
const {
  encryptSecret,
  hashToken,
  authenticateBiometricAgent,
} = require('./biometric.crypto');
const {
  recordSyncCoverageFromAgent,
  reconcilePendingSyncForCoveredDates,
  getBiometricAgentBannerStatus,
  getIstParts,
} = require('../attendance/attendance.automation');
const {
  DEFAULT_ATTENDANCE_POLICY,
  normalizePolicy,
  toIstParts,
  getQuarantineReasonForPunch,
  processShadowMode,
  recalculateShadowAttendanceForDevice,
  buildHistoricalImportPreview,
} = require('./biometric.processor');

const router = express.Router();

const AGENT_ONLINE_THRESHOLD_MS = 90 * 1000;
const MANUAL_REQUESTED_TIMEOUT_MS = 90 * 1000;
const MANUAL_SYNCING_TIMEOUT_MS = 180 * 1000;

async function getOrInitGlobalConfig() {
  let cfg = await BiometricConfigSettings.findOne({ key: 'global' });
  if (!cfg) {
    cfg = await BiometricConfigSettings.create({
      key: 'global',
      shadowModeOnly: true,
      biometricAttendanceEnabled: false,
      historicalImportCutoffDate: '',
      ...DEFAULT_ATTENDANCE_POLICY,
    });
  } else {
    let patched = false;
    for (const [k, v] of Object.entries(DEFAULT_ATTENDANCE_POLICY)) {
      if (cfg[k] === undefined || cfg[k] === null || cfg[k] === '') {
        cfg[k] = v;
        patched = true;
      }
    }
    if (patched) await cfg.save();
  }
  return cfg;
}

function getClientIp(req) {
  return (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
}

const deviceActivationLocks = new Map();
async function withDeviceActivationLock(serial, fn) {
  const prev = deviceActivationLocks.get(serial) || Promise.resolve();
  let release;
  const gate = new Promise((r) => { release = r; });
  deviceActivationLocks.set(serial, prev.then(() => gate, () => gate));
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

const deviceSyncLocks = new Map();
async function withDeviceSyncLock(serial, fn) {
  const key = String(serial || 'default').trim();
  const prev = deviceSyncLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((r) => { release = r; });
  deviceSyncLocks.set(key, prev.then(() => gate, () => gate));
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

function levenshteinDistance(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function normalizeDeviceName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSignificantNameChange(prevName, nextName) {
  const a = normalizeDeviceName(prevName);
  const b = normalizeDeviceName(nextName);
  if (!a || !b || a === b) return false;
  if ((a.length >= 3 && b.includes(a)) || (b.length >= 3 && a.includes(b))) return false;
  const tokensA = a.split(' ').filter((t) => t.length >= 2);
  const tokensB = new Set(b.split(' ').filter((t) => t.length >= 2));
  for (const t of tokensA) {
    if (tokensB.has(t)) return false;
  }
  const dist = levenshteinDistance(a, b);
  const maxLen = Math.max(a.length, b.length);
  if (maxLen <= 4) return dist > 1;
  return (dist / maxLen) > 0.45;
}

async function reconcileRemovedDeviceUsers({
  deviceSerial,
  missingUsers,
  snapshotTime,
  uncertainWindowStart,
  actorName,
  actorId,
  reason = 'Employee deleted from biometric device (verified complete directory sync)',
}) {
  const removedBioIds = [];
  let mappingsClosed = 0;
  for (const mu of missingUsers) {
    const bioId = mu.biometricUserId;
    removedBioIds.push(bioId);
    await BiometricDeviceUser.updateOne(
      { _id: mu._id },
      {
        $set: {
          deviceStatus: 'REMOVED_FROM_DEVICE',
          removedFromDeviceAt: snapshotTime,
          lastCompleteSyncAt: snapshotTime,
          identityReviewRequired: false,
          identityReviewReason: '',
          ownershipQuarantineAfterUtc: uncertainWindowStart,
        },
      }
    );

    const activeMappings = await BiometricEmployeeMapping.find({
      deviceSerial,
      biometricUserId: bioId,
      isActive: true,
      isArchived: false,
    });
    for (const m of activeMappings) {
      m.isActive = false;
      m.effectiveTo = snapshotTime;
      m.updatedBy = actorId || null;
      m.unmappedReason = reason;
      await m.save();
      mappingsClosed++;

      auditLog.write({
        action: 'BIOMETRIC_USER_AUTO_UNMAP_REMOVED',
        actor: actorName || 'Windows Sync Agent',
        details: `Auto-closed mapping (${deviceSerial}, Enroll ID ${bioId}) for [${m.employeeCode || ''}] ${m.employeeName} after verified deletion from biometric device.`,
        module: 'Biometric',
        ip: '',
      });
    }
  }
  return { removedBioIds, mappingsClosed };
}

function friendlySyncMessage(run) {
  if (!run) return '';
  if (run.status === 'FAILED') {
    const err = String(run.errorMessage || '');
    if (err.includes('RUNERR_NO_OPEN_COMM') || err.includes('FK_ConnectNet')) {
      return 'Windows PC is online, but the biometric device could not be reached on LAN (check device power/Wi-Fi/IP).';
    }
    return err || 'Synchronization encountered an error.';
  }
  if (run.runType === 'MANUAL_SYNC') {
    if (run.totalReceived > 0 || run.acceptedCount > 0 || run.duplicateCount > 0) {
      return `Manual sync: ${run.acceptedCount || 0} new punches saved, ${run.duplicateCount || 0} duplicates skipped.`;
    }
    return run.errorMessage || 'Manual sync queued by HR/Admin.';
  }
  if (run.runType === 'USER_SYNC') return `Synced ${run.acceptedCount || 0} employee directory entries from biometric device.`;
  if (run.runType === 'FULL_RESYNC') {
    return `Full buffer verification: ${run.acceptedCount || 0} new punches saved, ${run.duplicateCount || 0} duplicates skipped safely.`;
  }
  if (run.runType === 'STARTUP') {
    return `Startup catch-up sync: ${run.acceptedCount || 0} new punches saved, ${run.duplicateCount || 0} duplicates skipped.`;
  }
  if (run.runType === 'SCHEDULED_INGEST' || run.runType === 'SCHEDULED') {
    return `Scheduled sync: ${run.acceptedCount || 0} new punches saved, ${run.duplicateCount || 0} duplicates skipped.`;
  }
  return run.errorMessage || 'Operation completed.';
}

// ============================================================================
// PART 1: WINDOWS SYNC AGENT ENDPOINTS (Matches VpsApiClient.cs 1:1)
// ============================================================================

/**
 * POST /api/biometric/agents/activate
 * Publicly reachable over HTTPS only for exchanging a 15-min Super Admin One-Time Token
 * into a PC-bound agentId + encrypted HMAC secret. Automatically revokes prior active agents
 * for the same physical deviceSerial to prevent dual polling.
 */
router.post('/agents/activate', async (req, res) => {
  try {
    const {
      provisioningToken,
      deviceSerial,
      deviceIp,
      devicePort,
      agentLabel,
      agentVersion,
      osVersion,
    } = req.body || {};

    if (!provisioningToken || !deviceSerial) {
      return res.status(400).json({ success: false, message: 'provisioningToken and deviceSerial are required.' });
    }

    const tokenDigest = hashToken(String(provisioningToken).trim());
    const serial = String(deviceSerial).trim();

    const tokenDoc = await BiometricProvisioningToken.findOneAndUpdate(
      {
        tokenHash: tokenDigest,
        deviceSerial: serial,
        consumedAt: null,
        revokedAt: null,
        expiresAt: { $gt: new Date() },
      },
      { $set: { consumedAt: new Date() } },
      { returnDocument: 'after' }
    );

    if (!tokenDoc) {
      return res.status(401).json({ success: false, message: 'Invalid, mismatched, already used, or expired provisioning token.' });
    }

    // Serialized per-device lock + MongoDB partial unique index guarantees at most ONE active agent
    const activationResult = await withDeviceActivationLock(serial, async () => {
      let device = await BiometricDevice.findOne({ deviceSerial: serial, isArchived: false });
      if (!device) {
        device = await BiometricDevice.create({
          deviceSerial: serial,
          deviceIp: deviceIp || '192.168.29.11',
          devicePort: Number(devicePort) > 0 ? Number(devicePort) : 5005,
          registeredBy: tokenDoc.issuedBy,
        });
      }

      const newAgentId = 'agt_' + crypto.randomBytes(8).toString('hex');
      const rawHmacSecret = crypto.randomBytes(32).toString('hex');
      const encSecret = encryptSecret(rawHmacSecret);

      const prevActive = await BiometricAgent.find({ deviceSerial: serial, status: 'ACTIVE', isArchived: false });
      const prevIds = prevActive.map((a) => a.agentId);
      const maxKeyVersion = prevActive.reduce((mx, a) => Math.max(mx, a.keyVersion || 1), 0);

      if (prevActive.length > 0) {
        await BiometricAgent.updateMany(
          { deviceSerial: serial, status: 'ACTIVE', isArchived: false },
          {
            $set: {
              status: 'REVOKED',
              revokedAt: new Date(),
              revokedBy: tokenDoc.issuedBy,
              revokedReason: `Replaced via ${tokenDoc.purpose} provisioning token by ${newAgentId}`,
              replacedByAgentId: newAgentId,
            },
          }
        );
      }

      await BiometricAgent.create({
        agentId: newAgentId,
        deviceSerial: serial,
        agentLabel: String(agentLabel || 'Windows-Agent').trim().slice(0, 100),
        agentVersion: String(agentVersion || '').trim().slice(0, 50),
        osVersion: String(osVersion || '').trim().slice(0, 120),
        status: 'ACTIVE',
        keyVersion: maxKeyVersion + 1,
        hmacSecretEnc: encSecret,
        activatedAt: new Date(),
        activatedBy: tokenDoc.issuedBy,
        lastHeartbeatAt: new Date(),
        lastSeenIp: getClientIp(req),
      });

      tokenDoc.consumedByAgentId = newAgentId;
      await tokenDoc.save();

      await BiometricSyncRun.create({
        deviceSerial: serial,
        agentId: newAgentId,
        runType: 'AGENT_EVENT',
        status: 'SUCCESS',
        triggeredBy: tokenDoc.issuedByName || 'Super Admin',
        errorMessage: prevIds.length ? `Activated replacement agent; revoked prior: ${prevIds.join(', ')}` : 'Initial agent activation',
      });

      auditLog.write({
        action: 'BIOMETRIC_AGENT_ACTIVATE',
        actor: tokenDoc.issuedByName || 'Super Admin',
        details: `Activated agent ${newAgentId} (${agentLabel || 'unknown'}) for device ${serial}. Revoked prior active agents: ${prevIds.length}`,
        module: 'Biometric',
        ip: getClientIp(req),
      });

      return {
        agentId: newAgentId,
        hmacSecret: rawHmacSecret,
        deviceSerial: device.deviceSerial,
        deviceIp: device.deviceIp,
        devicePort: device.devicePort,
        pollIntervalSeconds: device.pollIntervalSeconds,
      };
    });

    return res.status(200).json({
      success: true,
      data: activationResult,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || 'Activation error.' });
  }
});

/**
 * POST /api/biometric/agents/heartbeat
 */
router.post('/agents/heartbeat', authenticateBiometricAgent, async (req, res) => {
  try {
    const agent = req.biometricAgent;
    const {
      agentVersion,
      queueDepth,
      lastDeviceError,
      deviceError,
      deviceReachable,
      syncVerificationStatus,
      syncVerificationMessage,
      currentOperation,
      lastDeviceAttemptUtc,
      lastDeviceConnectUtc,
      lastCompletePunchSyncUtc,
      telemetry,
    } = req.body || {};

    const now = new Date();
    const resolvedErr = String(deviceError !== undefined ? deviceError : (lastDeviceError || '')).slice(0, 500);
    const isVerificationMsgOnly = /(Incomplete punch read|Count mismatch|Partial sync|sync verification pending)/i.test(resolvedErr);
    const effectiveReachable = deviceReachable !== undefined
      ? Boolean(deviceReachable || isVerificationMsgOnly)
      : (resolvedErr ? isVerificationMsgOnly : true);

    agent.lastHeartbeatAt = now;
    if (agentVersion) agent.agentVersion = String(agentVersion).slice(0, 50);
    if (Number.isFinite(Number(queueDepth))) agent.lastQueueDepth = Number(queueDepth);
    agent.lastSyncError = effectiveReachable ? '' : resolvedErr;
    agent.lastSeenIp = getClientIp(req);
    await agent.save();

    const device = await BiometricDevice.findOne({ deviceSerial: agent.deviceSerial, isArchived: false });
    if (device) {
      if (deviceReachable !== undefined) {
        device.deviceReachable = Boolean(deviceReachable || isVerificationMsgOnly);
      } else if (resolvedErr) {
        device.deviceReachable = isVerificationMsgOnly;
      }
      device.deviceConnectionError = effectiveReachable ? '' : resolvedErr;
      if (syncVerificationStatus && ['UNKNOWN', 'VERIFIED_COMPLETE', 'VERIFICATION_PENDING', 'FAILED'].includes(syncVerificationStatus)) {
        device.syncVerificationStatus = syncVerificationStatus;
      } else if (isVerificationMsgOnly) {
        device.syncVerificationStatus = 'VERIFICATION_PENDING';
      } else if (effectiveReachable && !resolvedErr && !syncVerificationMessage) {
        if (device.lastCompletePunchSyncAt && (!device.lastAttemptedSyncAt || device.lastCompletePunchSyncAt >= device.lastAttemptedSyncAt)) {
          device.syncVerificationStatus = 'VERIFIED_COMPLETE';
        }
      }
      if (syncVerificationMessage !== undefined) {
        device.syncVerificationMessage = String(syncVerificationMessage || '').slice(0, 500);
      } else if (isVerificationMsgOnly) {
        device.syncVerificationMessage = resolvedErr;
      } else if (device.syncVerificationStatus === 'VERIFIED_COMPLETE') {
        device.syncVerificationMessage = '';
      }
      if (currentOperation) {
        device.currentSyncOperation = String(currentOperation).slice(0, 50);
      }
      if (lastDeviceAttemptUtc) {
        const dt = new Date(lastDeviceAttemptUtc);
        if (!Number.isNaN(dt.getTime())) device.lastAttemptedSyncAt = dt;
      }
      if (lastDeviceConnectUtc) {
        const dt = new Date(lastDeviceConnectUtc);
        if (!Number.isNaN(dt.getTime())) device.lastSuccessfulConnectionAt = dt;
      }
      if (lastCompletePunchSyncUtc) {
        const dt = new Date(lastCompletePunchSyncUtc);
        if (!Number.isNaN(dt.getTime()) && (!device.lastCompletePunchSyncAt || dt > device.lastCompletePunchSyncAt)) {
          device.lastCompletePunchSyncAt = dt;
        }
      }
      if (telemetry && typeof telemetry === 'object') {
        device.lastTelemetry = {
          reportedSerial: String(telemetry.reportedSerial || ''),
          productName: String(telemetry.productName || ''),
          productCode: String(telemetry.productCode || ''),
          deviceClockLocal: String(telemetry.deviceClockLocal || ''),
          enrolledUsersCount: Number(telemetry.enrolledUsersCount) || 0,
          storedAttendanceLogs: Number(telemetry.storedAttendanceLogs) || 0,
          unreadAttendanceLogs: Number.isFinite(Number(telemetry.unreadAttendanceLogs)) ? Number(telemetry.unreadAttendanceLogs) : -1,
          capacityEstimate: Number(telemetry.capacityEstimate) || device.capacityEstimate,
          capacityUsedPercent: Number(telemetry.capacityUsedPercent) || 0,
          deviceWarningThreshold: Number(telemetry.deviceWarningThreshold) || 0,
          capacityWarning: Boolean(telemetry.capacityWarning),
          updatedAt: now,
        };
      }
      // Recover timed-out manual sync requests so UI never stays stuck on REQUESTED / SYNCING indefinitely
      if (device.manualSyncState === 'REQUESTED' && device.manualSyncRequestedAt && (now.getTime() - new Date(device.manualSyncRequestedAt).getTime()) > 90 * 1000 && !device.manualSyncRequested) {
        device.manualSyncState = 'FAILED';
        device.manualSyncMessage = 'Manual sync timed out before completion.';
        device.manualSyncCompletedAt = now;
      }
      await device.save();
    }

    const cfg = await getOrInitGlobalConfig();
    const pollSeconds = device ? device.pollIntervalSeconds : (cfg.syncIntervalSeconds || 300);
    return res.json({
      success: true,
      data: {
        serverTimeUtc: new Date().toISOString(),
        manualSyncRequested: !!(device && device.manualSyncRequested),
        forceFullResyncRequested: !!(device && device.forceFullResyncRequested),
        deviceIp: device ? device.deviceIp : '',
        devicePort: device ? device.devicePort : 5005,
        pollIntervalSeconds: pollSeconds,
        heartbeatIntervalSeconds: device ? (device.heartbeatIntervalSeconds || cfg.heartbeatIntervalSeconds || 15) : (cfg.heartbeatIntervalSeconds || 15),
        userSyncIntervalMinutes: Math.max(5, Math.round(pollSeconds / 60)),
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/biometric/agents/ingest-punches
 * Acknowledges ONLY after durable upsert of raw immutable punches in MongoDB.
 */
router.post('/agents/ingest-punches', authenticateBiometricAgent, async (req, res) => {
  const startedAt = new Date();
  const agent = req.biometricAgent;
  try {
    const {
      isFullResync,
      telemetry,
      punches,
      isCompletePunchSync,
      expectedLogsCount,
      retrievedLogsCount,
      punchReadEndCode,
      deviceCoverageStartIst,
      deviceCoverageEndIst,
      deviceClockIst,
      queueDepthAfter,
    } = req.body || {};
    if (!Array.isArray(punches)) {
      return res.status(400).json({ success: false, message: 'punches must be an array.' });
    }
    if (punches.length > 1000) {
      return res.status(400).json({ success: false, message: 'Batch size exceeds 1000 punch limit.' });
    }

    const batchId = 'batch_' + crypto.randomBytes(6).toString('hex');
    const deviceSerial = agent.deviceSerial;
    const seenBioUserIds = new Set();
    const latestPunchByBioId = new Map();
    const parsedPunches = [];

    for (const p of punches) {
      const bioId = Number(p.biometricUserId);
      if (!Number.isInteger(bioId) || bioId <= 0) {
        return res.status(400).json({ success: false, message: 'Invalid biometricUserId in batch.' });
      }
      if (p.deviceSerial && String(p.deviceSerial).trim() !== deviceSerial) {
        return res.status(400).json({ success: false, message: 'Punch deviceSerial does not match authenticated agent.' });
      }

      const utcDate = new Date(p.punchTimeUtc || p.punchTimeLocal);
      if (Number.isNaN(utcDate.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid punch timestamp in batch.' });
      }
      const ist = toIstParts(utcDate);
      const localStr = String(p.punchTimeLocal || utcDate.toISOString());
      const vMode = Number(p.verifyMode) || 0;
      const ioMode = Number(p.inOutMode) || 0;

      // Validate/normalize punchHash cleanly
      const providedHash = String(p.punchHash || '').toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(providedHash)) {
        return res.status(400).json({ success: false, message: 'Invalid or missing SHA-256 punchHash.' });
      }

      seenBioUserIds.add(bioId);
      const prevLatest = latestPunchByBioId.get(bioId);
      if (!prevLatest || utcDate > prevLatest) {
        latestPunchByBioId.set(bioId, utcDate);
      }

      parsedPunches.push({
        bioId,
        utcDate,
        ist,
        localStr,
        vMode,
        verifyModeLabel: String(p.verifyModeLabel || ''),
        ioMode,
        inOutModeLabel: String(p.inOutModeLabel || ''),
        providedHash,
      });
    }

    const resultPayload = await withDeviceSyncLock(deviceSerial, async () => {
      const existingDeviceUsers = seenBioUserIds.size > 0
        ? await BiometricDeviceUser.find({
            deviceSerial,
            biometricUserId: { $in: Array.from(seenBioUserIds) },
            isArchived: false,
          }).lean()
        : [];
      const devUserByBioId = new Map(existingDeviceUsers.map((du) => [du.biometricUserId, du]));

      const ops = parsedPunches.map((pp) => {
        const du = devUserByBioId.get(pp.bioId) || null;
        const qReason = getQuarantineReasonForPunch(du, pp.utcDate);
        return {
          updateOne: {
            filter: { deviceSerial, punchHash: pp.providedHash },
            update: {
              $setOnInsert: {
                deviceSerial,
                biometricUserId: pp.bioId,
                punchTimeUtc: pp.utcDate,
                punchTimeLocal: pp.localStr,
                punchDateIst: pp.ist.dateStr,
                verifyMode: pp.vMode,
                verifyModeLabel: pp.verifyModeLabel,
                inOutMode: pp.ioMode,
                inOutModeLabel: pp.inOutModeLabel,
                punchHash: pp.providedHash,
                receivedFromAgentId: agent.agentId,
                ingestBatchId: batchId,
                receivedAt: new Date(),
                processingStatus: qReason ? 'QUARANTINED_OWNERSHIP' : 'UNMAPPED',
                ownershipVerified: !qReason,
                quarantineReason: qReason ? qReason.slice(0, 300) : '',
                mappedEmployeeId: null,
                attendanceRecordId: null,
                shadowDayId: null,
                processedAt: qReason ? new Date() : null,
                processingNote: qReason ? 'Quarantined pending verified employee identity' : '',
              },
            },
            upsert: true,
          },
        };
      });

      let acceptedCount = 0;
      let duplicateCount = 0;
      if (ops.length > 0) {
        const bulkRes = await RawBiometricPunch.bulkWrite(ops, { ordered: false, writeConcern: { w: 'majority' } });
        acceptedCount = bulkRes.upsertedCount || 0;
        duplicateCount = Math.max(0, ops.length - acceptedCount);
      }

      // Update lastPunchAt on device directory users (non-biometric)
      for (const [bioId, lastDt] of latestPunchByBioId.entries()) {
        await BiometricDeviceUser.updateOne(
          { deviceSerial, biometricUserId: bioId },
          {
            $setOnInsert: {
              deviceSerial,
              biometricUserId: bioId,
              registeredName: '',
              enabled: true,
              privilege: 0,
              deviceStatus: 'ACTIVE',
              identityReviewRequired: false,
              isArchived: false,
            },
            $max: { lastPunchAt: lastDt },
          },
          { upsert: true }
        );
      }

      const completedAt = new Date();
      const durationMs = Math.max(0, completedAt.getTime() - startedAt.getTime());
      const effectiveQueueAfter = queueDepthAfter !== undefined ? Math.max(0, Number(queueDepthAfter) || 0) : (Number(agent.lastQueueDepth) || 0);
      const cleanCovStart = deviceCoverageStartIst ? String(deviceCoverageStartIst).slice(0, 10) : '';
      const cleanCovEnd = deviceCoverageEndIst ? String(deviceCoverageEndIst).slice(0, 10) : '';

      // Update device & agent status safely after durable punch write
      const deviceUpdate = {
        lastSuccessfulSyncAt: completedAt,
        lastAttemptedSyncAt: completedAt,
        lastSuccessfulConnectionAt: completedAt,
        deviceReachable: true,
        deviceConnectionError: '',
        currentSyncOperation: effectiveQueueAfter > 0 ? 'UPLOADING' : 'IDLE',
        manualSyncRequested: false,
        forceFullResyncRequested: false,
        syncVerificationStatus: isCompletePunchSync === false ? 'VERIFICATION_PENDING' : (effectiveQueueAfter === 0 ? 'VERIFIED_COMPLETE' : 'VERIFICATION_PENDING'),
        syncVerificationMessage: isCompletePunchSync === false
          ? `Incomplete device read — saved ${acceptedCount} punch(es), awaiting complete sync`
          : '',
        manualSyncState: 'COMPLETED',
        manualSyncMessage: isCompletePunchSync === false
          ? `Saved ${acceptedCount} new (${duplicateCount} duplicate) — awaiting complete sync verification`
          : `Synced ${acceptedCount} new (${duplicateCount} duplicate skipped)`,
        manualSyncCompletedAt: completedAt,
        lastSyncDurationMs: durationMs,
      };
      if (isCompletePunchSync !== false && effectiveQueueAfter === 0) {
        deviceUpdate.lastCompletePunchSyncAt = completedAt;
        if (cleanCovStart) {
          deviceUpdate.lastCompleteSyncCoverageFromIst = cleanCovStart;
          deviceUpdate.deviceMemoryStartIst = cleanCovStart;
        }
        if (cleanCovEnd) deviceUpdate.lastCompleteSyncCoverageToIst = cleanCovEnd;
      }
      if (telemetry && typeof telemetry === 'object') {
        deviceUpdate.lastTelemetry = {
          reportedSerial: String(telemetry.reportedSerial || ''),
          productName: String(telemetry.productName || ''),
          productCode: String(telemetry.productCode || ''),
          deviceClockLocal: String(telemetry.deviceClockLocal || ''),
          enrolledUsersCount: Number(telemetry.enrolledUsersCount) || 0,
          storedAttendanceLogs: Number(telemetry.storedAttendanceLogs) || 0,
          unreadAttendanceLogs: Number.isFinite(Number(telemetry.unreadAttendanceLogs)) ? Number(telemetry.unreadAttendanceLogs) : -1,
          capacityEstimate: Number(telemetry.capacityEstimate) || 100000,
          capacityUsedPercent: Number(telemetry.capacityUsedPercent) || 0,
          deviceWarningThreshold: Number(telemetry.deviceWarningThreshold) || 0,
          capacityWarning: Boolean(telemetry.capacityWarning),
          updatedAt: new Date(),
        };
      }
      await BiometricDevice.updateOne({ deviceSerial, isArchived: false }, { $set: deviceUpdate });

      agent.lastSyncAt = new Date();
      agent.lastHeartbeatAt = new Date();
      agent.lastSyncError = '';
      if (queueDepthAfter !== undefined) agent.lastQueueDepth = effectiveQueueAfter;
      await agent.save();

      // Execute shadow/live FILO attendance synthesis & quarantine reconciliation
      const cfg = await getOrInitGlobalConfig();
      if ((cfg.shadowModeOnly || cfg.biometricAttendanceEnabled) && seenBioUserIds.size > 0) {
        await processShadowMode({ deviceSerial, biometricUserIds: Array.from(seenBioUserIds) });
      }

      if (effectiveQueueAfter === 0) {
        await recordSyncCoverageFromAgent({
          deviceSerial,
          agentId: agent.agentId,
          completedAt,
          deviceCoverageStartIst: cleanCovStart,
          deviceCoverageEndIst: cleanCovEnd,
          deviceClockIst: deviceClockIst || (telemetry && telemetry.deviceClockLocal) || '',
          isCompletePunchSync,
          retrievedLogsCount: retrievedLogsCount !== undefined ? retrievedLogsCount : punches.length,
          punchReadEndCode,
          queueDepthAfter: effectiveQueueAfter,
          capacityWarning: Boolean(telemetry && telemetry.capacityWarning),
        });
        if (isCompletePunchSync !== false) {
          await reconcilePendingSyncForCoveredDates(deviceSerial, completedAt);
        }
      }

      await BiometricSyncRun.create({
        deviceSerial,
        agentId: agent.agentId,
        runType: isFullResync ? 'FULL_RESYNC' : 'SCHEDULED_INGEST',
        acceptedCount,
        duplicateCount,
        totalReceived: punches.length,
        queueDepthAfter: effectiveQueueAfter,
        durationMs,
        status: 'SUCCESS',
        triggeredBy: agent.agentLabel || agent.agentId,
        startedAt,
        completedAt,
      });

      return {
        batchId,
        acceptedCount,
        duplicateCount,
        totalReceived: punches.length,
      };
    });

    return res.json({
      success: true,
      data: resultPayload,
    });
  } catch (err) {
    await BiometricSyncRun.create({
      deviceSerial: agent.deviceSerial,
      agentId: agent.agentId,
      runType: 'SCHEDULED_INGEST',
      status: 'FAILED',
      errorMessage: err.message,
      startedAt,
      completedAt: new Date(),
    }).catch(() => { });
    return res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/biometric/agents/sync-users
 * Syncs non-biometric directory entries (enroll ID + name + privilege + enabled),
 * with safe completeness verification, stale-snapshot guard, deletion detection,
 * Enrollment ID reuse protection, bulk-removal hold, and legacy-agent compatibility.
 */
router.post('/agents/sync-users', authenticateBiometricAgent, async (req, res) => {
  const startedAt = new Date();
  const agent = req.biometricAgent;
  const deviceSerial = agent.deviceSerial;
  try {
    const {
      users,
      isCompleteDirectory,
      expectedUsersCount,
      sdkReadCode,
      directoryStatusMessage = '',
      snapshotTimestampUtc,
      confirmBulkRemoval = false,
    } = req.body || {};
    if (!Array.isArray(users)) {
      return res.status(400).json({ success: false, message: 'users must be an array.' });
    }

    const forbiddenKeys = ['template', 'fingerprint', 'fpData', 'faceData', 'biometricTemplate'];
    const uniqueUsersMap = new Map();
    for (const u of users) {
      if (!u || typeof u !== 'object') continue;
      for (const fk of forbiddenKeys) {
        if (Object.prototype.hasOwnProperty.call(u, fk)) {
          return res.status(400).json({ success: false, message: `Forbidden biometric template field rejected: ${fk}` });
        }
      }
      const bioId = Number(u.biometricUserId);
      if (!Number.isInteger(bioId) || bioId <= 0) continue;
      if (!uniqueUsersMap.has(bioId)) {
        uniqueUsersMap.set(bioId, {
          biometricUserId: bioId,
          registeredName: String(u.registeredName || '').trim().slice(0, 120),
          privilege: Number(u.privilege) || 0,
          enabled: u.enabled !== false,
        });
      }
    }

    const payloadSummary = await withDeviceSyncLock(deviceSerial, async () => {
      const now = new Date();
      const device = await BiometricDevice.findOne({ deviceSerial, isArchived: false });
      const isLegacyPayload = (isCompleteDirectory === undefined);

      let snapshotTime = snapshotTimestampUtc ? new Date(snapshotTimestampUtc) : now;
      if (Number.isNaN(snapshotTime.getTime()) || snapshotTime.getTime() > now.getTime() + 5 * 60 * 1000) {
        snapshotTime = now;
      }

      // Stale / out-of-order directory snapshot guard (never overwrite newer lifecycle states)
      if (!isLegacyPayload && device && device.lastCompleteUserSyncAt && snapshotTime.getTime() < new Date(device.lastCompleteUserSyncAt).getTime()) {
        auditLog.write({
          action: 'BIOMETRIC_STALE_USER_SYNC_IGNORED',
          actor: agent.agentLabel || agent.agentId,
          details: `Ignored stale directory snapshot (${snapshotTime.toISOString()}) older than last complete sync (${new Date(device.lastCompleteUserSyncAt).toISOString()}) on ${deviceSerial}.`,
          module: 'Biometric',
          ip: getClientIp(req),
        });
        return {
          syncedUsersCount: 0,
          skippedStaleSnapshot: true,
          reconciliationApplied: false,
        };
      }

      const existingUsers = await BiometricDeviceUser.find({ deviceSerial, isArchived: false });
      const existingByBioId = new Map(existingUsers.map((du) => [du.biometricUserId, du]));
      const activeMappings = await BiometricEmployeeMapping.find({ deviceSerial, isActive: true, isArchived: false }).lean();
      const mappedBioIdSet = new Set(activeMappings.map((m) => m.biometricUserId));
      const prevCompleteSyncAt = device && device.lastCompleteUserSyncAt ? new Date(device.lastCompleteUserSyncAt) : null;

      const affectedBioIds = new Set();
      let newUsersCount = 0;
      let updatedNamesCount = 0;
      let reEnrolledCount = 0;
      let nameReviewFlaggedCount = 0;

      // Upsert present users safely, catching RE-ENROLLMENT and SIGNIFICANT NAME CHANGE
      for (const u of uniqueUsersMap.values()) {
        const existing = existingByBioId.get(u.biometricUserId);
        if (!existing) {
          newUsersCount++;
          await BiometricDeviceUser.updateOne(
            { deviceSerial, biometricUserId: u.biometricUserId },
            {
              $set: {
                deviceSerial,
                biometricUserId: u.biometricUserId,
                registeredName: u.registeredName,
                privilege: u.privilege,
                enabled: u.enabled,
                deviceStatus: 'ACTIVE',
                removedFromDeviceAt: null,
                identityReviewRequired: false,
                identityReviewReason: '',
                lastSeenOnDeviceAt: now,
                ...(isLegacyPayload ? {} : { lastCompleteSyncAt: snapshotTime }),
                isArchived: false,
              },
            },
            { upsert: true }
          );
          continue;
        }

        const prevName = existing.registeredName || '';
        const nameChangedText = prevName !== u.registeredName;
        const significantNameChange = isSignificantNameChange(prevName, u.registeredName);
        if (nameChangedText) updatedNamesCount++;

        if (existing.deviceStatus === 'REMOVED_FROM_DEVICE') {
          // Previously deleted Enrollment ID reappeared -> require fresh HR verification & mapping!
          reEnrolledCount++;
          affectedBioIds.add(u.biometricUserId);
          const reasonMsg = `Previously removed Enrollment ID ${u.biometricUserId} (${prevName || 'Unnamed'}) re-enrolled on machine as "${u.registeredName || 'Unnamed'}". Fresh HR mapping required.`;
          const quarantineStart = existing.ownershipQuarantineAfterUtc || prevCompleteSyncAt || existing.removedFromDeviceAt || snapshotTime;

          await BiometricDeviceUser.updateOne(
            { _id: existing._id },
            {
              $set: {
                registeredName: u.registeredName,
                previousRegisteredName: prevName,
                lastNameChangeAt: nameChangedText ? snapshotTime : existing.lastNameChangeAt,
                privilege: u.privilege,
                enabled: u.enabled,
                deviceStatus: 'RE_MAPPING_REQUIRED',
                reEnrolledAt: snapshotTime,
                removedFromDeviceAt: null,
                identityReviewRequired: true,
                identityReviewReason: reasonMsg,
                ownershipQuarantineAfterUtc: quarantineStart,
                lastSeenOnDeviceAt: now,
                ...(isLegacyPayload ? {} : { lastCompleteSyncAt: snapshotTime }),
                isArchived: false,
              },
            }
          );

          // Ensure no active mapping survives re-enrollment (never auto-restore)
          const leftover = await BiometricEmployeeMapping.find({
            deviceSerial,
            biometricUserId: u.biometricUserId,
            isActive: true,
            isArchived: false,
          });
          for (const lm of leftover) {
            lm.isActive = false;
            lm.effectiveTo = snapshotTime;
            lm.unmappedReason = 'Auto-closed upon Enrollment ID reappearance (re-mapping required)';
            await lm.save();
          }

          auditLog.write({
            action: 'BIOMETRIC_USER_REENROLLED',
            actor: agent.agentLabel || agent.agentId,
            details: reasonMsg,
            module: 'Biometric',
            ip: getClientIp(req),
          });
          continue;
        }

        // Existing ACTIVE or RE_MAPPING_REQUIRED user
        const setFields = {
          registeredName: u.registeredName,
          privilege: u.privilege,
          enabled: u.enabled,
          lastSeenOnDeviceAt: now,
          ...(isLegacyPayload ? {} : { lastCompleteSyncAt: snapshotTime }),
          isArchived: false,
        };

        if (significantNameChange && (mappedBioIdSet.has(u.biometricUserId) || existing.deviceStatus === 'RE_MAPPING_REQUIRED' || prevName)) {
          nameReviewFlaggedCount++;
          affectedBioIds.add(u.biometricUserId);
          setFields.previousRegisteredName = prevName;
          setFields.lastNameChangeAt = snapshotTime;
          setFields.identityReviewRequired = true;
          setFields.identityReviewReason = `Device name changed significantly from "${prevName}" to "${u.registeredName}". Confirm identity or re-map employee.`;
          setFields.ownershipQuarantineAfterUtc = existing.ownershipQuarantineAfterUtc || prevCompleteSyncAt || snapshotTime;

          auditLog.write({
            action: 'BIOMETRIC_USER_NAME_CONFLICT',
            actor: agent.agentLabel || agent.agentId,
            details: `Enroll ID ${u.biometricUserId} on ${deviceSerial}: device name changed "${prevName}" -> "${u.registeredName}". Identity review required.`,
            module: 'Biometric',
            ip: getClientIp(req),
          });
        }

        await BiometricDeviceUser.updateOne({ _id: existing._id }, { $set: setFields });
      }

      // Backward compatibility: older agents without completeness metadata NEVER trigger removals
      if (isLegacyPayload) {
        if (device) {
          device.lastUserSyncAt = now;
          device.lastUserSyncStatus = 'SUCCESS';
          device.lastUserSyncMessage = `Legacy additive sync (${uniqueUsersMap.size} users; removals require agent v1.3.0+)`;
          await device.save();
        }
        if (affectedBioIds.size > 0) {
          await processShadowMode({ deviceSerial, biometricUserIds: Array.from(affectedBioIds) });
        }
        await BiometricSyncRun.create({
          deviceSerial,
          agentId: agent.agentId,
          runType: 'USER_SYNC',
          totalReceived: uniqueUsersMap.size,
          acceptedCount: uniqueUsersMap.size,
          status: 'SUCCESS',
          errorMessage: 'Legacy agent additive directory sync (no removal check)',
          triggeredBy: agent.agentLabel || agent.agentId,
          startedAt,
          completedAt: now,
        });
        return {
          syncedUsersCount: uniqueUsersMap.size,
          reconciliationApplied: false,
          legacyAdditiveOnly: true,
          newUsersCount,
          updatedNamesCount,
          reEnrolledCount,
        };
      }

      // Modern completeness validation before allowing any removal/deactivation
      const expCountNum = Number(expectedUsersCount);
      const expectedValid = Number.isInteger(expCountNum) && expCountNum >= 0;
      const sdkReadCodeNum = sdkReadCode !== undefined && sdkReadCode !== null ? Number(sdkReadCode) : null;
      const sdkCodeOk = (sdkReadCodeNum === null) || (sdkReadCodeNum === -7) || (sdkReadCodeNum === -8);
      const countMatches = expectedValid && uniqueUsersMap.size === expCountNum;
      const verifiedComplete = (isCompleteDirectory === true) && expectedValid && sdkCodeOk && countMatches;

      if (!verifiedComplete) {
        const skipMsg = directoryStatusMessage || `Incomplete directory snapshot (isComplete=${!!isCompleteDirectory}, received=${uniqueUsersMap.size}, expected=${expectedUsersCount}, sdkCode=${sdkReadCode}). Removals skipped safely.`;
        if (device) {
          device.lastUserSyncAt = now;
          device.lastUserSyncStatus = 'INCOMPLETE_SKIPPED';
          device.lastUserSyncMessage = skipMsg.slice(0, 300);
          await device.save();
        }
        if (affectedBioIds.size > 0) {
          await processShadowMode({ deviceSerial, biometricUserIds: Array.from(affectedBioIds) });
        }
        await BiometricSyncRun.create({
          deviceSerial,
          agentId: agent.agentId,
          runType: 'USER_SYNC',
          totalReceived: uniqueUsersMap.size,
          acceptedCount: uniqueUsersMap.size,
          status: 'SUCCESS',
          errorMessage: skipMsg.slice(0, 300),
          triggeredBy: agent.agentLabel || agent.agentId,
          startedAt,
          completedAt: now,
        });
        return {
          syncedUsersCount: uniqueUsersMap.size,
          reconciliationApplied: false,
          incompleteSkipped: true,
          reason: skipMsg,
        };
      }

      // Verified complete directory snapshot: reconcile deletions safely
      const activeOrPendingUsers = existingUsers.filter((du) => du.deviceStatus !== 'REMOVED_FROM_DEVICE');
      const missingUsers = activeOrPendingUsers.filter((du) => !uniqueUsersMap.has(du.biometricUserId));

      let removedCount = 0;
      let mappingsClosed = 0;
      let bulkRemovalHold = false;

      if (missingUsers.length > 0) {
        const isUnexpectedBulk = (
          missingUsers.length >= 3 &&
          (missingUsers.length / Math.max(1, activeOrPendingUsers.length)) >= 0.5 &&
          confirmBulkRemoval !== true
        );

        if (isUnexpectedBulk) {
          bulkRemovalHold = true;
          const holdMsg = `Unexpected bulk removal safeguard triggered: ${missingUsers.length} of ${activeOrPendingUsers.length} enrolled staff missing in directory scan (${expCountNum} reported on machine). Existing mappings preserved pending HR/Super Admin confirmation.`;
          if (device) {
            device.lastUserSyncAt = now;
            device.lastUserSyncStatus = 'BULK_REMOVAL_HOLD';
            device.lastUserSyncMessage = holdMsg.slice(0, 300);
            device.pendingBulkRemoval = {
              isPending: true,
              detectedAt: now,
              snapshotAt: snapshotTime,
              missingUserIds: missingUsers.map((m) => m.biometricUserId),
              missingCount: missingUsers.length,
              activeUsersBefore: activeOrPendingUsers.length,
              expectedUsersCount: expCountNum,
              reason: holdMsg.slice(0, 300),
            };
            await device.save();
          }
          auditLog.write({
            action: 'BIOMETRIC_BULK_REMOVAL_HOLD',
            actor: agent.agentLabel || agent.agentId,
            details: holdMsg,
            module: 'Biometric',
            ip: getClientIp(req),
          });
        } else {
          const uncertainStart = prevCompleteSyncAt || snapshotTime;
          const rec = await reconcileRemovedDeviceUsers({
            deviceSerial,
            missingUsers,
            snapshotTime,
            uncertainWindowStart: uncertainStart,
            actorName: agent.agentLabel || agent.agentId,
            actorId: null,
          });
          removedCount = rec.removedBioIds.length;
          mappingsClosed = rec.mappingsClosed;
          for (const bid of rec.removedBioIds) affectedBioIds.add(bid);
        }
      }

      if (!bulkRemovalHold && device) {
        device.lastUserSyncAt = now;
        device.lastCompleteUserSyncAt = snapshotTime;
        device.lastUserSyncStatus = 'SUCCESS';
        device.lastUserSyncMessage = `Verified complete directory: ${uniqueUsersMap.size} enrolled (${newUsersCount} new, ${updatedNamesCount} name updates, ${removedCount} removed, ${reEnrolledCount} re-enrolled).`;
        device.pendingBulkRemoval = {
          isPending: false,
          detectedAt: null,
          snapshotAt: null,
          missingUserIds: [],
          missingCount: 0,
          activeUsersBefore: 0,
          expectedUsersCount: 0,
          reason: '',
        };
        await device.save();
      }

      if (affectedBioIds.size > 0) {
        await processShadowMode({ deviceSerial, biometricUserIds: Array.from(affectedBioIds) });
      }

      await BiometricSyncRun.create({
        deviceSerial,
        agentId: agent.agentId,
        runType: 'USER_SYNC',
        totalReceived: uniqueUsersMap.size,
        acceptedCount: uniqueUsersMap.size,
        status: 'SUCCESS',
        errorMessage: bulkRemovalHold
          ? `Bulk removal hold: ${missingUsers.length} missing IDs awaiting confirmation`
          : `Verified ${uniqueUsersMap.size} users (${removedCount} removed, ${mappingsClosed} mappings closed, ${reEnrolledCount} re-enrolled, ${nameReviewFlaggedCount} identity review)`,
        triggeredBy: agent.agentLabel || agent.agentId,
        startedAt,
        completedAt: now,
      });

      return {
        syncedUsersCount: uniqueUsersMap.size,
        reconciliationApplied: !bulkRemovalHold,
        bulkRemovalHold,
        newUsersCount,
        updatedNamesCount,
        removedCount,
        mappingsClosed,
        reEnrolledCount,
        nameReviewFlaggedCount,
      };
    });

    return res.json({ success: true, data: payloadSummary });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/biometric/agents/sync-status
 * Lightweight lifecycle update from agent: SYNCING / COMPLETED / FAILED (even on 0 new punches).
 */
router.post('/agents/sync-status', authenticateBiometricAgent, async (req, res) => {
  try {
    const agent = req.biometricAgent;
    const {
      state = 'COMPLETED',
      runType = 'SCHEDULED',
      totalRetrieved = 0,
      acceptedCount = 0,
      duplicateCount = 0,
      durationMs = 0,
      errorMessage = '',
      telemetry,
      isCompletePunchSync,
      punchReadEndCode,
      deviceCoverageStartIst,
      deviceCoverageEndIst,
      deviceClockIst,
      queueDepthAfter,
      deviceReachable,
      currentOperation,
    } = req.body || {};

    const cleanState = ['SYNCING', 'COMPLETED', 'PARTIAL', 'FAILED'].includes(String(state).toUpperCase())
      ? String(state).toUpperCase()
      : 'COMPLETED';
    const now = new Date();
    const device = await BiometricDevice.findOne({ deviceSerial: agent.deviceSerial, isArchived: false });

    agent.lastHeartbeatAt = now;
    agent.lastSeenIp = getClientIp(req);
    if (queueDepthAfter !== undefined && Number.isFinite(Number(queueDepthAfter))) {
      agent.lastQueueDepth = Math.max(0, Number(queueDepthAfter));
    }

    if (device && telemetry && typeof telemetry === 'object') {
      device.lastTelemetry = {
        reportedSerial: String(telemetry.reportedSerial || ''),
        productName: String(telemetry.productName || ''),
        productCode: String(telemetry.productCode || ''),
        deviceClockLocal: String(telemetry.deviceClockLocal || ''),
        enrolledUsersCount: Number(telemetry.enrolledUsersCount) || 0,
        storedAttendanceLogs: Number(telemetry.storedAttendanceLogs) || 0,
        capacityEstimate: Number(telemetry.capacityEstimate) || device.capacityEstimate,
        capacityUsedPercent: Number(telemetry.capacityUsedPercent) || 0,
        deviceWarningThreshold: Number(telemetry.deviceWarningThreshold) || 0,
        capacityWarning: Boolean(telemetry.capacityWarning),
        updatedAt: now,
      };
    }

    const effectiveQueueDepth = queueDepthAfter !== undefined ? Math.max(0, Number(queueDepthAfter) || 0) : (Number(agent.lastQueueDepth) || 0);

    if (cleanState === 'SYNCING') {
      if (device) {
        device.lastAttemptedSyncAt = now;
        device.currentSyncOperation = String(currentOperation || runType || 'SYNCING').slice(0, 50);
        device.manualSyncState = 'SYNCING';
        device.manualSyncMessage = 'Reading punches from biometric machine...';
      }
    } else if (cleanState === 'COMPLETED' || cleanState === 'PARTIAL') {
      agent.lastSyncAt = now;
      agent.lastSyncError = '';
      const cleanCovStart = deviceCoverageStartIst ? String(deviceCoverageStartIst).slice(0, 10) : '';
      const cleanCovEnd = deviceCoverageEndIst ? String(deviceCoverageEndIst).slice(0, 10) : '';
      const verifiedRead = cleanState === 'COMPLETED' && isCompletePunchSync !== false && effectiveQueueDepth === 0;
      const partialMsg = String(errorMessage || `Partial sync verification pending (code=${punchReadEndCode}, pendingQueue=${effectiveQueueDepth}).`).slice(0, 500);
      if (device) {
        device.lastAttemptedSyncAt = now;
        device.lastSuccessfulConnectionAt = now;
        device.lastSuccessfulSyncAt = now;
        device.deviceReachable = deviceReachable !== undefined ? Boolean(deviceReachable) : true;
        device.deviceConnectionError = '';
        device.currentSyncOperation = 'IDLE';
        device.manualSyncRequested = false;
        device.forceFullResyncRequested = false;
        device.syncVerificationStatus = verifiedRead ? 'VERIFIED_COMPLETE' : 'VERIFICATION_PENDING';
        device.syncVerificationMessage = verifiedRead ? '' : partialMsg;
        device.manualSyncState = 'COMPLETED';
        device.manualSyncCompletedAt = now;
        device.lastSyncDurationMs = Math.max(0, Number(durationMs) || 0);
        if (verifiedRead) {
          device.lastCompletePunchSyncAt = now;
          if (cleanCovStart) {
            device.lastCompleteSyncCoverageFromIst = cleanCovStart;
            device.deviceMemoryStartIst = cleanCovStart;
          }
          if (cleanCovEnd) device.lastCompleteSyncCoverageToIst = cleanCovEnd;
        }
        device.manualSyncMessage = verifiedRead
          ? (Number(acceptedCount) > 0
              ? `Completed: ${acceptedCount} new punches saved (${duplicateCount} duplicates skipped).`
              : `Completed cleanly: 0 new punches (${totalRetrieved} checked on machine).`)
          : `Connected — ${partialMsg}`;
      }

      await recordSyncCoverageFromAgent({
        deviceSerial: agent.deviceSerial,
        agentId: agent.agentId,
        completedAt: now,
        deviceCoverageStartIst: cleanCovStart,
        deviceCoverageEndIst: cleanCovEnd,
        deviceClockIst: deviceClockIst || (telemetry && telemetry.deviceClockLocal) || '',
        isCompletePunchSync: verifiedRead,
        retrievedLogsCount: Number(totalRetrieved) || 0,
        punchReadEndCode,
        queueDepthAfter: effectiveQueueDepth,
        capacityWarning: Boolean(telemetry && telemetry.capacityWarning),
        failed: false,
        incompleteReason: verifiedRead ? '' : partialMsg,
      });
      if (verifiedRead) {
        await reconcilePendingSyncForCoveredDates(agent.deviceSerial, now);
      }

      if (cleanState === 'PARTIAL' || (Number(acceptedCount) === 0 && (runType === 'MANUAL_SYNC' || runType === 'STARTUP'))) {
        await BiometricSyncRun.create({
          deviceSerial: agent.deviceSerial,
          agentId: agent.agentId,
          runType: runType === 'STARTUP' ? 'STARTUP' : (runType === 'MANUAL_SYNC' ? 'MANUAL_SYNC' : 'SCHEDULED'),
          totalReceived: Number(totalRetrieved) || 0,
          acceptedCount: Number(acceptedCount) || 0,
          duplicateCount: Number(duplicateCount) || 0,
          queueDepthAfter: effectiveQueueDepth,
          durationMs: Math.max(0, Number(durationMs) || 0),
          status: verifiedRead ? 'SUCCESS' : 'PARTIAL',
          errorMessage: verifiedRead
            ? `Completed cleanly (0 new punches; ${Number(totalRetrieved) || 0} checked on device).`
            : partialMsg,
          triggeredBy: agent.agentLabel || agent.agentId,
          startedAt: new Date(now.getTime() - (Number(durationMs) || 0)),
          completedAt: now,
        });
      }
    } else if (cleanState === 'FAILED') {
      const cleanErr = String(errorMessage || 'Device synchronization error').slice(0, 500);
      const isVerifOnly = /(Incomplete punch read|Count mismatch|Partial sync|sync verification pending)/i.test(cleanErr);
      const effectiveReach = deviceReachable !== undefined ? Boolean(deviceReachable || isVerifOnly) : isVerifOnly;
      agent.lastSyncError = effectiveReach ? '' : cleanErr;
      if (device) {
        device.lastAttemptedSyncAt = now;
        device.deviceReachable = effectiveReach;
        device.deviceConnectionError = effectiveReach ? '' : cleanErr;
        if (effectiveReach) {
          device.syncVerificationStatus = 'VERIFICATION_PENDING';
          device.syncVerificationMessage = cleanErr;
        } else {
          device.syncVerificationStatus = 'FAILED';
        }
        device.currentSyncOperation = 'IDLE';
        device.manualSyncRequested = false;
        device.manualSyncState = effectiveReach ? 'COMPLETED' : 'FAILED';
        device.manualSyncCompletedAt = now;
        device.manualSyncMessage = cleanErr;
      }
      await recordSyncCoverageFromAgent({
        deviceSerial: agent.deviceSerial,
        agentId: agent.agentId,
        completedAt: now,
        queueDepthAfter: effectiveQueueDepth,
        isCompletePunchSync: false,
        failed: !effectiveReach,
        incompleteReason: cleanErr,
      });
      await BiometricSyncRun.create({
        deviceSerial: agent.deviceSerial,
        agentId: agent.agentId,
        runType: ['MANUAL_SYNC', 'STARTUP', 'FULL_RESYNC'].includes(runType) ? runType : 'SCHEDULED',
        totalReceived: Number(totalRetrieved) || 0,
        acceptedCount: Number(acceptedCount) || 0,
        duplicateCount: Number(duplicateCount) || 0,
        queueDepthAfter: effectiveQueueDepth,
        durationMs: Math.max(0, Number(durationMs) || 0),
        status: 'FAILED',
        errorMessage: cleanErr,
        triggeredBy: agent.agentLabel || agent.agentId,
        startedAt: new Date(now.getTime() - (Number(durationMs) || 0)),
        completedAt: now,
      });
    }

    await agent.save();
    if (device) await device.save();
    return res.json({ success: true, data: { state: cleanState } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ============================================================================
// PART 2: HR, ADMIN & SUPER ADMIN MANAGEMENT ENDPOINTS
// ============================================================================

router.use(authenticate);

/**
 * GET /api/biometric/status
 * HR / Admin / Super Admin overview dashboard data.
 */
router.get('/status', restrictTo('super_admin', 'admin', 'hr'), async (req, res) => {
  try {
    const cfg = await getOrInitGlobalConfig();
    const devices = await BiometricDevice.find({ isArchived: false }).sort({ createdAt: 1 }).lean();
    const activeAgents = await BiometricAgent.find({ status: 'ACTIVE', isArchived: false }).lean();
    const recentRuns = await BiometricSyncRun.find({}).sort({ completedAt: -1 }).limit(15).lean();
    const [
      totalRawPunches,
      unmappedPunchesCount,
      quarantinedPunchesCount,
      mappedUsersCount,
      totalDeviceUsers,
      removedUsersCount,
      remappingRequiredCount,
      identityReviewCount,
      failedSyncCount,
      shadowDailyCount,
      hrReviewRequiredCount,
      coverageRows,
      bannerStatus,
    ] = await Promise.all([
      RawBiometricPunch.countDocuments({}),
      RawBiometricPunch.countDocuments({ processingStatus: 'UNMAPPED' }),
      RawBiometricPunch.countDocuments({ processingStatus: 'QUARANTINED_OWNERSHIP' }),
      BiometricEmployeeMapping.countDocuments({ isActive: true, isArchived: false }),
      BiometricDeviceUser.countDocuments({ isArchived: false, deviceStatus: { $ne: 'REMOVED_FROM_DEVICE' } }),
      BiometricDeviceUser.countDocuments({ isArchived: false, deviceStatus: 'REMOVED_FROM_DEVICE' }),
      BiometricDeviceUser.countDocuments({ isArchived: false, deviceStatus: 'RE_MAPPING_REQUIRED' }),
      BiometricDeviceUser.countDocuments({ isArchived: false, identityReviewRequired: true, deviceStatus: { $ne: 'REMOVED_FROM_DEVICE' } }),
      BiometricSyncRun.countDocuments({ status: 'FAILED' }),
      BiometricShadowDaily.countDocuments({}),
      BiometricShadowDaily.countDocuments({ requiresHrReview: true }),
      BiometricSyncCoverage.find({}).sort({ date: -1 }).limit(21).lean(),
      getBiometricAgentBannerStatus(),
    ]);

    const now = Date.now();
    const agentBySerial = new Map();
    for (const a of activeAgents) {
      const online = !!(a.lastHeartbeatAt && (now - new Date(a.lastHeartbeatAt).getTime()) <= AGENT_ONLINE_THRESHOLD_MS);
      agentBySerial.set(a.deviceSerial, { ...a, online });
    }

    const policy = normalizePolicy(cfg);
    const deviceSummaries = await Promise.all(devices.map(async (d) => {
      const a = agentBySerial.get(d.deviceSerial) || null;
      const agentOnline = !!(a && a.online);
      const rawErr = String(d.deviceConnectionError || (a ? a.lastSyncError : '') || '');
      const isVerifMsgOnly = /(Incomplete punch read|Count mismatch|Partial sync|sync verification pending)/i.test(rawErr);
      const lastCompleteSync = d.lastCompletePunchSyncAt || d.lastSuccessfulSyncAt || null;
      const lastConnAt = d.lastSuccessfulConnectionAt || lastCompleteSync || null;
      const lastAttemptAt = d.lastAttemptedSyncAt || (a ? a.lastHeartbeatAt : null);
      const pollSec = d.pollIntervalSeconds || policy.syncIntervalSeconds || 300;
      const durationSinceSyncSec = lastCompleteSync ? Math.max(0, Math.round((now - new Date(lastCompleteSync).getTime()) / 1000)) : null;
      const syncStale = !lastCompleteSync || (now - new Date(lastCompleteSync).getTime()) > ((pollSec * 2 + 120) * 1000);
      const reachable = d.deviceReachable === true
        ? true
        : (d.deviceReachable === false
            ? (isVerifMsgOnly ? true : false)
            : Boolean(!rawErr && lastConnAt));
      const devErr = reachable ? '' : rawErr;
      const todayIstStr = getIstParts(new Date(now)).dateStr;
      const covToday = coverageRows.find((c) => c.deviceSerial === d.deviceSerial && c.date === todayIstStr) || null;
      const verificationPending = Boolean(
        reachable && (
          d.syncVerificationStatus === 'VERIFICATION_PENDING'
          || isVerifMsgOnly
          || (covToday && covToday.verifiedComplete === false && /incomplete|mismatch/i.test(covToday.incompleteReason || ''))
        )
      );

      let connectivityState = 'NO_ACTIVE_AGENT';
      if (a && !agentOnline) connectivityState = 'WINDOWS_PC_OFFLINE';
      else if (agentOnline && !reachable) connectivityState = 'BIOMETRIC_DEVICE_UNREACHABLE';
      else if (agentOnline && reachable && verificationPending) connectivityState = 'CONNECTED_VERIFICATION_PENDING';
      else if (agentOnline && reachable && lastCompleteSync) connectivityState = 'CONNECTED';
      else if (agentOnline && reachable) connectivityState = 'CONNECTED';
      else if (agentOnline) connectivityState = 'AGENT_ONLINE_PENDING_FIRST_SYNC';

      let manualSyncState = d.manualSyncState || (d.manualSyncRequested ? 'REQUESTED' : 'IDLE');
      let manualSyncMessage = d.manualSyncMessage || '';
      if (manualSyncState === 'REQUESTED' && d.manualSyncRequestedAt && (now - new Date(d.manualSyncRequestedAt).getTime()) > MANUAL_REQUESTED_TIMEOUT_MS) {
        manualSyncState = 'FAILED';
        manualSyncMessage = 'Manual sync timed out awaiting agent response (check PC or machine connection).';
        await BiometricDevice.updateOne(
          { _id: d._id },
          { $set: { manualSyncState: 'FAILED', manualSyncRequested: false, manualSyncMessage, manualSyncCompletedAt: new Date(now) } }
        );
      } else if (manualSyncState === 'SYNCING' && d.manualSyncRequestedAt && (now - new Date(d.manualSyncRequestedAt).getTime()) > MANUAL_SYNCING_TIMEOUT_MS) {
        manualSyncState = 'FAILED';
        manualSyncMessage = 'Sync operation stalled past 180s — reset cleanly; agent will retry automatically.';
        await BiometricDevice.updateOne(
          { _id: d._id },
          { $set: { manualSyncState: 'FAILED', manualSyncRequested: false, currentSyncOperation: 'IDLE', manualSyncMessage, manualSyncCompletedAt: new Date(now) } }
        );
      }

      let nextScheduledSyncAt = null;
      if (agentOnline) {
        if (!reachable || verificationPending) {
          const retryBase = lastAttemptAt ? new Date(lastAttemptAt).getTime() : now;
          nextScheduledSyncAt = new Date(retryBase + Math.min(120, pollSec) * 1000).toISOString();
        } else if (lastCompleteSync) {
          nextScheduledSyncAt = new Date(new Date(lastCompleteSync).getTime() + pollSec * 1000).toISOString();
        }
      }

      return {
        ...d,
        activeAgent: a,
        agentOnline,
        deviceReachable: reachable,
        lastSyncError: devErr,
        syncVerificationStatus: verificationPending ? 'VERIFICATION_PENDING' : (d.syncVerificationStatus || (reachable && !syncStale ? 'VERIFIED_COMPLETE' : 'UNKNOWN')),
        syncVerificationMessage: verificationPending ? String(d.syncVerificationMessage || (isVerifMsgOnly ? rawErr : '') || (covToday && covToday.incompleteReason) || '') : '',
        lastAttemptedSyncAt: lastAttemptAt,
        lastSuccessfulConnectionAt: lastConnAt,
        lastCompletePunchSyncAt: lastCompleteSync,
        durationSinceLastSuccessfulSyncSeconds: durationSinceSyncSec,
        syncStale,
        currentSyncOperation: (manualSyncState === 'SYNCING' || manualSyncState === 'REQUESTED') ? manualSyncState : (d.currentSyncOperation || 'IDLE'),
        connectivityState,
        nextScheduledSyncAt,
        manualSyncState,
        manualSyncMessage,
      };
    }));

    res.json({
      success: true,
      data: {
        settings: cfg,
        policy,
        devices: deviceSummaries,
        connectivity: {
          vpsConnection: bannerStatus.vpsConnection,
          agentConnection: bannerStatus.agentConnection,
          machineConnection: bannerStatus.machineConnection,
          warningMessage: bannerStatus.warningMessage,
          recommendedAction: bannerStatus.recommendedAction,
          pendingSyncEmployeesCount: bannerStatus.pendingSyncEmployeesCount,
          pendingSyncDates: bannerStatus.pendingSyncDates,
        },
        coverageHistory: coverageRows,
        stats: {
          totalRawPunches,
          unmappedPunchesCount,
          quarantinedPunchesCount,
          mappedUsersCount,
          totalDeviceUsers,
          unmappedDeviceUsersCount: Math.max(0, totalDeviceUsers - mappedUsersCount),
          removedUsersCount,
          remappingRequiredCount,
          identityReviewCount,
          failedSyncCount,
          shadowDailyCount,
          hrReviewRequiredCount,
          pendingQueueDepth: activeAgents.reduce((s, a) => s + (a.lastQueueDepth || 0), 0),
          pendingSyncEmployeesCount: bannerStatus.pendingSyncEmployeesCount,
          pendingSyncDatesCount: (bannerStatus.pendingSyncDates || []).length,
        },
        recentRuns: recentRuns.map((r) => ({ ...r, friendlyMessage: friendlySyncMessage(r) })),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * GET /api/biometric/sync-runs
 */
router.get('/sync-runs', restrictTo('super_admin', 'admin', 'hr'), async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const filter = {};
    if (req.query.deviceSerial) filter.deviceSerial = String(req.query.deviceSerial).trim();
    if (req.query.status && req.query.status !== 'ALL') filter.status = String(req.query.status).trim();
    if (req.query.runType && req.query.runType !== 'ALL') filter.runType = String(req.query.runType).trim();

    const [runs, total] = await Promise.all([
      BiometricSyncRun.find(filter).sort({ completedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      BiometricSyncRun.countDocuments(filter),
    ]);
    res.json({
      success: true,
      data: runs.map((r) => ({ ...r, friendlyMessage: friendlySyncMessage(r) })),
      pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * GET /api/biometric/raw-punches
 * Read-only paginated audit browser of immutable raw punches with employee/enroll/date filters.
 */
router.get('/raw-punches', restrictTo('super_admin', 'admin', 'hr'), async (req, res) => {
  try {
    const deviceSerial = String(req.query.deviceSerial || '2404021927').trim();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const mappingFilter = String(req.query.mappingFilter || 'all');
    const search = String(req.query.search || '').trim().toLowerCase();

    const filter = { deviceSerial };
    if (req.query.startDate || req.query.endDate) {
      filter.punchDateIst = {};
      if (req.query.startDate) filter.punchDateIst.$gte = String(req.query.startDate).trim();
      if (req.query.endDate) filter.punchDateIst.$lte = String(req.query.endDate).trim();
    }
    if (req.query.biometricUserId) {
      const bioId = Number(req.query.biometricUserId);
      if (Number.isInteger(bioId) && bioId > 0) filter.biometricUserId = bioId;
    }
    if (mappingFilter === 'mapped') {
      filter.processingStatus = { $in: ['SHADOW_READY', 'APPLIED', 'IMPORTED_HISTORICAL'] };
    } else if (mappingFilter === 'unmapped') {
      filter.processingStatus = 'UNMAPPED';
    } else if (mappingFilter === 'quarantined') {
      filter.processingStatus = 'QUARANTINED_OWNERSHIP';
    }

    const [deviceUsers, employees] = await Promise.all([
      BiometricDeviceUser.find({ deviceSerial }).lean(),
      Employee.find({}).select('fullName employeeCode').lean(),
    ]);
    const devUserMap = new Map(deviceUsers.map((u) => [u.biometricUserId, u.registeredName || '']));
    const empMap = new Map(employees.map((e) => [e._id.toString(), e]));

    if (search) {
      const matchedBioIds = [];
      for (const u of deviceUsers) {
        if ((u.registeredName || '').toLowerCase().includes(search) || String(u.biometricUserId).includes(search)) {
          matchedBioIds.push(u.biometricUserId);
        }
      }
      const matchedEmpIds = employees
        .filter((e) => (e.fullName || '').toLowerCase().includes(search) || (e.employeeCode || '').toLowerCase().includes(search))
        .map((e) => e._id);
      const searchOr = [];
      if (matchedBioIds.length > 0) searchOr.push({ biometricUserId: { $in: matchedBioIds } });
      if (matchedEmpIds.length > 0) searchOr.push({ mappedEmployeeId: { $in: matchedEmpIds } });
      if (/^\d+$/.test(search)) searchOr.push({ biometricUserId: Number(search) });
      if (searchOr.length === 0) {
        return res.json({ success: true, data: [], pagination: { total: 0, page, limit, totalPages: 1 } });
      }
      filter.$or = searchOr;
    }

    const [punches, total] = await Promise.all([
      RawBiometricPunch.find(filter).sort({ punchTimeUtc: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      RawBiometricPunch.countDocuments(filter),
    ]);

    const rows = punches.map((p) => {
      const emp = p.mappedEmployeeId ? empMap.get(p.mappedEmployeeId.toString()) : null;
      return {
        ...p,
        registeredName: devUserMap.get(p.biometricUserId) || '',
        mappedEmployeeName: emp ? emp.fullName : '',
        mappedEmployeeCode: emp ? emp.employeeCode : '',
      };
    });

    res.json({
      success: true,
      data: rows,
      pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/biometric/manual-sync
 * Queues a manual sync request for the Windows agent (signals clearly if PC is offline).
 */
router.post('/manual-sync', restrictTo('super_admin', 'hr'), async (req, res) => {
  try {
    const { deviceSerial = '2404021927', forceFullResync = false } = req.body || {};
    const serial = String(deviceSerial).trim();
    const device = await BiometricDevice.findOne({ deviceSerial: serial, isArchived: false });
    if (!device) {
      return res.status(404).json({ success: false, message: `Device ${serial} is not registered.` });
    }

    const activeAgent = await BiometricAgent.findOne({ deviceSerial: serial, status: 'ACTIVE', isArchived: false }).lean();
    const agentOnline = !!(activeAgent && activeAgent.lastHeartbeatAt && (Date.now() - new Date(activeAgent.lastHeartbeatAt).getTime()) <= AGENT_ONLINE_THRESHOLD_MS);

    device.manualSyncRequested = true;
    device.manualSyncRequestedAt = new Date();
    device.manualSyncRequestedBy = req.user._id;
    device.manualSyncState = 'REQUESTED';
    device.manualSyncCompletedAt = null;
    device.manualSyncMessage = agentOnline
      ? 'Requested — waiting for Windows agent pickup (~15s).'
      : 'Office PC offline — queued for automatic sync on reconnection.';
    if (forceFullResync) device.forceFullResyncRequested = true;
    await device.save();

    await BiometricSyncRun.create({
      deviceSerial: serial,
      agentId: activeAgent ? activeAgent.agentId : '',
      runType: 'MANUAL_SYNC',
      status: 'SUCCESS',
      triggeredBy: req.user.name || req.user.loginId,
      errorMessage: agentOnline
        ? 'Queued manual sync; agent expected to execute within ~15s.'
        : 'Windows Sync Agent is currently offline; request will execute automatically when PC reconnects.',
    });

    res.json({
      success: true,
      data: {
        deviceSerial: serial,
        manualSyncRequested: true,
        manualSyncState: 'REQUESTED',
        forceFullResyncRequested: !!device.forceFullResyncRequested,
        agentOnline,
        message: agentOnline
          ? 'Manual sync requested. Windows Sync Agent will pick it up on the next heartbeat (~15s).'
          : 'Windows PC is currently offline. Manual sync remains queued and will run automatically when agent comes online.',
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * GET /api/biometric/users
 * Returns device directory entries enriched with active employee mappings & unmapped punch stats.
 */
router.get('/users', restrictTo('super_admin', 'admin', 'hr'), async (req, res) => {
  try {
    const deviceSerial = String(req.query.deviceSerial || '2404021927').trim();
    const [device, deviceUsers, activeMappings, punchCounts, mappedEmployees] = await Promise.all([
      BiometricDevice.findOne({ deviceSerial, isArchived: false }).lean(),
      BiometricDeviceUser.find({ deviceSerial, isArchived: false }).sort({ biometricUserId: 1 }).lean(),
      BiometricEmployeeMapping.find({ deviceSerial, isActive: true, isArchived: false }).lean(),
      RawBiometricPunch.aggregate([
        { $match: { deviceSerial } },
        {
          $group: {
            _id: '$biometricUserId',
            totalPunches: { $sum: 1 },
            quarantinedPunches: {
              $sum: { $cond: [{ $eq: ['$processingStatus', 'QUARANTINED_OWNERSHIP'] }, 1, 0] },
            },
            lastPunchUtc: { $max: '$punchTimeUtc' },
          },
        },
      ]),
      Employee.find({}).select('_id status isArchived supersededByEmployeeId employeeCode fullName').lean(),
    ]);

    const empLookupMap = new Map(mappedEmployees.map((e) => [e._id.toString(), e]));

    const mapByBioId = new Map(activeMappings.map((m) => [m.biometricUserId, m]));
    const statsByBioId = new Map(punchCounts.map((s) => [s._id, s]));

    // Include biometricUserIds that punched even if directory sync hasn't seen them yet
    const allIds = new Set([
      ...deviceUsers.map((u) => u.biometricUserId),
      ...activeMappings.map((m) => m.biometricUserId),
      ...punchCounts.map((s) => s._id),
    ]);
    const devById = new Map(deviceUsers.map((u) => [u.biometricUserId, u]));

    const rows = Array.from(allIds).sort((a, b) => a - b).map((bioId) => {
      const du = devById.get(bioId);
      const mp = mapByBioId.get(bioId);
      const st = statsByBioId.get(bioId);
      const devStatus = du ? (du.deviceStatus || 'ACTIVE') : 'ACTIVE';

      let uiStatus = mp ? 'MAPPED' : 'UNMAPPED';
      if (devStatus === 'REMOVED_FROM_DEVICE') uiStatus = 'REMOVED_FROM_DEVICE';
      else if (devStatus === 'RE_MAPPING_REQUIRED') uiStatus = 'RE_MAPPING_REQUIRED';

      return {
        deviceSerial,
        biometricUserId: bioId,
        registeredName: du ? du.registeredName : '',
        previousRegisteredName: du ? (du.previousRegisteredName || '') : '',
        lastNameChangeAt: du ? du.lastNameChangeAt : null,
        enabledOnDevice: du ? du.enabled : null,
        privilege: du ? du.privilege : 0,
        deviceStatus: devStatus,
        uiStatus,
        removedFromDeviceAt: du ? du.removedFromDeviceAt : null,
        reEnrolledAt: du ? du.reEnrolledAt : null,
        identityReviewRequired: Boolean(du && du.identityReviewRequired),
        identityReviewReason: du ? (du.identityReviewReason || '') : '',
        lastSeenOnDeviceAt: du ? du.lastSeenOnDeviceAt : null,
        lastPunchAt: (du && du.lastPunchAt) || (st ? st.lastPunchUtc : null),
        totalPunchesOnVps: st ? st.totalPunches : 0,
        quarantinedPunchesCount: st ? (st.quarantinedPunches || 0) : 0,
        mappingStatus: mp ? 'MAPPED' : 'UNMAPPED',
        mapping: mp ? {
          ...mp,
          mappedEmployeeStatus: empLookupMap.get(String(mp.employeeId))?.status || 'MISSING',
          mappedEmployeeEligible: isCanonicalActiveEmployee(empLookupMap.get(String(mp.employeeId))),
        } : null,
      };
    });

    res.json({
      success: true,
      data: rows,
      meta: {
        lastUserSyncAt: device ? device.lastUserSyncAt : null,
        lastCompleteUserSyncAt: device ? device.lastCompleteUserSyncAt : null,
        lastUserSyncStatus: device ? (device.lastUserSyncStatus || 'NEVER') : 'NEVER',
        lastUserSyncMessage: device ? (device.lastUserSyncMessage || '') : '',
        pendingBulkRemoval: device ? (device.pendingBulkRemoval || { isPending: false }) : { isPending: false },
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/biometric/users/confirm-bulk-removal
 * Confirms an unexpected bulk-removal hold after HR/Super Admin review and closes affected mappings safely.
 */
router.post('/users/confirm-bulk-removal', restrictTo('super_admin', 'hr'), async (req, res) => {
  try {
    const deviceSerial = String((req.body && req.body.deviceSerial) || '2404021927').trim();
    const out = await withDeviceSyncLock(deviceSerial, async () => {
      const device = await BiometricDevice.findOne({ deviceSerial, isArchived: false });
      if (!device || !device.pendingBulkRemoval || !device.pendingBulkRemoval.isPending) {
        return { notFound: true };
      }

      const pendingIds = device.pendingBulkRemoval.missingUserIds || [];
      const snapshotTime = device.pendingBulkRemoval.snapshotAt || new Date();
      const prevCompleteSyncAt = device.lastCompleteUserSyncAt ? new Date(device.lastCompleteUserSyncAt) : null;
      const missingUsers = await BiometricDeviceUser.find({
        deviceSerial,
        biometricUserId: { $in: pendingIds },
        deviceStatus: { $ne: 'REMOVED_FROM_DEVICE' },
        isArchived: false,
      });

      const rec = await reconcileRemovedDeviceUsers({
        deviceSerial,
        missingUsers,
        snapshotTime,
        uncertainWindowStart: prevCompleteSyncAt || snapshotTime,
        actorName: req.user.name || req.user.loginId,
        actorId: req.user._id,
        reason: 'Bulk device deletion confirmed by HR/Super Admin',
      });

      device.lastCompleteUserSyncAt = snapshotTime;
      device.lastUserSyncStatus = 'SUCCESS';
      device.lastUserSyncMessage = `Confirmed bulk removal of ${rec.removedBioIds.length} deleted user(s).`;
      device.pendingBulkRemoval = {
        isPending: false,
        detectedAt: null,
        snapshotAt: null,
        missingUserIds: [],
        missingCount: 0,
        activeUsersBefore: 0,
        expectedUsersCount: 0,
        reason: '',
      };
      await device.save();

      if (rec.removedBioIds.length > 0) {
        await processShadowMode({ deviceSerial, biometricUserIds: rec.removedBioIds });
      }

      auditLog.write({
        action: 'BIOMETRIC_BULK_REMOVAL_CONFIRMED',
        actor: req.user.name || req.user.loginId,
        details: `Confirmed bulk removal on ${deviceSerial}: ${rec.removedBioIds.length} user(s) marked Removed from Device, ${rec.mappingsClosed} mapping(s) closed.`,
        module: 'Biometric',
        ip: getClientIp(req),
      });

      return rec;
    });

    if (out.notFound) {
      return res.status(404).json({ success: false, message: 'No pending bulk removal confirmation found.' });
    }
    res.json({ success: true, data: out });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/biometric/users/dismiss-bulk-removal
 * Dismisses a bulk-removal hold without modifying mappings (e.g. accidental partial machine state).
 */
router.post('/users/dismiss-bulk-removal', restrictTo('super_admin', 'hr'), async (req, res) => {
  try {
    const deviceSerial = String((req.body && req.body.deviceSerial) || '2404021927').trim();
    const device = await BiometricDevice.findOne({ deviceSerial, isArchived: false });
    if (!device || !device.pendingBulkRemoval || !device.pendingBulkRemoval.isPending) {
      return res.status(404).json({ success: false, message: 'No pending bulk removal hold found.' });
    }
    device.pendingBulkRemoval = {
      isPending: false,
      detectedAt: null,
      snapshotAt: null,
      missingUserIds: [],
      missingCount: 0,
      activeUsersBefore: 0,
      expectedUsersCount: 0,
      reason: '',
    };
    device.lastUserSyncStatus = 'INCOMPLETE_SKIPPED';
    device.lastUserSyncMessage = 'Bulk removal alert dismissed; existing mappings preserved.';
    await device.save();

    auditLog.write({
      action: 'BIOMETRIC_BULK_REMOVAL_DISMISSED',
      actor: req.user.name || req.user.loginId,
      details: `Dismissed bulk removal hold on ${deviceSerial}; mappings preserved.`,
      module: 'Biometric',
      ip: getClientIp(req),
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/biometric/users/:biometricUserId/confirm-identity
 * HR / Super Admin confirms a device-side name update still belongs to the currently mapped employee.
 */
router.post('/users/:biometricUserId/confirm-identity', restrictTo('super_admin', 'hr'), async (req, res) => {
  try {
    const bioId = Number(req.params.biometricUserId);
    const deviceSerial = String((req.body && req.body.deviceSerial) || '2404021927').trim();
    if (!Number.isInteger(bioId) || bioId <= 0) {
      return res.status(400).json({ success: false, message: 'Valid biometricUserId is required.' });
    }

    const result = await withDeviceSyncLock(deviceSerial, async () => {
      const du = await BiometricDeviceUser.findOne({ deviceSerial, biometricUserId: bioId, isArchived: false });
      if (!du) return { notFound: true };
      if (du.deviceStatus === 'REMOVED_FROM_DEVICE') {
        return { invalidState: 'Cannot confirm identity for a user currently removed from the device.' };
      }

      const activeMapping = await BiometricEmployeeMapping.findOne({
        deviceSerial,
        biometricUserId: bioId,
        isActive: true,
        isArchived: false,
      });
      if (!activeMapping) {
        return { invalidState: 'No active HR mapping found. Please create a fresh mapping instead.' };
      }

      du.identityReviewRequired = false;
      du.identityReviewReason = '';
      du.ownershipQuarantineAfterUtc = null;
      du.deviceStatus = 'ACTIVE';
      await du.save();

      auditLog.write({
        action: 'BIOMETRIC_USER_IDENTITY_CONFIRMED',
        actor: req.user.name || req.user.loginId,
        details: `Confirmed device Enroll ID ${bioId} ("${du.registeredName}") belongs to [${activeMapping.employeeCode || ''}] ${activeMapping.employeeName}.`,
        module: 'Biometric',
        ip: getClientIp(req),
      });

      const shadowSummary = await processShadowMode({ deviceSerial, biometricUserIds: [bioId] });
      return { user: du, shadowSummary };
    });

    if (result.notFound) return res.status(404).json({ success: false, message: 'Biometric device user not found.' });
    if (result.invalidState) return res.status(400).json({ success: false, message: result.invalidState });
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * GET /api/biometric/mappings & /api/biometric/mappings/history
 */
router.get('/mappings', restrictTo('super_admin', 'admin', 'hr'), async (req, res) => {
  try {
    const filter = { isArchived: false };
    if (req.query.deviceSerial) filter.deviceSerial = String(req.query.deviceSerial).trim();
    if (req.query.activeOnly !== 'false') filter.isActive = true;
    const mappings = await BiometricEmployeeMapping.find(filter).sort({ biometricUserId: 1, effectiveFrom: -1 }).lean();
    res.json({ success: true, data: mappings });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/mappings/history', restrictTo('super_admin', 'admin', 'hr'), async (req, res) => {
  try {
    const filter = { isArchived: false };
    if (req.query.deviceSerial) filter.deviceSerial = String(req.query.deviceSerial).trim();
    if (req.query.biometricUserId) filter.biometricUserId = Number(req.query.biometricUserId);
    const history = await BiometricEmployeeMapping.find(filter).sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: history });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/biometric/mappings
 * Creates a device-scoped employee mapping with effective date & duplicate protection.
 */
router.post('/mappings', restrictTo('super_admin', 'hr'), async (req, res) => {
  try {
    const {
      deviceSerial = '2404021927',
      biometricUserId,
      employeeId,
      effectiveFrom,
    } = req.body || {};

    const bioId = Number(biometricUserId);
    const serial = String(deviceSerial).trim();
    if (!Number.isInteger(bioId) || bioId <= 0 || !employeeId || !mongoose.isValidObjectId(employeeId)) {
      return res.status(400).json({ success: false, message: 'Valid deviceSerial, biometricUserId, and employeeId are required.' });
    }

    const emp = await Employee.findOne({ _id: employeeId, isArchived: { $ne: true }, supersededByEmployeeId: null });
    if (!emp) {
      return res.status(404).json({ success: false, message: 'Active Employee record not found.' });
    }
    if (!isCanonicalActiveEmployee(emp)) {
      return res.status(400).json({
        success: false,
        message: `Cannot map biometric ID to "${emp.fullName}" (${emp.employeeCode}) because employee status is "${emp.status}". Only active employees can be mapped.`,
      });
    }

    const effDate = effectiveFrom ? new Date(effectiveFrom) : new Date();
    if (Number.isNaN(effDate.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid effectiveFrom date.' });
    }

    const out = await withDeviceSyncLock(serial, async () => {
      const devUser = await BiometricDeviceUser.findOne({ deviceSerial: serial, biometricUserId: bioId, isArchived: false });
      if (devUser && devUser.deviceStatus === 'REMOVED_FROM_DEVICE') {
        return {
          status: 400,
          message: `Enrollment ID ${bioId} is currently marked Removed from Device. Re-enroll the staff member on the biometric machine and sync first.`,
        };
      }

      const mapping = await BiometricEmployeeMapping.create({
        deviceSerial: serial,
        biometricUserId: bioId,
        employeeId: emp._id,
        employeeCode: emp.employeeCode || '',
        employeeName: emp.fullName || '',
        isActive: true,
        effectiveFrom: effDate,
        createdBy: req.user._id,
        createdByName: req.user.name || req.user.loginId || '',
        isArchived: false,
      });

      if (devUser) {
        devUser.deviceStatus = 'ACTIVE';
        devUser.identityReviewRequired = false;
        devUser.identityReviewReason = '';
        devUser.ownershipQuarantineAfterUtc = null;
        await devUser.save();
      }

      auditLog.write({
        action: 'BIOMETRIC_USER_MAP',
        actor: req.user.name || req.user.loginId,
        details: `Mapped (${serial}, ID ${bioId}) -> [${emp.employeeCode || ''}] ${emp.fullName} effective ${effDate.toISOString()}`,
        module: 'Biometric',
        ip: getClientIp(req),
      });

      const shadowSummary = await processShadowMode({ deviceSerial: serial, biometricUserIds: [bioId] });
      return { status: 201, data: mapping, shadowSummary };
    });

    if (out.status !== 201) {
      return res.status(out.status).json({ success: false, message: out.message });
    }
    res.status(201).json({ success: true, data: out.data, shadowSummary: out.shadowSummary });
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'Duplicate active mapping: either this biometric ID or this employee is already actively mapped on this device.',
      });
    }
    res.status(400).json({ success: false, message: err.message });
  }
});

/**
 * PATCH /api/biometric/mappings/:id
 * Updates an existing active mapping cleanly with confirmation & audit history:
 * closes the prior mapping with effectiveTo=effDate and opens the replacement mapping with effectiveFrom=effDate,
 * so historical punches strictly retain their original mapping assignment.
 */
router.patch('/mappings/:id', restrictTo('super_admin', 'hr'), async (req, res) => {
  try {
    const { employeeId, effectiveFrom, reason = 'Mapping updated by HR' } = req.body || {};
    if (!employeeId || !mongoose.isValidObjectId(employeeId)) {
      return res.status(400).json({ success: false, message: 'Valid replacement employeeId is required.' });
    }
    const existing = await BiometricEmployeeMapping.findOne({ _id: req.params.id, isActive: true, isArchived: false });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Active mapping not found.' });
    }
    const emp = await Employee.findOne({ _id: employeeId, isArchived: { $ne: true }, supersededByEmployeeId: null });
    if (!emp) {
      return res.status(404).json({ success: false, message: 'Active Employee record not found.' });
    }
    if (!isCanonicalActiveEmployee(emp)) {
      return res.status(400).json({
        success: false,
        message: `Cannot re-map biometric ID to "${emp.fullName}" (${emp.employeeCode}) because employee status is "${emp.status}".`,
      });
    }

    const effDate = effectiveFrom ? new Date(effectiveFrom) : new Date();
    if (Number.isNaN(effDate.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid effectiveFrom timestamp.' });
    }

    // Check target employee is not already mapped to a different biometric ID on this device
    const conflict = await BiometricEmployeeMapping.findOne({
      deviceSerial: existing.deviceSerial,
      employeeId: emp._id,
      isActive: true,
      isArchived: false,
      _id: { $ne: existing._id },
    });
    if (conflict) {
      return res.status(409).json({
        success: false,
        message: `Employee ${emp.fullName} is already mapped to Biometric ID ${conflict.biometricUserId} on this device.`,
      });
    }

    existing.isActive = false;
    existing.effectiveTo = effDate;
    existing.updatedBy = req.user._id;
    existing.unmappedReason = `${String(reason).trim().slice(0, 200)} -> reassigned to ${emp.fullName}`;
    await existing.save();

    const replacement = await BiometricEmployeeMapping.create({
      deviceSerial: existing.deviceSerial,
      biometricUserId: existing.biometricUserId,
      employeeId: emp._id,
      employeeCode: emp.employeeCode || '',
      employeeName: emp.fullName || '',
      isActive: true,
      effectiveFrom: effDate,
      createdBy: req.user._id,
      createdByName: req.user.name || req.user.loginId || '',
      isArchived: false,
    });

    auditLog.write({
      action: 'BIOMETRIC_USER_REMAP',
      actor: req.user.name || req.user.loginId,
      details: `Re-mapped (${existing.deviceSerial}, ID ${existing.biometricUserId}) from ${existing.employeeName} -> ${emp.fullName} effective ${effDate.toISOString()}. Reason: ${reason}`,
      module: 'Biometric',
      ip: getClientIp(req),
    });

    // Clear any pending identity review on the device user since HR explicitly re-mapped it
    await BiometricDeviceUser.updateOne(
      { deviceSerial: existing.deviceSerial, biometricUserId: existing.biometricUserId, isArchived: false },
      {
        $set: {
          deviceStatus: 'ACTIVE',
          identityReviewRequired: false,
          identityReviewReason: '',
          ownershipQuarantineAfterUtc: null,
        },
      }
    );

    // Only process shadow records cleanly against effective ranges (old punches retain prior mapping)
    const shadowSummary = await processShadowMode({ deviceSerial: existing.deviceSerial, biometricUserIds: [existing.biometricUserId] });
    res.json({ success: true, data: replacement, previousMapping: existing, shadowSummary });
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ success: false, message: 'Conflicting active mapping on this device.' });
    }
    res.status(400).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/biometric/mappings/:id/unmap
 * Closes active mapping cleanly while preserving mapping history with effectiveTo timestamp.
 */
router.post('/mappings/:id/unmap', restrictTo('super_admin', 'hr'), async (req, res) => {
  try {
    const { reason = 'Unmapped by HR', effectiveTo } = req.body || {};
    const endDate = effectiveTo ? new Date(effectiveTo) : new Date();
    const mapping = await BiometricEmployeeMapping.findOneAndUpdate(
      { _id: req.params.id, isActive: true, isArchived: false },
      {
        $set: {
          isActive: false,
          effectiveTo: Number.isNaN(endDate.getTime()) ? new Date() : endDate,
          updatedBy: req.user._id,
          unmappedReason: String(reason).trim().slice(0, 300),
        },
      },
      { returnDocument: 'after' }
    );

    if (!mapping) {
      return res.status(404).json({ success: false, message: 'Active mapping not found.' });
    }

    auditLog.write({
      action: 'BIOMETRIC_USER_UNMAP',
      actor: req.user.name || req.user.loginId,
      details: `Unmapped (${mapping.deviceSerial}, ID ${mapping.biometricUserId}) from ${mapping.employeeName}. Reason: ${mapping.unmappedReason}`,
      module: 'Biometric',
      ip: getClientIp(req),
    });

    res.json({ success: true, data: mapping });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/biometric/reprocess
 * Safely reprocesses mapped raw punches inside the device lock after identity or employment reconciliation.
 */
router.post('/reprocess', restrictTo('super_admin', 'hr'), async (req, res) => {
  try {
    const deviceSerial = String((req.body && req.body.deviceSerial) || '2404021927').trim();
    const rawIds = Array.isArray(req.body?.biometricUserIds)
      ? req.body.biometricUserIds.map((x) => Number(x)).filter(Number.isInteger)
      : null;

    const summary = await withDeviceSyncLock(deviceSerial, async () => {
      const ids = rawIds && rawIds.length > 0
        ? rawIds
        : await BiometricEmployeeMapping.distinct('biometricUserId', { deviceSerial, isArchived: false });
      return processShadowMode({ deviceSerial, biometricUserIds: ids });
    });

    auditLog.write({
      action: 'BIOMETRIC_REPROCESS',
      actor: req.user.name || req.user.loginId,
      details: `Reprocessed biometric punches for ${deviceSerial} (${JSON.stringify(summary)})`,
      module: 'Biometric',
      ip: getClientIp(req),
    });

    res.json({ success: true, summary });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

function hhmmToMinutes(hhmm) {
  if (!hhmm || !/^\d{2}:\d{2}/.test(String(hhmm))) return null;
  const [h, m] = String(hhmm).slice(0, 5).split(':').map(Number);
  return h * 60 + m;
}

/**
 * GET /api/biometric/shadow-attendance
 */
router.get('/shadow-attendance', restrictTo('super_admin', 'admin', 'hr'), async (req, res) => {
  try {
    const deviceSerial = String(req.query.deviceSerial || '2404021927').trim();
    const filter = { deviceSerial };
    if (req.query.date) filter.date = String(req.query.date).trim();
    else if (req.query.startDate || req.query.endDate) {
      filter.date = {};
      if (req.query.startDate) filter.date.$gte = String(req.query.startDate).trim();
      if (req.query.endDate) filter.date.$lte = String(req.query.endDate).trim();
    }
    if (req.query.month) filter.month = String(req.query.month).trim();
    if (req.query.employeeId && mongoose.isValidObjectId(req.query.employeeId)) {
      filter.employeeId = req.query.employeeId;
    }

    const Att = getGenericModel('attendance_records');
    const [shadowRows, existingAtts, unmappedCount] = await Promise.all([
      BiometricShadowDaily.find(filter).sort({ date: -1, employeeName: 1 }).limit(500).lean(),
      Att.find({
        ...(typeof filter.date === 'string' ? { date: filter.date } : (filter.date ? { date: filter.date } : {})),
        isArchived: { $ne: true },
      }).lean(),
      RawBiometricPunch.countDocuments({
        deviceSerial,
        processingStatus: 'UNMAPPED',
        ...(typeof filter.date === 'string' ? { punchDateIst: filter.date } : (filter.date ? { punchDateIst: filter.date } : {})),
      }),
    ]);

    const attByEmpDate = new Map(existingAtts.map((a) => [`${String(a.employeeId || '')}|${a.date}`, a]));

    const enriched = shadowRows.map((row) => {
      const existing = attByEmpDate.get(`${String(row.employeeId)}|${row.date}`) || null;
      const isSinglePunch = !row.lastPunchIst || row.classification === 'MISSING_CHECKOUT' || row.classification === 'CHECKED_IN';
      const bioInMin = hhmmToMinutes(row.firstPunchIst);
      const bioOutMin = hhmmToMinutes(row.lastPunchIst);
      const exInMin = existing ? hhmmToMinutes(existing.checkInAt) : null;
      const exOutMin = existing ? hhmmToMinutes(existing.checkOutAt) : null;
      const checkInDiffMin = bioInMin !== null && exInMin !== null ? bioInMin - exInMin : null;
      const checkOutDiffMin = bioOutMin !== null && exOutMin !== null ? bioOutMin - exOutMin : null;
      const hasDiscrepancy =
        !existing ||
        isSinglePunch ||
        row.hasHrManualOverride ||
        (checkInDiffMin !== null && Math.abs(checkInDiffMin) >= 5) ||
        (checkOutDiffMin !== null && Math.abs(checkOutDiffMin) >= 5) ||
        existing.status === 'absent';

      return {
        ...row,
        existingCheckInAt: existing ? (existing.checkInAt || '') : '',
        existingCheckOutAt: existing ? (existing.checkOutAt || '') : '',
        existingAttendanceStatus: existing ? (existing.status || '') : 'MISSING_IN_EXISTING',
        existingAttendanceSource: existing ? (existing.source || '') : '',
        hasHrManualOverride: !!(existing && (existing.isManualOverride || existing.source === 'hr_correction')),
        isSinglePunch,
        checkInDiffMin,
        checkOutDiffMin,
        hasDiscrepancy,
      };
    });

    res.json({
      success: true,
      data: enriched,
      meta: { unmappedPunchesInRange: unmappedCount },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * GET /api/biometric/historical/preview
 */
router.get('/historical/preview', restrictTo('super_admin', 'admin', 'hr'), async (req, res) => {
  try {
    const deviceSerial = String(req.query.deviceSerial || '2404021927').trim();
    const startDate = req.query.startDate ? String(req.query.startDate).trim() : '';
    const endDate = req.query.endDate ? String(req.query.endDate).trim() : '';
    const preview = await buildHistoricalImportPreview({ deviceSerial, startDate, endDate });
    res.json({ success: true, data: preview });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/biometric/historical/apply
 * Protected while shadowModeOnly === true (Phase 3C/3E guard: never alters production attendance without approval).
 */
router.post('/historical/apply', restrictTo('super_admin', 'hr'), async (req, res) => {
  try {
    const cfg = await getOrInitGlobalConfig();
    if (cfg.shadowModeOnly) {
      return res.status(409).json({
        success: false,
        code: 'BIOMETRIC_SHADOW_MODE_ACTIVE',
        message: 'Biometric integration is currently in shadow mode. Historical apply is disabled until Phase 3E/3G production activation approval.',
      });
    }
    res.status(501).json({ success: false, message: 'Historical apply execution unlocks in Phase 3E after shadow verification.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ============================================================================
// PART 3: SUPER ADMIN AGENT LIFECYCLE, CREDENTIALS & DEVICE REGISTRATION
// ============================================================================

router.get('/devices', restrictTo('super_admin', 'admin', 'hr'), async (req, res) => {
  try {
    const devices = await BiometricDevice.find({ isArchived: false }).sort({ createdAt: 1 }).lean();
    res.json({ success: true, data: devices });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/devices', restrictTo('super_admin'), async (req, res) => {
  try {
    const {
      deviceSerial,
      brand = 'Secureye',
      model = 'S-B8CB',
      softwareVersion = 'WS450C1 ST v2.00',
      firmware = 'EASY A1',
      deviceIp = '192.168.29.11',
      devicePort = 5005,
      capacityEstimate = 100000,
    } = req.body || {};

    if (!deviceSerial || !String(deviceSerial).trim()) {
      return res.status(400).json({ success: false, message: 'deviceSerial is required.' });
    }
    const serial = String(deviceSerial).trim();
    const doc = await BiometricDevice.findOneAndUpdate(
      { deviceSerial: serial },
      {
        $set: {
          brand,
          model,
          softwareVersion,
          firmware,
          deviceIp: String(deviceIp).trim(),
          devicePort: Number(devicePort) || 5005,
          capacityEstimate: Number(capacityEstimate) || 100000,
          isArchived: false,
          registeredBy: req.user._id,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    auditLog.write({
      action: 'BIOMETRIC_DEVICE_UPSERT',
      actor: req.user.name || req.user.loginId,
      details: `Registered/updated biometric device ${serial} (${brand} ${model} @ ${deviceIp}:${devicePort})`,
      module: 'Biometric',
      ip: getClientIp(req),
    });

    res.status(201).json({ success: true, data: doc });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.get('/agents', restrictTo('super_admin'), async (req, res) => {
  try {
    const filter = { isArchived: false };
    if (req.query.deviceSerial) filter.deviceSerial = String(req.query.deviceSerial).trim();
    const agents = await BiometricAgent.find(filter).sort({ activatedAt: -1 }).lean();
    const now = Date.now();
    const enriched = agents.map((a) => ({
      ...a,
      online: a.status === 'ACTIVE' && !!(a.lastHeartbeatAt && (now - new Date(a.lastHeartbeatAt).getTime()) <= AGENT_ONLINE_THRESHOLD_MS),
    }));
    res.json({ success: true, data: enriched });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/agents/provisioning-token', restrictTo('super_admin'), async (req, res) => {
  try {
    const {
      deviceSerial = '2404021927',
      purpose = 'INITIAL',
      ttlMinutes = 15,
      notes = '',
    } = req.body || {};

    const serial = String(deviceSerial).trim();
    if (!['INITIAL', 'REPLACEMENT', 'ROTATE'].includes(purpose)) {
      return res.status(400).json({ success: false, message: 'purpose must be INITIAL, REPLACEMENT, or ROTATE.' });
    }

    const boundedTtl = Math.min(60, Math.max(5, Number(ttlMinutes) || 15));
    const rawToken = 'LENSTALK_PROV_' + crypto.randomBytes(18).toString('hex');
    const expiresAt = new Date(Date.now() + boundedTtl * 60 * 1000);

    await BiometricProvisioningToken.create({
      tokenHash: hashToken(rawToken),
      deviceSerial: serial,
      purpose,
      issuedBy: req.user._id,
      issuedByName: req.user.name || req.user.loginId || 'Super Admin',
      expiresAt,
      notes: String(notes).slice(0, 300),
    });

    auditLog.write({
      action: 'BIOMETRIC_TOKEN_ISSUE',
      actor: req.user.name || req.user.loginId,
      details: `Issued 15-min ${purpose} provisioning token for device ${serial} (token value NOT logged)`,
      module: 'Biometric',
      ip: getClientIp(req),
    });

    // Return plaintext token once so Super Admin can paste it into Setup Wizard on Windows PC
    res.status(201).json({
      success: true,
      data: {
        provisioningToken: rawToken,
        deviceSerial: serial,
        purpose,
        expiresAt: expiresAt.toISOString(),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/agents/:agentId/revoke', restrictTo('super_admin'), async (req, res) => {
  try {
    const { reason = 'Revoked by Super Admin' } = req.body || {};
    const agent = await BiometricAgent.findOneAndUpdate(
      { agentId: req.params.agentId, status: 'ACTIVE', isArchived: false },
      {
        $set: {
          status: 'REVOKED',
          revokedAt: new Date(),
          revokedBy: req.user._id,
          revokedReason: String(reason).trim().slice(0, 300),
        },
      },
      { returnDocument: 'after' }
    );

    if (!agent) {
      return res.status(404).json({ success: false, message: 'Active agent not found.' });
    }

    auditLog.write({
      action: 'BIOMETRIC_AGENT_REVOKE',
      actor: req.user.name || req.user.loginId,
      details: `Revoked agent ${agent.agentId} (${agent.agentLabel}) for device ${agent.deviceSerial}. Reason: ${agent.revokedReason}`,
      module: 'Biometric',
      ip: getClientIp(req),
    });

    res.json({ success: true, data: agent });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/agents/:agentId/rotate', restrictTo('super_admin'), async (req, res) => {
  try {
    const agent = await BiometricAgent.findOne({ agentId: req.params.agentId, status: 'ACTIVE', isArchived: false });
    if (!agent) {
      return res.status(404).json({ success: false, message: 'Active agent not found.' });
    }

    const rawToken = 'LENSTALK_ROT_' + crypto.randomBytes(18).toString('hex');
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    await BiometricProvisioningToken.create({
      tokenHash: hashToken(rawToken),
      deviceSerial: agent.deviceSerial,
      purpose: 'ROTATE',
      issuedBy: req.user._id,
      issuedByName: req.user.name || req.user.loginId || 'Super Admin',
      expiresAt,
      notes: `Credential rotation initiated for ${agent.agentId}`,
    });

    auditLog.write({
      action: 'BIOMETRIC_AGENT_ROTATE_INIT',
      actor: req.user.name || req.user.loginId,
      details: `Issued credential rotation token for agent ${agent.agentId} (device ${agent.deviceSerial}). Previous key stays valid up to 15m until new secret activates and revokes prior agent.`,
      module: 'Biometric',
      ip: getClientIp(req),
    });

    res.json({
      success: true,
      data: {
        provisioningToken: rawToken,
        deviceSerial: agent.deviceSerial,
        purpose: 'ROTATE',
        expiresAt: expiresAt.toISOString(),
        instruction: 'Run Setup Option [4] or LenstalkBiometricSyncAgent.exe --activate on the target PC with this token to issue a new key and revoke the old one cleanly.',
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/audit-logs', restrictTo('super_admin', 'admin'), async (req, res) => {
  try {
    const AuditLog = getGenericModel('lenstalk_audit_logs_v1');
    const logs = await AuditLog.find({ module: 'Biometric' }).sort({ createdAt: -1 }).limit(150).lean();
    res.json({ success: true, data: logs });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * GET /api/biometric/policy
 * Returns configurable attendance & sync policy defaults cleanly.
 */
router.get('/policy', restrictTo('super_admin', 'admin', 'hr'), async (req, res) => {
  try {
    const cfg = await getOrInitGlobalConfig();
    res.json({
      success: true,
      data: {
        ...normalizePolicy(cfg),
        shadowModeOnly: cfg.shadowModeOnly !== false,
        biometricAttendanceEnabled: cfg.biometricAttendanceEnabled === true,
        biometricActivatedAt: cfg.biometricActivatedAt || null,
        biometricActivationCutoffUtc: cfg.biometricActivationCutoffUtc || null,
        biometricActivationCutoffIst: cfg.biometricActivationCutoffIst || '',
        policyVersion: cfg.policyVersion || 1,
        policyEffectiveFromDateIst: cfg.policyEffectiveFromDateIst || '',
        policyHistory: Array.isArray(cfg.policyHistory) ? cfg.policyHistory : [],
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * GET /api/biometric/policy/affected-preview
 * Read-only preview of post-cutoff biometric Half Day records eligible for 420-min policy reclassification.
 */
router.get('/policy/affected-preview', restrictTo('super_admin', 'hr'), async (req, res) => {
  try {
    const cfg = await getOrInitGlobalConfig();
    const minMinutes = Number(req.query.minMinutes || cfg.fullDayMinutes || 420);
    const maxMinutes = Number(req.query.maxMinutes || 480);
    const sinceDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.sinceDate || ''))
      ? String(req.query.sinceDate)
      : (cfg.biometricActivationCutoffIst ? String(cfg.biometricActivationCutoffIst).slice(0, 10) : '2026-12-14');

    const Att = getGenericModel('attendance_records');
    const Salary = getGenericModel('salary_slips');
    const Perf = getGenericModel('employee_performance');

    const [attRows, slips, perfs] = await Promise.all([
      Att.find({ date: { $gte: sinceDate }, isArchived: { $ne: true } }).sort({ date: 1, employeeName: 1 }).lean(),
      Salary.find({ isArchived: { $ne: true } }).select('employeeId month status payDate').lean(),
      Perf.find({ isArchived: { $ne: true } }).select('employeeId month attendanceScore totalScore').lean(),
    ]);

    const paidSlips = new Set(slips.filter((s) => s.status === 'paid').map((s) => `${String(s.employeeId || '')}|${String(s.month || '')}`));
    const unpaidSlips = slips.filter((s) => s.status !== 'paid').map((s) => ({ employeeId: String(s.employeeId || ''), month: s.month, status: s.status }));

    const eligible = [];
    const skippedProtected = [];
    for (const r of attRows) {
      let mins = Number(r.elapsedMinutes || 0);
      if (!mins && r.checkInAt && r.checkOutAt && /^\d{1,2}:\d{2}/.test(r.checkInAt) && /^\d{1,2}:\d{2}/.test(r.checkOutAt)) {
        const [ih, im] = r.checkInAt.split(':').map(Number);
        const [oh, om] = r.checkOutAt.split(':').map(Number);
        let d = (oh * 60 + om) - (ih * 60 + im);
        if (d < 0) d += 1440;
        mins = d;
      }
      if (mins < minMinutes || mins >= maxMinutes) continue;

      const ym = String(r.date || '').slice(0, 7);
      const hasPaidSlip = paidSlips.has(`${String(r.employeeId || '')}|${ym}`);
      const reasons = [];
      if (r.status !== 'half_day') reasons.push(`status=${r.status} (not half_day)`);
      if (r.source !== 'biometric') reasons.push(`source=${r.source}`);
      if (r.isManualOverride === true) reasons.push('HR manual override');
      if (r.isFinalized === true) reasons.push('attendance finalized');
      if (hasPaidSlip) reasons.push('finalized/paid salary slip');

      const entry = {
        _id: r._id,
        date: r.date,
        employeeId: r.employeeId,
        employeeCode: r.employeeCode,
        employeeName: r.employeeName,
        checkInAt: r.checkInAt,
        checkOutAt: r.checkOutAt,
        elapsedMinutes: mins,
        status: r.status,
        source: r.source,
      };
      if (reasons.length === 0) eligible.push(entry);
      else skippedProtected.push({ ...entry, skipReasons: reasons });
    }

    res.json({
      success: true,
      data: {
        sinceDate,
        minMinutes,
        maxMinutes,
        eligibleCount: eligible.length,
        skippedCount: skippedProtected.length,
        eligible,
        skippedProtected,
        unpaidSlipsFlagged: unpaidSlips,
        savedPerformanceFlagged: perfs.map((p) => ({ employeeId: String(p.employeeId || ''), month: p.month })),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/biometric/activate-production
 * Super Admin ONLY: switches from Shadow Mode to Phase 3G Live Biometric Attendance
 * using an explicit IST cutoff timestamp (never overwrites or imports historical records).
 */
router.post('/activate-production', restrictTo('super_admin'), async (req, res) => {
  try {
    const [activeDeviceCount, activeMappingCount] = await Promise.all([
      BiometricDevice.countDocuments({ status: 'ACTIVE', isArchived: false }),
      BiometricEmployeeMapping.countDocuments({ isActive: true, isArchived: false }),
    ]);

    if (activeDeviceCount === 0) {
      return res.status(400).json({ success: false, message: 'Cannot activate Phase 3G: no active biometric device registered.' });
    }
    if (activeMappingCount === 0) {
      return res.status(400).json({ success: false, message: 'Cannot activate Phase 3G: no active employee mappings exist.' });
    }

    const now = new Date();
    const cutoffInput = req.body && req.body.cutoffTimestampUtc ? new Date(req.body.cutoffTimestampUtc) : now;
    if (Number.isNaN(cutoffInput.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid cutoffTimestampUtc.' });
    }
    const cutoffIstParts = toIstParts(cutoffInput);
    const cutoffIstIso = `${cutoffIstParts.dateStr}T${cutoffIstParts.timeStr}:00+05:30`;

    const cfg = await getOrInitGlobalConfig();
    cfg.shadowModeOnly = false;
    cfg.biometricAttendanceEnabled = true;
    cfg.biometricActivatedAt = now;
    cfg.biometricActivatedBy = req.user._id;
    cfg.biometricActivatedByName = req.user.name || req.user.loginId || 'Super Admin';
    cfg.biometricActivationCutoffUtc = cutoffInput;
    cfg.biometricActivationCutoffIst = cutoffIstIso;
    cfg.updatedBy = req.user._id;
    await cfg.save();

    auditLog.write({
      action: 'BIOMETRIC_PHASE3G_ACTIVATED',
      actor: req.user.name || req.user.loginId,
      details: `Activated Phase 3G official biometric attendance (shadowModeOnly=false, biometricAttendanceEnabled=true) with IST cutoff ${cutoffIstIso}. Historical attendance preserved.`,
      module: 'Biometric',
      ip: getClientIp(req),
    });

    res.json({
      success: true,
      data: {
        ...normalizePolicy(cfg),
        shadowModeOnly: false,
        biometricAttendanceEnabled: true,
        biometricActivatedAt: cfg.biometricActivatedAt,
        biometricActivationCutoffUtc: cfg.biometricActivationCutoffUtc,
        biometricActivationCutoffIst: cfg.biometricActivationCutoffIst,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * PATCH /api/biometric/policy
 * Super Admin ONLY: updates FILO & sync thresholds with effective-date & version safeguard.
 * Scopes automatic recalculation strictly to `>= effectiveFromDateIst` (defaults to today IST)
 * so past attendance records are never unintentionally altered.
 */
router.patch('/policy', restrictTo('super_admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const cfg = await getOrInitGlobalConfig();
    const todayIst = toIstParts(new Date()).dateStr;

    const standardWorkingMinutes = body.standardWorkingMinutes !== undefined
      ? Number(body.standardWorkingMinutes)
      : (cfg.standardWorkingMinutes ?? 480);
    const fullDayMinutes = body.fullDayMinutes !== undefined ? Number(body.fullDayMinutes) : cfg.fullDayMinutes;
    const halfDayMinutes = body.halfDayMinutes !== undefined ? Number(body.halfDayMinutes) : cfg.halfDayMinutes;
    const minCheckoutGapMinutes = body.minCheckoutGapMinutes !== undefined ? Number(body.minCheckoutGapMinutes) : cfg.minCheckoutGapMinutes;
    const debounceMinutes = body.debounceMinutes !== undefined ? Number(body.debounceMinutes) : cfg.debounceMinutes;
    const syncIntervalSeconds = body.syncIntervalSeconds !== undefined ? Number(body.syncIntervalSeconds) : cfg.syncIntervalSeconds;
    const heartbeatIntervalSeconds = body.heartbeatIntervalSeconds !== undefined ? Number(body.heartbeatIntervalSeconds) : cfg.heartbeatIntervalSeconds;
    const dashboardRefreshSeconds = body.dashboardRefreshSeconds !== undefined ? Number(body.dashboardRefreshSeconds) : cfg.dashboardRefreshSeconds;
    const timezone = body.timezone !== undefined ? String(body.timezone).trim() : cfg.timezone;
    const requestedEffectiveDate = body.effectiveFromDateIst !== undefined ? String(body.effectiveFromDateIst).trim() : '';
    const effectiveFromDateIst = requestedEffectiveDate || todayIst;

    if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFromDateIst)) {
      return res.status(400).json({ success: false, message: 'effectiveFromDateIst must be YYYY-MM-DD.' });
    }
    if (!Number.isFinite(halfDayMinutes) || halfDayMinutes < 30 || halfDayMinutes > 720) {
      return res.status(400).json({ success: false, message: 'halfDayMinutes must be between 30 and 720 minutes.' });
    }
    if (!Number.isFinite(fullDayMinutes) || fullDayMinutes < halfDayMinutes || fullDayMinutes > 960) {
      return res.status(400).json({ success: false, message: 'fullDayMinutes must be >= halfDayMinutes and <= 960 minutes.' });
    }
    if (!Number.isFinite(standardWorkingMinutes) || standardWorkingMinutes < fullDayMinutes || standardWorkingMinutes > 960) {
      return res.status(400).json({ success: false, message: 'standardWorkingMinutes must be >= fullDayMinutes and <= 960 minutes.' });
    }
    if (!Number.isFinite(minCheckoutGapMinutes) || minCheckoutGapMinutes < 0 || minCheckoutGapMinutes > 240) {
      return res.status(400).json({ success: false, message: 'minCheckoutGapMinutes must be between 0 and 240 minutes.' });
    }
    if (!Number.isFinite(debounceMinutes) || debounceMinutes < 0 || debounceMinutes > 30) {
      return res.status(400).json({ success: false, message: 'debounceMinutes must be between 0 and 30 minutes.' });
    }
    if (!Number.isFinite(syncIntervalSeconds) || syncIntervalSeconds < 60 || syncIntervalSeconds > 3600) {
      return res.status(400).json({ success: false, message: 'syncIntervalSeconds must be between 60 and 3600 seconds.' });
    }
    if (!Number.isFinite(heartbeatIntervalSeconds) || heartbeatIntervalSeconds < 10 || heartbeatIntervalSeconds > 120) {
      return res.status(400).json({ success: false, message: 'heartbeatIntervalSeconds must be between 10 and 120 seconds.' });
    }
    if (!Number.isFinite(dashboardRefreshSeconds) || dashboardRefreshSeconds < 5 || dashboardRefreshSeconds > 300) {
      return res.status(400).json({ success: false, message: 'dashboardRefreshSeconds must be between 5 and 300 seconds.' });
    }

    const history = Array.isArray(cfg.policyHistory) ? [...cfg.policyHistory] : [];
    if (history.length === 0) {
      history.push({
        version: 1,
        effectiveFromDateIst: (cfg.biometricActivationCutoffIst || '2026-12-14').slice(0, 10),
        standardWorkingMinutes: cfg.standardWorkingMinutes ?? 480,
        fullDayMinutes: cfg.fullDayMinutes ?? 480,
        halfDayMinutes: cfg.halfDayMinutes ?? 240,
        minCheckoutGapMinutes: cfg.minCheckoutGapMinutes ?? 30,
        debounceMinutes: cfg.debounceMinutes ?? 2,
        updatedAt: cfg.updatedAt || new Date(),
        updatedByName: 'System Baseline',
        note: 'Initial baseline policy before versioned update',
      });
    }

    const nextVersion = Math.max(...history.map((h) => Number(h.version || 0)), Number(cfg.policyVersion || 1)) + 1;
    history.push({
      version: nextVersion,
      effectiveFromDateIst,
      standardWorkingMinutes,
      fullDayMinutes,
      halfDayMinutes,
      minCheckoutGapMinutes,
      debounceMinutes,
      updatedAt: new Date(),
      updatedByName: req.user.name || req.user.loginId || 'Super Admin',
      note: String(body.policyNote || `Updated Present threshold to ${fullDayMinutes}m (Standard ${standardWorkingMinutes}m)`).slice(0, 300),
    });

    cfg.standardWorkingMinutes = standardWorkingMinutes;
    cfg.fullDayMinutes = fullDayMinutes;
    cfg.halfDayMinutes = halfDayMinutes;
    cfg.minCheckoutGapMinutes = minCheckoutGapMinutes;
    cfg.debounceMinutes = debounceMinutes;
    cfg.syncIntervalSeconds = syncIntervalSeconds;
    cfg.heartbeatIntervalSeconds = heartbeatIntervalSeconds;
    cfg.dashboardRefreshSeconds = dashboardRefreshSeconds;
    cfg.timezone = timezone || 'Asia/Kolkata';
    cfg.policyVersion = nextVersion;
    cfg.policyEffectiveFromDateIst = effectiveFromDateIst;
    cfg.policyHistory = history;
    cfg.updatedBy = req.user._id;
    await cfg.save();

    // Sync poll & heartbeat cadence onto active devices so running Windows agents auto-adopt without reinstall
    await BiometricDevice.updateMany(
      { isArchived: false },
      { $set: { pollIntervalSeconds: syncIntervalSeconds, heartbeatIntervalSeconds } }
    );

    const devices = await BiometricDevice.find({ isArchived: false }).lean();
    let recalculatedDays = 0;
    for (const d of devices) {
      const recalc = await recalculateShadowAttendanceForDevice({
        deviceSerial: d.deviceSerial,
        effectiveFromDateIst,
      });
      recalculatedDays += recalc.shadowDaysUpdated || 0;
    }

    auditLog.write({
      action: 'BIOMETRIC_POLICY_UPDATE',
      actor: req.user.name || req.user.loginId,
      details: `Updated policy v${nextVersion} (effective ${effectiveFromDateIst}): standard=${standardWorkingMinutes}m, present=${fullDayMinutes}m, half=${halfDayMinutes}m, gap=${minCheckoutGapMinutes}m, debounce=${debounceMinutes}m, sync=${syncIntervalSeconds}s, refresh=${dashboardRefreshSeconds}s (recalculated ${recalculatedDays} day(s) >= ${effectiveFromDateIst})`,
      module: 'Biometric',
      ip: getClientIp(req),
    });

    res.json({
      success: true,
      data: {
        ...normalizePolicy(cfg),
        shadowModeOnly: cfg.shadowModeOnly !== false,
        biometricAttendanceEnabled: cfg.biometricAttendanceEnabled === true,
        policyVersion: cfg.policyVersion,
        policyEffectiveFromDateIst: cfg.policyEffectiveFromDateIst,
        policyHistory: cfg.policyHistory,
        recalculatedDays,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
