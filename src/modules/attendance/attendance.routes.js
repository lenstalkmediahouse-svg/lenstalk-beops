const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { authenticate, restrictTo } = require('../../middleware/auth');
const auditLog = require('../../middleware/auditLogger');
const getModel = require('../generic/generic.model');
const Employee = require('../employees/employee.model');
const { BiometricConfigSettings } = require('../biometric/biometric.models');
const {
  isCanonicalActiveEmployee,
  resolveAndValidateActiveEmployee,
  buildVerifiedPersonalFilter,
} = require('../employees/employee.eligibility');
const {
  runAutoMarkAbsentsForDate,
  getDailyAttendanceOverview,
  getMonthlyAttendanceOverview,
  getAttendanceReportData,
} = require('./attendance.automation');

const Att = () => getModel('attendance_records');

// Operations Head intentionally excluded from creating/editing/archiving attendance.
// Admin & Super Admin remain included pending explicit confirmation in Phase 3C/3E.
const ATTENDANCE_MANAGER_ROLES = ['super_admin', 'hr'];
const ATTENDANCE_READ_ALL_ROLES = ['super_admin', 'admin', 'hr', 'operations_head'];
const VALID_STATUSES = ['present', 'late', 'half_day', 'absent', 'pending_sync', 'weekly_off', 'leave'];

async function isBiometricOnlyActive() {
  try {
    const cfg = await BiometricConfigSettings.findOne({ key: 'global' }).lean();
    return !!(cfg && cfg.biometricAttendanceEnabled === true);
  } catch {
    return false;
  }
}

