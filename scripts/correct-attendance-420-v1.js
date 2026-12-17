/**
 * Controlled Attendance Policy Update (480m Standard / 420m Present Eligibility)
 * & Eligible Historical Record Reclassification (2026-12-14+ Phase 3G records).
 *
 * Usage:
 *   node scripts/correct-attendance-420-v1.js --dry-run
 *   node scripts/correct-attendance-420-v1.js --apply
 */
require('dotenv').config();
const mongoose = require('mongoose');
const getGenericModel = require('../src/modules/generic/generic.model');
const auditLog = require('../src/middleware/auditLogger');
const {
  BiometricConfigSettings,
  RawBiometricPunch,
  BiometricShadowDaily,
} = require('../src/modules/biometric/biometric.models');
const {
  calculateDailyFiloFromPunches,
  toIstParts,
  normalizePolicy,
} = require('../src/modules/biometric/biometric.processor');

const APPLY = process.argv.includes('--apply');
const CUTOFF_DATE = '2026-12-14';

function computeSafeDuration(rec) {
  let mins = Number(rec.elapsedMinutes || 0);
  if (
    (!Number.isFinite(mins) || mins <= 0) &&
    rec.checkInAt &&
    rec.checkOutAt &&
    /^\d{1,2}:\d{2}/.test(rec.checkInAt) &&
    /^\d{1,2}:\d{2}/.test(rec.checkOutAt)
  ) {
    const [ih, im] = rec.checkInAt.split(':').map(Number);
    const [oh, om] = rec.checkOutAt.split(':').map(Number);
    let d = (oh * 60 + om) - (ih * 60 + im);
    if (d < 0) d += 1440;
    mins = d;
  }
  return Number.isFinite(mins) ? mins : 0;
}

