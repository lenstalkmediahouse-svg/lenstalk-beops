const {
  BiometricConfigSettings,
  BiometricDeviceUser,
  BiometricEmployeeMapping,
  RawBiometricPunch,
  BiometricShadowDaily,
} = require('./biometric.models');
const Employee = require('../employees/employee.model');
const getGenericModel = require('../generic/generic.model');
const auditLog = require('../../middleware/auditLogger');
const { evaluateBiometricEligibilityForPunch } = require('../employees/employee.eligibility');

const IST_OFFSET_MS = 330 * 60 * 1000; // Asia/Kolkata (+05:30)

const DEFAULT_ATTENDANCE_POLICY = {
  standardWorkingMinutes: 480, // 8 hours standard duty duration
  fullDayMinutes: 420,         // 7 hours minimum Present eligibility
  halfDayMinutes: 240,         // 4 hours minimum Half Day eligibility
  minCheckoutGapMinutes: 30,   // 30 minutes minimum gap from first check-in
  debounceMinutes: 2,          // 2 minutes repeated punch debounce
  syncIntervalSeconds: 300,    // 5 minutes device poll
  heartbeatIntervalSeconds: 15,
  dashboardRefreshSeconds: 15,
  timezone: 'Asia/Kolkata',
};

function normalizePolicy(rawCfg) {
  const c = rawCfg || {};
  const halfDay = Number.isFinite(Number(c.halfDayMinutes)) ? Math.max(30, Number(c.halfDayMinutes)) : DEFAULT_ATTENDANCE_POLICY.halfDayMinutes;
  const fullDay = Number.isFinite(Number(c.fullDayMinutes)) ? Math.max(halfDay, Number(c.fullDayMinutes)) : DEFAULT_ATTENDANCE_POLICY.fullDayMinutes;
  const standardWorking = Number.isFinite(Number(c.standardWorkingMinutes))
    ? Math.max(fullDay, Number(c.standardWorkingMinutes))
    : Math.max(fullDay, DEFAULT_ATTENDANCE_POLICY.standardWorkingMinutes);
  const minGap = Number.isFinite(Number(c.minCheckoutGapMinutes)) ? Math.max(0, Number(c.minCheckoutGapMinutes)) : DEFAULT_ATTENDANCE_POLICY.minCheckoutGapMinutes;
  const debounce = Number.isFinite(Number(c.debounceMinutes)) ? Math.max(0, Number(c.debounceMinutes)) : DEFAULT_ATTENDANCE_POLICY.debounceMinutes;
  const syncSec = Number.isFinite(Number(c.syncIntervalSeconds)) ? Math.max(60, Number(c.syncIntervalSeconds)) : DEFAULT_ATTENDANCE_POLICY.syncIntervalSeconds;
  const hbSec = Number.isFinite(Number(c.heartbeatIntervalSeconds)) ? Math.max(10, Number(c.heartbeatIntervalSeconds)) : DEFAULT_ATTENDANCE_POLICY.heartbeatIntervalSeconds;
  const dashSec = Number.isFinite(Number(c.dashboardRefreshSeconds)) ? Math.max(5, Number(c.dashboardRefreshSeconds)) : DEFAULT_ATTENDANCE_POLICY.dashboardRefreshSeconds;

  return {
    standardWorkingMinutes: standardWorking,
    fullDayMinutes: fullDay,
    halfDayMinutes: halfDay,
    minCheckoutGapMinutes: minGap,
    debounceMinutes: debounce,
    syncIntervalSeconds: syncSec,
    heartbeatIntervalSeconds: hbSec,
    dashboardRefreshSeconds: dashSec,
    timezone: String(c.timezone || DEFAULT_ATTENDANCE_POLICY.timezone),
    policyVersion: Number.isFinite(Number(c.policyVersion || c.version)) ? Number(c.policyVersion || c.version) : 1,
    policyEffectiveFromDateIst: String(c.policyEffectiveFromDateIst || c.effectiveFromDateIst || ''),
  };
}

/**
 * Resolves the effective FILO attendance policy for a specific original IST attendance date (YYYY-MM-DD).
 * Guarantees delayed punches are scored against the policy in effect on the attendance date itself,
 * and future policy edits never retroactively alter historical attendance records.
 */
function resolvePolicyForAttendanceDate(rawCfg, dateStr) {
  const base = normalizePolicy(rawCfg);
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '')) ? String(dateStr) : '';
  const history = Array.isArray(rawCfg?.policyHistory) ? rawCfg.policyHistory : [];

  if (cleanDate && history.length > 0) {
    const valid = history
      .filter((h) => h && /^\d{4}-\d{2}-\d{2}$/.test(String(h.effectiveFromDateIst || '')))
      .sort((a, b) => {
        const dc = String(a.effectiveFromDateIst).localeCompare(String(b.effectiveFromDateIst));
        if (dc !== 0) return dc;
        return Number(a.version || 0) - Number(b.version || 0);
      });

    let matched = null;
    for (const h of valid) {
      if (String(h.effectiveFromDateIst) <= cleanDate) {
        matched = h;
      }
    }
    if (matched) {
      const resolved = normalizePolicy({ ...rawCfg, ...matched, policyVersion: matched.version, policyEffectiveFromDateIst: matched.effectiveFromDateIst });
      return resolved;
    }
    // Date precedes earliest policyHistory entry → preserve legacy 480-minute baseline
    return {
      ...base,
      standardWorkingMinutes: 480,
      fullDayMinutes: 480,
      policyVersion: 1,
      policyEffectiveFromDateIst: '',
    };
  }

  if (cleanDate && base.policyEffectiveFromDateIst && cleanDate < base.policyEffectiveFromDateIst) {
    return {
      ...base,
      standardWorkingMinutes: 480,
      fullDayMinutes: 480,
      policyVersion: 1,
    };
  }

  return base;
}

