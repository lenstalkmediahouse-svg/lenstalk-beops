const express = require('express');
const router = express.Router();
const { authenticate, restrictTo } = require('../../middleware/auth');
const getModel = require('../generic/generic.model');
const auditLog = require('../../middleware/auditLogger');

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

// GET /api/salary
router.get('/', async (req, res) => {
  try {
    const Model = Salary();
    const filter = {};
    if (req.query.month) filter.month = req.query.month;
    if (req.query.employeeId) filter.employeeId = req.query.employeeId;
    // Employees only see their own slips; admin/accountant/Accounts-role see all
    if (!canReadAllSalary(req.user)) {
      filter.userId = req.user._id.toString();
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
    const doc = new Model({ ...req.body, createdBy: req.user._id });
    await doc.save();
    res.status(201).json(doc);
  } catch (err) { res.status(400).json({ message: err.message }); }
});

// PATCH /api/salary/:id
router.patch('/:id', requireSalaryWrite, async (req, res) => {
  try {
    const Model = Salary();
    const doc = await Model.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!doc) return res.status(404).json({ message: 'Salary slip not found.' });
    res.json(doc);
  } catch (err) { res.status(400).json({ message: err.message }); }
});

// PATCH /api/salary/:id/mark-paid
router.patch('/:id/mark-paid', requireSalaryWrite, async (req, res) => {
  try {
    const Model = Salary();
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
