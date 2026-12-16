/**
 * Lenstalk OS — Daily Attendance Automation, Absence Reconciliation & Reporting Service
 *
 * Timezone: Asia/Kolkata (+05:30)
 * - Automatic absence marking runs daily at 7:00 PM IST (19:00).
 * - Never marks dates prior to `autoAbsentActivationDateIst` absent retroactively.
 * - Excludes inactive/archived/superseded employees, approved leaves, holidays, weekly offs (Sundays),
 *   any employee with an existing attendance record, or any raw biometric punch on that date.
 * - Uses in-process concurrency guard and idempotent DB checks; recovers missed runs cleanly on restart.
 */
const mongoose = require('mongoose');
const auditLog = require('../../middleware/auditLogger');
const getModel = require('../generic/generic.model');
const Employee = require('../employees/employee.model');
const {
  BiometricConfigSettings,
  BiometricDevice,
  BiometricAgent,
  BiometricDeviceUser,
  BiometricEmployeeMapping,
  BiometricSyncCoverage,
  RawBiometricPunch,
} = require('../biometric/biometric.models');
const { isCanonicalActiveEmployee } = require('../employees/employee.eligibility');

const IST_OFFSET_MS = 330 * 60 * 1000;
const AGENT_ONLINE_THRESHOLD_MS = 90 * 1000;
const MANUAL_REQUESTED_STALE_MS = 90 * 1000;
const MANUAL_SYNCING_STALE_MS = 180 * 1000;

let activeAutoAbsentPromise = null;

function getCutoffUtcForDate(dateStr, cutoffHour = 19, cutoffMin = 0) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, cutoffHour, cutoffMin, 0, 0) - IST_OFFSET_MS);
}

function formatIstDateTimeShort(dt) {
  if (!dt) return 'Never';
  const d = dt instanceof Date ? dt : new Date(dt);
  if (Number.isNaN(d.getTime())) return 'Never';
  const p = getIstParts(d);
  return `${p.dateStr} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} IST`;
}