function getClientIp(req) {
  return (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim() || '—';
}

router.use(authenticate);

/**
 * GET /api/attendance/mode
 * Accessible to all authenticated users so employee portals hide manual check-in/out when Phase 3G is active.
 */
router.get('/mode', async (req, res) => {
  try {
    const cfg = await BiometricConfigSettings.findOne({ key: 'global' }).lean();
    const enabled = !!(cfg && cfg.biometricAttendanceEnabled === true);
    const shadowOnly = cfg ? cfg.shadowModeOnly !== false : true;
    res.json({
      success: true,
      data: {
        biometricAttendanceEnabled: enabled,
        shadowModeOnly: shadowOnly,
        manualCheckInDisabled: enabled,
        biometricActivationCutoffUtc: cfg ? (cfg.biometricActivationCutoffUtc || null) : null,
        biometricActivationCutoffIst: cfg ? (cfg.biometricActivationCutoffIst || '') : '',
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/', async (req, res) => {
  try {
    const Model = Att();
    const filter = {};
    if (req.query.month) filter.month = req.query.month;
    if (req.query.date) filter.date = req.query.date;
    if (req.query.employeeId) filter.employeeId = req.query.employeeId;
    const isAdminRole = ATTENDANCE_READ_ALL_ROLES.includes(req.user.primaryRole);

    const isPersonalScope = req.query.scope === 'personal';

    if (isPersonalScope) {
      const { filter: ownFilter } = await buildVerifiedPersonalFilter(req.user);
      Object.assign(filter, ownFilter);
    } else if (req.query.userId && isAdminRole) {
      filter.userId = req.query.userId;
    } else if (!isAdminRole) {
      const { filter: ownFilter } = await buildVerifiedPersonalFilter(req.user);
      Object.assign(filter, ownFilter);
    }

    const records = await Model.find(filter).sort({ date: -1 });
    res.json(records);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

/**
 * GET /api/attendance/daily-overview?date=YYYY-MM-DD
 * Returns daily records + virtual Not Marked/Leave/Holiday rows + agent sync warning for HR/Admin/Ops Head.
 */
router.get('/daily-overview', async (req, res) => {
  try {
    if (!ATTENDANCE_READ_ALL_ROLES.includes(req.user.primaryRole)) {
      return res.status(403).json({ message: 'Forbidden: Attendance overview is restricted to HR/Admin/Operations Head.' });
    }
    const overview = await getDailyAttendanceOverview(req.query.date);
    res.json(overview);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

/**
 * GET /api/attendance/monthly-overview?month=YYYY-MM&employeeId=all|<id>
 */
router.get('/monthly-overview', async (req, res) => {
  try {
    if (!ATTENDANCE_READ_ALL_ROLES.includes(req.user.primaryRole)) {
      return res.status(403).json({ message: 'Forbidden: Attendance overview is restricted to HR/Admin/Operations Head.' });
    }
    const overview = await getMonthlyAttendanceOverview({
      month: req.query.month,
      employeeId: req.query.employeeId || 'all',
    });
    res.json(overview);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

/**
 * GET /api/attendance/report-data?from=YYYY-MM-DD&to=YYYY-MM-DD&employeeId=...
 * Read-only attendance dataset for A4 PDF reports (respects ATTENDANCE_READ_ALL_ROLES).
 */
router.get('/report-data', async (req, res) => {
  try {
    if (!ATTENDANCE_READ_ALL_ROLES.includes(req.user.primaryRole)) {
      return res.status(403).json({ message: 'Forbidden: Attendance reporting is restricted to HR/Admin/Operations Head.' });
    }
    const data = await getAttendanceReportData({
      fromDate: req.query.from,
      toDate: req.query.to,
      employeeId: req.query.employeeId || 'all',
    });
    res.json(data);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.post('/', authenticate, async (req, res) => {
  try {
    const Model = Att();
    const isManager = ATTENDANCE_MANAGER_ROLES.includes(req.user.primaryRole);

    if (!isManager) {
      if (['admin', 'operations_head'].includes(req.user.primaryRole)) {
        return res.status(403).json({
          message: 'Forbidden: Admin and Operations Head have view-only access to attendance.',
        });
      }
      if (await isBiometricOnlyActive()) {
        return res.status(403).json({
          message: 'Manual check-in is disabled. Please mark attendance using the biometric machine.',
        });
      }

      const selfUserId = req.user._id.toString();
      const selfEmpId = req.user.linkedEmployeeId ? req.user.linkedEmployeeId.toString() : '';

      // Prevent manipulating another employee's attendance via direct POST
      if (req.body.userId && String(req.body.userId) !== selfUserId) {
        return res.status(403).json({ message: 'Forbidden: Employees cannot create attendance records for another user.' });
      }
      if (req.body.employeeId && selfEmpId && String(req.body.employeeId) !== selfEmpId) {
        return res.status(403).json({ message: 'Forbidden: Employees cannot create attendance records for another employee.' });
      }

      const dateStr = String(req.body.date || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        return res.status(400).json({ message: 'Valid date (YYYY-MM-DD) is required.' });
      }

      const dupFilter = { userId: selfUserId, date: dateStr, isArchived: { $ne: true } };
      const existing = await Model.findOne(dupFilter);
      if (existing) {
        return res.status(409).json({
          message: 'Attendance already recorded for this date.',
          existingId: existing._id,
        });
      }

      let resolvedName = req.user.name || '';
      let resolvedCode = '';
      if (selfEmpId) {
        const empData = await Employee.findById(selfEmpId).lean();
        if (empData) {
          resolvedName = empData.fullName || resolvedName;
          resolvedCode = empData.employeeCode || '';
        }
      }

      const doc = new Model({
        userId: selfUserId,
        employeeId: selfEmpId || '',
        employeeName: resolvedName,
        employeeCode: resolvedCode,
        date: dateStr,
        month: dateStr.slice(0, 7),
        checkInAt: req.body.checkInAt ? String(req.body.checkInAt).slice(0, 10) : '',
        checkOutAt: req.body.checkOutAt ? String(req.body.checkOutAt).slice(0, 10) : '',
        status: 'present',
        source: 'self_checkin',
        remarks: req.body.remarks ? String(req.body.remarks).slice(0, 300) : '',
        isManualOverride: false,
        createdBy: req.user._id,
      });

      await doc.save();
      return res.status(201).json(doc);
    }

    // Manager path (HR / Super Admin)
    const providedEmpId = req.body.employeeId || req.user.linkedEmployeeId || null;
    let targetUserId = req.user._id.toString();
    let empData = null;

    if (providedEmpId) {
      const check = await resolveAndValidateActiveEmployee({ employeeId: providedEmpId });
      if (!check.ok) {
        return res.status(check.status).json({ message: check.message });
      }
      empData = check.employee;
      if (empData && empData.userId) {
        targetUserId = empData.userId.toString();
      }
    }

    const dateStr = String(req.body.date || '').trim();
    if (dateStr) {
      const dupOr = [{ userId: targetUserId }];
      if (providedEmpId) dupOr.push({ employeeId: String(providedEmpId) });
      const existing = await Model.findOne({ $or: dupOr, date: dateStr, isArchived: { $ne: true } });
      if (existing) {
        return res.status(409).json({
          message: 'Attendance already recorded for this date.',
          existingId: existing._id,
        });
      }
    }

    const status = VALID_STATUSES.includes(req.body.status) ? req.body.status : 'present';
    const reason = String(req.body.correctionReason || req.body.reason || req.body.remarks || 'Created by HR/Admin').trim().slice(0, 300);

    const {
      isManualOverride: _ignored1,
      correctionHistory: _ignored2,
      biometricLocked: _ignored3,
      ...restBody
    } = req.body;

    const doc = new Model({
      ...restBody,
      userId: targetUserId,
      employeeId: providedEmpId ? String(providedEmpId) : '',
      employeeName: (empData && empData.fullName) || req.body.employeeName || req.user.name,
      employeeCode: (empData && empData.employeeCode) || req.body.employeeCode || '',
      month: dateStr ? dateStr.slice(0, 7) : (req.body.month || ''),
      status,
      source: req.body.source || 'manual',
      isManualOverride: true,
      lastManualCorrectionAt: new Date(),
      lastManualCorrectionBy: req.user._id,
      correctionHistory: [{
        editedAt: new Date().toISOString(),
        editedBy: req.user._id.toString(),
        editedByName: req.user.name || req.user.loginId || 'HR/Admin',
        editedByRole: req.user.primaryRole,
        reason,
        previousStatus: null,
        newStatus: status,
        previousCheckInAt: null,
        newCheckInAt: req.body.checkInAt || '',
        previousCheckOutAt: null,
        newCheckOutAt: req.body.checkOutAt || '',
      }],
      createdBy: req.user._id,
    });

    await doc.save();

    auditLog.write({
      action: 'ATTENDANCE_MANUAL_CREATE',
      actor: req.user.name || req.user.loginId,
      details: `Created attendance for ${doc.employeeName} (${doc.date}) status=${doc.status} | Reason: ${reason}`,
      module: 'HR',
      ip: getClientIp(req),
    });

    res.status(201).json(doc);
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ message: 'Attendance already recorded for this date.' });
    }
    res.status(400).json({ message: err.message });
  }
});

/**
 * PATCH /api/attendance/:id/hr-correction
 * Dedicated audited endpoint requiring explicit reason and preserving immutable override history.
 */
router.patch('/:id/hr-correction', authenticate, restrictTo(...ATTENDANCE_MANAGER_ROLES), async (req, res) => {
  try {
    const Model = Att();
    const existing = await Model.findById(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Record not found.' });

    const reason = String(req.body.correctionReason || req.body.reason || '').trim();
    if (reason.length < 3) {
      return res.status(400).json({ message: 'correctionReason (minimum 3 characters) is required for HR attendance corrections.' });
    }

    const updates = {
      isManualOverride: true,
      lastManualCorrectionAt: new Date(),
      lastManualCorrectionBy: req.user._id,
    };
    if (req.body.status !== undefined) {
      if (!VALID_STATUSES.includes(req.body.status)) {
        return res.status(400).json({ message: 'Invalid attendance status.' });
      }
      updates.status = req.body.status;
    }
    if (req.body.checkInAt !== undefined) updates.checkInAt = String(req.body.checkInAt).slice(0, 10);
    if (req.body.checkOutAt !== undefined) updates.checkOutAt = String(req.body.checkOutAt).slice(0, 10);
    if (req.body.remarks !== undefined) updates.remarks = String(req.body.remarks).slice(0, 500);

    const historyEntry = {
      editedAt: new Date().toISOString(),
      editedBy: req.user._id.toString(),
      editedByName: req.user.name || req.user.loginId || 'HR/Admin',
      editedByRole: req.user.primaryRole,
      reason: reason.slice(0, 300),
      previousStatus: existing.status || '',
      newStatus: updates.status !== undefined ? updates.status : existing.status,
      previousCheckInAt: existing.checkInAt || '',
      newCheckInAt: updates.checkInAt !== undefined ? updates.checkInAt : existing.checkInAt,
      previousCheckOutAt: existing.checkOutAt || '',
      newCheckOutAt: updates.checkOutAt !== undefined ? updates.checkOutAt : existing.checkOutAt,
    };

    const doc = await Model.findByIdAndUpdate(
      req.params.id,
      { $set: updates, $push: { correctionHistory: historyEntry } },
      { returnDocument: 'after' }
    );

    auditLog.write({
      action: 'ATTENDANCE_HR_CORRECTION',
      actor: req.user.name || req.user.loginId,
      details: `HR correction on ${doc.employeeName} (${doc.date}) -> status=${doc.status} | Reason: ${reason}`,
      module: 'HR',
      ip: getClientIp(req),
    });

    res.json(doc);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.patch('/:id', authenticate, async (req, res) => {
  try {
    const Model = Att();
    const isManager = ATTENDANCE_MANAGER_ROLES.includes(req.user.primaryRole);
    const existing = await Model.findById(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Record not found.' });

    if (!isManager) {
      if (['admin', 'operations_head'].includes(req.user.primaryRole)) {
        return res.status(403).json({
          message: 'Forbidden: Admin and Operations Head have view-only access to attendance.',
        });
      }
      if (await isBiometricOnlyActive()) {
        return res.status(403).json({
          message: 'Manual attendance updates are disabled. Please mark attendance using the biometric machine.',
        });
      }
      if (existing.userId !== req.user._id.toString()) {
        return res.status(403).json({ message: 'Forbidden: You can only edit your own attendance records.' });
      }
      if (existing.isManualOverride === true || existing.source === 'biometric' || existing.source === 'hr_correction') {
        return res.status(403).json({ message: 'Forbidden: Biometric or HR-corrected attendance records cannot be altered by employees.' });
      }

      // Strict employee self-update whitelist
      const safeFields = {};
      if (req.body.checkOutAt !== undefined) {
        safeFields.checkOutAt = String(req.body.checkOutAt).slice(0, 10);
      }
      if (req.body.checkInAt !== undefined && !existing.checkInAt) {
        safeFields.checkInAt = String(req.body.checkInAt).slice(0, 10);
      }
      if (req.body.remarks !== undefined) {
        safeFields.remarks = String(req.body.remarks).slice(0, 300);
      }

      if (Object.keys(safeFields).length === 0) {
        return res.status(403).json({ message: 'Forbidden: Employees cannot modify restricted attendance fields.' });
      }

      const doc = await Model.findByIdAndUpdate(req.params.id, { $set: safeFields }, { new: true });
      return res.json(doc);
    }

    // Manager edit (HR / Admin / Super Admin)
    // Allow clean Super Admin Archive Vault restore (only resetting isArchived: false) without requiring HR override reason
    const isArchiveRestoreOnly =
      req.user?.primaryRole === 'super_admin' &&
      req.body.isArchived === false &&
      req.body.status === undefined &&
      req.body.checkInAt === undefined &&
      req.body.checkOutAt === undefined;

    if (isArchiveRestoreOnly) {
      const doc = await Model.findByIdAndUpdate(
        req.params.id,
        { $set: { isArchived: false, archivedAt: null } },
        { returnDocument: 'after' }
      );
      auditLog.write({
        action: 'ATTENDANCE_RESTORE',
        actor: req.user.name || req.user.loginId,
        details: `Restored attendance record ${doc._id} (${doc.employeeName}, ${doc.date}) from Archive Vault`,
        module: 'HR',
        ip: getClientIp(req),
      });
      return res.json(doc);
    }

    const explicitReason = String(req.body.correctionReason || req.body.reason || req.body.remarks || '').trim();
    const bioActiveNow = await isBiometricOnlyActive();
    if ((existing.source === 'biometric' || existing.biometricLocked || bioActiveNow) && explicitReason.length < 3) {
      return res.status(400).json({ message: 'correctionReason or remarks (min 3 chars) is required when editing or overriding attendance records.' });
    }

    const reason = explicitReason || 'HR/Admin attendance edit';
    const {
      _id: _i1,
      correctionHistory: _i2,
      isManualOverride: _i3,
      createdBy: _i4,
      ...restBody
    } = req.body;

    const historyEntry = {
      editedAt: new Date().toISOString(),
      editedBy: req.user._id.toString(),
      editedByName: req.user.name || req.user.loginId || 'HR/Admin',
      editedByRole: req.user.primaryRole,
      reason: reason.slice(0, 300),
      previousStatus: existing.status || '',
      newStatus: restBody.status !== undefined ? restBody.status : existing.status,
      previousCheckInAt: existing.checkInAt || '',
      newCheckInAt: restBody.checkInAt !== undefined ? restBody.checkInAt : existing.checkInAt,
      previousCheckOutAt: existing.checkOutAt || '',
      newCheckOutAt: restBody.checkOutAt !== undefined ? restBody.checkOutAt : existing.checkOutAt,
    };

    const doc = await Model.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          ...restBody,
          isManualOverride: true,
          lastManualCorrectionAt: new Date(),
          lastManualCorrectionBy: req.user._id,
        },
        $push: { correctionHistory: historyEntry },
      },
      { new: true }
    );

    auditLog.write({
      action: 'ATTENDANCE_MANUAL_UPDATE',
      actor: req.user.name || req.user.loginId,
      details: `Updated attendance for ${doc.employeeName} (${doc.date}) -> status=${doc.status} | Reason: ${reason}`,
      module: 'HR',
      ip: getClientIp(req),
    });

    res.json(doc);
  } catch (err) { res.status(400).json({ message: err.message }); }
});

router.post('/auto-mark-absents', authenticate, restrictTo(...ATTENDANCE_MANAGER_ROLES), async (req, res) => {
  try {
    const { date, employees } = req.body || {};
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
      return res.status(400).json({ message: 'Valid date (YYYY-MM-DD) is required.' });
    }
    const requestedIds = Array.isArray(employees) && employees.length > 0
      ? employees.map((e) => e?._id).filter((id) => id && mongoose.isValidObjectId(id))
      : null;

    const result = await runAutoMarkAbsentsForDate(date, {
      triggeredBy: req.user?.name || req.user?.loginId || 'HR',
      actorUserId: req.user._id,
      respectCutoffForToday: false,
      eligibleEmployeeFilterIds: requestedIds,
    });

    if (result.skipped) {
      return res.json({ message: `Skipped auto-marking for ${date}: ${result.reason}`, created: [], ...result });
    }
    res.json({
      message: `${result.createdCount} absent record(s) created for ${date}.`,
      created: result.created,
      ...result,
    });
  } catch (err) { res.status(500).json({ message: err.message }); }
});

router.patch('/:id/archive', authenticate, restrictTo(...ATTENDANCE_MANAGER_ROLES), async (req, res) => {
  try {
    const Model = Att();
    const doc = await Model.findByIdAndUpdate(req.params.id, { isArchived: true, archivedAt: new Date().toISOString() }, { new: true });
    if (!doc) return res.status(404).json({ message: 'Record not found.' });
    auditLog.write({
      action: 'ATTENDANCE_ARCHIVE',
      actor: req.user.name || req.user.loginId,
      details: `Archived attendance ${doc._id} (${doc.employeeName}, ${doc.date})`,
      module: 'HR',
      ip: getClientIp(req),
    });
    res.json(doc);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

router.delete('/:id', authenticate, restrictTo(...ATTENDANCE_MANAGER_ROLES), async (req, res) => {
  try {
    const Model = Att();
    if (req.query.permanent === 'true') {
      if (req.user?.primaryRole !== 'super_admin') {
        return res.status(403).json({ message: 'Forbidden: Permanent delete is restricted to Super Admin only.' });
      }
      await Model.findByIdAndDelete(req.params.id);
      return res.json({ message: 'Attendance record permanently deleted.' });
    } else {
      await Model.findByIdAndUpdate(req.params.id, { isArchived: true, archivedAt: new Date() });
      res.json({ message: 'Attendance record safely archived (Zero Data Loss Policy enforced).' });
    }
  } catch (err) { res.status(500).json({ message: err.message }); }
});

module.exports = router;
