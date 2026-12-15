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
  BiometricEmployeeMapping,
  RawBiometricPunch,
} = require('../biometric/biometric.models');
const { isCanonicalActiveEmployee } = require('../employees/employee.eligibility');

const IST_OFFSET_MS = 330 * 60 * 1000;
const AGENT_ONLINE_THRESHOLD_MS = 90 * 1000;

let activeAutoAbsentPromise = null;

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
 * Concurrency-protected idempotent auto-absent marker for a specific IST date (YYYY-MM-DD).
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
      return { skipped: true, reason: 'Invalid date format', date: dateStr, createdCount: 0, created: [] };
    }

    const cfg = await ensureAutoAbsentConfig();
    const istNow = getIstParts(now);
    const cutoffHour = Number.isFinite(Number(cfg.autoAbsentCutoffHourIst)) ? Number(cfg.autoAbsentCutoffHourIst) : 19;
    const cutoffMin = Number.isFinite(Number(cfg.autoAbsentCutoffMinuteIst)) ? Number(cfg.autoAbsentCutoffMinuteIst) : 0;
    const cutoffTotalMins = cutoffHour * 60 + cutoffMin;

    if (dateStr > istNow.dateStr) {
      return { skipped: true, reason: 'Future date skipped', date: dateStr, createdCount: 0, created: [] };
    }

    if (respectCutoffForToday && dateStr === istNow.dateStr && istNow.minutesOfDay < cutoffTotalMins) {
      return {
        skipped: true,
        reason: `Before ${String(cutoffHour).padStart(2, '0')}:${String(cutoffMin).padStart(2, '0')} IST cutoff`,
        date: dateStr,
        createdCount: 0,
        created: [],
      };
    }

    const dayIst = getIstParts(new Date(`${dateStr}T06:00:00Z`)).dayOfWeek;
    if (dayIst === 0) {
      return { skipped: true, reason: 'Weekly off (Sunday)', date: dateStr, createdCount: 0, created: [] };
    }

    const Holidays = getModel('lenstalk_holidays_v1');
    const holiday = await Holidays.findOne({ date: dateStr, isArchived: { $ne: true } }).lean();
    if (holiday) {
      return { skipped: true, reason: `Holiday: ${holiday.name}`, date: dateStr, createdCount: 0, created: [] };
    }

    const Att = getModel('attendance_records');
    const Leaves = getModel('leave_requests');

    const empQuery = { status: 'active', isArchived: { $ne: true }, supersededByEmployeeId: null };
    if (Array.isArray(eligibleEmployeeFilterIds) && eligibleEmployeeFilterIds.length > 0) {
      empQuery._id = { $in: eligibleEmployeeFilterIds };
    }

    const [activeEmps, existingAtts, approvedLeaves, activeMappings, datePunches] = await Promise.all([
      Employee.find(empQuery).lean(),
      Att.find({ date: { $regex: `^${dateStr}` }, isArchived: { $ne: true } }).lean(),
      Leaves.find({ status: 'approved', isArchived: { $ne: true } }).lean(),
      BiometricEmployeeMapping.find({ isActive: true, isArchived: false }).lean(),
      RawBiometricPunch.find({ punchDateIst: dateStr }).select('biometricUserId mappedEmployeeId deviceSerial').lean(),
    ]);

    const attByEmpOrUser = new Set();
    for (const a of existingAtts) {
      if (a.employeeId) attByEmpOrUser.add(String(a.employeeId));
      if (a.userId) attByEmpOrUser.add(String(a.userId));
    }

    // Build set of employees who have ANY raw biometric punch on this date (even before FILO finishes)
    const activeMapByBioId = new Map(activeMappings.map((m) => [`${m.deviceSerial}|${m.biometricUserId}`, String(m.employeeId)]));
    const punchedEmpIds = new Set();
    for (const p of datePunches) {
      if (p.mappedEmployeeId) punchedEmpIds.add(String(p.mappedEmployeeId));
      const mapped = activeMapByBioId.get(`${p.deviceSerial}|${p.biometricUserId}`);
      if (mapped) punchedEmpIds.add(mapped);
    }

    const created = [];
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

      if (attByEmpOrUser.has(empIdStr) || (userIdStr && attByEmpOrUser.has(userIdStr))) {
        skippedExisting++;
        continue;
      }
      if (punchedEmpIds.has(empIdStr)) {
        skippedPunch++;
        continue;
      }
      if (approvedLeaves.some((l) => isApprovedLeaveCoveringDate(l, emp, dateStr))) {
        skippedLeave++;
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
        status: 'absent',
        source: 'auto_absent',
        isManualOverride: false,
        biometricLocked: false,
        autoAbsentMarkedAt: now,
        checkInAt: '',
        checkOutAt: '',
        remarks: `System auto-marked absent after ${String(cutoffHour).padStart(2, '0')}:${String(cutoffMin).padStart(2, '0')} IST — no attendance or punch recorded`,
        createdBy: actorUserId,
      });

      try {
        await doc.save();
        created.push(doc);
        attByEmpOrUser.add(empIdStr);
        if (userIdStr) attByEmpOrUser.add(userIdStr);
      } catch (saveErr) {
        if (saveErr && saveErr.code === 11000) {
          skippedExisting++;
        } else {
          throw saveErr;
        }
      }
    }

    if (created.length > 0 || triggeredBy !== 'manual-noop') {
      auditLog.write({
        action: 'ATTENDANCE_AUTO_ABSENT_RUN',
        actor: triggeredBy,
        details: `Auto-absent (${dateStr}): created=${created.length}, existing=${skippedExisting}, leaves=${skippedLeave}, rawPunches=${skippedPunch}`,
        module: 'HR',
        ip: 'server-cron',
      });
    }

    return {
      skipped: false,
      date: dateStr,
      createdCount: created.length,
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

/**
 * Checks whether today (if >= 7:00 PM IST) or any missed date since `autoAbsentActivationDateIst`
 * needs automatic absence execution, and records completion idempotently.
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
  // Never process earlier than activation date, and cap lookback window safely to last 14 days
  const windowFloor = addDaysToDateStr(istNow.dateStr, -14);
  const startDate = activationDate > windowFloor ? activationDate : windowFloor;

  const endDate = istNow.minutesOfDay >= cutoffTotalMins
    ? istNow.dateStr
    : addDaysToDateStr(istNow.dateStr, -1);

  const completedSet = new Set(Array.isArray(cfg.autoAbsentCompletedDates) ? cfg.autoAbsentCompletedDates : []);
  const datesToCheck = enumerateDateRange(startDate, endDate, 20).filter((d) => !completedSet.has(d));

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
      reason: res.reason || '',
      createdCount: res.createdCount || 0,
    });
    // Record completion whether absences were created or skipped as Sunday/Holiday (never mark future/before-cutoff completed!)
    if (!res.skipped || /Sunday|Holiday/i.test(res.reason || '')) {
      completedSet.add(dStr);
    }
  }

  // Keep only last 45 completed date entries in config doc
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
 * Returns live biometric agent connectivity summary for HR Attendance warning banner.
 */
async function getBiometricAgentBannerStatus() {
  const [cfg, devices, activeAgents] = await Promise.all([
    ensureAutoAbsentConfig(),
    BiometricDevice.find({ isArchived: false }).lean(),
    BiometricAgent.find({ status: 'ACTIVE', isArchived: false }).lean(),
  ]);

  const nowMs = Date.now();
  const primaryDevice = devices[0] || null;
  const primaryAgent = activeAgents.find((a) => !primaryDevice || a.deviceSerial === primaryDevice.deviceSerial) || activeAgents[0] || null;
  const online = Boolean(
    primaryAgent &&
    primaryAgent.lastHeartbeatAt &&
    nowMs - new Date(primaryAgent.lastHeartbeatAt).getTime() <= AGENT_ONLINE_THRESHOLD_MS
  );
  const deviceErr = primaryAgent ? String(primaryAgent.lastSyncError || '') : '';

  let warningMessage = '';
  if (!cfg.biometricAttendanceEnabled) {
    warningMessage = '';
  } else if (!primaryAgent) {
    warningMessage = 'No active Biometric Sync Agent connected — attendance synchronization may be incomplete.';
  } else if (!online) {
    warningMessage = 'Office Biometric Sync Agent is currently offline — attendance may be incomplete until the Windows PC reconnects and syncs.';
  } else if (deviceErr) {
    warningMessage = `Biometric machine unreachable (${deviceErr}) — pending punches will sync automatically when restored.`;
  }

  return {
    biometricEnabled: Boolean(cfg.biometricAttendanceEnabled),
    agentOnline: online,
    lastHeartbeatAt: primaryAgent ? primaryAgent.lastHeartbeatAt : null,
    lastSuccessfulSyncAt: primaryDevice ? primaryDevice.lastSuccessfulSyncAt : (primaryAgent ? primaryAgent.lastSyncAt : null),
    warningMessage,
    autoAbsentCutoffIst: `${String(cfg.autoAbsentCutoffHourIst || 19).padStart(2, '0')}:${String(cfg.autoAbsentCutoffMinuteIst || 0).padStart(2, '0')}`,
    autoAbsentActivationDateIst: cfg.autoAbsentActivationDateIst,
  };
}

/**
 * Computes human-readable display status & label from an attendance record.
 */
function resolveDisplayStatus(rec, { todayIst, approvedLeave, holiday, isSunday } = {}) {
  if (!rec) {
    if (holiday) return { displayStatus: 'holiday', displayLabel: `Holiday (${holiday.name})` };
    if (isSunday) return { displayStatus: 'weekly_off', displayLabel: 'Weekly Off' };
    if (approvedLeave) return { displayStatus: 'leave', displayLabel: 'Leave' };
    return { displayStatus: 'not_marked', displayLabel: 'Not Marked' };
  }

  if (rec.status === 'leave') return { displayStatus: 'leave', displayLabel: 'Leave' };
  if (rec.status === 'weekly_off' || rec.status === 'holiday') {
    return { displayStatus: rec.status, displayLabel: rec.status === 'holiday' ? 'Holiday' : 'Weekly Off' };
  }
  if (rec.status === 'absent') {
    return {
      displayStatus: 'absent',
      displayLabel: rec.source === 'auto_absent' && !rec.isManualOverride ? 'Absent (Auto 7 PM)' : 'Absent',
    };
  }
  if (rec.requiresHrReview && !rec.isManualOverride) {
    if (rec.classification === 'MISSING_CHECKOUT') {
      return { displayStatus: 'missing_checkout', displayLabel: 'Missing Checkout' };
    }
    return { displayStatus: 'hr_review_required', displayLabel: 'HR Review Required' };
  }
  if (rec.classification === 'CHECKED_IN' || (rec.checkInAt && !rec.checkOutAt && rec.date === todayIst && rec.status === 'present')) {
    return { displayStatus: 'checked_in', displayLabel: 'Checked In' };
  }
  if (rec.classification === 'MISSING_CHECKOUT' || (rec.checkInAt && !rec.checkOutAt && rec.date < todayIst && !rec.isManualOverride)) {
    return { displayStatus: 'missing_checkout', displayLabel: 'Missing Checkout' };
  }
  if (rec.status === 'half_day') return { displayStatus: 'half_day', displayLabel: 'Half Day' };
  if (rec.status === 'late') return { displayStatus: 'late', displayLabel: 'Late' };
  if (rec.status === 'present') return { displayStatus: 'present', displayLabel: 'Full Day / Present' };
  return { displayStatus: rec.status || 'not_marked', displayLabel: rec.status || 'Not Marked' };
}

/**
 * Date-wise HR daily attendance overview including Not Marked active staff, leaves, holidays, weekly off & agent status.
 */
async function getDailyAttendanceOverview(dateStrInput) {
  const istNow = getIstParts(new Date());
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStrInput || '')) ? String(dateStrInput) : istNow.dateStr;

  const Att = getModel('attendance_records');
  const Leaves = getModel('leave_requests');
  const Holidays = getModel('lenstalk_holidays_v1');

  const [agentStatus, activeEmps, records, approvedLeaves, holiday] = await Promise.all([
    getBiometricAgentBannerStatus(),
    Employee.find({ status: 'active', isArchived: { $ne: true }, supersededByEmployeeId: null }).sort({ employeeCode: 1, fullName: 1 }).lean(),
    Att.find({ date: { $regex: `^${dateStr}` }, isArchived: { $ne: true } }).lean(),
    Leaves.find({ status: 'approved', isArchived: { $ne: true } }).lean(),
    Holidays.findOne({ date: dateStr, isArchived: { $ne: true } }).lean(),
  ]);

  const isSunday = getIstParts(new Date(`${dateStr}T06:00:00Z`)).dayOfWeek === 0;
  const matchedEmpIds = new Set();
  const rows = [];

  // Map active employees for fast matching
  const empById = new Map(activeEmps.map((e) => [String(e._id), e]));
  const empByUserId = new Map(activeEmps.filter((e) => e.userId).map((e) => [String(e.userId), e]));

  for (const r of records) {
    const emp = empById.get(String(r.employeeId || '')) || empByUserId.get(String(r.userId || '')) || null;
    if (emp) matchedEmpIds.add(String(emp._id));
    const leave = emp ? approvedLeaves.find((l) => isApprovedLeaveCoveringDate(l, emp, dateStr)) : null;
    const durMins = computeDurationMinutes(r.checkInAt, r.checkOutAt, r.elapsedMinutes);
    const disp = resolveDisplayStatus(r, { todayIst: istNow.dateStr, approvedLeave: leave, holiday, isSunday });
    rows.push({
      ...r,
      employeeCode: r.employeeCode || emp?.employeeCode || '',
      employeeName: r.employeeName || r.employee || emp?.fullName || '',
      durationMinutes: durMins,
      durationLabel: r.durationLabel && r.durationLabel !== '—' ? r.durationLabel : (r.checkInAt && !r.checkOutAt ? (dateStr === istNow.dateStr ? 'Ongoing' : '—') : formatDurationLabel(durMins)),
      displayStatus: disp.displayStatus,
      displayLabel: disp.displayLabel,
      isVirtual: false,
    });
  }

  // Append active eligible employees without a record yet so HR sees Not Marked / Leave / Holiday / Weekly Off
  for (const emp of activeEmps) {
    if (!isCanonicalActiveEmployee(emp)) continue;
    if (!didEmployeeJoinOnOrBefore(emp, dateStr)) continue;
    if (matchedEmpIds.has(String(emp._id))) continue;

    const leave = approvedLeaves.find((l) => isApprovedLeaveCoveringDate(l, emp, dateStr)) || null;
    const disp = resolveDisplayStatus(null, { todayIst: istNow.dateStr, approvedLeave: leave, holiday, isSunday });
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
      source: disp.displayStatus === 'not_marked' ? 'pending' : 'calendar',
      displayStatus: disp.displayStatus,
      displayLabel: disp.displayLabel,
      remarks: leave ? `Approved leave (${leave.leaveType || 'Leave'})` : (holiday ? `Holiday: ${holiday.name}` : (isSunday ? 'Sunday Weekly Off' : '')),
    });
  }

  const summary = {
    totalEligible: activeEmps.filter((e) => didEmployeeJoinOnOrBefore(e, dateStr)).length,
    present: rows.filter((r) => ['present', 'late'].includes(r.displayStatus)).length,
    checkedIn: rows.filter((r) => r.displayStatus === 'checked_in').length,
    halfDay: rows.filter((r) => r.displayStatus === 'half_day').length,
    absent: rows.filter((r) => r.displayStatus === 'absent').length,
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
    agentStatus,
    summary,
    rows,
  };
}

