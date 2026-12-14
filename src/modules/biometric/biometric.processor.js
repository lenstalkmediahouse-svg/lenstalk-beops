const {
  BiometricEmployeeMapping,
  RawBiometricPunch,
  BiometricShadowDaily,
} = require('./biometric.models');
const getGenericModel = require('../generic/generic.model');

const IST_OFFSET_MS = 330 * 60 * 1000; // Asia/Kolkata (+05:30)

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

function findMappingForPunch(mappingsList, punchTimeUtc) {
  if (!Array.isArray(mappingsList) || mappingsList.length === 0) return null;
  const t = new Date(punchTimeUtc).getTime();
  // Prefer currently active mapping when effectiveFrom <= punchTime, or historical mapping spanning punchTime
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
 * Shadow-mode processor: synthesizes daily summaries into `biometric_shadow_daily`
 * ONLY. Never creates, modifies, or overwrites `attendance_records`, salary slips, or KPIs.
 */
async function processShadowMode({ deviceSerial, biometricUserIds }) {
  const uniqueIds = Array.from(new Set((biometricUserIds || []).map((n) => Number(n)).filter(Number.isFinite)));
  if (uniqueIds.length === 0) {
    return { mappedPunchesUpdated: 0, unmappedPunchesCount: 0, shadowDaysUpdated: 0 };
  }

  const mappings = await BiometricEmployeeMapping.find({
    deviceSerial,
    biometricUserId: { $in: uniqueIds },
    isArchived: false,
  }).sort({ effectiveFrom: -1 });

  const mappingsByBioId = new Map();
  for (const m of mappings) {
    if (!mappingsByBioId.has(m.biometricUserId)) {
      mappingsByBioId.set(m.biometricUserId, []);
    }
    mappingsByBioId.get(m.biometricUserId).push(m);
  }

  const candidatePunches = await RawBiometricPunch.find({
    deviceSerial,
    biometricUserId: { $in: uniqueIds },
    processingStatus: { $in: ['UNMAPPED', 'SHADOW_READY'] },
  }).sort({ punchTimeUtc: 1 });

  const affectedDayKeys = new Map(); // `${employeeId}|${punchDateIst}` -> { employeeId, date, biometricUserId, mapping }
  const punchStatusOps = [];
  let unmappedPunchesCount = 0;

  for (const p of candidatePunches) {
    const list = mappingsByBioId.get(p.biometricUserId);
    const mapping = findMappingForPunch(list, p.punchTimeUtc);
    if (!mapping) {
      unmappedPunchesCount++;
      if (p.processingStatus !== 'UNMAPPED' || p.mappedEmployeeId) {
        punchStatusOps.push({
          updateOne: {
            filter: { _id: p._id },
            update: { $set: { processingStatus: 'UNMAPPED', mappedEmployeeId: null, processedAt: new Date() } },
          },
        });
      }
      continue;
    }

    const empIdStr = mapping.employeeId.toString();
    if (p.processingStatus !== 'SHADOW_READY' || !p.mappedEmployeeId || p.mappedEmployeeId.toString() !== empIdStr) {
      punchStatusOps.push({
        updateOne: {
          filter: { _id: p._id },
          update: {
            $set: {
              processingStatus: 'SHADOW_READY',
              mappedEmployeeId: mapping.employeeId,
              processedAt: new Date(),
              processingNote: 'Shadow mode synthesized only',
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
  let shadowDaysUpdated = 0;

  for (const dayInfo of affectedDayKeys.values()) {
    const dayPunches = await RawBiometricPunch.find({
      deviceSerial,
      mappedEmployeeId: dayInfo.employeeId,
      punchDateIst: dayInfo.date,
    }).sort({ punchTimeUtc: 1 });

    if (dayPunches.length === 0) continue;

    const first = dayPunches[0];
    const last = dayPunches[dayPunches.length - 1];
    const firstIst = toIstParts(first.punchTimeUtc);
    const lastIst = toIstParts(last.punchTimeUtc);

    const existingAtt = await Att.findOne({
      employeeId: dayInfo.employeeId.toString(),
      date: dayInfo.date,
      isArchived: { $ne: true },
    });

    const hasOverride = !!(existingAtt && (existingAtt.isManualOverride === true || existingAtt.source === 'hr_correction' || existingAtt.source === 'manual'));

    await BiometricShadowDaily.findOneAndUpdate(
      { employeeId: dayInfo.employeeId, date: dayInfo.date, deviceSerial },
      {
        $set: {
          deviceSerial,
          biometricUserId: dayInfo.biometricUserId,
          employeeId: dayInfo.employeeId,
          employeeCode: dayInfo.employeeCode,
          employeeName: dayInfo.employeeName,
          date: dayInfo.date,
          month: firstIst.monthStr,
          firstPunchUtc: first.punchTimeUtc,
          lastPunchUtc: last.punchTimeUtc,
          firstPunchIst: firstIst.timeStr,
          lastPunchIst: lastIst.timeStr,
          punchCount: dayPunches.length,
          derivedStatus: 'present',
          existingAttendanceId: existingAtt ? existingAtt._id : null,
          existingAttendanceStatus: existingAtt ? (existingAtt.status || '') : '',
          existingAttendanceSource: existingAtt ? (existingAtt.source || '') : '',
          hasHrManualOverride: hasOverride,
          wouldConflictWithManualOverride: hasOverride,
          rawPunchIds: dayPunches.map((x) => x._id),
          computedAt: new Date(),
        },
      },
      { upsert: true, returnDocument: 'after' }
    );
    shadowDaysUpdated++;
  }

  return {
    mappedPunchesUpdated: punchStatusOps.length,
    unmappedPunchesCount,
    shadowDaysUpdated,
  };
}

/**
 * Generates non-destructive historical import preview for HR approval.
 */
async function buildHistoricalImportPreview({ deviceSerial, startDate, endDate }) {
  const filter = { deviceSerial };
  if (startDate || endDate) {
    filter.punchDateIst = {};
    if (startDate) filter.punchDateIst.$gte = startDate;
    if (endDate) filter.punchDateIst.$lte = endDate;
  }

  const allPunches = await RawBiometricPunch.find(filter).sort({ punchTimeUtc: 1 }).lean();
  const mappings = await BiometricEmployeeMapping.find({
    deviceSerial,
    isArchived: false,
  }).sort({ effectiveFrom: -1 }).lean();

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

  for (const p of allPunches) {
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
        firstPunchUtc: p.punchTimeUtc,
        lastPunchUtc: p.punchTimeUtc,
        punchCount: 0,
      });
    }
    const b = dayBuckets.get(key);
    if (new Date(p.punchTimeUtc) < new Date(b.firstPunchUtc)) b.firstPunchUtc = p.punchTimeUtc;
    if (new Date(p.punchTimeUtc) > new Date(b.lastPunchUtc)) b.lastPunchUtc = p.punchTimeUtc;
    b.punchCount += 1;
  }

  const Att = getGenericModel('attendance_records');
  const dates = Array.from(new Set(Array.from(dayBuckets.values()).map((d) => d.date)));
  const existingRecords = dates.length > 0
    ? await Att.find({ date: { $in: dates }, isArchived: { $ne: true } }).lean()
    : [];

  const existingByEmpDate = new Map();
  for (const rec of existingRecords) {
    const k = `${String(rec.employeeId || '')}|${rec.date}`;
    existingByEmpDate.set(k, rec);
  }

  let readyToCreateDays = 0;
  let duplicateExistingDays = 0;
  let hrOverrideProtectedDays = 0;
  const previewRows = [];

  for (const [k, b] of dayBuckets.entries()) {
    const existing = existingByEmpDate.get(k);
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

    if (previewRows.length < 300) {
      previewRows.push({
        employeeId: b.employeeId,
        employeeCode: b.employeeCode,
        employeeName: b.employeeName,
        biometricUserId: b.biometricUserId,
        date: b.date,
        firstPunchIst: toIstParts(b.firstPunchUtc).timeStr,
        lastPunchIst: toIstParts(b.lastPunchUtc).timeStr,
        punchCount: b.punchCount,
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
    summary: {
      totalRawPunches: allPunches.length,
      mappedPunchesCount,
      unmappedPunchesCount,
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
  toIstParts,
  findMappingForPunch,
  processShadowMode,
  buildHistoricalImportPreview,
};
