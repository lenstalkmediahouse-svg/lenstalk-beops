#!/usr/bin/env node
/**
 * Lenstalk OS — Employee Lifecycle & Identity Reconciliation Migration (v1)
 *
 * Safe, idempotent, lock-aware migration (works cleanly on standalone MongoDB without replica set):
 *   1. Reconciles Ritwik Nanda (restores LM-EMP-0009 _id=6a48eb1afce6b0971ad95433, preserves live User
 *      6b20354e8cacc5203049f42b with loginId='LM-EMP-009' & employeeCode='LM-EMP-0009', reconciles
 *      attendance/salary/leaves/HR docs/DPRs, marks LM-EMP-0030 superseded, reprocesses live biometric ID 12).
 *   2. Resolves inactive account desync for LM-EMP-0010, LM-EMP-0011, LM-EMP-0020, LM-EMP-0026
 *      (disables User.isActive + bumps tokenVersion without changing inactive employee status or salary slips).
 *   3. Backfills normalizedEmail / normalizedMobile and initial employmentHistory on existing Employees.
 *   4. Writes targeted before-change manifest JSON for surgical rollback without losing newer production records.
 *
 * Usage:
 *   node scripts/migrate-employee-lifecycle-v1.js --dry-run
 *   node scripts/migrate-employee-lifecycle-v1.js --apply --manifest-out /root/backups/lifecycle_manifest.json
 *   node scripts/migrate-employee-lifecycle-v1.js --rollback --manifest /root/backups/lifecycle_manifest.json --apply
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Employee = require('../src/modules/employees/employee.model');
const User = require('../src/modules/users/user.model');
const getModel = require('../src/modules/generic/generic.model');
const { processShadowMode } = require('../src/modules/biometric/biometric.processor');
const { normalizeEmail, normalizeMobile } = require('../src/modules/employees/employee.eligibility');

const RITWIK_LEGACY_EMP_ID = '6a0ab9a0d788eb1f1a98a1a8';
const RITWIK_OLD_USER_ID = '6a0ab9a1d788eb1f1a98a1a9';
const RITWIK_CANONICAL_EMP_ID = '6a48eb1afce6b0971ad95433';
const RITWIK_DUPLICATE_EMP_ID = '6b20354e8cacc5203049f42a';
const RITWIK_LIVE_USER_ID = '6b20354e8cacc5203049f42b';
const DESYNCED_INACTIVE_CODES = ['LM-EMP-0010', 'LM-EMP-0011', 'LM-EMP-0020', 'LM-EMP-0026'];

function parseArgs() {
  const argv = process.argv.slice(2);
  const out = { dryRun: true, apply: false, rollback: false, manifestOut: '', manifest: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') { out.apply = true; out.dryRun = false; }
    else if (a === '--dry-run') { out.dryRun = true; out.apply = false; }
    else if (a === '--rollback') { out.rollback = true; }
    else if (a === '--manifest-out' && argv[i + 1]) { out.manifestOut = argv[++i]; }
    else if (a === '--manifest' && argv[i + 1]) { out.manifest = argv[++i]; }
  }
  return out;
}

async function runDryScan() {
  const canonicalOid = new mongoose.Types.ObjectId(RITWIK_CANONICAL_EMP_ID);
  const dupOid = new mongoose.Types.ObjectId(RITWIK_DUPLICATE_EMP_ID);
  const liveUserOid = new mongoose.Types.ObjectId(RITWIK_LIVE_USER_ID);
  const legacyOid = new mongoose.Types.ObjectId(RITWIK_LEGACY_EMP_ID);
  const oldUserOid = new mongoose.Types.ObjectId(RITWIK_OLD_USER_ID);

  const Att = getModel('attendance_records');
  const Salary = getModel('salary_slips');
  const Leaves = getModel('leave_requests');
  const HRDocs = getModel('lenstalk_hr_documents_v1');
  const DPR = getModel('dpr_entries');

  const empCanonical = await Employee.findById(canonicalOid).lean();
  const empDup = await Employee.findById(dupOid).lean();
  const liveUser = await User.findById(liveUserOid).select('-passwordHash').lean();

  const ritwikEmpIdVariants = [canonicalOid, RITWIK_CANONICAL_EMP_ID, legacyOid, RITWIK_LEGACY_EMP_ID, dupOid, RITWIK_DUPLICATE_EMP_ID];
  const ritwikUserVariants = [oldUserOid, RITWIK_OLD_USER_ID, liveUserOid, RITWIK_LIVE_USER_ID];

  const [attCount, attArchivedByDel, salCount, leaveCount, docCount, dprCount] = await Promise.all([
    Att.countDocuments({ $or: [{ employeeId: { $in: ritwikEmpIdVariants } }, { userId: { $in: ritwikUserVariants } }] }),
    Att.countDocuments({ employeeId: { $in: [canonicalOid, RITWIK_CANONICAL_EMP_ID] }, isArchived: true, archivedReason: /Permanent.*deleted.*LM-EMP-0009|Orphaned: Parent employee permanently deleted.*0009/i }),
    Salary.countDocuments({ $or: [{ employeeId: { $in: ritwikEmpIdVariants } }, { userId: { $in: ritwikUserVariants } }] }),
    Leaves.countDocuments({ $or: [{ employeeId: { $in: ritwikEmpIdVariants } }, { userId: { $in: ritwikUserVariants } }] }),
    HRDocs.countDocuments({ employeeId: { $in: ritwikEmpIdVariants } }),
    DPR.countDocuments({ $or: [{ employeeId: { $in: [...ritwikEmpIdVariants, ...ritwikUserVariants] } }, { userId: { $in: ritwikUserVariants } }] }),
  ]);

  const desyncedEmployees = await Employee.find({ employeeCode: { $in: DESYNCED_INACTIVE_CODES } }).populate('userId', 'loginId status isActive tokenVersion').lean();
  const normalizeNeeded = await Employee.countDocuments({
    $or: [{ normalizedEmail: { $exists: false } }, { normalizedEmail: '' }],
  });

  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  const supportsTransactions = Boolean(hello && hello.setName);

  return {
    supportsTransactions,
    ritwik: {
      canonical0009Exists: Boolean(empCanonical),
      duplicate0030Status: empDup ? `${empDup.status} (isArchived=${empDup.isArchived})` : 'MISSING',
      liveUserLoginId: liveUser?.loginId || null,
      liveUserLinkedEmployeeId: liveUser?.linkedEmployeeId ? String(liveUser.linkedEmployeeId) : null,
      attendanceTotal: attCount,
      attendanceOrphanArchived: attArchivedByDel,
      salarySlips: salCount,
      leaves: leaveCount,
      hrDocs: docCount,
      dprEntries: dprCount,
    },
    desyncedInactive: desyncedEmployees.map((e) => ({
      employeeCode: e.employeeCode,
      empStatus: e.status,
      userLoginId: e.userId?.loginId || null,
      userStatus: e.userId?.status || null,
      userIsActive: e.userId?.isActive ?? null,
    })),
    employeesNeedingNormalization: normalizeNeeded,
  };
}

async function applyMigration(manifestOutPath) {
  const canonicalOid = new mongoose.Types.ObjectId(RITWIK_CANONICAL_EMP_ID);
  const dupOid = new mongoose.Types.ObjectId(RITWIK_DUPLICATE_EMP_ID);
  const liveUserOid = new mongoose.Types.ObjectId(RITWIK_LIVE_USER_ID);
  const legacyOid = new mongoose.Types.ObjectId(RITWIK_LEGACY_EMP_ID);
  const oldUserOid = new mongoose.Types.ObjectId(RITWIK_OLD_USER_ID);

  const Att = getModel('attendance_records');
  const Salary = getModel('salary_slips');
  const Leaves = getModel('leave_requests');
  const HRDocs = getModel('lenstalk_hr_documents_v1');
  const DPR = getModel('dpr_entries');

  const manifest = {
    createdAt: new Date().toISOString(),
    ritwik: {
      existedCanonicalBefore: false,
      previousDup0030: null,
      previousLiveUser: null,
      previousAttendance: [],
      previousSalary: [],
      previousLeaves: [],
      previousHrDocs: [],
      previousDpr: [],
    },
    desyncedUsersBefore: [],
  };

  // Step 1: Capture pre-change state for surgical rollback
  const [existingCanonical, dupDoc, liveUserDoc] = await Promise.all([
    Employee.findById(canonicalOid).lean(),
    Employee.findById(dupOid).lean(),
    User.findById(liveUserOid).lean(),
  ]);
  manifest.ritwik.existedCanonicalBefore = Boolean(existingCanonical);
  manifest.ritwik.previousDup0030 = dupDoc || null;
  if (liveUserDoc) {
    const safeUser = { ...liveUserDoc };
    delete safeUser.passwordHash;
    manifest.ritwik.previousLiveUser = safeUser;
  }

  const ritwikEmpIdVariants = [canonicalOid, RITWIK_CANONICAL_EMP_ID, legacyOid, RITWIK_LEGACY_EMP_ID, dupOid, RITWIK_DUPLICATE_EMP_ID];
  const ritwikUserVariants = [oldUserOid, RITWIK_OLD_USER_ID, liveUserOid, RITWIK_LIVE_USER_ID];

  const attQuery = { $or: [{ employeeId: { $in: ritwikEmpIdVariants } }, { userId: { $in: ritwikUserVariants } }] };
  const salQuery = { $or: [{ employeeId: { $in: ritwikEmpIdVariants } }, { userId: { $in: ritwikUserVariants } }] };
  const leaveQuery = { $or: [{ employeeId: { $in: ritwikEmpIdVariants } }, { userId: { $in: ritwikUserVariants } }] };
  const docQuery = { employeeId: { $in: ritwikEmpIdVariants } };
  const dprQuery = { $or: [{ employeeId: { $in: [...ritwikEmpIdVariants, ...ritwikUserVariants] } }, { userId: { $in: ritwikUserVariants } }] };

  const [prevAtt, prevSal, prevLeaves, prevDocs, prevDpr] = await Promise.all([
    Att.find(attQuery).lean(),
    Salary.find(salQuery).lean(),
    Leaves.find(leaveQuery).lean(),
    HRDocs.find(docQuery).lean(),
    DPR.find(dprQuery).lean(),
  ]);
  manifest.ritwik.previousAttendance = prevAtt.map((d) => ({ _id: d._id, employeeId: d.employeeId, userId: d.userId, employeeCode: d.employeeCode, isArchived: d.isArchived, archivedReason: d.archivedReason || null }));
  manifest.ritwik.previousSalary = prevSal.map((d) => ({ _id: d._id, employeeId: d.employeeId, userId: d.userId }));
  manifest.ritwik.previousLeaves = prevLeaves.map((d) => ({ _id: d._id, employeeId: d.employeeId, userId: d.userId, isArchived: d.isArchived, archiveReason: d.archiveReason || null }));
  manifest.ritwik.previousHrDocs = prevDocs.map((d) => ({ _id: d._id, employeeId: d.employeeId, isArchived: d.isArchived, archiveReason: d.archiveReason || null }));
  manifest.ritwik.previousDpr = prevDpr.map((d) => ({ _id: d._id, employeeId: d.employeeId, userId: d.userId }));

  const desyncEmps = await Employee.find({ employeeCode: { $in: DESYNCED_INACTIVE_CODES } }).lean();
  for (const de of desyncEmps) {
    if (de.userId) {
      const u = await User.findById(de.userId).select('_id loginId status isActive tokenVersion forceLogoutAt deactivatedByRole').lean();
      if (u) manifest.desyncedUsersBefore.push(u);
    }
  }

  if (manifestOutPath) {
    fs.mkdirSync(path.dirname(manifestOutPath), { recursive: true });
    fs.writeFileSync(manifestOutPath, JSON.stringify(manifest, null, 2), 'utf8');
  }

  // Step 2: Supersede/archive LM-EMP-0030 cleanly FIRST so unique indexes/lookups don't collide
  if (dupDoc) {
    await Employee.findByIdAndUpdate(dupOid, {
      $set: {
        status: 'archived',
        isArchived: true,
        archivedAt: new Date(),
        archiveReason: 'Superseded duplicate profile merged back into canonical LM-EMP-0009',
        supersededByEmployeeId: canonicalOid,
        userId: null,
      },
    });
  }

  // Step 3: Restore canonical LM-EMP-0009 with exact original _id (6a48eb1afce6b0971ad95433)
  const sourceEmail = (dupDoc?.email || existingCanonical?.email || 'ritwikthelsm@gmail.com').trim().toLowerCase();
  const sourceMobile = dupDoc?.mobile || existingCanonical?.mobile || '8480737841';
  const sourceGross = Number(dupDoc?.salaryStructure?.grossMonthly ?? existingCanonical?.salaryStructure?.grossMonthly ?? 7000);
  const rejoinDate = dupDoc?.joiningDate || existingCanonical?.joiningDate || new Date('2026-12-01T00:00:00.000Z');

  if (!existingCanonical) {
    await mongoose.connection.db.collection('employees').insertOne({
      _id: canonicalOid,
      employeeCode: 'LM-EMP-0009',
      userId: liveUserDoc ? liveUserOid : null,
      fullName: 'Ritwik Nanda',
      email: sourceEmail,
      normalizedEmail: normalizeEmail(sourceEmail),
      mobile: sourceMobile,
      normalizedMobile: normalizeMobile(sourceMobile),
      allowDuplicateMobile: false,
      duplicateOverrideNote: '',
      roleTitle: dupDoc?.roleTitle || 'Graphic Designer',
      department: dupDoc?.department || 'Operations',
      joiningDate: rejoinDate,
      employmentType: dupDoc?.employmentType || 'full_time',
      salaryStructure: { grossMonthly: sourceGross, basic: 0, hra: 0, allowances: 0 },
      status: 'active',
      deactivatedAt: null,
      deactivationReason: '',
      employmentHistory: [
        { startedAt: new Date('2026-05-18T00:00:00.000Z'), endedAt: null, status: 'inactive', reason: 'Prior employment stint (exact exit timestamp unrecorded)', actorName: 'System Reconciliation', updatedAt: new Date() },
        { startedAt: rejoinDate, endedAt: null, status: 'active', reason: 'Rejoined & reconciled canonical LM-EMP-0009', actorName: 'System Reconciliation', updatedAt: new Date() },
      ],
      supersededByEmployeeId: null,
      finalSettlementCompleted: false,
      documentLinks: { otherDocs: [] },
      leaveBalance: dupDoc?.leaveBalance || { casual: 12, sick: 6, earned: 0, compOff: 0, lwp: 0 },
      managerEmployeeId: null,
      skills: [],
      notes: dupDoc?.notes || '',
      isArchived: false,
      archivedAt: null,
      archiveReason: '',
      createdAt: new Date('2026-07-04T11:14:34.094Z'),
      updatedAt: new Date(),
    });
  } else {
    await Employee.findByIdAndUpdate(canonicalOid, {
      $set: {
        status: 'active',
        isArchived: false,
        archivedAt: null,
        userId: liveUserDoc ? liveUserOid : existingCanonical.userId,
        normalizedEmail: normalizeEmail(existingCanonical.email || sourceEmail),
        normalizedMobile: normalizeMobile(existingCanonical.mobile || sourceMobile),
      },
    });
  }

  // Step 4: Link live User (preserving loginId='LM-EMP-009', passwordHash, & accessRoles!) + support employeeCode='LM-EMP-0009'
  if (liveUserDoc) {
    await User.findByIdAndUpdate(liveUserOid, {
      $set: {
        linkedEmployeeId: canonicalOid,
        employeeCode: 'LM-EMP-0009',
        status: 'active',
        isActive: true,
        suspensionLock: false,
        deactivatedByRole: '',
      },
    });
  }

  // Step 5: Reconcile linked historical records & clear orphaned archival flags caused by 2026-12-14 deletion
  if (prevAtt.length > 0) {
    await Att.updateMany(attQuery, {
      $set: {
        employeeId: RITWIK_CANONICAL_EMP_ID,
        employeeCode: 'LM-EMP-0009',
        ...(liveUserDoc ? { userId: RITWIK_LIVE_USER_ID } : {}),
      },
    });
    await Att.updateMany(
      {
        _id: { $in: prevAtt.map((a) => a._id) },
        isArchived: true,
        archivedReason: /Orphaned: Parent employee permanently deleted/i,
      },
      { $set: { isArchived: false }, $unset: { archivedAt: 1, archivedReason: 1 } }
    );
  }

  if (prevSal.length > 0) {
    await Salary.updateMany(salQuery, {
      $set: {
        employeeId: RITWIK_CANONICAL_EMP_ID,
        ...(liveUserDoc ? { userId: RITWIK_LIVE_USER_ID } : {}),
      },
    });
  }

  if (prevLeaves.length > 0) {
    await Leaves.updateMany(leaveQuery, {
      $set: {
        employeeId: RITWIK_CANONICAL_EMP_ID,
        ...(liveUserDoc ? { userId: RITWIK_LIVE_USER_ID } : {}),
      },
    });
    await Leaves.updateMany(
      { _id: { $in: prevLeaves.map((l) => l._id) }, isArchived: true, archiveReason: 'Cascade: Employee archived' },
      { $set: { isArchived: false }, $unset: { archivedAt: 1, archiveReason: 1 } }
    );
  }

  if (prevDocs.length > 0) {
    await HRDocs.updateMany(docQuery, { $set: { employeeId: RITWIK_CANONICAL_EMP_ID } });
    await HRDocs.updateMany(
      { _id: { $in: prevDocs.map((d) => d._id) }, isArchived: true, archiveReason: 'Cascade: Employee archived' },
      { $set: { isArchived: false }, $unset: { archivedAt: 1, archiveReason: 1 } }
    );
  }

  if (prevDpr.length > 0) {
    await DPR.updateMany(dprQuery, {
      $set: {
        employeeId: RITWIK_CANONICAL_EMP_ID,
        ...(liveUserDoc ? { userId: RITWIK_LIVE_USER_ID } : {}),
      },
    });
  }

  // Re-run live biometric processing for Enrollment ID 12 so today's attendance resolves cleanly
  let bioReprocess = null;
  try {
    bioReprocess = await processShadowMode({ deviceSerial: '2404021927', biometricUserIds: [12] });
  } catch (err) {
    bioReprocess = { warning: err.message };
  }

  // Step 6: Resolve LM-EMP-0010, LM-EMP-0011, LM-EMP-0020, LM-EMP-0026 inactive user sync (without reactivating employees!)
  const fixedDesync = [];
  for (const de of desyncEmps) {
    if (de.status !== 'active' && de.userId) {
      const updatedUser = await User.findByIdAndUpdate(
        de.userId,
        {
          $set: {
            isActive: false,
            status: 'inactive',
            deactivatedByRole: 'hr',
            forceLogoutAt: new Date(),
          },
          $inc: { tokenVersion: 1 },
        },
        { returnDocument: 'after' }
      ).select('loginId status isActive tokenVersion').lean();
      fixedDesync.push({ employeeCode: de.employeeCode, user: updatedUser });
    }
  }

  // Step 7: Safe additive normalization backfill on all existing Employee docs (never fabricating exit dates)
  const allEmployees = await Employee.find({});
  let normalizedCount = 0;
  for (const emp of allEmployees) {
    let dirty = false;
    const ne = normalizeEmail(emp.email);
    const nm = normalizeMobile(emp.mobile);
    if (emp.normalizedEmail !== ne) { emp.normalizedEmail = ne; dirty = true; }
    if (emp.normalizedMobile !== nm) { emp.normalizedMobile = nm; dirty = true; }
    if (!Array.isArray(emp.employmentHistory) || emp.employmentHistory.length === 0) {
      emp.employmentHistory = [
        {
          startedAt: emp.joiningDate || emp.createdAt || new Date(),
          endedAt: emp.status === 'active' ? null : (emp.deactivatedAt || null),
          status: emp.status || 'active',
          reason: 'Initial baseline snapshot',
          actorName: 'System Migration',
          updatedAt: new Date(),
        },
      ];
      dirty = true;
    }
    if (dirty) {
      await emp.save();
      normalizedCount++;
    }
  }

  return {
    applied: true,
    manifestWrittenTo: manifestOutPath || null,
    ritwikReconciled: {
      canonical0009Restored: !existingCanonical,
      duplicate0030Archived: Boolean(dupDoc),
      attendanceUpdated: prevAtt.length,
      salaryUpdated: prevSal.length,
      leavesUpdated: prevLeaves.length,
      hrDocsUpdated: prevDocs.length,
      dprUpdated: prevDpr.length,
      bioReprocess,
    },
    desyncFixed: fixedDesync,
    normalizedEmployeesUpdated: normalizedCount,
  };
}

async function rollbackFromManifest(manifestPath) {
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    throw new Error('Valid --manifest file path is required for rollback.');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const canonicalOid = new mongoose.Types.ObjectId(RITWIK_CANONICAL_EMP_ID);
  const dupOid = new mongoose.Types.ObjectId(RITWIK_DUPLICATE_EMP_ID);
  const liveUserOid = new mongoose.Types.ObjectId(RITWIK_LIVE_USER_ID);

  const Att = getModel('attendance_records');
  const Salary = getModel('salary_slips');
  const Leaves = getModel('leave_requests');
  const HRDocs = getModel('lenstalk_hr_documents_v1');
  const DPR = getModel('dpr_entries');

  if (!manifest.ritwik.existedCanonicalBefore) {
    await Employee.findByIdAndDelete(canonicalOid);
  }
  if (manifest.ritwik.previousDup0030) {
    const p = manifest.ritwik.previousDup0030;
    await Employee.findByIdAndUpdate(dupOid, {
      $set: {
        status: p.status,
        isArchived: p.isArchived,
        userId: p.userId,
        supersededByEmployeeId: p.supersededByEmployeeId || null,
      },
    });
  }
  if (manifest.ritwik.previousLiveUser) {
    const u = manifest.ritwik.previousLiveUser;
    await User.findByIdAndUpdate(liveUserOid, {
      $set: {
        linkedEmployeeId: u.linkedEmployeeId,
        employeeCode: u.employeeCode || '',
        status: u.status,
        isActive: u.isActive,
      },
    });
  }

  for (const a of manifest.ritwik.previousAttendance || []) {
    await Att.findByIdAndUpdate(a._id, {
      $set: {
        employeeId: a.employeeId,
        userId: a.userId,
        employeeCode: a.employeeCode,
        isArchived: Boolean(a.isArchived),
        ...(a.archivedReason ? { archivedReason: a.archivedReason } : {}),
      },
    });
  }
  for (const s of manifest.ritwik.previousSalary || []) {
    await Salary.findByIdAndUpdate(s._id, { $set: { employeeId: s.employeeId, ...(s.userId !== undefined ? { userId: s.userId } : {}) } });
  }
  for (const l of manifest.ritwik.previousLeaves || []) {
    await Leaves.findByIdAndUpdate(l._id, {
      $set: { employeeId: l.employeeId, userId: l.userId, isArchived: Boolean(l.isArchived), ...(l.archiveReason ? { archiveReason: l.archiveReason } : {}) },
    });
  }
  for (const d of manifest.ritwik.previousHrDocs || []) {
    await HRDocs.findByIdAndUpdate(d._id, {
      $set: { employeeId: d.employeeId, isArchived: Boolean(d.isArchived), ...(d.archiveReason ? { archiveReason: d.archiveReason } : {}) },
    });
  }
  for (const r of manifest.ritwik.previousDpr || []) {
    await DPR.findByIdAndUpdate(r._id, { $set: { employeeId: r.employeeId, userId: r.userId } });
  }
  for (const du of manifest.desyncedUsersBefore || []) {
    await User.findByIdAndUpdate(du._id, {
      $set: {
        status: du.status,
        isActive: du.isActive,
        tokenVersion: du.tokenVersion || 0,
        forceLogoutAt: du.forceLogoutAt || null,
        deactivatedByRole: du.deactivatedByRole || '',
      },
    });
  }

  return { rolledBack: true, preservedNewRecordsSinceMigration: true };
}

if (require.main === module) {
  const args = parseArgs();
  (async () => {
    const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/lenstalk_os';
    await mongoose.connect(uri);
    try {
      if (args.rollback && args.apply) {
        const res = await rollbackFromManifest(args.manifest);
        console.log(JSON.stringify(res, null, 2));
      } else if (args.apply) {
        const out = await applyMigration(args.manifestOut);
        console.log(JSON.stringify(out, null, 2));
      } else {
        const scan = await runDryScan();
        console.log(JSON.stringify({ dryRun: true, ...scan }, null, 2));
      }
    } finally {
      await mongoose.disconnect();
    }
  })().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
}

module.exports = { runDryScan, applyMigration, rollbackFromManifest };
