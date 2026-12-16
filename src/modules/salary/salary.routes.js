const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { authenticate, restrictTo } = require('../../middleware/auth');
const getModel = require('../generic/generic.model');
const auditLog = require('../../middleware/auditLogger');
const Employee = require('../employees/employee.model');
const {
  isEmployeeEligibleForPayrollMonth,
  buildVerifiedPersonalFilter,
  parseMonthInputToYYYYMM,
} = require('../employees/employee.eligibility');
const { getIstParts, ensureAutoAbsentConfig } = require('../attendance/attendance.automation');

const Salary = () => getModel('salary_slips');

router.use(authenticate);

/**
 * canManageSalary — true if user is a salary-managing role (super_admin/admin/hr/accountant)
 * OR was granted Accounts / HR System access via Super Admin Access Control.
 */
function canManageSalary(user) {
  if (!user) return false;
  const WRITE_ROLES = ['super_admin', 'admin', 'hr', 'accountant'];
  if (WRITE_ROLES.includes(user.primaryRole)) return true;
  const ar = user.accessRoles || [];
  return ar.includes('Accounts') || ar.includes('HR System');
}

function canReadAllSalary(user) {
  return canManageSalary(user);
}

function requireSalaryWrite(req, res, next) {
  if (!req.user) return res.status(401).json({ message: 'Not authenticated.' });
  if (!canManageSalary(req.user)) {
    return res.status(403).json({ message: 'Forbidden. Insufficient role.' });
  }
  return next();
}

/**
 * Checks whether any unresolved Pending Sync attendance exists for the target employee/month
 * so salary finalization is flagged and blocked until sync completes or HR reviews it.
 */
async function checkPendingSyncForPayroll({ employeeId = '', userId = '', monthInput = '' } = {}) {
  const ym = parseMonthInputToYYYYMM(monthInput) || getIstParts(new Date()).monthStr;
  const Att = getModel('attendance_records');
  const attQuery = {
    $or: [{ status: 'pending_sync' }, { source: 'pending_sync' }],
    date: { $regex: `^${ym}` },
    isArchived: { $ne: true },
    isManualOverride: { $ne: true },
  };
  if (employeeId || userId) {
    const idOr = [];
    if (employeeId) idOr.push({ employeeId: String(employeeId) });
    if (userId) idOr.push({ userId: String(userId) });
    attQuery.$and = [{ $or: idOr }];
  }

  const pendingRecs = await Att.find(attQuery)
    .select('employeeId employeeName employeeCode date pendingSyncReason remarks')
    .lean();

  const dates = Array.from(new Set(pendingRecs.map((r) => String(r.date || '').slice(0, 10)).filter(Boolean))).sort();
  const affectedEmployeesMap = new Map();
  for (const r of pendingRecs) {
    const k = String(r.employeeId || r.employeeName || '');
    if (!k) continue;
    if (!affectedEmployeesMap.has(k)) {
      affectedEmployeesMap.set(k, {
        employeeId: String(r.employeeId || ''),
        employeeName: r.employeeName || '',
        employeeCode: r.employeeCode || '',
        dates: [],
      });
    }
    affectedEmployeesMap.get(k).dates.push(String(r.date || '').slice(0, 10));
  }

  return {
    month: ym,
    unresolvedCount: pendingRecs.length,
    unresolvedDates: dates,
    affectedEmployees: Array.from(affectedEmployeesMap.values()),
    blocked: pendingRecs.length > 0,
  };
}