/**
 * Converts a Date or ISO timestamp into deterministic Asia/Kolkata (+05:30) calendar fields.
 */
function toIstParts(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) {
    throw new Error('Invalid punch timestamp');
  }
  const shifted = new Date(d.getTime() + IST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  const hour = String(shifted.getUTCHours()).padStart(2, '0');
  const min = String(shifted.getUTCMinutes()).padStart(2, '0');
  return {
    dateStr: `${year}-${month}-${day}`,
    monthStr: `${year}-${month}`,
    timeStr: `${hour}:${min}`,
  };
}

function monthLabelFromYYYYMM(ym) {
  const parts = String(ym || '').split('-');
  if (parts.length !== 2) return '';
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  if (!y || !m) return '';
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' }) + ' ' + y;
}

function formatDuration(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return '—';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}h ${m}m`;
}

function findMappingForPunch(mappingsList, punchTimeUtc) {
  if (!Array.isArray(mappingsList) || mappingsList.length === 0) return null;
  const t = new Date(punchTimeUtc).getTime();
  let matched = null;
  for (const m of mappingsList) {
    if (m.isArchived) continue;
    const fromMs = m.effectiveFrom ? new Date(m.effectiveFrom).getTime() : 0;
    const toMs = m.effectiveTo ? new Date(m.effectiveTo).getTime() : Number.POSITIVE_INFINITY;
    if (t >= fromMs && t <= toMs) {
      if (!matched || m.isActive) {
        matched = m;
      }
    }
  }
  return matched;
}

/**
 * Pure First-In, Last-Out (FILO) daily biometric attendance calculator.
 * - Preserves all raw punches independently.
 * - Applies repeated-punch debounce (default 2m).
 * - Requires minimum checkout gap from first check-in (default 30m).
 * - Never locks checkout after 4h or 8h; always takes latest eligible punch.
 * - Flags short duration, within-gap punches, and single-punch missing checkout for HR review.
 */
function calculateDailyFiloFromPunches(dayPunches, policyInput, context = {}) {
  const policy = normalizePolicy(policyInput);
  const sorted = [...(dayPunches || [])].sort(
    (a, b) => new Date(a.punchTimeUtc).getTime() - new Date(b.punchTimeUtc).getTime()
  );
  if (sorted.length === 0) return null;

  const first = sorted[0];
  const firstMs = new Date(first.punchTimeUtc).getTime();
  const firstIst = toIstParts(first.punchTimeUtc);
  const dateStr = context.dateStr || first.punchDateIst || firstIst.dateStr;
  const todayIst = context.todayIst || toIstParts(new Date()).dateStr;

  const debounceMs = policy.debounceMinutes * 60 * 1000;
  const minGapMs = policy.minCheckoutGapMinutes * 60 * 1000;

  let lastKept = first;
  let debouncedPunchesCount = 0;
  let ignoredWithinGapCount = 0;
  const eligibleCheckouts = [];

  for (let i = 1; i < sorted.length; i++) {
    const p = sorted[i];
    const pMs = new Date(p.punchTimeUtc).getTime();
    if (pMs - new Date(lastKept.punchTimeUtc).getTime() < debounceMs) {
      debouncedPunchesCount++;
      continue;
    }
    lastKept = p;
    if (pMs - firstMs < minGapMs) {
      ignoredWithinGapCount++;
    } else {
      eligibleCheckouts.push(p);
    }
  }

  const checkoutPunch = eligibleCheckouts.length > 0 ? eligibleCheckouts[eligibleCheckouts.length - 1] : null;
  const checkoutIst = checkoutPunch ? toIstParts(checkoutPunch.punchTimeUtc) : null;
  const elapsedMinutes = checkoutPunch
    ? Math.max(0, Math.round((new Date(checkoutPunch.punchTimeUtc).getTime() - firstMs) / 60000))
    : 0;
  const durationLabel = checkoutPunch ? formatDuration(elapsedMinutes) : '—';

  const reviewReasons = [];
  let requiresHrReview = false;
  let overnightException = false;
  let classification = 'CHECKED_IN';
  let classificationLabel = 'Checked In';
  let derivedStatus = 'present';

  // Overnight / late-night punch detection (before 05:00 or >= 22:00 IST) kept under HR exception review
  // until a dedicated shift-boundary policy is approved.
  const hasOvernightPunch = sorted.some((p) => {
    const parts = toIstParts(p.punchTimeUtc);
    const hr = Number(parts.timeStr.slice(0, 2));
    return hr < 5 || hr >= 22;
  });
  if (hasOvernightPunch) {
    overnightException = true;
    requiresHrReview = true;
    reviewReasons.push('Overnight / late-night punch window (before 05:00 or >= 22:00 IST) — HR exception review required');
  }

  if (!checkoutPunch) {
    const isToday = dateStr === todayIst;
    classification = isToday ? 'CHECKED_IN' : 'MISSING_CHECKOUT';
    classificationLabel = isToday ? 'Checked In' : 'Missing Checkout';
    derivedStatus = 'present';
    if (!isToday) {
      requiresHrReview = true;
      reviewReasons.push('Single/missing checkout on completed day');
    }
    if (ignoredWithinGapCount > 0) {
      requiresHrReview = true;
      reviewReasons.push(
        `${ignoredWithinGapCount} punch(es) within ${policy.minCheckoutGapMinutes}m checkout gap — review if employee left early`
      );
    }
  } else if (elapsedMinutes >= policy.fullDayMinutes) {
    classification = 'FULL_DAY_ELIGIBLE';
    classificationLabel = 'Full Day Eligible';
    derivedStatus = 'present';
    // Routine repeated / within-gap punches must NOT raise unnecessary HR review alerts when a valid checkout exists
  } else if (elapsedMinutes >= policy.halfDayMinutes) {
    classification = 'HALF_DAY_ELIGIBLE';
    classificationLabel = 'Half Day Eligible';
    derivedStatus = 'half_day';
    // Provisional half-day duration only; routine repeated punches still do not raise alerts
  } else {
    classification = 'SHORT_DURATION';
    classificationLabel = 'Short Duration';
    derivedStatus = 'present';
    requiresHrReview = true;
    reviewReasons.push(`Short duration (${durationLabel}; < ${Math.floor(policy.halfDayMinutes / 60)}h half-day threshold)`);
  }

  const existingAtt = context.existingAtt || null;
  const hasOverride = !!(
    existingAtt &&
    (existingAtt.isManualOverride === true ||
      existingAtt.source === 'hr_correction' ||
      existingAtt.source === 'manual')
  );
  // Attendance finalization is evaluated independently of payroll payment status
  const attendanceFinalized = !!(existingAtt && existingAtt.isFinalized === true);

  const approvedLeave = context.approvedLeave || null;
  const holiday = context.holiday || null;
  const payrollSlipExists = Boolean(context.generatedPayrollSlip || context.finalizedSalarySlip);
  const finalizedSalarySlip = Boolean(context.finalizedSalarySlip);

  if (approvedLeave) {
    reviewReasons.push(`Approved ${approvedLeave.leaveType || 'leave'} exists on this date`);
  }
  if (holiday) {
    reviewReasons.push(`Holiday: ${holiday.name}`);
  }
  if (payrollSlipExists) {
    reviewReasons.push('Salary slip exists for this month — HR review required before altering attendance');
  }

  let finalizationState = 'PROVISIONAL';
  if (hasOverride) finalizationState = 'HR_PROTECTED';
  else if (attendanceFinalized) finalizationState = 'FINALIZED';
  else if (requiresHrReview) finalizationState = 'HR_REVIEW_REQUIRED';

  return {
    firstPunchUtc: first.punchTimeUtc,
    lastPunchUtc: checkoutPunch ? checkoutPunch.punchTimeUtc : null,
    firstPunchIst: firstIst.timeStr,
    lastPunchIst: checkoutIst ? checkoutIst.timeStr : '',
    monthStr: firstIst.monthStr,
    dateStr,
    punchCount: sorted.length,
    eligibleCheckoutCount: eligibleCheckouts.length,
    ignoredWithinGapCount,
    debouncedPunchesCount,
    elapsedMinutes,
    durationLabel,
    classification,
    classificationLabel,
    requiresHrReview,
    overnightException,
    reviewReasons,
    approvedLeaveType: approvedLeave ? String(approvedLeave.leaveType || 'leave') : '',
    holidayName: holiday ? String(holiday.name || '') : '',
    finalizationState,
    attendanceFinalized,
    affectsGeneratedPayroll: payrollSlipExists,
    affectsFinalizedPayroll: finalizedSalarySlip,
    derivedStatus,
    hasHrManualOverride: hasOverride,
    appliedPolicyVersion: policy.policyVersion || 1,
    appliedFullDayMinutes: policy.fullDayMinutes,
    appliedStandardWorkingMinutes: policy.standardWorkingMinutes,
  };
}

/**
 * Loads policy + existing attendance/leaves/holidays/salary locks and writes biometric_shadow_daily.
 * NEVER creates, modifies, or overwrites `attendance_records`, `salary_slips`, or KPIs.
 */
function getQuarantineReasonForPunch(deviceUser, punchTimeUtc) {
  if (!deviceUser || deviceUser.isArchived) return null;
  const t = new Date(punchTimeUtc).getTime();
  if (!Number.isFinite(t)) return null;

  if (deviceUser.deviceStatus === 'REMOVED_FROM_DEVICE') {
    const cutoff = deviceUser.ownershipQuarantineAfterUtc
      ? new Date(deviceUser.ownershipQuarantineAfterUtc).getTime()
      : (deviceUser.removedFromDeviceAt ? new Date(deviceUser.removedFromDeviceAt).getTime() : 0);
    if (t > cutoff) {
      return 'Punch occurred during/after uncertain window around user removal from biometric device.';
    }
  }

  if (deviceUser.deviceStatus === 'RE_MAPPING_REQUIRED') {
    const cutoff = deviceUser.ownershipQuarantineAfterUtc
      ? new Date(deviceUser.ownershipQuarantineAfterUtc).getTime()
      : 0;
    if (t > cutoff) {
      return 'Enrollment ID was previously deleted and re-enrolled — fresh HR identity mapping required.';
    }
  }

  if (deviceUser.identityReviewRequired === true) {
    const cutoff = deviceUser.ownershipQuarantineAfterUtc
      ? new Date(deviceUser.ownershipQuarantineAfterUtc).getTime()
      : (deviceUser.lastNameChangeAt ? new Date(deviceUser.lastNameChangeAt).getTime() : 0);
    if (t >= cutoff) {
      return deviceUser.identityReviewReason || 'Significant device-side name/identity change pending HR verification.';
    }
  }

  return null;
}

async function processShadowMode({ deviceSerial, biometricUserIds, effectiveFromDateIst = '' }) {
  const uniqueIds = Array.from(new Set((biometricUserIds || []).map((n) => Number(n)).filter(Number.isFinite)));
  if (uniqueIds.length === 0) {
    return { mappedPunchesUpdated: 0, unmappedPunchesCount: 0, quarantinedPunchesCount: 0, shadowDaysUpdated: 0 };
  }

  const cleanEffective = /^\d{4}-\d{2}-\d{2}$/.test(String(effectiveFromDateIst || '')) ? String(effectiveFromDateIst) : '';
  const punchQuery = {
    deviceSerial,
    biometricUserId: { $in: uniqueIds },
    processingStatus: { $in: ['UNMAPPED', 'SHADOW_READY', 'APPLIED', 'QUARANTINED_OWNERSHIP'] },
    ...(cleanEffective ? { punchDateIst: { $gte: cleanEffective } } : {}),
  };

  const [rawCfg, deviceUsers, mappings, candidatePunches] = await Promise.all([
    BiometricConfigSettings.findOne({ key: 'global' }).lean(),
    BiometricDeviceUser.find({
      deviceSerial,
      biometricUserId: { $in: uniqueIds },
      isArchived: false,
    }).lean(),
    BiometricEmployeeMapping.find({
      deviceSerial,
      biometricUserId: { $in: uniqueIds },
      isArchived: false,
    }).sort({ effectiveFrom: -1 }),
    RawBiometricPunch.find(punchQuery).sort({ punchTimeUtc: 1 }),
  ]);

  const policy = normalizePolicy(rawCfg);

  const deviceUserByBioId = new Map(deviceUsers.map((du) => [du.biometricUserId, du]));
  const mappingsByBioId = new Map();
  for (const m of mappings) {
    if (!mappingsByBioId.has(m.biometricUserId)) {
      mappingsByBioId.set(m.biometricUserId, []);
    }
    mappingsByBioId.get(m.biometricUserId).push(m);
  }

  const affectedDayKeys = new Map();
  const punchStatusOps = [];
  let unmappedPunchesCount = 0;
  let quarantinedPunchesCount = 0;

  for (const p of candidatePunches) {
    const du = deviceUserByBioId.get(p.biometricUserId) || null;
    const quarantineReason = getQuarantineReasonForPunch(du, p.punchTimeUtc);

    if (quarantineReason) {
      quarantinedPunchesCount++;
      if (p.mappedEmployeeId && p.punchDateIst) {
        const prevKey = `${p.mappedEmployeeId.toString()}|${p.punchDateIst}`;
        if (!affectedDayKeys.has(prevKey)) {
          affectedDayKeys.set(prevKey, {
            employeeId: p.mappedEmployeeId,
            employeeCode: '',
            employeeName: '',
            date: p.punchDateIst,
            biometricUserId: p.biometricUserId,
          });
        }
      }
      if (
        p.processingStatus !== 'QUARANTINED_OWNERSHIP' ||
        p.mappedEmployeeId !== null ||
        p.ownershipVerified !== false ||
        p.quarantineReason !== quarantineReason
      ) {
        punchStatusOps.push({
          updateOne: {
            filter: { _id: p._id },
            update: {
              $set: {
                processingStatus: 'QUARANTINED_OWNERSHIP',
                mappedEmployeeId: null,
                shadowDayId: null,
                ownershipVerified: false,
                quarantineReason: quarantineReason.slice(0, 300),
                processedAt: new Date(),
                processingNote: 'Quarantined pending verified employee identity',
              },
            },
          },
        });
      }
      continue;
    }

    const mapping = findMappingForPunch(mappingsByBioId.get(p.biometricUserId), p.punchTimeUtc);
    if (!mapping) {
      if (p.mappedEmployeeId && p.punchDateIst) {
        const prevKey = `${p.mappedEmployeeId.toString()}|${p.punchDateIst}`;
        if (!affectedDayKeys.has(prevKey)) {
          affectedDayKeys.set(prevKey, {
            employeeId: p.mappedEmployeeId,
            employeeCode: '',
            employeeName: '',
            date: p.punchDateIst,
            biometricUserId: p.biometricUserId,
          });
        }
      }
      // Preserve explicit ownership quarantine for pre-effectiveFrom ambiguous gap punches
      if (p.processingStatus === 'QUARANTINED_OWNERSHIP') {
        quarantinedPunchesCount++;
        continue;
      }
      unmappedPunchesCount++;
      if (p.processingStatus !== 'UNMAPPED' || p.mappedEmployeeId) {
        punchStatusOps.push({
          updateOne: {
            filter: { _id: p._id },
            update: {
              $set: {
                processingStatus: 'UNMAPPED',
                mappedEmployeeId: null,
                shadowDayId: null,
                ownershipVerified: true,
                quarantineReason: '',
                processedAt: new Date(),
              },
            },
          },
        });
      }
      continue;
    }

    const empIdStr = mapping.employeeId.toString();
    const targetNextStatus = p.processingStatus === 'APPLIED' ? 'APPLIED' : 'SHADOW_READY';
    if (
      p.processingStatus !== targetNextStatus ||
      !p.mappedEmployeeId ||
      p.mappedEmployeeId.toString() !== empIdStr ||
      p.ownershipVerified === false ||
      p.quarantineReason
    ) {
      punchStatusOps.push({
        updateOne: {
          filter: { _id: p._id },
          update: {
            $set: {
              processingStatus: targetNextStatus,
              mappedEmployeeId: mapping.employeeId,
              ownershipVerified: true,
              quarantineReason: '',
              processedAt: new Date(),
              processingNote: targetNextStatus === 'APPLIED' ? 'Applied to official attendance' : 'Shadow mode synthesized only',
            },
          },
        },
      });
    }

    const key = `${empIdStr}|${p.punchDateIst}`;
    if (!affectedDayKeys.has(key)) {
      affectedDayKeys.set(key, {
        employeeId: mapping.employeeId,
        employeeCode: mapping.employeeCode || '',
        employeeName: mapping.employeeName || '',
        date: p.punchDateIst,
        biometricUserId: p.biometricUserId,
      });
    }
  }

  if (punchStatusOps.length > 0) {
    await RawBiometricPunch.bulkWrite(punchStatusOps, { ordered: false });
  }

  const Att = getGenericModel('attendance_records');
  const Leaves = getGenericModel('leave_requests');
  const Holidays = getGenericModel('lenstalk_holidays_v1');
  const Salary = getGenericModel('salary_slips');

  const todayIst = toIstParts(new Date()).dateStr;
  const affectedDates = Array.from(new Set(Array.from(affectedDayKeys.values()).map((d) => d.date)));
  const affectedEmpIds = Array.from(new Set(Array.from(affectedDayKeys.values()).map((d) => d.employeeId.toString())));
  const affectedMonths = Array.from(new Set(affectedDates.map((d) => d.slice(0, 7))));
  const affectedMonthLabels = affectedMonths.map(monthLabelFromYYYYMM).filter(Boolean);

  const empDocs = affectedEmpIds.length > 0
    ? await Employee.find({ _id: { $in: affectedEmpIds } })
        .select('_id userId fullName employeeCode status isArchived supersededByEmployeeId joiningDate deactivatedAt employmentHistory createdAt archivedAt')
        .lean()
    : [];
  const empById = new Map(empDocs.map((e) => [e._id.toString(), e]));
  const affectedUserIds = empDocs.map((e) => e.userId ? e.userId.toString() : '').filter(Boolean);

  const [existingAtts, holidays, approvedLeaves, salarySlips] = affectedDates.length > 0
    ? await Promise.all([
        Att.find({
          $or: [
            { employeeId: { $in: affectedEmpIds } },
            ...(affectedUserIds.length > 0 ? [{ userId: { $in: affectedUserIds } }] : []),
          ],
          date: { $in: affectedDates },
          isArchived: { $ne: true },
        }).lean(),
        Holidays.find({ date: { $in: affectedDates }, isArchived: { $ne: true } }).lean(),
        Leaves.find({ employeeId: { $in: affectedEmpIds }, status: 'approved', isArchived: { $ne: true } }).lean(),
        Salary.find({
          employeeId: { $in: affectedEmpIds },
          month: { $in: [...affectedMonths, ...affectedMonthLabels] },
          isArchived: { $ne: true },
        }).lean(),
      ])
    : [[], [], [], []];

  const attByEmpDate = new Map();
  const attByUserDate = new Map();
  for (const a of existingAtts) {
    if (a.employeeId) attByEmpDate.set(`${String(a.employeeId)}|${a.date}`, a);
    if (a.userId) attByUserDate.set(`${String(a.userId)}|${a.date}`, a);
  }
  const holidayByDate = new Map(holidays.map((h) => [h.date, h]));
  const anySlipSet = new Set(salarySlips.map((s) => `${String(s.employeeId || '')}|${String(s.month || '')}`));
  const paidSlipSet = new Set(
    salarySlips.filter((s) => s.status === 'paid').map((s) => `${String(s.employeeId || '')}|${String(s.month || '')}`)
  );

  const liveAttendanceEnabled = Boolean(rawCfg && rawCfg.biometricAttendanceEnabled === true && rawCfg.shadowModeOnly === false);
  const cutoffUtc = rawCfg && rawCfg.biometricActivationCutoffUtc ? new Date(rawCfg.biometricActivationCutoffUtc) : null;
  const hasValidCutoff = Boolean(cutoffUtc && !Number.isNaN(cutoffUtc.getTime()));

  let shadowDaysUpdated = 0;
  let liveAttendanceUpdated = 0;

  for (const dayInfo of affectedDayKeys.values()) {
    const empStr = dayInfo.employeeId.toString();
    const empDoc = empById.get(empStr) || null;
    const targetUserId = empDoc && empDoc.userId ? empDoc.userId.toString() : '';
    const existingAtt = attByEmpDate.get(`${empStr}|${dayInfo.date}`) || (targetUserId ? attByUserDate.get(`${targetUserId}|${dayInfo.date}`) : null) || null;

    const dayPunches = await RawBiometricPunch.find({
      deviceSerial,
      mappedEmployeeId: dayInfo.employeeId,
      punchDateIst: dayInfo.date,
      processingStatus: { $ne: 'QUARANTINED_OWNERSHIP' },
    }).sort({ punchTimeUtc: 1 });

    if (dayPunches.length === 0) {
      await BiometricShadowDaily.deleteOne({
        employeeId: dayInfo.employeeId,
        date: dayInfo.date,
        deviceSerial,
      });
      if (
        liveAttendanceEnabled &&
        hasValidCutoff &&
        existingAtt &&
        existingAtt.source === 'biometric' &&
        existingAtt.isManualOverride !== true &&
        existingAtt.isFinalized !== true
      ) {
        await Att.deleteOne({ _id: existingAtt._id });
      }
      continue;
    }

    const holiday = holidayByDate.get(dayInfo.date) || null;
    const approvedLeave = approvedLeaves.find(
      (l) => String(l.employeeId || '') === empStr && l.fromDate <= dayInfo.date && (l.toDate || l.fromDate) >= dayInfo.date
    ) || null;
    const ym = dayInfo.date.slice(0, 7);
    const ymLabel = monthLabelFromYYYYMM(ym);
    const generatedPayrollSlip = anySlipSet.has(`${empStr}|${ym}`) || anySlipSet.has(`${empStr}|${ymLabel}`);
    const finalizedSalarySlip = paidSlipSet.has(`${empStr}|${ym}`) || paidSlipSet.has(`${empStr}|${ymLabel}`);

    const dayPolicy = resolvePolicyForAttendanceDate(rawCfg, dayInfo.date);
    const filo = calculateDailyFiloFromPunches(dayPunches, dayPolicy, {
      dateStr: dayInfo.date,
      todayIst,
      existingAtt,
      approvedLeave,
      holiday,
      generatedPayrollSlip,
      finalizedSalarySlip,
    });
    if (!filo) continue;

    const shadowDoc = await BiometricShadowDaily.findOneAndUpdate(
      { employeeId: dayInfo.employeeId, date: dayInfo.date, deviceSerial },
      {
        $set: {
          deviceSerial,
          biometricUserId: dayInfo.biometricUserId,
          employeeId: dayInfo.employeeId,
          employeeCode: dayInfo.employeeCode,
          employeeName: dayInfo.employeeName,
          date: dayInfo.date,
          month: filo.monthStr,
          firstPunchUtc: filo.firstPunchUtc,
          lastPunchUtc: filo.lastPunchUtc,
          firstPunchIst: filo.firstPunchIst,
          lastPunchIst: filo.lastPunchIst,
          punchCount: filo.punchCount,
          eligibleCheckoutCount: filo.eligibleCheckoutCount,
          ignoredWithinGapCount: filo.ignoredWithinGapCount,
          debouncedPunchesCount: filo.debouncedPunchesCount,
          elapsedMinutes: filo.elapsedMinutes,
          durationLabel: filo.durationLabel,
          classification: filo.classification,
          classificationLabel: filo.classificationLabel,
          requiresHrReview: filo.requiresHrReview,
          overnightException: filo.overnightException,
          reviewReasons: filo.reviewReasons,
          approvedLeaveType: filo.approvedLeaveType,
          holidayName: filo.holidayName,
          finalizationState: filo.finalizationState,
          attendanceFinalized: filo.attendanceFinalized,
          affectsGeneratedPayroll: filo.affectsGeneratedPayroll,
          affectsFinalizedPayroll: filo.affectsFinalizedPayroll,
          derivedStatus: filo.derivedStatus,
          existingAttendanceId: existingAtt ? existingAtt._id : null,
          existingAttendanceStatus: existingAtt ? (existingAtt.status || '') : '',
          existingAttendanceSource: existingAtt ? (existingAtt.source || '') : '',
          hasHrManualOverride: filo.hasHrManualOverride,
          wouldConflictWithManualOverride: filo.hasHrManualOverride,
          rawPunchIds: dayPunches.map((x) => x._id),
          appliedPolicyVersion: filo.appliedPolicyVersion,
          appliedFullDayMinutes: filo.appliedFullDayMinutes,
          appliedStandardWorkingMinutes: filo.appliedStandardWorkingMinutes,
          computedAt: new Date(),
        },
      },
      { upsert: true, returnDocument: 'after' }
    );
    shadowDaysUpdated++;

    // Phase 3G: Official live attendance generation ONLY when enabled, >= IST activation cutoff,
    // AND employee identity/employment period is verified eligible at each punch timestamp.
    if (liveAttendanceEnabled && hasValidCutoff) {
      const cutoffMs = cutoffUtc.getTime();
      const postCutoffPunches = dayPunches.filter((p) => new Date(p.punchTimeUtc).getTime() >= cutoffMs);
      const livePunches = [];
      const ineligiblePunches = [];
      for (const p of postCutoffPunches) {
        const elig = evaluateBiometricEligibilityForPunch(empDoc, p.punchTimeUtc);
        if (elig.eligible) {
          livePunches.push(p);
        } else {
          ineligiblePunches.push({ punch: p, reason: elig.quarantineReason });
        }
      }

      if (ineligiblePunches.length > 0) {
        await RawBiometricPunch.bulkWrite(
          ineligiblePunches.map(({ punch, reason }) => ({
            updateOne: {
              filter: { _id: punch._id },
              update: {
                $set: {
                  processingStatus: 'QUARANTINED_OWNERSHIP',
                  ownershipVerified: false,
                  quarantineReason: String(reason || 'Ineligible or missing employee identity').slice(0, 300),
                  processingNote: 'Held from official attendance — employee missing/inactive/ineligible',
                  processedAt: new Date(),
                },
              },
            },
          })),
          { ordered: false }
        );
      }

      if (livePunches.length > 0) {
        const isAutoAbsentSystem = Boolean(
          existingAtt &&
          existingAtt.source === 'auto_absent' &&
          existingAtt.isManualOverride !== true &&
          existingAtt.isFinalized !== true
        );
        const isPendingSyncSystem = Boolean(
          existingAtt &&
          (existingAtt.source === 'pending_sync' || existingAtt.status === 'pending_sync') &&
          existingAtt.isManualOverride !== true &&
          existingAtt.isFinalized !== true
        );
        const isReconcilableSystem = isAutoAbsentSystem || isPendingSyncSystem;
        const isProtectedExisting = Boolean(
          finalizedSalarySlip ||
          (existingAtt &&
            !isReconcilableSystem &&
            (existingAtt.isManualOverride === true ||
              ['hr_correction', 'manual', 'self_checkin'].includes(existingAtt.source) ||
              existingAtt.isFinalized === true))
        );

        if (isProtectedExisting) {
          const conflictReason = finalizedSalarySlip
            ? 'Biometric punch conflict: finalized payroll protects attendance — HR review required'
            : 'Biometric punch conflict: HR manual correction or finalized attendance exists — HR review required';
          await BiometricShadowDaily.updateOne(
            { _id: shadowDoc._id },
            {
              $set: {
                requiresHrReview: true,
                wouldConflictWithManualOverride: true,
              },
              $addToSet: { reviewReasons: conflictReason },
            }
          );
          await RawBiometricPunch.updateMany(
            { _id: { $in: livePunches.map((x) => x._id) } },
            {
              $set: {
                shadowDayId: shadowDoc ? shadowDoc._id : null,
                processedAt: new Date(),
                processingNote: conflictReason,
              },
            }
          );
        } else {
          const liveFilo = calculateDailyFiloFromPunches(livePunches, dayPolicy, {
            dateStr: dayInfo.date,
            todayIst,
            existingAtt,
            approvedLeave,
            holiday,
            generatedPayrollSlip,
            finalizedSalarySlip,
          });
          if (liveFilo) {
            const attPayload = {
              userId: targetUserId,
              employeeId: empStr,
              employeeCode: (empDoc && empDoc.employeeCode) || dayInfo.employeeCode || '',
              employeeName: (empDoc && empDoc.fullName) || dayInfo.employeeName || '',
              date: dayInfo.date,
              month: liveFilo.monthStr,
              checkInAt: liveFilo.firstPunchIst,
              checkOutAt: liveFilo.lastPunchIst || '',
              status: liveFilo.derivedStatus,
              source: 'biometric',
              biometricLocked: true,
              isManualOverride: false,
              isArchived: false,
              deviceSerial,
              biometricUserId: dayInfo.biometricUserId,
              elapsedMinutes: liveFilo.elapsedMinutes,
              durationLabel: liveFilo.durationLabel,
              classification: liveFilo.classification,
              classificationLabel: liveFilo.classificationLabel,
              appliedPolicyVersion: liveFilo.appliedPolicyVersion,
              appliedFullDayMinutes: liveFilo.appliedFullDayMinutes,
              appliedStandardWorkingMinutes: liveFilo.appliedStandardWorkingMinutes,
              requiresHrReview: liveFilo.requiresHrReview,
              overnightException: liveFilo.overnightException,
              reviewReasons: liveFilo.reviewReasons,
              remarks: liveFilo.requiresHrReview ? liveFilo.reviewReasons.slice(0, 2).join('; ').slice(0, 300) : '',
              lastBiometricSyncAt: new Date(),
            };

            let savedAtt;
            if (isReconcilableSystem && existingAtt) {
              const reconcEntry = {
                editedAt: new Date().toISOString(),
                editedBy: 'system',
                editedByName: 'Biometric Reconciliation',
                editedByRole: 'system',
                reason: isAutoAbsentSystem
                  ? 'Reversed system auto-absent upon valid biometric punch sync'
                  : 'Resolved Pending Sync attendance upon delayed biometric punch sync',
                previousStatus: existingAtt.status || (isAutoAbsentSystem ? 'absent' : 'pending_sync'),
                newStatus: liveFilo.derivedStatus,
                previousCheckInAt: existingAtt.checkInAt || '',
                newCheckInAt: liveFilo.firstPunchIst,
                previousCheckOutAt: existingAtt.checkOutAt || '',
                newCheckOutAt: liveFilo.lastPunchIst || '',
              };
              savedAtt = await Att.findByIdAndUpdate(
                existingAtt._id,
                {
                  $set: {
                    ...attPayload,
                    ...(isAutoAbsentSystem ? { previousAutoAbsent: true, autoAbsentReversedAt: new Date() } : {}),
                    ...(isPendingSyncSystem ? { previousPendingSync: true, pendingSyncResolvedAt: new Date(), pendingSyncReason: '' } : {}),
                  },
                  $push: { correctionHistory: reconcEntry },
                },
                { returnDocument: 'after' }
              );
              auditLog.write({
                action: isAutoAbsentSystem ? 'BIOMETRIC_AUTO_ABSENT_RECONCILED' : 'BIOMETRIC_PENDING_SYNC_RECONCILED',
                actor: 'biometric-processor',
                details: `${isAutoAbsentSystem ? 'Reversed auto-absent' : 'Resolved Pending Sync'} for ${attPayload.employeeName} (${attPayload.employeeCode}) on ${attPayload.date} -> ${attPayload.status} (${attPayload.checkInAt}-${attPayload.checkOutAt || 'open'})`,
                module: 'Biometric',
                ip: 'system',
              });
            } else if (existingAtt && existingAtt.source === 'biometric') {
              savedAtt = await Att.findByIdAndUpdate(
                existingAtt._id,
                { $set: attPayload },
                { returnDocument: 'after' }
              );
            } else {
              savedAtt = await Att.create(attPayload);
            }

            if (savedAtt) {
              liveAttendanceUpdated++;
              await RawBiometricPunch.updateMany(
                { _id: { $in: livePunches.map((x) => x._id) } },
                {
                  $set: {
                    processingStatus: 'APPLIED',
                    attendanceRecordId: savedAtt._id,
                    shadowDayId: shadowDoc ? shadowDoc._id : null,
                    ownershipVerified: true,
                    quarantineReason: '',
                    processedAt: new Date(),
                    processingNote: isAutoAbsentSystem
                      ? 'Reconciled system auto-absent into official biometric attendance'
                      : (isPendingSyncSystem
                          ? 'Resolved Pending Sync attendance into official biometric attendance'
                          : 'Applied to official attendance'),
                  },
                }
              );
            }
          }
        }
      }
    }
  }

  return {
    mappedPunchesUpdated: punchStatusOps.length,
    unmappedPunchesCount,
    quarantinedPunchesCount,
    shadowDaysUpdated,
    liveAttendanceUpdated,
  };
}

/**
 * Recalculates shadow/live attendance strictly from effectiveFromDateIst onward (defaults to today IST when called from policy changes).
 */
async function recalculateShadowAttendanceForDevice({ deviceSerial, effectiveFromDateIst = '' }) {
  const distinctIds = await BiometricEmployeeMapping.distinct('biometricUserId', {
    deviceSerial,
    isArchived: false,
  });
  if (!distinctIds || distinctIds.length === 0) {
    return { mappedPunchesUpdated: 0, unmappedPunchesCount: 0, shadowDaysUpdated: 0 };
  }
  return processShadowMode({ deviceSerial, biometricUserIds: distinctIds, effectiveFromDateIst });
}

/**
 * Generates non-destructive historical import preview for HR approval using the unified FILO engine.
 */
async function buildHistoricalImportPreview({ deviceSerial, startDate, endDate }) {
  const filter = { deviceSerial };
  if (startDate || endDate) {
    filter.punchDateIst = {};
    if (startDate) filter.punchDateIst.$gte = startDate;
    if (endDate) filter.punchDateIst.$lte = endDate;
  }

  const [rawCfg, allPunches, mappings] = await Promise.all([
    BiometricConfigSettings.findOne({ key: 'global' }).lean(),
    RawBiometricPunch.find(filter).sort({ punchTimeUtc: 1 }).lean(),
    BiometricEmployeeMapping.find({ deviceSerial, isArchived: false }).sort({ effectiveFrom: -1 }).lean(),
  ]);
  const policy = normalizePolicy(rawCfg);
  const todayIst = toIstParts(new Date()).dateStr;

  const mappingsByBioId = new Map();
  for (const m of mappings) {
    if (!mappingsByBioId.has(m.biometricUserId)) {
      mappingsByBioId.set(m.biometricUserId, []);
    }
    mappingsByBioId.get(m.biometricUserId).push(m);
  }

  const unmappedUserSet = new Set();
  const dayBuckets = new Map();
  let mappedPunchesCount = 0;
  let unmappedPunchesCount = 0;
  let quarantinedPunchesCount = 0;

  for (const p of allPunches) {
    if (p.processingStatus === 'QUARANTINED_OWNERSHIP') {
      quarantinedPunchesCount++;
      continue;
    }
    const mapping = findMappingForPunch(mappingsByBioId.get(p.biometricUserId), p.punchTimeUtc);
    if (!mapping) {
      unmappedPunchesCount++;
      unmappedUserSet.add(p.biometricUserId);
      continue;
    }
    mappedPunchesCount++;
    const key = `${mapping.employeeId.toString()}|${p.punchDateIst}`;
    if (!dayBuckets.has(key)) {
      dayBuckets.set(key, {
        employeeId: mapping.employeeId.toString(),
        employeeCode: mapping.employeeCode || '',
        employeeName: mapping.employeeName || '',
        biometricUserId: p.biometricUserId,
        date: p.punchDateIst,
        punches: [],
      });
    }
    dayBuckets.get(key).punches.push(p);
  }

  const Att = getGenericModel('attendance_records');
  const dates = Array.from(new Set(Array.from(dayBuckets.values()).map((d) => d.date)));
  const existingRecords = dates.length > 0
    ? await Att.find({ date: { $in: dates }, isArchived: { $ne: true } }).lean()
    : [];

  const existingByEmpDate = new Map();
  for (const rec of existingRecords) {
    existingByEmpDate.set(`${String(rec.employeeId || '')}|${rec.date}`, rec);
  }

  let readyToCreateDays = 0;
  let duplicateExistingDays = 0;
  let hrOverrideProtectedDays = 0;
  const previewRows = [];

  for (const [k, b] of dayBuckets.entries()) {
    const existing = existingByEmpDate.get(k);
    const dayPolicy = resolvePolicyForAttendanceDate(rawCfg, b.date);
    const filo = calculateDailyFiloFromPunches(b.punches, dayPolicy, {
      dateStr: b.date,
      todayIst,
      existingAtt: existing,
    });

    let action = 'CREATE_ATTENDANCE';
    if (existing) {
      if (existing.isManualOverride === true || existing.source === 'hr_correction' || existing.source === 'manual') {
        action = 'SKIP_HR_PROTECTED';
        hrOverrideProtectedDays++;
      } else {
        action = 'SKIP_ALREADY_EXISTS';
        duplicateExistingDays++;
      }
    } else {
      readyToCreateDays++;
    }

    if (previewRows.length < 300 && filo) {
      previewRows.push({
        employeeId: b.employeeId,
        employeeCode: b.employeeCode,
        employeeName: b.employeeName,
        biometricUserId: b.biometricUserId,
        date: b.date,
        firstPunchIst: filo.firstPunchIst,
        lastPunchIst: filo.lastPunchIst || '—',
        durationLabel: filo.durationLabel,
        classificationLabel: filo.classificationLabel,
        requiresHrReview: filo.requiresHrReview,
        punchCount: filo.punchCount,
        existingStatus: existing ? (existing.status || '') : null,
        existingSource: existing ? (existing.source || '') : null,
        plannedAction: action,
      });
    }
  }

  return {
    deviceSerial,
    startDate: startDate || null,
    endDate: endDate || null,
    policy,
    summary: {
      totalRawPunches: allPunches.length,
      mappedPunchesCount,
      unmappedPunchesCount,
      quarantinedPunchesCount,
      unmappedBiometricUserIds: Array.from(unmappedUserSet).sort((a, b) => a - b),
      totalCandidateDays: dayBuckets.size,
      readyToCreateDays,
      duplicateExistingDays,
      hrOverrideProtectedDays,
    },
    previewRows,
    previewTruncated: dayBuckets.size > previewRows.length,
  };
}

module.exports = {
  DEFAULT_ATTENDANCE_POLICY,
  normalizePolicy,
  resolvePolicyForAttendanceDate,
  toIstParts,
  findMappingForPunch,
  getQuarantineReasonForPunch,
  calculateDailyFiloFromPunches,
  processShadowMode,
  recalculateShadowAttendanceForDevice,
  buildHistoricalImportPreview,
};