/**
 * Generates read-only structured attendance report data for PDF generation (Individual or All Employees).
 */
async function getAttendanceReportData({ fromDate, toDate, employeeId = 'all' }) {
  const istNow = getIstParts(new Date());
  const cleanFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(fromDate || '')) ? String(fromDate) : `${istNow.monthStr}-01`;
  const cleanTo = /^\d{4}-\d{2}-\d{2}$/.test(String(toDate || '')) ? String(toDate) : istNow.dateStr;
  const dates = enumerateDateRange(cleanFrom, cleanTo, 120);

  const Att = getModel('attendance_records');
  const Leaves = getModel('leave_requests');
  const Holidays = getModel('lenstalk_holidays_v1');

  const [allEmps, records, approvedLeaves, holidays] = await Promise.all([
    Employee.find({ supersededByEmployeeId: null }).sort({ employeeCode: 1, fullName: 1 }).lean(),
    Att.find({ date: { $gte: cleanFrom, $lte: cleanTo }, isArchived: { $ne: true } }).lean(),
    Leaves.find({ status: 'approved', isArchived: { $ne: true } }).lean(),
    Holidays.find({ date: { $gte: cleanFrom, $lte: cleanTo }, isArchived: { $ne: true } }).lean(),
  ]);

  const holidayMap = new Map(holidays.map((h) => [h.date, h]));

  // Selectable employees include active + historical employees relevant to the period or having records in the period
  const recordEmpIds = new Set(records.map((r) => String(r.employeeId || '')));
  const recordUserIds = new Set(records.map((r) => String(r.userId || '')));
  const selectableEmployees = allEmps.filter((e) =>
    doesEmployeeOverlapRange(e, cleanFrom, cleanTo) ||
    recordEmpIds.has(String(e._id)) ||
    (e.userId && recordUserIds.has(String(e.userId)))
  );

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
    let leaveDays = 0;
    let holidayDays = 0;
    let pendingReviews = 0;
    let lateMarks = 0;
    let totalRecordedMinutes = 0;

    const dailyRows = [];
    for (const dStr of dates) {
      if (!didEmployeeJoinOnOrBefore(emp, dStr)) continue;
      // Skip post-deactivation dates for separated employees unless an attendance row exists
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
      const disp = resolveDisplayStatus(rec, { todayIst: istNow.dateStr, approvedLeave: leave, holiday, isSunday });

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
        } else if (rec.status === 'leave') {
          leaveDays++;
        } else if (rec.status === 'holiday' || rec.status === 'weekly_off') {
          holidayDays++;
        }
        if (rec.requiresHrReview && !rec.isManualOverride && !['present', 'late'].includes(rec.status)) {
          pendingReviews++;
        }
        totalRecordedMinutes += mins;
      } else {
        if (holiday || isSunday) holidayDays++;
        else if (leave) leaveDays++;
      }

      const hrRemark = rec
        ? (rec.isManualOverride && Array.isArray(rec.correctionHistory) && rec.correctionHistory.length > 0
            ? (rec.correctionHistory[rec.correctionHistory.length - 1].reason || rec.remarks || 'HR Corrected')
            : (rec.remarks || ''))
        : (leave ? `Approved Leave (${leave.leaveType || 'Leave'})` : (holiday ? holiday.name : (isSunday ? 'Weekly Off' : '')));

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
        source: rec?.source || (rec ? 'manual' : 'calendar'),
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
 * Includes actual records, eligible working days without punches (up to todayIst as Not Marked),
 * approved leaves, and holidays/weekly offs. Never marks future dates absent.
 */