// GET /api/salary/sync-readiness
router.get('/sync-readiness', requireSalaryWrite, async (req, res) => {
  try {
    const month = req.query.month || '';
    const employeeId = req.query.employeeId || '';
    const check = await checkPendingSyncForPayroll({ employeeId, monthInput: month });
    res.json({ success: true, data: check });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// GET /api/salary
router.get('/', async (req, res) => {
  try {
    const Model = Salary();
    const filter = {};
    if (req.query.month) filter.month = req.query.month;
    if (req.query.employeeId) filter.employeeId = req.query.employeeId;
    // Employees only see their own slips (verified canonical ownership); managers see all
    if (!canReadAllSalary(req.user)) {
      const { filter: ownFilter } = await buildVerifiedPersonalFilter(req.user);
      Object.assign(filter, ownFilter);
    }
    // Archive Vault: include archived; normal view: exclude archived
    if (req.query.include_archived === 'true') {
      filter.isArchived = true;
    } else {
      filter.isArchived = { $ne: true };
    }
    const slips = await Model.find(filter).sort({ createdAt: -1 });
    res.json(slips);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// POST /api/salary
router.post('/', requireSalaryWrite, async (req, res) => {
  try {
    const Model = Salary();
    const { employeeId, month, settlementType } = req.body || {};
    let resolvedUserId = req.body.userId || '';
    let resolvedName = req.body.employee || '';

    if (employeeId && mongoose.isValidObjectId(employeeId)) {
      const emp = await Employee.findById(employeeId).lean();
      if (!emp) {
        return res.status(404).json({ message: 'Employee record not found.' });
      }
      const allowFinal = settlementType === 'final_settlement';
      const elig = isEmployeeEligibleForPayrollMonth(emp, month, allowFinal);
      if (!elig.eligible) {
        return res.status(400).json({ message: elig.reason });
      }
      if (emp.userId) resolvedUserId = emp.userId.toString();
      resolvedName = emp.fullName || resolvedName;
    }

    if (req.body.status === 'paid' && employeeId) {
      const syncCheck = await checkPendingSyncForPayroll({ employeeId: String(employeeId), userId: resolvedUserId, monthInput: month });
      if (syncCheck.blocked) {
        return res.status(400).json({
          code: 'PENDING_SYNC_PAYROLL_BLOCKED',
          message: `Cannot finalize/mark salary as paid for ${resolvedName || 'employee'} (${syncCheck.month}): ${syncCheck.unresolvedCount} Pending Sync attendance date(s) unresolved (${syncCheck.unresolvedDates.join(', ')}). Complete biometric sync or resolve via HR Attendance Review first.`,
          ...syncCheck,
        });
      }
    }

    const doc = new Model({
      ...req.body,
      employee: resolvedName,
      userId: resolvedUserId,
      settlementType: settlementType === 'final_settlement' ? 'final_settlement' : 'regular',
      createdBy: req.user._id,
    });
    await doc.save();
    res.status(201).json(doc);
  } catch (err) { res.status(400).json({ message: err.message }); }
});

// PATCH /api/salary/:id
router.patch('/:id', requireSalaryWrite, async (req, res) => {
  try {
    const Model = Salary();
    const existing = await Model.findById(req.params.id).lean();
    if (!existing) return res.status(404).json({ message: 'Salary slip not found.' });

    if (req.body && req.body.status === 'paid' && existing.status !== 'paid') {
      const syncCheck = await checkPendingSyncForPayroll({
        employeeId: existing.employeeId ? String(existing.employeeId) : '',
        userId: existing.userId ? String(existing.userId) : '',
        monthInput: req.body.month || existing.month,
      });
      if (syncCheck.blocked) {
        return res.status(400).json({
          code: 'PENDING_SYNC_PAYROLL_BLOCKED',
          message: `Cannot finalize payment for ${existing.employee || 'employee'} (${syncCheck.month}): unresolved Pending Sync attendance on ${syncCheck.unresolvedDates.join(', ')}.`,
          ...syncCheck,
        });
      }
    }

    const doc = await Model.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!doc) return res.status(404).json({ message: 'Salary slip not found.' });
    res.json(doc);
  } catch (err) { res.status(400).json({ message: err.message }); }
});

// PATCH /api/salary/:id/mark-paid
router.patch('/:id/mark-paid', requireSalaryWrite, async (req, res) => {
  try {
    const Model = Salary();
    const existing = await Model.findById(req.params.id).lean();
    if (!existing) return res.status(404).json({ message: 'Salary slip not found.' });
    if (existing.status !== 'paid') {
      const syncCheck = await checkPendingSyncForPayroll({
        employeeId: existing.employeeId ? String(existing.employeeId) : '',
        userId: existing.userId ? String(existing.userId) : '',
        monthInput: existing.month,
      });
      if (syncCheck.blocked) {
        return res.status(400).json({
          code: 'PENDING_SYNC_PAYROLL_BLOCKED',
          message: `Cannot mark salary slip as paid for ${existing.employee || 'employee'} (${syncCheck.month}): unresolved Pending Sync attendance on ${syncCheck.unresolvedDates.join(', ')}. Complete biometric sync or review via HR Attendance first.`,
          ...syncCheck,
        });
      }
    }
    const doc = await Model.findByIdAndUpdate(
      req.params.id,
      { status: 'paid', payDate: new Date().toISOString().split('T')[0] },
      { new: true }
    );
    if (!doc) return res.status(404).json({ message: 'Salary slip not found.' });
    res.json(doc);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// POST /api/salary/mark-all-paid
router.post('/mark-all-paid', requireSalaryWrite, async (req, res) => {
  try {
    const Model = Salary();
    const { month } = req.body;
    const pendingToPay = await Model.find({ status: { $ne: 'paid' }, ...(month ? { month } : {}), isArchived: { $ne: true } }).lean();
    const monthsToCheck = month
      ? [month]
      : Array.from(new Set(pendingToPay.map((s) => s.month).filter(Boolean)));
    for (const m of monthsToCheck) {
      const syncCheck = await checkPendingSyncForPayroll({ monthInput: m });
      if (syncCheck.blocked) {
        return res.status(400).json({
          code: 'PENDING_SYNC_PAYROLL_BLOCKED',
          message: `Cannot finalize payroll for ${m}: ${syncCheck.unresolvedCount} Pending Sync attendance record(s) across ${syncCheck.affectedEmployees.map((e) => e.employeeName).join(', ')} (${syncCheck.unresolvedDates.join(', ')}). Resolve synchronization first.`,
          ...syncCheck,
        });
      }
    }

    const filter = { status: { $ne: 'paid' } };
    if (month) filter.month = month;
    const payDate = new Date().toISOString().split('T')[0];
    await Model.updateMany(filter, { status: 'paid', payDate });
    res.json({ message: 'All pending slips marked as paid.' });
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// PATCH /api/salary/:id/archive  — soft-archive (moves to Archive Vault)
router.patch('/:id/archive', requireSalaryWrite, async (req, res) => {
  try {
    const Model = Salary();
    const doc = await Model.findByIdAndUpdate(
      req.params.id,
      { isArchived: true, archivedAt: new Date().toISOString() },
      { new: true }
    );
    if (!doc) return res.status(404).json({ message: 'Salary slip not found.' });
    res.json(doc);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// PATCH /api/salary/:id/restore  — restore from archive — SUPER ADMIN ONLY
router.patch('/:id/restore', restrictTo('super_admin'), async (req, res) => {
  try {
    const Model = Salary();
    const doc = await Model.findByIdAndUpdate(
      req.params.id,
      { isArchived: false, archivedAt: null },
      { new: true }
    );
    if (!doc) return res.status(404).json({ message: 'Salary slip not found.' });
    res.json(doc);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// DELETE /api/salary/:id  — permanent delete — SUPER ADMIN ONLY (via Archive Vault)
router.delete('/:id', restrictTo('super_admin'), async (req, res) => {
  try {
    const Model = Salary();
    if (req.query.permanent === 'true') {
      const doc = await Model.findByIdAndDelete(req.params.id);
      auditLog.write({ action: 'DATA_PERM_DELETE', actor: req.user?.name || 'Super Admin', details: `PERMANENT DELETE salary slip | ID: ${req.params.id}`, module: 'HR System', ip: req.ip || '—' });
      return res.json({ message: 'Salary slip permanently deleted.' });
    } else {
      await Model.findByIdAndUpdate(req.params.id, { isArchived: true, archivedAt: new Date() });
      auditLog.write({ action: 'DATA_ARCHIVE', actor: req.user?.name || 'Unknown', details: `Archived salary slip | ID: ${req.params.id}`, module: 'HR System', ip: req.ip || '—' });
      res.json({ message: 'Salary slip safely archived (Zero Data Loss Policy enforced).' });
    }
  } catch (err) { res.status(500).json({ message: err.message }); }
});

module.exports = router;