function formatDurationSeconds(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  if (sec < 60) return `${Math.round(sec)}s`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return `${hrs}h ${remMins}m`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

function getIstParts(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const shifted = new Date(d.getTime() + IST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const dayOfWeek = shifted.getUTCDay(); // 0 = Sunday
  return {
    dateStr: `${year}-${month}-${day}`,
    monthStr: `${year}-${month}`,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
    dayOfWeek,
  };
}

function addDaysToDateStr(dateStr, deltaDays) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function enumerateDateRange(fromDate, toDate, maxDays = 180) {
  const out = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) return out;
  if (fromDate > toDate) return out;
  let cur = fromDate;
  while (cur <= toDate && out.length < maxDays) {
    out.push(cur);
    cur = addDaysToDateStr(cur, 1);
  }
  return out;
}

function parseMinutesFromHHMM(hhmm) {
  if (!hhmm || !/^\d{1,2}:\d{2}/.test(String(hhmm))) return null;
  const [h, m] = String(hhmm).split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

function computeDurationMinutes(checkInAt, checkOutAt, storedElapsed) {
  if (Number.isFinite(Number(storedElapsed)) && Number(storedElapsed) > 0) {
    return Number(storedElapsed);
  }
  const inMin = parseMinutesFromHHMM(checkInAt);
  const outMin = parseMinutesFromHHMM(checkOutAt);
  if (inMin === null || outMin === null) return 0;
  let diff = outMin - inMin;
  if (diff < 0) diff += 1440;
  return diff > 0 ? diff : 0;
}

function formatDurationLabel(mins) {
  if (!Number.isFinite(mins) || mins <= 0) return '—';
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

async function ensureAutoAbsentConfig() {
  const todayIst = getIstParts(new Date()).dateStr;
  let cfg = await BiometricConfigSettings.findOne({ key: 'global' });
  if (!cfg) {
    cfg = await BiometricConfigSettings.create({
      key: 'global',
      autoAbsentEnabled: true,
      autoAbsentCutoffHourIst: 19,
      autoAbsentCutoffMinuteIst: 0,
      autoAbsentActivationDateIst: todayIst,
    });
  } else if (!cfg.autoAbsentActivationDateIst) {
    cfg.autoAbsentActivationDateIst = todayIst;
    if (cfg.autoAbsentEnabled === undefined) cfg.autoAbsentEnabled = true;
    if (!Number.isFinite(cfg.autoAbsentCutoffHourIst)) cfg.autoAbsentCutoffHourIst = 19;
    if (!Number.isFinite(cfg.autoAbsentCutoffMinuteIst)) cfg.autoAbsentCutoffMinuteIst = 0;
    await cfg.save();
  }
  return cfg;
}

function didEmployeeJoinOnOrBefore(emp, dateStr) {
  if (!emp || !emp.joiningDate) return true;
  const joinIst = getIstParts(emp.joiningDate).dateStr;
  return joinIst <= dateStr;
}

function doesEmployeeOverlapRange(emp, fromDate, toDate) {
  if (!emp) return false;
  const joinIst = emp.joiningDate ? getIstParts(emp.joiningDate).dateStr : '1970-01-01';
  if (joinIst > toDate) return false;
  if (emp.status === 'active' && !emp.isArchived && !emp.supersededByEmployeeId) return true;
  const exitDate = emp.deactivatedAt || emp.archivedAt || null;
  if (!exitDate) return true;
  const exitIst = getIstParts(exitDate).dateStr;
  return exitIst >= fromDate;
}

function isApprovedLeaveCoveringDate(leave, emp, dateStr) {
  if (!leave || leave.isArchived === true || leave.status !== 'approved') return false;
  const from = String(leave.fromDate || '').slice(0, 10);
  const to = String(leave.toDate || leave.fromDate || '').slice(0, 10);
  if (!from || from > dateStr || to < dateStr) return false;
  const empIdStr = String(emp._id);
  const userIdStr = emp.userId ? String(emp.userId) : '';
  const leaveEmpId = String(leave.employeeId || '');
  const leaveUserId = String(leave.userId || '');
  if (leaveEmpId && leaveEmpId === empIdStr) return true;
  if (userIdStr && (leaveEmpId === userIdStr || leaveUserId === userIdStr)) return true;
  return false;
}

/**
 * Checks whether a given IST date has verified complete biometric sync coverage at or after its 7 PM IST cutoff.
 * A live agent heartbeat or empty queue alone NEVER qualifies if machine sync did not cover cutoff or was interrupted.
 */
async function verifyDateSyncCompleteness(dateStr, { cfg: providedCfg, now = new Date(), devices: providedDevices, activeAgents: providedAgents, coverages: providedCovs } = {}) {
  const cfg = providedCfg || await ensureAutoAbsentConfig();
  const [devices, activeAgents, coverages] = await Promise.all([
    providedDevices ? Promise.resolve(providedDevices) : BiometricDevice.find({ status: 'ACTIVE', isArchived: false }).lean(),
    providedAgents ? Promise.resolve(providedAgents) : BiometricAgent.find({ status: 'ACTIVE', isArchived: false }).lean(),
    providedCovs
      ? Promise.resolve(providedCovs)
      : BiometricSyncCoverage.find({ date: dateStr }).lean(),
  ]);

  if (devices.length === 0) {
    if (!cfg.biometricAttendanceEnabled) {
      return { verified: true, state: 'MANUAL_MODE', reason: 'Manual attendance mode active' };
    }
    return { verified: false, state: 'NO_ACTIVE_DEVICE', reason: 'No active biometric device registered — synchronization unverified', requiresHrReview: false };
  }

  const cutoffHour = Number.isFinite(Number(cfg.autoAbsentCutoffHourIst)) ? Number(cfg.autoAbsentCutoffHourIst) : 19;
  const cutoffMin = Number.isFinite(Number(cfg.autoAbsentCutoffMinuteIst)) ? Number(cfg.autoAbsentCutoffMinuteIst) : 0;
  const cutoffUtc = getCutoffUtcForDate(dateStr, cutoffHour, cutoffMin);

  const agentBySerial = new Map(activeAgents.map((a) => [a.deviceSerial, a]));
  const covBySerial = new Map(coverages.filter((c) => c.date === dateStr).map((c) => [c.deviceSerial, c]));

  for (const d of devices) {
    const agent = agentBySerial.get(d.deviceSerial) || null;
    const cov = covBySerial.get(d.deviceSerial) || null;

    if (agent && Number(agent.lastQueueDepth) > 0) {
      return {
        verified: false,
        state: 'PENDING_UPLOADS',
        reason: `${agent.lastQueueDepth} punch(es) still queued in office PC offline buffer`,
        requiresHrReview: false,
      };
    }

    if (cov) {
      if (cov.requiresHrReview || cov.verifiedComplete === false) {
        return {
          verified: false,
          state: 'INCOMPLETE_DEVICE_DATA',
          reason: cov.incompleteReason || `Incomplete or truncated biometric data on ${dateStr} — HR verification required`,
          requiresHrReview: Boolean(cov.requiresHrReview),
        };
      }
      if (cov.verifiedComplete === true && cov.coveredAfterCutoff === true) {
        continue;
      }
      return {
        verified: false,
        state: 'NOT_COVERED_PAST_CUTOFF',
        reason: cov.incompleteReason || `No verified complete machine sync covering ${String(cutoffHour).padStart(2, '0')}:${String(cutoffMin).padStart(2, '0')} IST on ${dateStr}`,
        requiresHrReview: false,
      };
    }

    // Backward-compatible device-level completeness check when no BiometricSyncCoverage doc exists yet
    const effectiveCompleteSyncAt = d.lastCompletePunchSyncAt || d.lastSuccessfulSyncAt;
    if (!effectiveCompleteSyncAt) {
      return {
        verified: false,
        state: 'NEVER_SYNCED',
        reason: 'Biometric machine has never completed a full punch synchronization',
        requiresHrReview: false,
      };
    }

    if (new Date(effectiveCompleteSyncAt).getTime() < cutoffUtc.getTime()) {
      const online = Boolean(agent && agent.lastHeartbeatAt && (now.getTime() - new Date(agent.lastHeartbeatAt).getTime()) <= AGENT_ONLINE_THRESHOLD_MS);
      const errDetail = d.deviceConnectionError || (agent && agent.lastSyncError) || (!online ? 'Office PC offline' : 'Machine sync pending');
      return {
        verified: false,
        state: !online ? 'WINDOWS_PC_OFFLINE' : ((d.deviceReachable === false || (agent && agent.lastSyncError)) ? 'BIOMETRIC_DEVICE_UNREACHABLE' : 'BEFORE_CUTOFF_ONLY'),
        reason: `Last complete sync (${formatIstDateTimeShort(effectiveCompleteSyncAt)}) is before ${String(cutoffHour).padStart(2, '0')}:${String(cutoffMin).padStart(2, '0')} IST cutoff on ${dateStr} (${errDetail})`,
        requiresHrReview: false,
      };
    }

    if (d.deviceMemoryStartIst && d.deviceMemoryStartIst > dateStr) {
      return {
        verified: false,
        state: 'DEVICE_MEMORY_TRUNCATED',
        reason: `Biometric device logs start at ${d.deviceMemoryStartIst}, after ${dateStr} — HR review required`,
        requiresHrReview: true,
      };
    }
    if (d.lastTelemetry && d.lastTelemetry.capacityWarning === true && !d.lastCompleteSyncCoverageFromIst) {
      return {
        verified: false,
        state: 'DEVICE_CAPACITY_WARNING',
        reason: 'Device storage warning active without verified log coverage — HR review required',
        requiresHrReview: true,
      };
    }
  }

  return { verified: true, state: 'VERIFIED_COMPLETE', reason: 'Verified complete synchronization covering cutoff' };
}

/**
 * Records date-wise biometric sync coverage from a device poll/upload report.
 * Only marks dates as verifiedComplete + coveredAfterCutoff when full non-truncated device read & queue flush succeed.
 */
async function recordSyncCoverageFromAgent({
  deviceSerial,
  agentId = '',
  completedAt = new Date(),
  deviceCoverageStartIst = '',
  deviceCoverageEndIst = '',
  deviceClockIst = '',
  isCompletePunchSync,
  retrievedLogsCount = 0,
  punchReadEndCode = null,
  queueDepthAfter = 0,
  capacityWarning = false,
  failed = false,
  incompleteReason = '',
} = {}) {
  if (!deviceSerial) return { coveredDates: [], incompleteDates: [] };

  const cfg = await ensureAutoAbsentConfig();
  const istCompleted = getIstParts(completedAt);
  const cutoffHour = Number.isFinite(Number(cfg.autoAbsentCutoffHourIst)) ? Number(cfg.autoAbsentCutoffHourIst) : 19;
  const cutoffMin = Number.isFinite(Number(cfg.autoAbsentCutoffMinuteIst)) ? Number(cfg.autoAbsentCutoffMinuteIst) : 0;

  const isLegacyUnspecified = (isCompletePunchSync === undefined || isCompletePunchSync === null);
  const endCodeNum = punchReadEndCode !== undefined && punchReadEndCode !== null ? Number(punchReadEndCode) : null;
  const endCodeOk = endCodeNum === null || endCodeNum === -7 || endCodeNum === -8;
  const cleanQueue = Number(queueDepthAfter || 0) === 0;
  const verifiedRead = !failed && cleanQueue && (isLegacyUnspecified ? true : (isCompletePunchSync === true && endCodeOk));

  const activationFloor = cfg.autoAbsentActivationDateIst || (cfg.biometricActivationCutoffIst ? String(cfg.biometricActivationCutoffIst).slice(0, 10) : istCompleted.dateStr);
  const windowFloor = addDaysToDateStr(istCompleted.dateStr, -45);
  const rangeStart = activationFloor > windowFloor ? activationFloor : windowFloor;
  const dates = enumerateDateRange(rangeStart, istCompleted.dateStr, 60);

  const coveredDates = [];
  const incompleteDates = [];

  if (!verifiedRead) {
    // Only flag today (or unverified pending_sync days) as incomplete without overwriting already-verified historical dates
    const targetReason = incompleteReason || (!cleanQueue
      ? `Pending ${queueDepthAfter} queued punch(es) on Windows PC`
      : (!endCodeOk ? `Interrupted SDK log read (code ${endCodeNum})` : 'Biometric device synchronization incomplete'));

    const existing = await BiometricSyncCoverage.findOne({ deviceSerial, date: istCompleted.dateStr }).lean();
    if (!existing || !existing.coveredAfterCutoff) {
      await BiometricSyncCoverage.updateOne(
        { deviceSerial, date: istCompleted.dateStr },
        {
          $set: {
            verifiedComplete: false,
            coveredAfterCutoff: false,
            lastAttemptedAt: completedAt,
            incompleteReason: String(targetReason).slice(0, 300),
            requiresHrReview: Boolean(!isLegacyUnspecified && isCompletePunchSync === false),
            agentId,
          },
        },
        { upsert: true }
      );
    }
    incompleteDates.push(istCompleted.dateStr);
    return { coveredDates, incompleteDates };
  }

  // Verified complete read & empty queue -> compute date-by-date coverage
  const cleanCovFrom = /^\d{4}-\d{2}-\d{2}/.test(String(deviceCoverageStartIst || '')) ? String(deviceCoverageStartIst).slice(0, 10) : '';
  const cleanCovTo = /^\d{4}-\d{2}-\d{2}/.test(String(deviceCoverageEndIst || '')) ? String(deviceCoverageEndIst).slice(0, 10) : istCompleted.dateStr;

  for (const dStr of dates) {
    const existing = await BiometricSyncCoverage.findOne({ deviceSerial, date: dStr }).lean();
    // Never overwrite a previously verified complete post-cutoff date
    if (existing && existing.verifiedComplete && existing.coveredAfterCutoff) {
      coveredDates.push(dStr);
      continue;
    }

    const memTruncated = Boolean((cleanCovFrom && cleanCovFrom > dStr) || (capacityWarning && !cleanCovFrom && dStr < istCompleted.dateStr));
    if (memTruncated) {
      await BiometricSyncCoverage.updateOne(
        { deviceSerial, date: dStr },
        {
          $set: {
            verifiedComplete: false,
            coveredAfterCutoff: false,
            lastAttemptedAt: completedAt,
            earliestPunchIst: cleanCovFrom,
            latestPunchIst: cleanCovTo,
            deviceClockIst: String(deviceClockIst || ''),
            punchesObservedCount: Number(retrievedLogsCount) || 0,
            incompleteReason: `Device memory starts at ${cleanCovFrom || 'later date'} (logs deleted/overwritten before syncing ${dStr}) — HR review required`,
            requiresHrReview: true,
            agentId,
          },
        },
        { upsert: true }
      );
      incompleteDates.push(dStr);
      continue;
    }

    const cutoffUtc = getCutoffUtcForDate(dStr, cutoffHour, cutoffMin);
    const coveredAfterCutoff = completedAt.getTime() >= cutoffUtc.getTime();
    await BiometricSyncCoverage.updateOne(
      { deviceSerial, date: dStr },
      {
        $set: {
          verifiedComplete: true,
          coveredAfterCutoff,
          verifiedAt: completedAt,
          lastAttemptedAt: completedAt,
          earliestPunchIst: cleanCovFrom,
          latestPunchIst: cleanCovTo,
          deviceClockIst: String(deviceClockIst || ''),
          punchesObservedCount: Number(retrievedLogsCount) || 0,
          incompleteReason: coveredAfterCutoff ? '' : `Synced before ${String(cutoffHour).padStart(2, '0')}:${String(cutoffMin).padStart(2, '0')} IST cutoff`,
          requiresHrReview: false,
          agentId,
        },
      },
      { upsert: true }
    );
    if (coveredAfterCutoff) coveredDates.push(dStr);
  }

  return { coveredDates, incompleteDates };
}

/**
 * Reconciles any open `pending_sync` attendance records on dates where complete sync coverage has now been verified
 * (or flags them for HR review when device log history is incomplete/truncated).
 */
async function reconcilePendingSyncForCoveredDates(deviceSerial, now = new Date()) {
  const Att = getModel('attendance_records');
  const Leaves = getModel('leave_requests');
  const Holidays = getModel('lenstalk_holidays_v1');

  const cfg = await ensureAutoAbsentConfig();
  const istNow = getIstParts(now);
  const cutoffHour = Number.isFinite(Number(cfg.autoAbsentCutoffHourIst)) ? Number(cfg.autoAbsentCutoffHourIst) : 19;
  const cutoffMin = Number.isFinite(Number(cfg.autoAbsentCutoffMinuteIst)) ? Number(cfg.autoAbsentCutoffMinuteIst) : 0;
  const cutoffTotalMins = cutoffHour * 60 + cutoffMin;

  const pendingRecs = await Att.find({
    $or: [{ status: 'pending_sync' }, { source: 'pending_sync' }],
    isArchived: { $ne: true },
    isManualOverride: { $ne: true },
    isFinalized: { $ne: true },
  }).lean();

  if (pendingRecs.length === 0) return { resolvedAbsent: 0, flaggedReview: 0, skipped: 0 };

  const uniqueDates = Array.from(new Set(pendingRecs.map((r) => String(r.date || '').slice(0, 10)).filter(Boolean)));
  const [devices, activeAgents, coverages, approvedLeaves, holidays, rawPunches, activeMappings] = await Promise.all([
    BiometricDevice.find({ status: 'ACTIVE', isArchived: false }).lean(),
    BiometricAgent.find({ status: 'ACTIVE', isArchived: false }).lean(),
    BiometricSyncCoverage.find({ date: { $in: uniqueDates } }).lean(),
    Leaves.find({ status: 'approved', isArchived: { $ne: true } }).lean(),
    Holidays.find({ date: { $in: uniqueDates }, isArchived: { $ne: true } }).lean(),
    RawBiometricPunch.find({ punchDateIst: { $in: uniqueDates } }).select('biometricUserId mappedEmployeeId deviceSerial punchDateIst').lean(),
    BiometricEmployeeMapping.find({ isActive: true, isArchived: false }).lean(),
  ]);

  const holidayMap = new Map(holidays.map((h) => [h.date, h]));
  const activeMapByBioId = new Map(activeMappings.map((m) => [`${m.deviceSerial}|${m.biometricUserId}`, String(m.employeeId)]));
  const punchesByDateEmp = new Map();
  for (const p of rawPunches) {
    const empId = p.mappedEmployeeId ? String(p.mappedEmployeeId) : activeMapByBioId.get(`${p.deviceSerial}|${p.biometricUserId}`);
    if (empId) {
      const k = `${p.punchDateIst}|${empId}`;
      punchesByDateEmp.set(k, (punchesByDateEmp.get(k) || 0) + 1);
    }
  }

  let resolvedAbsent = 0;
  let flaggedReview = 0;
  let skipped = 0;
  const completedSet = new Set(Array.isArray(cfg.autoAbsentCompletedDates) ? cfg.autoAbsentCompletedDates : []);

  for (const dStr of uniqueDates) {
    if (dStr > istNow.dateStr) continue;
    const isPastOrAtCutoff = dStr < istNow.dateStr || (dStr === istNow.dateStr && istNow.minutesOfDay >= cutoffTotalMins);
    const comp = await verifyDateSyncCompleteness(dStr, { cfg, now, devices, activeAgents, coverages });
    const recsOnDate = pendingRecs.filter((r) => String(r.date).slice(0, 10) === dStr);

    if (!comp.verified) {
      if (comp.requiresHrReview) {
        for (const r of recsOnDate) {
          await Att.updateOne(
            { _id: r._id },
            { $set: { requiresHrReview: true, remarks: String(comp.reason || 'Incomplete historical device data — HR review required').slice(0, 300) } }
          );
          flaggedReview++;
        }
      } else {
        skipped += recsOnDate.length;
      }
      continue;
    }

    if (!isPastOrAtCutoff) {
      skipped += recsOnDate.length;
      continue;
    }

    const dayIst = getIstParts(new Date(`${dStr}T06:00:00Z`)).dayOfWeek;
    const holiday = holidayMap.get(dStr) || null;

    for (const r of recsOnDate) {
      const empIdStr = String(r.employeeId || '');
      if (r.checkInAt) {
        skipped++;
        continue;
      }
      if ((punchesByDateEmp.get(`${dStr}|${empIdStr}`) || 0) > 0) {
        // Punches exist; processor handles reconciliation (do not mark absent)
        skipped++;
        continue;
      }
      if (dayIst === 0 || holiday || approvedLeaves.some((l) => isApprovedLeaveCoveringDate(l, { _id: empIdStr, userId: r.userId }, dStr))) {
        await Att.updateOne(
          { _id: r._id },
          {
            $set: {
              isArchived: true,
              archivedAt: now,
              remarks: `Cleared pending_sync (${holiday ? holiday.name : dayIst === 0 ? 'Sunday Weekly Off' : 'Approved Leave'})`,
            },
          }
        );
        continue;
      }

      const histEntry = {
        editedAt: now.toISOString(),
        editedBy: 'system',
        editedByName: 'Sync Coverage Verification',
        editedByRole: 'system',
        reason: `Verified complete biometric sync confirmed zero punches on ${dStr}`,
        previousStatus: 'pending_sync',
        newStatus: 'absent',
        previousCheckInAt: '',
        newCheckInAt: '',
        previousCheckOutAt: '',
        newCheckOutAt: '',
      };

      await Att.updateOne(
        { _id: r._id },
        {
          $set: {
            status: 'absent',
            source: 'auto_absent',
            requiresHrReview: false,
            previousPendingSync: true,
            pendingSyncResolvedAt: now,
            pendingSyncReason: '',
            autoAbsentMarkedAt: now,
            remarks: `System auto-marked absent after verified complete sync confirmed no punches (${dStr})`,
          },
          $push: { correctionHistory: histEntry },
        }
      );
      resolvedAbsent++;
    }
    completedSet.add(dStr);
  }

  if (resolvedAbsent > 0 || completedSet.size !== (cfg.autoAbsentCompletedDates || []).length) {
    await BiometricConfigSettings.updateOne(
      { key: 'global' },
      { $set: { autoAbsentCompletedDates: Array.from(completedSet).sort().slice(-45) } }
    );
  }
  if (resolvedAbsent > 0) {
    auditLog.write({
      action: 'ATTENDANCE_PENDING_SYNC_RESOLVED',
      actor: 'biometric-sync-reconciler',
      details: `Reconciled ${resolvedAbsent} unresolved Pending Sync record(s) after verified complete sync (device ${deviceSerial}).`,
      module: 'HR',
      ip: 'system',
    });
  }

  return { resolvedAbsent, flaggedReview, skipped };
}

/**
 * Concurrency-protected idempotent auto-absent marker for a specific IST date (YYYY-MM-DD).
 * Verifies complete biometric sync coverage after cutoff before marking Absent; otherwise marks Pending Sync.
 */
async function runAutoMarkAbsentsForDate(dateStr, options = {}) {
  const execute = async () => {
    const {
      triggeredBy = 'system-scheduler',
      actorUserId = null,
      respectCutoffForToday = false,
      eligibleEmployeeFilterIds = null,
      now = new Date(),
    } = options;

    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) {
      return { skipped: true, reason: 'Invalid date format', date: dateStr, createdCount: 0, pendingSyncCount: 0, created: [] };
    }

    const cfg = await ensureAutoAbsentConfig();
    const istNow = getIstParts(now);
    const cutoffHour = Number.isFinite(Number(cfg.autoAbsentCutoffHourIst)) ? Number(cfg.autoAbsentCutoffHourIst) : 19;
    const cutoffMin = Number.isFinite(Number(cfg.autoAbsentCutoffMinuteIst)) ? Number(cfg.autoAbsentCutoffMinuteIst) : 0;
    const cutoffTotalMins = cutoffHour * 60 + cutoffMin;

    if (dateStr > istNow.dateStr) {
      return { skipped: true, reason: 'Future date skipped', date: dateStr, createdCount: 0, pendingSyncCount: 0, created: [] };
    }

    if (respectCutoffForToday && dateStr === istNow.dateStr && istNow.minutesOfDay < cutoffTotalMins) {
      return {
        skipped: true,
        reason: `Before ${String(cutoffHour).padStart(2, '0')}:${String(cutoffMin).padStart(2, '0')} IST cutoff`,
        date: dateStr,
        createdCount: 0,
        pendingSyncCount: 0,
        created: [],
      };
    }

    const dayIst = getIstParts(new Date(`${dateStr}T06:00:00Z`)).dayOfWeek;
    if (dayIst === 0) {
      return { skipped: true, reason: 'Weekly off (Sunday)', date: dateStr, createdCount: 0, pendingSyncCount: 0, created: [] };
    }

    const Holidays = getModel('lenstalk_holidays_v1');
    const holiday = await Holidays.findOne({ date: dateStr, isArchived: { $ne: true } }).lean();
    if (holiday) {
      return { skipped: true, reason: `Holiday: ${holiday.name}`, date: dateStr, createdCount: 0, pendingSyncCount: 0, created: [] };
    }

    const Att = getModel('attendance_records');
    const Leaves = getModel('leave_requests');

    const empQuery = { status: 'active', isArchived: { $ne: true }, supersededByEmployeeId: null };
    if (Array.isArray(eligibleEmployeeFilterIds) && eligibleEmployeeFilterIds.length > 0) {
      empQuery._id = { $in: eligibleEmployeeFilterIds };
    }

    const [activeEmps, existingAtts, approvedLeaves, activeMappings, datePunches, devices, activeAgents, coverages, devUsersWithReview] = await Promise.all([
      Employee.find(empQuery).lean(),
      Att.find({ date: { $regex: `^${dateStr}` }, isArchived: { $ne: true } }).lean(),
      Leaves.find({ status: 'approved', isArchived: { $ne: true } }).lean(),
      BiometricEmployeeMapping.find({ isActive: true, isArchived: false }).lean(),
      RawBiometricPunch.find({ punchDateIst: dateStr }).select('biometricUserId mappedEmployeeId deviceSerial processingStatus').lean(),
      BiometricDevice.find({ status: 'ACTIVE', isArchived: false }).lean(),
      BiometricAgent.find({ status: 'ACTIVE', isArchived: false }).lean(),
      BiometricSyncCoverage.find({ date: dateStr }).lean(),
      BiometricDeviceUser.find({ identityReviewRequired: true, isArchived: false }).select('biometricUserId').lean(),
    ]);

    const syncCheck = await verifyDateSyncCompleteness(dateStr, { cfg, now, devices, activeAgents, coverages });
    const hasUnmappedOrQuarantinedPunchesOnDate = datePunches.some((p) => ['UNMAPPED', 'QUARANTINED_OWNERSHIP'].includes(p.processingStatus));
    const reviewBioIds = new Set(devUsersWithReview.map((u) => u.biometricUserId));
    const empMappingMap = new Map(activeMappings.map((m) => [String(m.employeeId), m]));

    const attByEmpOrUser = new Map();
    for (const a of existingAtts) {
      if (a.employeeId) attByEmpOrUser.set(String(a.employeeId), a);
      if (a.userId) attByEmpOrUser.set(String(a.userId), a);
    }

    // Build set of employees who have ANY raw biometric punch on this date
    const activeMapByBioId = new Map(activeMappings.map((m) => [`${m.deviceSerial}|${m.biometricUserId}`, String(m.employeeId)]));
    const punchedEmpIds = new Set();
    for (const p of datePunches) {
      if (p.mappedEmployeeId) punchedEmpIds.add(String(p.mappedEmployeeId));
      const mapped = activeMapByBioId.get(`${p.deviceSerial}|${p.biometricUserId}`);
      if (mapped) punchedEmpIds.add(mapped);
    }

    const created = [];
    let pendingSyncCount = 0;
    let skippedExisting = 0;
    let skippedLeave = 0;
    let skippedPunch = 0;
    let skippedNotJoined = 0;

    for (const emp of activeEmps) {
      if (!isCanonicalActiveEmployee(emp)) continue;
      if (!didEmployeeJoinOnOrBefore(emp, dateStr)) {
        skippedNotJoined++;
        continue;
      }

      const empIdStr = String(emp._id);
      const userIdStr = emp.userId ? String(emp.userId) : '';
      const existingRec = attByEmpOrUser.get(empIdStr) || (userIdStr ? attByEmpOrUser.get(userIdStr) : null);

      if (punchedEmpIds.has(empIdStr)) {
        skippedPunch++;
        continue;
      }
      if (approvedLeaves.some((l) => isApprovedLeaveCoveringDate(l, emp, dateStr))) {
        skippedLeave++;
        continue;
      }

      // Determine whether this employee can be safely finalized as Absent OR must be held as Pending Sync
      const empMapping = empMappingMap.get(empIdStr) || null;
      const empIdentityUncertain = Boolean(
        (empMapping && reviewBioIds.has(empMapping.biometricUserId)) ||
        (!empMapping && hasUnmappedOrQuarantinedPunchesOnDate)
      );

      const usePendingSync = !syncCheck.verified || empIdentityUncertain;
      const reasonText = !syncCheck.verified
        ? syncCheck.reason
        : 'Unresolved biometric mapping or quarantined punch requires HR verification before marking absent';

      if (existingRec) {
        // Never overwrite a valid check-in, HR manual correction, or finalized attendance!
        if (existingRec.checkInAt || existingRec.isManualOverride || existingRec.isFinalized) {
          skippedExisting++;
          continue;
        }
        // If employee had a pending_sync record and sync has now verified zero punches cleanly, resolve to Absent
        if ((existingRec.status === 'pending_sync' || existingRec.source === 'pending_sync') && !usePendingSync) {
          await Att.updateOne(
            { _id: existingRec._id },
            {
              $set: {
                status: 'absent',
                source: 'auto_absent',
                requiresHrReview: false,
                previousPendingSync: true,
                pendingSyncResolvedAt: now,
                pendingSyncReason: '',
                autoAbsentMarkedAt: now,
                remarks: `System auto-marked absent after ${String(cutoffHour).padStart(2, '0')}:${String(cutoffMin).padStart(2, '0')} IST — verified complete sync confirmed no punch`,
              },
              $push: {
                correctionHistory: {
                  editedAt: now.toISOString(),
                  editedBy: 'system',
                  editedByName: 'Sync Coverage Verification',
                  editedByRole: 'system',
                  reason: `Resolved Pending Sync to Absent after verified complete sync on ${dateStr}`,
                  previousStatus: 'pending_sync',
                  newStatus: 'absent',
                  previousCheckInAt: '',
                  newCheckInAt: '',
                  previousCheckOutAt: '',
                  newCheckOutAt: '',
                },
              },
            }
          );
          created.push(existingRec);
        } else {
          if (existingRec.status === 'pending_sync') pendingSyncCount++;
          skippedExisting++;
        }
        continue;
      }

      const targetUserId = userIdStr || '';
      const doc = new Att({
        userId: targetUserId,
        employeeId: empIdStr,
        employeeName: emp.fullName || '',
        employeeCode: emp.employeeCode || '',
        date: dateStr,
        month: dateStr.slice(0, 7),
        status: usePendingSync ? 'pending_sync' : 'absent',
        source: usePendingSync ? 'pending_sync' : 'auto_absent',
        isManualOverride: false,
        biometricLocked: false,
        requiresHrReview: Boolean(usePendingSync && syncCheck.requiresHrReview),
        autoAbsentMarkedAt: usePendingSync ? null : now,
        pendingSyncReason: usePendingSync ? String(reasonText).slice(0, 300) : '',
        checkInAt: '',
        checkOutAt: '',
        remarks: usePendingSync
          ? `Pending Sync: ${reasonText}`.slice(0, 300)
          : `System auto-marked absent after ${String(cutoffHour).padStart(2, '0')}:${String(cutoffMin).padStart(2, '0')} IST — no attendance or punch recorded`,
        createdBy: actorUserId,
      });

      try {
        await doc.save();
        if (usePendingSync) pendingSyncCount++;
        else created.push(doc);
        attByEmpOrUser.set(empIdStr, doc);
        if (userIdStr) attByEmpOrUser.set(userIdStr, doc);
      } catch (saveErr) {
        if (saveErr && saveErr.code === 11000) {
          skippedExisting++;
        } else {
          throw saveErr;
        }
      }
    }

    if (created.length > 0 || pendingSyncCount > 0 || triggeredBy !== 'manual-noop') {
      auditLog.write({
        action: usePendingSyncSummaryAction(created.length, pendingSyncCount),
        actor: triggeredBy,
        details: `Attendance cutoff (${dateStr}): syncVerified=${syncCheck.verified} (${syncCheck.state}), absent=${created.length}, pendingSync=${pendingSyncCount}, existing=${skippedExisting}, leaves=${skippedLeave}, rawPunches=${skippedPunch}`,
        module: 'HR',
        ip: 'server-cron',
      });
    }

    return {
      skipped: false,
      date: dateStr,
      syncVerified: syncCheck.verified,
      syncState: syncCheck.state,
      syncReason: syncCheck.reason,
      createdCount: created.length,
      pendingSyncCount,
      skippedExisting,
      skippedLeave,
      skippedPunch,
      skippedNotJoined,
      created,
    };
  };

  // Serialize execution inside Node process to prevent overlapping cron & catchup runs
  const prev = activeAutoAbsentPromise || Promise.resolve();
  const next = prev.then(() => execute(), () => execute());
  activeAutoAbsentPromise = next;
  try {
    return await next;
  } finally {
    if (activeAutoAbsentPromise === next) activeAutoAbsentPromise = null;
  }
}

function usePendingSyncSummaryAction(absentCount, pendingSyncCount) {
  if (pendingSyncCount > 0 && absentCount === 0) return 'ATTENDANCE_PENDING_SYNC_HELD';
  return 'ATTENDANCE_AUTO_ABSENT_RUN';
}

/**
 * Checks whether today (if >= 7:00 PM IST) or any missed / unresolved date since `autoAbsentActivationDateIst`
 * needs synchronization-aware absence or Pending Sync evaluation, and records completion idempotently.
 */
async function runScheduledAutoAbsentCheck({ trigger = 'cron', now = new Date() } = {}) {
  const cfg = await ensureAutoAbsentConfig();
  if (cfg.autoAbsentEnabled === false) {
    return { disabled: true, runs: [] };
  }

  const istNow = getIstParts(now);
  const cutoffHour = Number.isFinite(Number(cfg.autoAbsentCutoffHourIst)) ? Number(cfg.autoAbsentCutoffHourIst) : 19;
  const cutoffMin = Number.isFinite(Number(cfg.autoAbsentCutoffMinuteIst)) ? Number(cfg.autoAbsentCutoffMinuteIst) : 0;
  const cutoffTotalMins = cutoffHour * 60 + cutoffMin;

  const activationDate = cfg.autoAbsentActivationDateIst || istNow.dateStr;
  const windowFloor = addDaysToDateStr(istNow.dateStr, -14);
  const startDate = activationDate > windowFloor ? activationDate : windowFloor;

  const endDate = istNow.minutesOfDay >= cutoffTotalMins
    ? istNow.dateStr
    : addDaysToDateStr(istNow.dateStr, -1);

  const Att = getModel('attendance_records');
  const pendingDatesRows = await Att.distinct('date', {
    date: { $gte: startDate, $lte: endDate },
    $or: [{ status: 'pending_sync' }, { source: 'pending_sync' }],
    isArchived: { $ne: true },
  });
  const pendingDateSet = new Set((pendingDatesRows || []).map((d) => String(d).slice(0, 10)));

  const completedSet = new Set(Array.isArray(cfg.autoAbsentCompletedDates) ? cfg.autoAbsentCompletedDates : []);
  const datesToCheck = enumerateDateRange(startDate, endDate, 20).filter((d) => !completedSet.has(d) || pendingDateSet.has(d));

  const runs = [];
  for (const dStr of datesToCheck) {
    const res = await runAutoMarkAbsentsForDate(dStr, {
      triggeredBy: trigger,
      respectCutoffForToday: true,
      now,
    });
    runs.push({
      date: dStr,
      skipped: Boolean(res.skipped),
      reason: res.reason || res.syncReason || '',
      createdCount: res.createdCount || 0,
      pendingSyncCount: res.pendingSyncCount || 0,
      syncVerified: res.syncVerified,
    });
    // Record completion ONLY when Sunday/Holiday OR syncVerified === true with 0 unresolved pendingSync
    if ((res.skipped && /Sunday|Holiday/i.test(res.reason || '')) || (!res.skipped && res.syncVerified && (res.pendingSyncCount || 0) === 0)) {
      completedSet.add(dStr);
    } else if (!res.syncVerified) {
      completedSet.delete(dStr);
    }
  }

  const updatedCompleted = Array.from(completedSet).sort().slice(-45);
  await BiometricConfigSettings.updateOne(
    { key: 'global' },
    {
      $set: {
        autoAbsentCompletedDates: updatedCompleted,
        autoAbsentLastRunAt: now,
        autoAbsentLastTrigger: trigger,
        autoAbsentLastSummary: runs.length > 0 ? runs[runs.length - 1] : { message: 'Up to date' },
      },
    }
  );

  return { disabled: false, istNow, runs };
}

/**
 * Returns live 3-layer connectivity & Pending Sync summary for HR Attendance & Biometric panels.
 */
async function getBiometricAgentBannerStatus() {
  const Att = getModel('attendance_records');
  const todayIst = getIstParts(new Date()).dateStr;
  const [cfg, devices, activeAgents, pendingRecs, incompleteCovs] = await Promise.all([
    ensureAutoAbsentConfig(),
    BiometricDevice.find({ status: 'ACTIVE', isArchived: false }).lean(),
    BiometricAgent.find({ status: 'ACTIVE', isArchived: false }).lean(),
    Att.find({
      $or: [{ status: 'pending_sync' }, { source: 'pending_sync' }],
      isArchived: { $ne: true },
    }).select('employeeId date').lean(),
    BiometricSyncCoverage.find({ verifiedComplete: false }).select('date incompleteReason requiresHrReview').lean(),
  ]);

  const nowMs = Date.now();
  const primaryDevice = devices[0] || null;
  const primaryAgent = activeAgents.find((a) => !primaryDevice || a.deviceSerial === primaryDevice.deviceSerial) || activeAgents[0] || null;
  const online = Boolean(
    primaryAgent &&
    primaryAgent.lastHeartbeatAt &&
    nowMs - new Date(primaryAgent.lastHeartbeatAt).getTime() <= AGENT_ONLINE_THRESHOLD_MS
  );
  const queueDepth = activeAgents.reduce((s, a) => s + (Number(a.lastQueueDepth) || 0), 0);
  const rawDeviceErr = String((primaryDevice && primaryDevice.deviceConnectionError) || (primaryAgent && primaryAgent.lastSyncError) || '');
  const isVerificationOnlyMsg = /(Incomplete punch read|Count mismatch|Partial sync|sync verification pending)/i.test(rawDeviceErr);
  const covToday = primaryDevice
    ? await BiometricSyncCoverage.findOne({ deviceSerial: primaryDevice.deviceSerial, date: todayIst }).lean()
    : null;
  const lastSyncAt = (primaryDevice && (primaryDevice.lastCompletePunchSyncAt || primaryDevice.lastSuccessfulSyncAt))
    || (primaryAgent && primaryAgent.lastSyncAt)
    || null;
  const lastConnAt = (primaryDevice && primaryDevice.lastSuccessfulConnectionAt) || lastSyncAt || null;
  const lastAttemptAt = (primaryDevice && primaryDevice.lastAttemptedSyncAt) || (primaryAgent && primaryAgent.lastHeartbeatAt) || null;
  const pollSec = (primaryDevice && primaryDevice.pollIntervalSeconds) || cfg.syncIntervalSeconds || 300;
  const staleThresholdMs = (pollSec * 2 + 120) * 1000;
  const durationSinceLastSyncSec = lastSyncAt ? Math.max(0, Math.round((nowMs - new Date(lastSyncAt).getTime()) / 1000)) : null;
  const syncStale = !lastSyncAt || (nowMs - new Date(lastSyncAt).getTime()) > staleThresholdMs;

  // Connectivity (TCP/SDK reachability) is strictly separated from completeness verification
  const machineReachable = primaryDevice
    ? (primaryDevice.deviceReachable === true
        ? true
        : (primaryDevice.deviceReachable === false
            ? (isVerificationOnlyMsg ? true : false)
            : (!rawDeviceErr && Boolean(lastConnAt))))
    : false;
  const deviceErr = machineReachable ? '' : rawDeviceErr;
  const verificationMsg = String(
    (primaryDevice && primaryDevice.syncVerificationMessage)
    || (isVerificationOnlyMsg ? rawDeviceErr : '')
    || (covToday && covToday.verifiedComplete === false && /incomplete|mismatch/i.test(covToday.incompleteReason || '') ? covToday.incompleteReason : '')
  );
  const verificationPending = Boolean(
    online && machineReachable && (
      (primaryDevice && primaryDevice.syncVerificationStatus === 'VERIFICATION_PENDING')
      || isVerificationOnlyMsg
      || (covToday && covToday.verifiedComplete === false && /incomplete|mismatch/i.test(covToday.incompleteReason || ''))
    )
  );

  const syncUnavailableToday = Boolean(
    cfg.biometricAttendanceEnabled &&
    (!primaryAgent || !online || !machineReachable || verificationPending || syncStale || queueDepth > 0)
  );

  // Also check if stuck REQUESTED or SYNCING has timed out
  let manualState = (primaryDevice && primaryDevice.manualSyncState) || 'IDLE';
  let manualMsg = (primaryDevice && primaryDevice.manualSyncMessage) || '';
  if (primaryDevice && manualState === 'REQUESTED' && primaryDevice.manualSyncRequestedAt && (nowMs - new Date(primaryDevice.manualSyncRequestedAt).getTime()) > MANUAL_REQUESTED_STALE_MS) {
    manualState = 'FAILED';
    manualMsg = 'Manual sync timed out awaiting Windows agent response.';
  } else if (primaryDevice && manualState === 'SYNCING' && primaryDevice.manualSyncRequestedAt && (nowMs - new Date(primaryDevice.manualSyncRequestedAt).getTime()) > MANUAL_SYNCING_STALE_MS) {
    manualState = 'FAILED';
    manualMsg = 'Sync operation stalled without completion — will retry automatically.';
  }

  let nextScheduledSyncAt = null;
  if (online && primaryDevice) {
    if (!machineReachable) {
      const retryBaseMs = lastAttemptAt ? new Date(lastAttemptAt).getTime() : nowMs;
      nextScheduledSyncAt = new Date(retryBaseMs + Math.min(120, pollSec) * 1000).toISOString();
    } else if (verificationPending) {
      const retryBaseMs = lastAttemptAt ? new Date(lastAttemptAt).getTime() : nowMs;
      nextScheduledSyncAt = new Date(retryBaseMs + Math.min(120, pollSec) * 1000).toISOString();
    } else if (lastSyncAt) {
      nextScheduledSyncAt = new Date(new Date(lastSyncAt).getTime() + pollSec * 1000).toISOString();
    }
  }

  let warningMessage = '';
  let recommendedAction = '';
  if (!cfg.biometricAttendanceEnabled) {
    warningMessage = '';
  } else if (!primaryAgent) {
    warningMessage = 'No active Biometric Sync Agent connected — attendance synchronization is pending.';
    recommendedAction = 'Complete one-time agent pairing from Super Admin → Biometric Agents.';
  } else if (!online) {
    warningMessage = 'Office PC Offline — punches remain safe on the biometric machine and will sync automatically when the PC boots.';
  } else if (!machineReachable) {
    const isCommErr = /RUNERR_NO_OPEN_COMM|-2/.test(deviceErr);
    warningMessage = `Office PC Online, but Biometric Machine is Unreachable${deviceErr ? ` (${deviceErr})` : ''} — unresolved attendance is held as Pending Sync.`;
    if (isCommErr) {
      recommendedAction = `Verify scanner power/Wi-Fi on the office LAN, confirm device IP hasn't changed via DHCP (configure router DHCP reservation for ${primaryDevice?.deviceIp || '192.168.29.11'} on TCP ${primaryDevice?.devicePort || 5005}), or check for port contention.`;
    }
  } else if (verificationPending) {
    warningMessage = `Biometric Machine Connected — Sync Verification Pending${verificationMsg ? ` (${verificationMsg})` : ''}. Retrieved punches are saved safely; unpunched records remain Pending Sync until a verified complete read finishes.`;
    recommendedAction = 'Check Sync History or upgrade Windows Sync Agent to v1.4.1-reliability (uses ALL_GLOGS count verification for ReadMark=0 polling).';
  } else if (queueDepth > 0) {
    warningMessage = `${queueDepth} punch(es) pending upload from Windows PC offline queue — synchronization in progress.`;
  } else if (syncStale) {
    warningMessage = 'Biometric synchronization is delayed beyond normal interval — unresolved attendance is held as Pending Sync.';
  }

  const pendingSyncEmpSet = new Set(pendingRecs.map((r) => String(r.employeeId || '')).filter(Boolean));
  const pendingDatesSet = new Set([
    ...pendingRecs.map((r) => String(r.date || '').slice(0, 10)).filter(Boolean),
    ...incompleteCovs.map((c) => String(c.date || '').slice(0, 10)).filter(Boolean),
  ]);
  if (syncUnavailableToday) pendingDatesSet.add(todayIst);

  const vpsConnection = {
    state: 'CONNECTED',
    label: 'Connected',
    serverTimeUtc: new Date().toISOString(),
  };
  const agentConnection = {
    state: !primaryAgent ? 'NOT_PAIRED' : (online ? 'ONLINE' : 'OFFLINE'),
    label: !primaryAgent ? 'Not Paired' : (online ? 'Online' : 'Offline'),
    agentId: primaryAgent ? primaryAgent.agentId : '',
    agentLabel: primaryAgent ? (primaryAgent.agentLabel || 'Office Windows PC') : '',
    agentVersion: primaryAgent ? (primaryAgent.agentVersion || '') : '',
    lastHeartbeatAt: primaryAgent ? primaryAgent.lastHeartbeatAt : null,
    secondsSinceHeartbeat: (primaryAgent && primaryAgent.lastHeartbeatAt) ? Math.max(0, Math.round((nowMs - new Date(primaryAgent.lastHeartbeatAt).getTime()) / 1000)) : null,
    pendingUploadsCount: queueDepth,
  };
  const machineState = !primaryDevice
    ? 'NOT_REGISTERED'
    : (!online
        ? 'UNKNOWN_PC_OFFLINE'
        : (!machineReachable
            ? 'UNREACHABLE'
            : (verificationPending
                ? 'CONNECTED_VERIFICATION_PENDING'
                : (syncStale ? 'SYNC_STALE' : 'CONNECTED'))));
  const machineLabel = !primaryDevice
    ? 'Not Registered'
    : (!online
        ? 'Unknown (PC Offline)'
        : (!machineReachable
            ? 'Unreachable'
            : (verificationPending
                ? 'Connected — Sync Verification Pending'
                : (syncStale ? 'Connected — Sync Delayed' : 'Connected'))));

  const machineConnection = {
    state: machineState,
    label: machineLabel,
    deviceIp: primaryDevice ? primaryDevice.deviceIp : '',
    devicePort: primaryDevice ? primaryDevice.devicePort : 5005,
    lastAttemptedSyncAt: lastAttemptAt,
    lastSuccessfulConnectionAt: lastConnAt,
    lastCompletePunchSyncAt: lastSyncAt,
    durationSinceLastSuccessfulSyncSeconds: durationSinceLastSyncSec,
    durationSinceLastSuccessfulSyncLabel: durationSinceLastSyncSec !== null ? formatDurationSeconds(durationSinceLastSyncSec) : 'Never',
    nextScheduledSyncAt,
    currentSyncOperation: (manualState === 'SYNCING' || manualState === 'REQUESTED') ? manualState : ((primaryDevice && primaryDevice.currentSyncOperation) || 'IDLE'),
    lastSyncError: machineReachable ? '' : deviceErr,
    syncVerificationStatus: verificationPending ? 'VERIFICATION_PENDING' : ((primaryDevice && primaryDevice.syncVerificationStatus) || (machineReachable && !syncStale ? 'VERIFIED_COMPLETE' : 'UNKNOWN')),
    syncVerificationMessage: verificationPending ? verificationMsg : '',
    manualSyncState: manualState,
    manualSyncMessage: manualMsg,
  };

  return {
    biometricEnabled: Boolean(cfg.biometricAttendanceEnabled),
    agentOnline: online,
    machineReachable,
    syncUnavailableToday,
    syncStale,
    lastHeartbeatAt: primaryAgent ? primaryAgent.lastHeartbeatAt : null,
    lastSuccessfulSyncAt: lastSyncAt,
    lastSuccessfulConnectionAt: lastConnAt,
    lastAttemptedSyncAt: lastAttemptAt,
    durationSinceLastSuccessfulSyncSeconds: durationSinceLastSyncSec,
    durationSinceLastSuccessfulSyncLabel: machineConnection.durationSinceLastSuccessfulSyncLabel,
    nextScheduledSyncAt,
    pendingUploadsCount: queueDepth,
    lastSyncError: deviceErr,
    recommendedAction,
    warningMessage,
    pendingSyncEmployeesCount: pendingSyncEmpSet.size,
    pendingSyncDates: Array.from(pendingDatesSet).sort().reverse(),
    vpsConnection,
    agentConnection,
    machineConnection,
    autoAbsentCutoffIst: `${String(cfg.autoAbsentCutoffHourIst || 19).padStart(2, '0')}:${String(cfg.autoAbsentCutoffMinuteIst || 0).padStart(2, '0')}`,
    autoAbsentActivationDateIst: cfg.autoAbsentActivationDateIst,
  };
}

/**
 * Computes human-readable display status & label from an attendance record or virtual state.
 */
function resolveDisplayStatus(rec, { todayIst, approvedLeave, holiday, isSunday, syncUnavailableForDate = false, dateStr = '', agentWarningShort = '' } = {}) {
  if (!rec) {
    if (holiday) return { displayStatus: 'holiday', displayLabel: `Holiday (${holiday.name})` };
    if (isSunday) return { displayStatus: 'weekly_off', displayLabel: 'Weekly Off' };
    if (approvedLeave) return { displayStatus: 'leave', displayLabel: 'Leave' };
    if (syncUnavailableForDate && (!dateStr || dateStr <= todayIst)) {
      return { displayStatus: 'pending_sync', displayLabel: 'Pending Sync', syncNote: agentWarningShort || 'Biometric sync pending verification' };
    }
    return { displayStatus: 'not_marked', displayLabel: 'Not Marked' };
  }

  if (rec.status === 'leave') return { displayStatus: 'leave', displayLabel: 'Leave' };
  if (rec.status === 'weekly_off' || rec.status === 'holiday') {
    return { displayStatus: rec.status, displayLabel: rec.status === 'holiday' ? 'Holiday' : 'Weekly Off' };
  }
  if (rec.status === 'pending_sync' || rec.source === 'pending_sync') {
    return {
      displayStatus: 'pending_sync',
      displayLabel: 'Pending Sync',
      syncNote: rec.pendingSyncReason || rec.remarks || 'Synchronization pending — not absent',
    };
  }
  if (rec.status === 'absent') {
    return {
      displayStatus: 'absent',
      displayLabel: rec.source === 'auto_absent' && !rec.isManualOverride ? 'Absent (Auto 7 PM)' : 'Absent',
    };
  }
  if (rec.requiresHrReview && !rec.isManualOverride) {
    if (rec.classification === 'MISSING_CHECKOUT') {
      return {
        displayStatus: 'missing_checkout',
        displayLabel: 'Missing Checkout',
        syncUncertainty: Boolean(syncUnavailableForDate),
        syncNote: syncUnavailableForDate ? (agentWarningShort || 'Checkout sync pending — biometric sync unavailable') : '',
      };
    }
    return { displayStatus: 'hr_review_required', displayLabel: 'HR Review Required' };
  }
  if (rec.classification === 'CHECKED_IN' || (rec.checkInAt && !rec.checkOutAt && rec.date === todayIst && rec.status === 'present')) {
    return {
      displayStatus: 'checked_in',
      displayLabel: 'Checked In',
      syncUncertainty: Boolean(syncUnavailableForDate),
      syncNote: syncUnavailableForDate ? (agentWarningShort || 'Checkout sync pending — biometric sync unavailable') : '',
    };
  }
  if (rec.classification === 'MISSING_CHECKOUT' || (rec.checkInAt && !rec.checkOutAt && rec.date < todayIst && !rec.isManualOverride)) {
    return {
      displayStatus: 'missing_checkout',
      displayLabel: 'Missing Checkout',
      syncUncertainty: Boolean(syncUnavailableForDate),
      syncNote: syncUnavailableForDate ? (agentWarningShort || 'Checkout sync pending — biometric sync unavailable') : '',
    };
  }
  if (rec.status === 'half_day') return { displayStatus: 'half_day', displayLabel: 'Half Day' };
  if (rec.status === 'late') return { displayStatus: 'late', displayLabel: 'Late' };
  if (rec.status === 'present') return { displayStatus: 'present', displayLabel: 'Full Day / Present' };
  return { displayStatus: rec.status || 'not_marked', displayLabel: rec.status || 'Not Marked' };
}

/**
 * Date-wise HR daily attendance overview including Not Marked / Pending Sync active staff, leaves, holidays, weekly off & agent status.
 */
async function getDailyAttendanceOverview(dateStrInput) {
  const now = new Date();
  const istNow = getIstParts(now);
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStrInput || '')) ? String(dateStrInput) : istNow.dateStr;

  const Att = getModel('attendance_records');
  const Leaves = getModel('leave_requests');
  const Holidays = getModel('lenstalk_holidays_v1');

  const [cfg, agentStatus, activeEmps, records, approvedLeaves, holiday, dateSyncComp] = await Promise.all([
    ensureAutoAbsentConfig(),
    getBiometricAgentBannerStatus(),
    Employee.find({ status: 'active', isArchived: { $ne: true }, supersededByEmployeeId: null }).sort({ employeeCode: 1, fullName: 1 }).lean(),
    Att.find({ date: { $regex: `^${dateStr}` }, isArchived: { $ne: true } }).lean(),
    Leaves.find({ status: 'approved', isArchived: { $ne: true } }).lean(),
    Holidays.findOne({ date: dateStr, isArchived: { $ne: true } }).lean(),
    verifyDateSyncCompleteness(dateStr, { now }),
  ]);

  const activationDate = cfg.autoAbsentActivationDateIst || istNow.dateStr;
  const syncUnavailableForDate = Boolean(
    agentStatus.biometricEnabled &&
    dateStr >= activationDate &&
    dateStr <= istNow.dateStr &&
    (dateStr === istNow.dateStr ? agentStatus.syncUnavailableToday : !dateSyncComp.verified)
  );
  const syncNoteShort = dateStr === istNow.dateStr ? agentStatus.warningMessage : (dateSyncComp.reason || agentStatus.warningMessage);

  const isSunday = getIstParts(new Date(`${dateStr}T06:00:00Z`)).dayOfWeek === 0;
  const matchedEmpIds = new Set();
  const rows = [];

  // Map active employees for fast matching
  const empById = new Map(activeEmps.map((e) => [String(e._id), e]));
  const empByUserId = new Map(activeEmps.filter((e) => e.userId).map((e) => [String(e.userId), e]));

  for (const r of records) {
    const emp = empById.get(String(r.employeeId || '')) || empByUserId.get(String(r.userId || '')) || null;
    if (!emp || !isCanonicalActiveEmployee(emp)) continue;
    matchedEmpIds.add(String(emp._id));
    const leave = emp ? approvedLeaves.find((l) => isApprovedLeaveCoveringDate(l, emp, dateStr)) : null;
    const durMins = computeDurationMinutes(r.checkInAt, r.checkOutAt, r.elapsedMinutes);
    const disp = resolveDisplayStatus(r, {
      todayIst: istNow.dateStr,
      approvedLeave: leave,
      holiday,
      isSunday,
      syncUnavailableForDate,
      dateStr,
      agentWarningShort: syncNoteShort,
    });
    rows.push({
      ...r,
      employeeCode: r.employeeCode || emp?.employeeCode || '',
      employeeName: r.employeeName || r.employee || emp?.fullName || '',
      durationMinutes: durMins,
      durationLabel: r.durationLabel && r.durationLabel !== '—' ? r.durationLabel : (r.checkInAt && !r.checkOutAt ? (dateStr === istNow.dateStr ? 'Ongoing' : '—') : formatDurationLabel(durMins)),
      displayStatus: disp.displayStatus,
      displayLabel: disp.displayLabel,
      syncUncertainty: Boolean(disp.syncUncertainty),
      syncNote: disp.syncNote || '',
      isVirtual: false,
    });
  }

  for (const emp of activeEmps) {
    if (!isCanonicalActiveEmployee(emp)) continue;
    if (!didEmployeeJoinOnOrBefore(emp, dateStr)) continue;
    if (matchedEmpIds.has(String(emp._id))) continue;

    const leave = approvedLeaves.find((l) => isApprovedLeaveCoveringDate(l, emp, dateStr)) || null;
    const disp = resolveDisplayStatus(null, {
      todayIst: istNow.dateStr,
      approvedLeave: leave,
      holiday,
      isSunday,
      syncUnavailableForDate,
      dateStr,
      agentWarningShort: syncNoteShort,
    });
    rows.push({
      _id: `virtual_${emp._id}_${dateStr}`,
      isVirtual: true,
      employeeId: String(emp._id),
      userId: emp.userId ? String(emp.userId) : '',
      employeeCode: emp.employeeCode || '',
      employeeName: emp.fullName || '',
      roleTitle: emp.roleTitle || '',
      department: emp.department || '',
      date: dateStr,
      month: dateStr.slice(0, 7),
      checkInAt: '',
      checkOutAt: '',
      durationMinutes: 0,
      durationLabel: '—',
      status: disp.displayStatus === 'not_marked' ? 'not_marked' : (disp.displayStatus === 'holiday' ? 'holiday' : disp.displayStatus),
      source: disp.displayStatus === 'pending_sync' ? 'pending_sync' : (disp.displayStatus === 'not_marked' ? 'pending' : 'calendar'),
      displayStatus: disp.displayStatus,
      displayLabel: disp.displayLabel,
      syncNote: disp.syncNote || '',
      remarks: leave
        ? `Approved leave (${leave.leaveType || 'Leave'})`
        : (holiday ? `Holiday: ${holiday.name}` : (isSunday ? 'Sunday Weekly Off' : (disp.displayStatus === 'pending_sync' ? (disp.syncNote || 'Pending Sync') : ''))),
    });
  }

  const summary = {
    totalEligible: activeEmps.filter((e) => didEmployeeJoinOnOrBefore(e, dateStr)).length,
    present: rows.filter((r) => ['present', 'late'].includes(r.displayStatus)).length,
    checkedIn: rows.filter((r) => r.displayStatus === 'checked_in').length,
    halfDay: rows.filter((r) => r.displayStatus === 'half_day').length,
    absent: rows.filter((r) => r.displayStatus === 'absent').length,
    pendingSync: rows.filter((r) => r.displayStatus === 'pending_sync').length,
    hrReview: rows.filter((r) => ['hr_review_required', 'missing_checkout'].includes(r.displayStatus)).length,
    leave: rows.filter((r) => r.displayStatus === 'leave').length,
    holidayOrOff: rows.filter((r) => ['holiday', 'weekly_off'].includes(r.displayStatus)).length,
    notMarked: rows.filter((r) => r.displayStatus === 'not_marked').length,
  };

  const cutoffTotalMins = 19 * 60;
  return {
    date: dateStr,
    todayIst: istNow.dateStr,
    isBeforeCutoffToday: dateStr === istNow.dateStr && istNow.minutesOfDay < cutoffTotalMins,
    isSunday,
    holiday: holiday ? { name: holiday.name, type: holiday.type || 'holiday' } : null,
    syncUnavailableForDate,
    agentStatus,
    summary,
    rows,
  };
}