async function getMonthlyAttendanceOverview({ month: monthInput, employeeId = 'all' } = {}) {
  const istNow = getIstParts(new Date());
  const monthStr = /^\d{4}-\d{2}$/.test(String(monthInput || '')) ? String(monthInput) : istNow.monthStr;
  const [yr, mo] = monthStr.split('-').map(Number);
  const lastDayOfMonth = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
  const fromDate = `${monthStr}-01`;
  const toDate = `${monthStr}-${String(lastDayOfMonth).padStart(2, '0')}`;
  const dates = enumerateDateRange(fromDate, toDate, 31);

  const Att = getModel('attendance_records');
  const Leaves = getModel('leave_requests');
  const Holidays = getModel('lenstalk_holidays_v1');

  const [agentStatus, allEmps, records, approvedLeaves, holidays] = await Promise.all([
    getBiometricAgentBannerStatus(),
    Employee.find({ supersededByEmployeeId: null }).sort({ employeeCode: 1, fullName: 1 }).lean(),
    Att.find({ date: { $gte: fromDate, $lte: toDate }, isArchived: { $ne: true } }).lean(),
    Leaves.find({ status: 'approved', isArchived: { $ne: true } }).lean(),
    Holidays.find({ date: { $gte: fromDate, $lte: toDate }, isArchived: { $ne: true } }).lean(),
  ]);

  const holidayMap = new Map(holidays.map((h) => [h.date, h]));
  const recordEmpIds = new Set(records.map((r) => String(r.employeeId || '')));
  const recordUserIds = new Set(records.map((r) => String(r.userId || '')));
  const selectableEmployees = allEmps.filter((e) =>
    doesEmployeeOverlapRange(e, fromDate, toDate) ||
    recordEmpIds.has(String(e._id)) ||
    (e.userId && recordUserIds.has(String(e.userId)))
  );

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

      // On future dates (> todayIst), only show records if explicitly entered, approved leaves, or holidays; skip empty future working days & never mark future absent
      if (isFuture && !rec && !leave && !holiday) continue;

      if (rec) {
        const durMins = computeDurationMinutes(rec.checkInAt, rec.checkOutAt, rec.elapsedMinutes);
        totalWorkingMinutes += durMins;
        const disp = resolveDisplayStatus(rec, { todayIst: istNow.dateStr, approvedLeave: leave, holiday, isSunday });
        rows.push({
          ...rec,
          employeeId: empIdStr,
          employeeCode: rec.employeeCode || emp.employeeCode || '',
          employeeName: rec.employeeName || rec.employee || emp.fullName || '',
          durationMinutes: durMins,
          durationLabel: rec.durationLabel && rec.durationLabel !== '—' ? rec.durationLabel : (rec.checkInAt && !rec.checkOutAt ? (dStr === istNow.dateStr ? 'Ongoing' : '—') : formatDurationLabel(durMins)),
          displayStatus: disp.displayStatus,
          displayLabel: disp.displayLabel,
          isVirtual: false,
        });
      } else {
        const disp = resolveDisplayStatus(null, { todayIst: istNow.dateStr, approvedLeave: leave, holiday, isSunday });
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
          source: disp.displayStatus === 'not_marked' ? 'pending' : 'calendar',
          displayStatus: disp.displayStatus,
          displayLabel: disp.displayLabel,
          remarks: leave ? `Approved leave (${leave.leaveType || 'Leave'})` : (holiday ? `Holiday: ${holiday.name}` : (isSunday ? 'Sunday Weekly Off' : '')),
        });
      }
    }
  }

  // Sort newest date first, then employeeCode ascending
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
  runAutoMarkAbsentsForDate,
  runScheduledAutoAbsentCheck,
  getBiometricAgentBannerStatus,
  getDailyAttendanceOverview,
  getMonthlyAttendanceOverview,
  getAttendanceReportData,
};