(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/lenstalk_os');
    const Att = getGenericModel('attendance_records');
    const Leaves = getGenericModel('leave_requests');
    const Holidays = getGenericModel('lenstalk_holidays_v1');
    const Salary = getGenericModel('salary_slips');
    const Perf = getGenericModel('employee_performance');

    const cfg = await BiometricConfigSettings.findOne({ key: 'global' });
    if (!cfg) {
      throw new Error('Global biometric_config_settings document not found.');
    }

    const sinceDate = cfg.biometricActivationCutoffIst
      ? String(cfg.biometricActivationCutoffIst).slice(0, 10)
      : CUTOFF_DATE;

    const [attRows, salarySlips, perfRows, holidays, leaves] = await Promise.all([
      Att.find({ date: { $gte: sinceDate }, isArchived: { $ne: true } }).sort({ date: 1, employeeName: 1 }).lean(),
      Salary.find({ isArchived: { $ne: true } }).lean(),
      Perf.find({ isArchived: { $ne: true } }).lean(),
      Holidays.find({ date: { $gte: sinceDate }, isArchived: { $ne: true } }).lean(),
      Leaves.find({ status: 'approved', isArchived: { $ne: true } }).lean(),
    ]);

    const paidSlipsSet = new Set(
      salarySlips
        .filter((s) => s.status === 'paid')
        .map((s) => `${String(s.employeeId || '')}|${String(s.month || '')}`)
    );
    const unpaidSlips = salarySlips
      .filter((s) => s.status !== 'paid')
      .map((s) => ({ employeeId: String(s.employeeId || ''), employee: s.employee || '', month: s.month || '', status: s.status || '' }));

    const holidayByDate = new Map(holidays.map((h) => [h.date, h]));

    const v2Policy = normalizePolicy({
      ...cfg.toObject(),
      standardWorkingMinutes: 480,
      fullDayMinutes: 420,
      policyVersion: 2,
      policyEffectiveFromDateIst: sinceDate,
    });

    const eligible = [];
    const skipped = [];

    for (const rec of attRows) {
      const mins = computeSafeDuration(rec);
      if (mins < 420 || mins >= 480) continue;

      const empIdStr = String(rec.employeeId || '');
      const ym = String(rec.date || '').slice(0, 7);
      const hasPaidSlip = paidSlipsSet.has(`${empIdStr}|${ym}`);

      const skipReasons = [];
      if (rec.status !== 'half_day') skipReasons.push(`status=${rec.status}`);
      if (rec.source !== 'biometric') skipReasons.push(`source=${rec.source}`);
      if (rec.isManualOverride === true) skipReasons.push('HR manual override');
      if (rec.isFinalized === true) skipReasons.push('attendance finalized');
      if (hasPaidSlip) skipReasons.push('finalized/paid salary slip');

      // Verify raw biometric punches exist on this date for this employee/device
      const dayPunches = await RawBiometricPunch.find({
        ...(rec.deviceSerial ? { deviceSerial: rec.deviceSerial } : {}),
        mappedEmployeeId: rec.employeeId,
        punchDateIst: rec.date,
        processingStatus: { $ne: 'QUARANTINED_OWNERSHIP' },
      }).sort({ punchTimeUtc: 1 }).lean();

      if (dayPunches.length < 2) {
        skipReasons.push(`insufficient raw biometric punches (${dayPunches.length})`);
      }

      if (skipReasons.length > 0) {
        skipped.push({
          _id: String(rec._id),
          date: rec.date,
          employeeCode: rec.employeeCode,
          employeeName: rec.employeeName,
          elapsedMinutes: mins,
          status: rec.status,
          skipReasons,
        });
        continue;
      }

      const holiday = holidayByDate.get(rec.date) || null;
      const approvedLeave = leaves.find(
        (l) => String(l.employeeId || '') === empIdStr && l.fromDate <= rec.date && (l.toDate || l.fromDate) >= rec.date
      ) || null;

      const filo = calculateDailyFiloFromPunches(dayPunches, v2Policy, {
        dateStr: rec.date,
        todayIst: toIstParts(new Date()).dateStr,
        existingAtt: rec,
        approvedLeave,
        holiday,
      });

      if (!filo || filo.derivedStatus !== 'present' || filo.elapsedMinutes < 420 || filo.elapsedMinutes >= 480) {
        skipped.push({
          _id: String(rec._id),
          date: rec.date,
          employeeCode: rec.employeeCode,
          employeeName: rec.employeeName,
          elapsedMinutes: filo ? filo.elapsedMinutes : mins,
          status: rec.status,
          skipReasons: [`FILO processor result: ${filo ? `${filo.derivedStatus} (${filo.elapsedMinutes}m)` : 'null'}`],
        });
        continue;
      }

      eligible.push({
        rec,
        filo,
        dayPunchesCount: dayPunches.length,
        hasUnpaidSlip: unpaidSlips.some((u) => u.employeeId === empIdStr && u.month.includes(ym)),
        hasSavedPerf: perfRows.some((p) => String(p.employeeId || '') === empIdStr && p.month === ym),
      });
    }

    const report = {
      mode: APPLY ? 'APPLY' : 'DRY_RUN',
      sinceDate,
      currentConfig: {
        standardWorkingMinutes: cfg.standardWorkingMinutes ?? 480,
        fullDayMinutes: cfg.fullDayMinutes,
        policyVersion: cfg.policyVersion || 1,
        policyEffectiveFromDateIst: cfg.policyEffectiveFromDateIst || '',
      },
      targetConfig: {
        standardWorkingMinutes: 480,
        fullDayMinutes: 420,
        policyVersion: 2,
        policyEffectiveFromDateIst: sinceDate,
      },
      eligibleCount: eligible.length,
      skippedCount: skipped.length,
      eligible: eligible.map((e) => ({
        _id: String(e.rec._id),
        date: e.rec.date,
        employeeCode: e.rec.employeeCode,
        employeeName: e.rec.employeeName,
        checkInAt: e.rec.checkInAt,
        checkOutAt: e.rec.checkOutAt,
        elapsedMinutes: e.rec.elapsedMinutes || e.filo.elapsedMinutes,
        previousStatus: e.rec.status,
        previousClassification: e.rec.classification || 'HALF_DAY_ELIGIBLE',
        newStatus: e.filo.derivedStatus,
        newClassification: e.filo.classification,
        rawPunchesCount: e.dayPunchesCount,
        hasUnpaidSlipFlag: e.hasUnpaidSlip,
        hasSavedPerfFlag: e.hasSavedPerf,
      })),
      skipped,
      flaggedUnpaidSlips: unpaidSlips,
      flaggedPerformanceRecords: perfRows.filter((p) => String(p.month || '') >= sinceDate.slice(0, 7)).map((p) => ({
        _id: String(p._id),
        employeeName: p.employeeName,
        month: p.month,
      })),
    };

    if (APPLY) {
      // 1. Update BiometricConfigSettings cleanly with version history
      const existingHistory = Array.isArray(cfg.policyHistory) ? [...cfg.policyHistory] : [];
      if (existingHistory.length === 0) {
        existingHistory.push({
          version: 1,
          effectiveFromDateIst: '1970-01-01',
          standardWorkingMinutes: 480,
          fullDayMinutes: 480,
          halfDayMinutes: cfg.halfDayMinutes ?? 240,
          minCheckoutGapMinutes: cfg.minCheckoutGapMinutes ?? 30,
          debounceMinutes: cfg.debounceMinutes ?? 2,
          updatedAt: cfg.createdAt || new Date(),
          updatedByName: 'System Baseline',
          note: 'Legacy 8h Present threshold before 7h policy revision',
        });
      }
      if (!existingHistory.some((h) => Number(h.version) === 2 && Number(h.fullDayMinutes) === 420)) {
        existingHistory.push({
          version: 2,
          effectiveFromDateIst: sinceDate,
          standardWorkingMinutes: 480,
          fullDayMinutes: 420,
          halfDayMinutes: cfg.halfDayMinutes ?? 240,
          minCheckoutGapMinutes: cfg.minCheckoutGapMinutes ?? 30,
          debounceMinutes: cfg.debounceMinutes ?? 2,
          updatedAt: new Date(),
          updatedByName: 'Approved Policy Upgrade',
          note: 'Standard 480m (8h), Full Day / Present minimum eligibility 420m (7h)',
        });
      }

      cfg.standardWorkingMinutes = 480;
      cfg.fullDayMinutes = 420;
      cfg.policyVersion = 2;
      cfg.policyEffectiveFromDateIst = sinceDate;
      cfg.policyHistory = existingHistory;
      await cfg.save();

      // 2. Reclassify eligible attendance_records & matching shadow docs while preserving timestamps & punches
      const nowIso = new Date().toISOString();
      let updatedCount = 0;
      for (const item of eligible) {
        const { rec, filo } = item;
        const reason = `Revised Attendance Policy v2 (standardWorkingMinutes=480, fullDayMinutes=420 effective ${sinceDate}): reclassified ${rec.elapsedMinutes || filo.elapsedMinutes}m verified biometric duty from ${rec.classification || 'HALF_DAY_ELIGIBLE'} (half_day) to ${filo.classification} (present).`;
        const auditEntry = {
          editedAt: nowIso,
          editedBy: 'system',
          editedByName: 'Attendance Policy Migration v2',
          editedByRole: 'system',
          reason,
          previousStatus: rec.status,
          newStatus: filo.derivedStatus,
          previousClassification: rec.classification || 'HALF_DAY_ELIGIBLE',
          newClassification: filo.classification,
          applicablePolicy: 'v2 (standard=480m, fullDay=420m)',
          previousCheckInAt: rec.checkInAt || '',
          newCheckInAt: rec.checkInAt || '',
          previousCheckOutAt: rec.checkOutAt || '',
          newCheckOutAt: rec.checkOutAt || '',
        };

        await Att.updateOne(
          { _id: rec._id, status: 'half_day', source: 'biometric', isManualOverride: { $ne: true }, isFinalized: { $ne: true } },
          {
            $set: {
              status: filo.derivedStatus,
              classification: filo.classification,
              classificationLabel: filo.classificationLabel,
              appliedPolicyVersion: 2,
              appliedFullDayMinutes: 420,
              appliedStandardWorkingMinutes: 480,
              lastPolicyCorrectionAt: new Date(),
            },
            $push: { correctionHistory: auditEntry },
          }
        );

        await BiometricShadowDaily.updateMany(
          { employeeId: rec.employeeId, date: rec.date },
          {
            $set: {
              classification: filo.classification,
              classificationLabel: filo.classificationLabel,
              derivedStatus: filo.derivedStatus,
              existingAttendanceStatus: filo.derivedStatus,
              appliedPolicyVersion: 2,
              appliedFullDayMinutes: 420,
              appliedStandardWorkingMinutes: 480,
              computedAt: new Date(),
            },
          }
        );

        auditLog.write({
          action: 'ATTENDANCE_POLICY_420_RECLASSIFY',
          actor: 'policy-migration-v2',
          details: `${rec.employeeName} (${rec.employeeCode}) on ${rec.date} (${rec.checkInAt}-${rec.checkOutAt}, ${rec.elapsedMinutes || filo.elapsedMinutes}m): ${rec.status}/${rec.classification || 'HALF_DAY_ELIGIBLE'} -> ${filo.derivedStatus}/${filo.classification} [Policy v2: 420m Present, 480m Standard]`,
          module: 'Biometric',
          ip: 'migration-script',
        });
        updatedCount++;
      }

      report.appliedUpdatedCount = updatedCount;
    }

    console.log(JSON.stringify(report, null, 2));
    await mongoose.disconnect();
  } catch (err) {
    console.error('Migration error:', err);
    process.exit(1);
  }
})();