/**
 * Generates read-only structured attendance report data for PDF generation (Individual or All Employees).
 */
async function getAttendanceReportData({ fromDate, toDate, employeeId = 'all' }) {
  const now = new Date();
  const istNow = getIstParts(now);
  const cleanFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(fromDate || '')) ? String(fromDate) : `${istNow.monthStr}-01`;
  const cleanTo = /^\d{4}-\d{2}-\d{2}$/.test(String(toDate || '')) ? String(toDate) : istNow.dateStr;
  const dates = enumerateDateRange(cleanFrom, cleanTo, 120);

  const Att = getModel('attendance_records');
  const Leaves = getModel('leave_requests');
  const Holidays = getModel('lenstalk_holidays_v1');

  const [cfg, agentStatus, allEmps, records, approvedLeaves, holidays, devices, activeAgents, coverages] = await Promise.all([
    ensureAutoAbsentConfig(),
    getBiometricAgentBannerStatus(),
    Employee.find({ status: 'active', isArchived: { $ne: true }, supersededByEmployeeId: null }).sort({ employeeCode: 1, fullName: 1 }).lean(),
    Att.find({ date: { $gte: cleanFrom, $lte: cleanTo }, isArchived: { $ne: true } }).lean(),
    Leaves.find({ status: 'approved', isArchived: { $ne: true } }).lean(),
    Holidays.find({ date: { $gte: cleanFrom, $lte: cleanTo }, isArchived: { $ne: true } }).lean(),
    BiometricDevice.find({ status: 'ACTIVE', isArchived: false }).lean(),
    BiometricAgent.find({ status: 'ACTIVE', isArchived: false }).lean(),
    BiometricSyncCoverage.find({ date: { $gte: cleanFrom, $lte: cleanTo } }).lean(),
  ]);

  const activationDate = cfg.autoAbsentActivationDateIst || istNow.dateStr;
  const dateSyncMap = new Map();
  for (const dStr of dates) {
    if (dStr > istNow.dateStr || dStr < activationDate || !agentStatus.biometricEnabled) {
      dateSyncMap.set(dStr, { unavailable: false, note: '' });
    } else if (dStr === istNow.dateStr) {
      dateSyncMap.set(dStr, { unavailable: agentStatus.syncUnavailableToday, note: agentStatus.warningMessage });
    } else {
      const comp = await verifyDateSyncCompleteness(dStr, { cfg, now, devices, activeAgents, coverages });
      dateSyncMap.set(dStr, { unavailable: !comp.verified, note: comp.reason || '' });
    }
  }

  const holidayMap = new Map(holidays.map((h) => [h.date, h]));
  const selectableEmployees = allEmps.filter((e) => isCanonicalActiveEmployee(e));

  const targetEmployees = employeeId && employeeId !== 'all'
    ? selectableEmployees.filter((e) => String(e._id) === String(employeeId))
    : selectableEmployees;

  const employeeReports = targetEmployees.map((emp) => {
    const empIdStr = String(emp._id);
    const userIdStr = emp.userId ? String(emp.userId) : '';
    const empRecords = records.filter((r) =>
      String(r.employeeId || '') === empIdStr ||
      (userIdStr && (String(r.userId || '') === userIdStr || String(r.employeeId || '') === userIdStr))
    );
    const recByDate = new Map(empRecords.map((r) => [String(r.date).slice(0, 10), r]));

    let workingDays = 0;
    let fullDays = 0;
    let halfDays = 0;
    let absentDays = 0;
    let pendingSyncDays = 0;
    let leaveDays = 0;
    let holidayDays = 0;
    let pendingReviews = 0;
    let lateMarks = 0;
    let totalRecordedMinutes = 0;

    const dailyRows = [];
    for (const dStr of dates) {
      if (!didEmployeeJoinOnOrBefore(emp, dStr)) continue;
      const rec = recByDate.get(dStr) || null;
      if (!rec && emp.status !== 'active') {
        const exitDate = emp.deactivatedAt || emp.archivedAt;
        if (exitDate && getIstParts(exitDate).dateStr < dStr) continue;
      }

      const dayObj = new Date(`${dStr}T06:00:00Z`);
      const dayName = dayObj.toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'UTC' });
      const isSunday = dayObj.getUTCDay() === 0;
      const holiday = holidayMap.get(dStr) || null;
      const leave = approvedLeaves.find((l) => isApprovedLeaveCoveringDate(l, emp, dStr)) || null;
      const syncInfo = dateSyncMap.get(dStr) || { unavailable: false, note: '' };
      const disp = resolveDisplayStatus(rec, {
        todayIst: istNow.dateStr,
        approvedLeave: leave,
        holiday,
        isSunday,
        syncUnavailableForDate: syncInfo.unavailable,
        dateStr: dStr,
        agentWarningShort: syncInfo.note,
      });

      const mins = rec ? computeDurationMinutes(rec.checkInAt, rec.checkOutAt, rec.elapsedMinutes) : 0;
      const durLabel = rec && rec.checkInAt && !rec.checkOutAt
        ? (dStr === istNow.dateStr ? 'Checked In' : 'Missing Out')
        : formatDurationLabel(mins);

      const isLate = Boolean(rec && rec.status === 'late');
      if (isLate) lateMarks++;

      if (!isSunday && !holiday) workingDays++;

      if (rec) {
        if (rec.status === 'present' || rec.status === 'late') {
          if (rec.requiresHrReview && !rec.isManualOverride) pendingReviews++;
          else fullDays++;
        } else if (rec.status === 'half_day') {
          halfDays++;
        } else if (rec.status === 'absent') {
          absentDays++;
        } else if (rec.status === 'pending_sync' || rec.source === 'pending_sync') {
          pendingSyncDays++;
        } else if (rec.status === 'leave') {
          leaveDays++;
        } else if (rec.status === 'holiday' || rec.status === 'weekly_off') {
          holidayDays++;
        }
        if (rec.requiresHrReview && !rec.isManualOverride && !['present', 'late', 'pending_sync'].includes(rec.status)) {
          pendingReviews++;
        }
        totalRecordedMinutes += mins;
      } else {
        if (holiday || isSunday) holidayDays++;
        else if (leave) leaveDays++;
        else if (disp.displayStatus === 'pending_sync') pendingSyncDays++;
      }

      const hrRemark = rec
        ? (rec.isManualOverride && Array.isArray(rec.correctionHistory) && rec.correctionHistory.length > 0
            ? (rec.correctionHistory[rec.correctionHistory.length - 1].reason || rec.remarks || 'HR Corrected')
            : (disp.syncUncertainty && disp.syncNote ? `${rec.remarks ? rec.remarks + ' · ' : ''}${disp.syncNote}` : (rec.remarks || '')))
        : (leave ? `Approved Leave (${leave.leaveType || 'Leave'})` : (holiday ? holiday.name : (isSunday ? 'Weekly Off' : (disp.displayStatus === 'pending_sync' ? (disp.syncNote || 'Pending Sync') : ''))));

      dailyRows.push({
        date: dStr,
        day: dayName,
        checkInAt: rec?.checkInAt || '—',
        checkOutAt: rec?.checkOutAt || '—',
        durationLabel: durLabel,
        durationMinutes: mins,
        status: disp.displayLabel,
        statusKey: disp.displayStatus,
        isLate,
        lateLabel: isLate ? 'Yes' : '—',
        hrRemark,
        source: rec?.source || (disp.displayStatus === 'pending_sync' ? 'pending_sync' : (rec ? 'manual' : 'calendar')),
      });
    }

    return {
      employee: {
        _id: emp._id,
        employeeCode: emp.employeeCode || '',
        fullName: emp.fullName || '',
        designation: emp.roleTitle || emp.department || 'Staff',
        department: emp.department || '',
        status: emp.status || 'active',
      },
      summary: {
        workingDays,
        fullDays,
        halfDays,
        absentDays,
        pendingSyncDays,
        leaveDays,
        holidayDays,
        pendingReviews,
        lateMarks,
        totalRecordedMinutes,
        totalRecordedHoursLabel: formatDurationLabel(totalRecordedMinutes),
      },
      rows: dailyRows,
    };
  });

  return {
    period: { fromDate: cleanFrom, toDate: cleanTo },
    generatedAtIst: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
    selectableEmployees: selectableEmployees.map((e) => ({
      _id: String(e._id),
      employeeCode: e.employeeCode || '',
      fullName: e.fullName || '',
      designation: e.roleTitle || '',
      status: e.status || 'active',
    })),
    reports: employeeReports,
  };
}

/**
 * Date-wise Monthly HR Attendance Overview (supports All Employees or Individual Employee).
 */
async function getMonthlyAttendanceOverview({ month: monthInput, employeeId = 'all' } = {}) {
  const now = new Date();
  const istNow = getIstParts(now);
  const monthStr = /^\d{4}-\d{2}$/.test(String(monthInput || '')) ? String(monthInput) : istNow.monthStr;
  const [yr, mo] = monthStr.split('-').map(Number);
  const lastDayOfMonth = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
  const fromDate = `${monthStr}-01`;
  const toDate = `${monthStr}-${String(lastDayOfMonth).padStart(2, '0')}`;
  const dates = enumerateDateRange(fromDate, toDate, 31);

  const Att = getModel('attendance_records');
  const Leaves = getModel('leave_requests');
  const Holidays = getModel('lenstalk_holidays_v1');

  const [cfg, agentStatus, allEmps, records, approvedLeaves, holidays, devices, activeAgents, coverages] = await Promise.all([
    ensureAutoAbsentConfig(),
    getBiometricAgentBannerStatus(),
    Employee.find({ status: 'active', isArchived: { $ne: true }, supersededByEmployeeId: null }).sort({ employeeCode: 1, fullName: 1 }).lean(),
    Att.find({ date: { $gte: fromDate, $lte: toDate }, isArchived: { $ne: true } }).lean(),
    Leaves.find({ status: 'approved', isArchived: { $ne: true } }).lean(),
    Holidays.find({ date: { $gte: fromDate, $lte: toDate }, isArchived: { $ne: true } }).lean(),
    BiometricDevice.find({ status: 'ACTIVE', isArchived: false }).lean(),
    BiometricAgent.find({ status: 'ACTIVE', isArchived: false }).lean(),
    BiometricSyncCoverage.find({ date: { $gte: fromDate, $lte: toDate } }).lean(),
  ]);

  const activationDate = cfg.autoAbsentActivationDateIst || istNow.dateStr;
  const dateSyncMap = new Map();
  for (const dStr of dates) {
    if (dStr > istNow.dateStr || dStr < activationDate || !agentStatus.biometricEnabled) {
      dateSyncMap.set(dStr, { unavailable: false, note: '' });
    } else if (dStr === istNow.dateStr) {
      dateSyncMap.set(dStr, { unavailable: agentStatus.syncUnavailableToday, note: agentStatus.warningMessage });
    } else {
      const comp = await verifyDateSyncCompleteness(dStr, { cfg, now, devices, activeAgents, coverages });
      dateSyncMap.set(dStr, { unavailable: !comp.verified, note: comp.reason || '' });
    }
  }

  const holidayMap = new Map(holidays.map((h) => [h.date, h]));
  const selectableEmployees = allEmps.filter((e) => isCanonicalActiveEmployee(e));

  const targetEmployees = employeeId && employeeId !== 'all'
    ? selectableEmployees.filter((e) => String(e._id) === String(employeeId))
    : selectableEmployees;

  const rows = [];
  let totalWorkingMinutes = 0;

  for (const emp of targetEmployees) {
    const empIdStr = String(emp._id);
    const userIdStr = emp.userId ? String(emp.userId) : '';
    const empRecords = records.filter((r) =>
      String(r.employeeId || '') === empIdStr ||
      (userIdStr && (String(r.userId || '') === userIdStr || String(r.employeeId || '') === userIdStr))
    );
    const recByDate = new Map(empRecords.map((r) => [String(r.date).slice(0, 10), r]));

    for (const dStr of dates) {
      if (!didEmployeeJoinOnOrBefore(emp, dStr)) continue;
      const rec = recByDate.get(dStr) || null;
      const isFuture = dStr > istNow.dateStr;

      if (!rec && emp.status !== 'active') {
        const exitDate = emp.deactivatedAt || emp.archivedAt;
        if (!exitDate || getIstParts(exitDate).dateStr < dStr) continue;
      }

      const dayObj = new Date(`${dStr}T06:00:00Z`);
      const isSunday = dayObj.getUTCDay() === 0;
      const holiday = holidayMap.get(dStr) || null;
      const leave = approvedLeaves.find((l) => isApprovedLeaveCoveringDate(l, emp, dStr)) || null;

      if (isFuture && !rec && !leave && !holiday) continue;

      const syncInfo = dateSyncMap.get(dStr) || { unavailable: false, note: '' };

      if (rec) {
        const durMins = computeDurationMinutes(rec.checkInAt, rec.checkOutAt, rec.elapsedMinutes);
        totalWorkingMinutes += durMins;
        const disp = resolveDisplayStatus(rec, {
          todayIst: istNow.dateStr,
          approvedLeave: leave,
          holiday,
          isSunday,
          syncUnavailableForDate: syncInfo.unavailable,
          dateStr: dStr,
          agentWarningShort: syncInfo.note,
        });
        rows.push({
          ...rec,
          employeeId: empIdStr,
          employeeCode: rec.employeeCode || emp.employeeCode || '',
          employeeName: rec.employeeName || rec.employee || emp.fullName || '',
          durationMinutes: durMins,
          durationLabel: rec.durationLabel && rec.durationLabel !== '—' ? rec.durationLabel : (rec.checkInAt && !rec.checkOutAt ? (dStr === istNow.dateStr ? 'Ongoing' : '—') : formatDurationLabel(durMins)),
          displayStatus: disp.displayStatus,
          displayLabel: disp.displayLabel,
          syncUncertainty: Boolean(disp.syncUncertainty),
          syncNote: disp.syncNote || '',
          isVirtual: false,
        });
      } else {
        const disp = resolveDisplayStatus(null, {
          todayIst: istNow.dateStr,
          approvedLeave: leave,
          holiday,
          isSunday,
          syncUnavailableForDate: syncInfo.unavailable,
          dateStr: dStr,
          agentWarningShort: syncInfo.note,
        });
        rows.push({
          _id: `virtual_${empIdStr}_${dStr}`,
          isVirtual: true,
          employeeId: empIdStr,
          userId: userIdStr,
          employeeCode: emp.employeeCode || '',
          employeeName: emp.fullName || '',
          roleTitle: emp.roleTitle || '',
          department: emp.department || '',
          date: dStr,
          month: monthStr,
          checkInAt: '',
          checkOutAt: '',
          durationMinutes: 0,
          durationLabel: '—',
          status: disp.displayStatus === 'not_marked' ? 'not_marked' : (disp.displayStatus === 'holiday' ? 'holiday' : disp.displayStatus),
          source: disp.displayStatus === 'pending_sync' ? 'pending_sync' : (disp.displayStatus === 'not_marked' ? 'pending' : 'calendar'),
          displayStatus: disp.displayStatus,
          displayLabel: disp.displayLabel,
          syncNote: disp.syncNote || '',
          remarks: leave ? `Approved leave (${leave.leaveType || 'Leave'})` : (holiday ? `Holiday: ${holiday.name}` : (isSunday ? 'Sunday Weekly Off' : (disp.displayStatus === 'pending_sync' ? (disp.syncNote || 'Pending Sync') : ''))),
        });
      }
    }
  }

  rows.sort((a, b) => {
    const dc = String(b.date || '').localeCompare(String(a.date || ''));
    if (dc !== 0) return dc;
    return String(a.employeeCode || a.employeeName || '').localeCompare(String(b.employeeCode || b.employeeName || ''));
  });

  const summary = {
    present: rows.filter((r) => ['present', 'late'].includes(r.displayStatus)).length,
    checkedIn: rows.filter((r) => r.displayStatus === 'checked_in').length,
    halfDay: rows.filter((r) => r.displayStatus === 'half_day').length,
    absent: rows.filter((r) => r.displayStatus === 'absent').length,
    pendingSync: rows.filter((r) => r.displayStatus === 'pending_sync').length,
    leave: rows.filter((r) => r.displayStatus === 'leave').length,
    holidayOrOff: rows.filter((r) => ['holiday', 'weekly_off'].includes(r.displayStatus)).length,
    hrReview: rows.filter((r) => ['hr_review_required', 'missing_checkout'].includes(r.displayStatus)).length,
    notMarked: rows.filter((r) => r.displayStatus === 'not_marked').length,
    totalWorkingMinutes,
    totalWorkingHoursLabel: formatDurationLabel(totalWorkingMinutes),
  };

  return {
    month: monthStr,
    fromDate,
    toDate,
    todayIst: istNow.dateStr,
    agentStatus,
    selectableEmployees: selectableEmployees.map((e) => ({
      _id: String(e._id),
      employeeCode: e.employeeCode || '',
      fullName: e.fullName || '',
      designation: e.roleTitle || '',
      status: e.status || 'active',
    })),
    summary,
    rows,
  };
}

module.exports = {
  getIstParts,
  ensureAutoAbsentConfig,
  verifyDateSyncCompleteness,
  recordSyncCoverageFromAgent,
  reconcilePendingSyncForCoveredDates,
  runAutoMarkAbsentsForDate,
  runScheduledAutoAbsentCheck,
  getBiometricAgentBannerStatus,
  getDailyAttendanceOverview,
  getMonthlyAttendanceOverview,
  getAttendanceReportData,
};
