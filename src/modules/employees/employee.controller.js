const Employee = require('./employee.model');
const User = require('../users/user.model');
const auditLog = require('../../middleware/auditLogger');
const getModel = require('../generic/generic.model');
const { BiometricEmployeeMapping } = require('../biometric/biometric.models');
const {
  normalizeEmail,
  normalizeMobile,
  generateSecureTempPassword,
  isCanonicalActiveEmployee,
  findDuplicateEmployee,
  resolveAccountState,
  isEmployeeEligibleForPayrollMonth,
  scanEmployeeDependencies,
} = require('./employee.eligibility');

function getClientIp(req) {
  return (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim() || '—';
}

/**
 * Synchronizes User account active state + session revocation when Employee status changes.
 * - Never modifies User.passwordHash, primaryRole, or accessRoles.
 * - Never overrides an independent Super Admin suspensionLock during HR reactivation.
 */
async function syncLinkedUserForEmployeeStatus(emp, nextStatus, { actorName = 'HR', actorRole = 'hr', reason = '' } = {}) {
  if (!emp || !emp.userId) {
    return {
      user: null,
      accountState: resolveAccountState(emp, null),
    };
  }
  const user = await User.findById(emp.userId);
  if (!user) {
    return {
      user: null,
      accountState: resolveAccountState(emp, null),
    };
  }

  const normalized = String(nextStatus || '').toLowerCase();
  const isNowActive = normalized === 'active' && emp.isArchived !== true && !emp.supersededByEmployeeId;

  if (isNowActive) {
    // Reactivation: respect independent Super Admin suspensionLock!
    if (user.suspensionLock === true || user.status === 'suspended') {
      return {
        user,
        accountState: resolveAccountState(emp, user),
      };
    }
    if (user.isActive === false || user.status !== 'active') {
      user.isActive = true;
      user.status = 'active';
      user.deactivatedByRole = '';
      if (emp.employeeCode && !user.employeeCode) {
        user.employeeCode = emp.employeeCode;
      }
      await user.save({ validateModifiedOnly: true });
    }
    return {
      user,
      accountState: resolveAccountState(emp, user),
    };
  }

  // Deactivating / Terminating / Archiving: disable login and immediately revoke all active sessions
  user.isActive = false;
  if (!user.suspensionLock) {
    user.status = 'inactive';
    user.deactivatedByRole = actorRole || 'hr';
  }
  user.tokenVersion = Number(user.tokenVersion || 0) + 1;
  user.forceLogoutAt = new Date();
  await user.save({ validateModifiedOnly: true });

  auditLog.write({
    action: 'ACCOUNT_AUTO_DISABLE',
    actor: actorName,
    details: `Auto-disabled login ${user.loginId} and revoked active sessions (${emp.employeeCode} -> ${nextStatus})${reason ? ' | Reason: ' + reason : ''}`,
    module: 'Access Control',
    ip: 'system',
  });

  return {
    user,
    accountState: resolveAccountState(emp, user),
  };
}

/**
 * GET /api/employees
 * Supports centralized ?context=directory_active|payroll_regular|payroll_history|pending_settlement|historical_lookup
 * and optional ?month=YYYY-MM and ?archived=true.
 */
exports.getAll = async (req, res) => {
  try {
    const context = String(req.query.context || '').trim();
    const filter = { supersededByEmployeeId: null };

    if (req.query.archived === 'true') {
      filter.isArchived = true;
    } else if (req.query.includeArchived === 'true' || context === 'historical_lookup' || context === 'payroll_history' || context === 'pending_settlement') {
      // Allow querying across non-superseded history when context requires it
    } else {
      filter.isArchived = { $ne: true };
      filter.status = { $ne: 'archived' };
    }

    if (req.query.status && req.query.archived !== 'true' && !context) {
      const validStatuses = ['active', 'inactive', 'terminated'];
      if (validStatuses.includes(req.query.status)) {
        filter.status = req.query.status;
      }
    }
    if (req.query.department) filter.department = req.query.department;

    const employees = await Employee.find(filter)
      .populate('userId', 'loginId primaryRole accessRoles status isActive suspensionLock suspensionReason deactivatedByRole employeeCode linkedEmployeeId lastLoginAt')
      .sort({ employeeCode: 1, createdAt: -1 })
      .lean();

    // Load salary slip summary for settlement & payroll contexts cleanly in one query
    const empIds = employees.map((e) => e._id);
    const empIdStrings = empIds.map((id) => id.toString());
    const SalaryModel = getModel('salary_slips');
    const slipRows = empIdStrings.length > 0
      ? await SalaryModel.find({
          employeeId: { $in: [...empIds, ...empIdStrings] },
          isArchived: { $ne: true },
        })
          .select('employeeId status month')
          .lean()
      : [];

    const slipsByEmp = new Map();
    for (const s of slipRows) {
      const k = String(s.employeeId || '');
      if (!k) continue;
      if (!slipsByEmp.has(k)) slipsByEmp.set(k, { total: 0, pending: 0 });
      const stats = slipsByEmp.get(k);
      stats.total += 1;
      if (s.status !== 'paid') stats.pending += 1;
    }

    let enriched = employees.map((e) => {
      const userDoc = e.userId && typeof e.userId === 'object' ? e.userId : null;
      const acct = resolveAccountState(e, userDoc);
      const slipStats = slipsByEmp.get(e._id.toString()) || { total: 0, pending: 0 };
      return {
        ...e,
        ...acct,
        totalSlipsCount: slipStats.total,
        pendingSlipsCount: slipStats.pending,
      };
    });

    if (context === 'directory_active' || context === 'active') {
      enriched = enriched.filter((e) => isCanonicalActiveEmployee(e));
    } else if (context === 'payroll_regular') {
      const monthParam = req.query.month || '';
      const allowFinal = req.query.allowFinalSettlement === 'true';
      enriched = enriched.filter((e) => isEmployeeEligibleForPayrollMonth(e, monthParam, allowFinal).eligible);
    } else if (context === 'payroll_history' || context === 'salary_filter') {
      enriched = enriched.filter((e) => isCanonicalActiveEmployee(e) || e.totalSlipsCount > 0);
    } else if (context === 'pending_settlement') {
      enriched = enriched.filter(
        (e) =>
          !isCanonicalActiveEmployee(e) &&
          (e.pendingSlipsCount > 0 || (['inactive', 'terminated'].includes(e.status) && !e.finalSettlementCompleted))
      );
    }

    res.json(enriched);
  } catch (err) {
    console.error('Get all employees error:', err);
    res.status(500).json({ message: err.message });
  }
};

/**
 * GET /api/employees/:id
 */
exports.getById = async (req, res) => {
  try {
    const emp = await Employee.findById(req.params.id)
      .populate('userId', 'loginId primaryRole accessRoles status isActive suspensionLock suspensionReason deactivatedByRole employeeCode linkedEmployeeId lastLoginAt')
      .lean();
    if (!emp) return res.status(404).json({ message: 'Employee not found.' });
    const acct = resolveAccountState(emp, emp.userId && typeof emp.userId === 'object' ? emp.userId : null);
    res.json({ ...emp, ...acct });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/**
 * POST /api/employees
 * Creates a canonical employee record + cryptographically random linked User account.
 * Rejects normalized email and normalized mobile duplicates across active, inactive, and archived records.
 */
exports.create = async (req, res) => {
  try {
    const {
      fullName, email, mobile, roleTitle, department,
      joiningDate, employmentType, grossMonthly,
      leaveCL, leaveSL, leaveEL, leaveCompOff,
      skills, notes, status,
      allowDuplicateMobile, duplicateOverrideNote,
    } = req.body;

    if (!fullName || !email) {
      return res.status(400).json({ message: 'Full name and email are required.' });
    }

    const dup = await findDuplicateEmployee({ email, mobile });
    if (dup.emailMatch) {
      const m = dup.emailMatch;
      return res.status(409).json({
        duplicate: true,
        conflictField: 'email',
        existingEmployee: m,
        message: `Duplicate email matches existing employee ${m.fullName} (${m.employeeCode}, status: ${m.isArchived ? 'archived' : m.status}). Please reactivate or restore that profile instead of creating a duplicate.`,
      });
    }

    if (dup.mobileMatch) {
      const canOverrideMobile = Boolean(allowDuplicateMobile === true && req.user?.primaryRole === 'super_admin');
      if (!canOverrideMobile) {
        const m = dup.mobileMatch;
        return res.status(409).json({
          duplicate: true,
          conflictField: 'mobile',
          canSuperAdminOverride: true,
          existingEmployee: m,
          message: `Duplicate mobile number matches existing employee ${m.fullName} (${m.employeeCode}, status: ${m.isArchived ? 'archived' : m.status}). Reactivate the existing employee, or ask Super Admin to grant an audited shared-mobile exception if two different people share a number.`,
        });
      }
      auditLog.write({
        action: 'DUPLICATE_MOBILE_EXCEPTION_APPROVED',
        actor: req.user?.name || req.user?.loginId || 'Super Admin',
        details: `Super Admin approved shared mobile (${dup.normMobile}) for new employee "${fullName}" (matches ${dup.mobileMatch.employeeCode}). Note: ${String(duplicateOverrideNote || 'Confirmed distinct person').slice(0, 200)}`,
        module: 'HR System',
        ip: getClientIp(req),
      });
    }

    // Check if an unrelated User already owns this normalized email before creating Employee
    const existingUser = await User.findOne({ email: dup.normEmail });
    if (existingUser && existingUser.linkedEmployeeId) {
      return res.status(409).json({
        duplicate: true,
        conflictField: 'user_email',
        message: `A login account (${existingUser.loginId}) with email "${dup.normEmail}" already exists.`,
      });
    }

    const joinedAt = joiningDate ? new Date(joiningDate) : new Date();
    const initStatus = status === 'inactive' ? 'inactive' : 'active';

    const employee = new Employee({
      fullName: fullName.trim(),
      email: dup.normEmail,
      normalizedEmail: dup.normEmail,
      mobile: mobile || '',
      normalizedMobile: dup.normMobile,
      allowDuplicateMobile: Boolean(dup.mobileMatch && allowDuplicateMobile),
      duplicateOverrideNote: String(duplicateOverrideNote || '').slice(0, 300),
      roleTitle: roleTitle || '',
      department: department || 'General',
      joiningDate: Number.isNaN(joinedAt.getTime()) ? new Date() : joinedAt,
      employmentType: employmentType || 'full_time',
      salaryStructure: {
        grossMonthly: (grossMonthly !== undefined && grossMonthly !== '') ? Number(grossMonthly) : 0,
      },
      leaveBalance: {
        casual: Number(leaveCL) || 12,
        sick: Number(leaveSL) || 6,
        earned: Number(leaveEL) || 0,
        compOff: Number(leaveCompOff) || 0,
      },
      skills: skills || [],
      notes: notes || '',
      status: initStatus,
      deactivatedAt: initStatus === 'active' ? null : new Date(),
      employmentHistory: [
        {
          startedAt: Number.isNaN(joinedAt.getTime()) ? new Date() : joinedAt,
          endedAt: initStatus === 'active' ? null : new Date(),
          status: initStatus,
          reason: 'Initial onboarding',
          actorName: req.user?.name || req.user?.loginId || 'HR',
          updatedAt: new Date(),
        },
      ],
    });

    await employee.save();

    const loginId = employee.employeeCode;
    const tempPassword = generateSecureTempPassword();

    let createdUser = null;
    try {
      const loginConflict = await User.findOne({ $or: [{ loginId }, { email: dup.normEmail }] });
      if (loginConflict) {
        // Compensate: roll back newly inserted Employee so we never leak half-created duplicates
        await Employee.findByIdAndDelete(employee._id);
        return res.status(409).json({
          duplicate: true,
          conflictField: 'loginId',
          message: `Conflicting user account (${loginConflict.loginId}) already exists for email/code. Onboarding aborted safely.`,
        });
      }

      createdUser = new User({
        name: fullName.trim(),
        email: dup.normEmail,
        mobile: mobile || '',
        loginId,
        employeeCode: employee.employeeCode,
        passwordHash: tempPassword,
        primaryRole: 'employee',
        accessRoles: ['employee'],
        linkedEmployeeId: employee._id,
        status: initStatus,
        isActive: initStatus === 'active',
        createdBy: req.user._id,
      });
      await createdUser.save();

      employee.userId = createdUser._id;
      await employee.save();
    } catch (userErr) {
      if (createdUser?._id) await User.findByIdAndDelete(createdUser._id).catch(() => {});
      await Employee.findByIdAndDelete(employee._id).catch(() => {});
      throw userErr;
    }

    const result = await Employee.findById(employee._id)
      .populate('userId', 'loginId primaryRole accessRoles status isActive employeeCode')
      .lean();
    const acct = resolveAccountState(result, result.userId);

    auditLog.write({
      action: 'DATA_CREATE',
      actor: req.user?.name || req.user?.loginId || 'Unknown',
      details: `Created employee: ${fullName} (${loginId}) | ID: ${employee._id}`,
      module: 'HR System',
      ip: getClientIp(req),
    });

    res.status(201).json({
      employee: { ...result, ...acct },
      user: { loginId: createdUser.loginId, tempPassword },
      message: `Employee created. Login ID: ${loginId} — share the one-time credentials securely. Super Admin can adjust roles or reset passwords in Access Control.`,
    });
  } catch (err) {
    console.error('Create employee error:', err);
    res.status(500).json({ message: err.message });
  }
};

/**
 * PATCH /api/employees/:id
 * Updates employee profile and synchronizes linked User active state & sessions if status changes.
 * Never alters User.passwordHash, primaryRole, accessRoles, or Super Admin suspensionLock.
 */
exports.update = async (req, res) => {
  try {
    const {
      fullName, email, mobile, roleTitle, department,
      joiningDate, employmentType, grossMonthly,
      leaveCL, leaveSL, leaveEL, leaveCompOff,
      status, skills, notes, reason,
      allowDuplicateMobile, duplicateOverrideNote,
    } = req.body;

    const emp = await Employee.findById(req.params.id);
    if (!emp) return res.status(404).json({ message: 'Employee not found.' });
    if (emp.supersededByEmployeeId) {
      return res.status(409).json({ message: 'Superseded duplicate profile cannot be edited.' });
    }

    if (email !== undefined || mobile !== undefined) {
      const nextEmail = email !== undefined ? email : emp.email;
      const nextMobile = mobile !== undefined ? mobile : emp.mobile;
      const dup = await findDuplicateEmployee({
        email: nextEmail,
        mobile: nextMobile,
        excludeEmployeeId: emp._id,
      });
      if (dup.emailMatch) {
        return res.status(409).json({
          duplicate: true,
          conflictField: 'email',
          existingEmployee: dup.emailMatch,
          message: `Email "${dup.normEmail}" is already used by ${dup.emailMatch.fullName} (${dup.emailMatch.employeeCode}).`,
        });
      }
      if (dup.mobileMatch && !(allowDuplicateMobile === true && req.user?.primaryRole === 'super_admin')) {
        return res.status(409).json({
          duplicate: true,
          conflictField: 'mobile',
          canSuperAdminOverride: true,
          existingEmployee: dup.mobileMatch,
          message: `Mobile number matches ${dup.mobileMatch.fullName} (${dup.mobileMatch.employeeCode}).`,
        });
      }
      if (email !== undefined) emp.email = dup.normEmail;
      if (mobile !== undefined) {
        emp.mobile = mobile;
        if (dup.mobileMatch && allowDuplicateMobile) {
          emp.allowDuplicateMobile = true;
          emp.duplicateOverrideNote = String(duplicateOverrideNote || '').slice(0, 300);
        }
      }
    }

    const prevStatus = emp.status;
    if (fullName) emp.fullName = fullName.trim();
    if (roleTitle !== undefined) emp.roleTitle = roleTitle;
    if (department) emp.department = department;
    if (joiningDate) emp.joiningDate = joiningDate;
    if (employmentType) emp.employmentType = employmentType;
    if (grossMonthly !== undefined && grossMonthly !== '') emp.salaryStructure.grossMonthly = Number(grossMonthly);
    if (leaveCL !== undefined) emp.leaveBalance.casual = Number(leaveCL);
    if (leaveSL !== undefined) emp.leaveBalance.sick = Number(leaveSL);
    if (leaveEL !== undefined) emp.leaveBalance.earned = Number(leaveEL);
    if (leaveCompOff !== undefined) emp.leaveBalance.compOff = Number(leaveCompOff);
    if (skills) emp.skills = skills;
    if (notes !== undefined) emp.notes = notes;

    const actorName = req.user?.name || req.user?.loginId || 'HR';
    const nextStatus = status && ['active', 'inactive', 'terminated'].includes(status) ? status : prevStatus;
    const statusChanged = nextStatus !== prevStatus;

    if (statusChanged) {
      const now = new Date();
      emp.status = nextStatus;
      if (nextStatus === 'active') {
        emp.deactivatedAt = null;
        emp.deactivationReason = '';
        emp.employmentHistory = Array.isArray(emp.employmentHistory) ? emp.employmentHistory : [];
        emp.employmentHistory.push({
          startedAt: now,
          endedAt: null,
          status: 'active',
          reason: String(reason || 'Reactivated via HR edit').slice(0, 300),
          actorName,
          updatedAt: now,
        });
      } else {
        emp.deactivatedAt = now;
        emp.deactivationReason = String(reason || `Marked ${nextStatus}`).slice(0, 300);
        emp.employmentHistory = Array.isArray(emp.employmentHistory) ? emp.employmentHistory : [];
        const lastOpen = [...emp.employmentHistory].reverse().find((h) => !h.endedAt);
        if (lastOpen) {
          lastOpen.endedAt = now;
          lastOpen.status = nextStatus;
          lastOpen.reason = emp.deactivationReason;
          lastOpen.actorName = actorName;
          lastOpen.updatedAt = now;
        } else {
          emp.employmentHistory.push({
            startedAt: emp.joiningDate || emp.createdAt || now,
            endedAt: now,
            status: nextStatus,
            reason: emp.deactivationReason,
            actorName,
            updatedAt: now,
          });
        }
      }
    }

    await emp.save();

    if (emp.userId) {
      const userUpdate = {};
      if (fullName) userUpdate.name = fullName.trim();
      if (email !== undefined) {
        const conflict = await User.findOne({ email: emp.normalizedEmail, _id: { $ne: emp.userId } }).lean();
        if (!conflict) userUpdate.email = emp.normalizedEmail;
      }
      if (mobile !== undefined) userUpdate.mobile = mobile;
      if (Object.keys(userUpdate).length > 0) {
        await User.findByIdAndUpdate(emp.userId, userUpdate);
      }
    }

    const syncResult = statusChanged
      ? await syncLinkedUserForEmployeeStatus(emp, nextStatus, {
          actorName,
          actorRole: req.user?.primaryRole || 'hr',
          reason: emp.deactivationReason || reason || '',
        })
      : {
          accountState: resolveAccountState(
            emp,
            emp.userId ? await User.findById(emp.userId).select('status isActive suspensionLock suspensionReason linkedEmployeeId').lean() : null
          ),
        };

    const result = await Employee.findById(emp._id)
      .populate('userId', 'loginId primaryRole accessRoles status isActive suspensionLock suspensionReason deactivatedByRole employeeCode linkedEmployeeId lastLoginAt')
      .lean();

    auditLog.write({
      action: statusChanged ? (nextStatus === 'active' ? 'EMPLOYEE_REACTIVATE' : 'EMPLOYEE_DEACTIVATE') : 'DATA_UPDATE',
      actor: actorName,
      details: `Updated employee: ${emp.fullName} (${emp.employeeCode}) | ID: ${emp._id}${statusChanged ? ` | Status: ${prevStatus} -> ${nextStatus}` : ''}`,
      module: 'HR System',
      ip: getClientIp(req),
    });

    res.json({
      ...result,
      ...syncResult.accountState,
      requiresSuperAdminAction: syncResult.accountState.requiresSuperAdminAction,
    });
  } catch (err) {
    console.error('Update employee error:', err);
    res.status(500).json({ message: err.message });
  }
};

/**
 * POST /api/employees/:id/deactivate
 * Explicitly deactivates or terminates an employee, disables login, and revokes active JWT sessions.
 */
exports.deactivate = async (req, res) => {
  try {
    const { status = 'inactive', reason = '', leftAt } = req.body || {};
    if (!['inactive', 'terminated'].includes(status)) {
      return res.status(400).json({ message: 'Status must be inactive or terminated.' });
    }
    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3) {
      return res.status(400).json({ message: 'Deactivation reason (minimum 3 characters) is required.' });
    }

    const emp = await Employee.findById(req.params.id);
    if (!emp) return res.status(404).json({ message: 'Employee not found.' });
    if (emp.isArchived || emp.status === 'archived') {
      return res.status(400).json({ message: 'Archived employee cannot be deactivated.' });
    }

    const endDt = leftAt ? new Date(leftAt) : new Date();
    const effectiveEnd = Number.isNaN(endDt.getTime()) ? new Date() : endDt;
    const actorName = req.user?.name || req.user?.loginId || 'HR';

    emp.status = status;
    emp.deactivatedAt = effectiveEnd;
    emp.deactivationReason = cleanReason.slice(0, 300);
    emp.employmentHistory = Array.isArray(emp.employmentHistory) ? emp.employmentHistory : [];
    const lastOpen = [...emp.employmentHistory].reverse().find((h) => !h.endedAt);
    if (lastOpen) {
      lastOpen.endedAt = effectiveEnd;
      lastOpen.status = status;
      lastOpen.reason = emp.deactivationReason;
      lastOpen.actorName = actorName;
      lastOpen.updatedAt = new Date();
    } else {
      emp.employmentHistory.push({
        startedAt: emp.joiningDate || emp.createdAt || effectiveEnd,
        endedAt: effectiveEnd,
        status,
        reason: emp.deactivationReason,
        actorName,
        updatedAt: new Date(),
      });
    }
    await emp.save();

    const syncResult = await syncLinkedUserForEmployeeStatus(emp, status, {
      actorName,
      actorRole: req.user?.primaryRole || 'hr',
      reason: cleanReason,
    });

    auditLog.write({
      action: 'EMPLOYEE_DEACTIVATE',
      actor: actorName,
      details: `Deactivated ${emp.fullName} (${emp.employeeCode}) -> ${status} effective ${effectiveEnd.toISOString().slice(0, 10)} | Reason: ${emp.deactivationReason}`,
      module: 'HR System',
      ip: getClientIp(req),
    });

    const populated = await Employee.findById(emp._id)
      .populate('userId', 'loginId primaryRole accessRoles status isActive suspensionLock suspensionReason deactivatedByRole employeeCode linkedEmployeeId lastLoginAt')
      .lean();

    res.json({
      message: `${emp.fullName} (${emp.employeeCode}) marked ${status}. Login access disabled and active sessions revoked.`,
      employee: { ...populated, ...syncResult.accountState },
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/**
 * POST /api/employees/:id/reactivate
 * Reactivates an original employee profile and restores login ONLY if not under Super Admin suspension.
 */
exports.reactivate = async (req, res) => {
  try {
    const { rejoinDate, reason = 'Rejoined / reactivated' } = req.body || {};
    const emp = await Employee.findById(req.params.id);
    if (!emp) return res.status(404).json({ message: 'Employee not found.' });
    if (emp.supersededByEmployeeId) {
      return res.status(409).json({ message: 'Superseded duplicate profile cannot be reactivated.' });
    }

    const startDt = rejoinDate ? new Date(rejoinDate) : new Date();
    const effectiveStart = Number.isNaN(startDt.getTime()) ? new Date() : startDt;
    const actorName = req.user?.name || req.user?.loginId || 'HR';

    emp.status = 'active';
    emp.isArchived = false;
    emp.archivedAt = null;
    emp.deactivatedAt = null;
    emp.deactivationReason = '';
    emp.finalSettlementCompleted = false;
    emp.employmentHistory = Array.isArray(emp.employmentHistory) ? emp.employmentHistory : [];
    emp.employmentHistory.push({
      startedAt: effectiveStart,
      endedAt: null,
      status: 'active',
      reason: String(reason || 'Reactivated').slice(0, 300),
      actorName,
      updatedAt: new Date(),
    });
    await emp.save();

    const syncResult = await syncLinkedUserForEmployeeStatus(emp, 'active', {
      actorName,
      actorRole: req.user?.primaryRole || 'hr',
      reason,
    });

    auditLog.write({
      action: 'EMPLOYEE_REACTIVATE',
      actor: actorName,
      details: `Reactivated ${emp.fullName} (${emp.employeeCode}) | Account status: ${syncResult.accountState.accountStatus}`,
      module: 'HR System',
      ip: getClientIp(req),
    });

    const populated = await Employee.findById(emp._id)
      .populate('userId', 'loginId primaryRole accessRoles status isActive suspensionLock suspensionReason deactivatedByRole employeeCode linkedEmployeeId lastLoginAt')
      .lean();

    res.json({
      message: syncResult.accountState.requiresSuperAdminAction
        ? `${emp.fullName} (${emp.employeeCode}) reactivated, but login requires Super Admin action (${syncResult.accountState.accountStatusLabel}).`
        : `${emp.fullName} (${emp.employeeCode}) reactivated and linked login restored (existing credentials & permissions preserved).`,
      requiresSuperAdminAction: syncResult.accountState.requiresSuperAdminAction,
      accountNote: syncResult.accountState.requiresSuperAdminAction
        ? `Login account requires Super Admin action (${syncResult.accountState.accountStatusLabel}).`
        : '',
      employee: { ...populated, ...syncResult.accountState },
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/**
 * POST /api/employees/:id/archive
 * Soft-archive an employee (disables login, revokes sessions, closes active biometric mappings, cascades docs/leaves).
 */
exports.archive = async (req, res) => {
  try {
    const actorName = req.user?.name || req.user?.loginId || 'Unknown';
    const reason = String((req.body && req.body.reason) || 'Archived by HR').trim().slice(0, 300);
    const now = new Date();

    const emp = await Employee.findById(req.params.id);
    if (!emp) return res.status(404).json({ message: 'Employee not found.' });

    emp.status = 'archived';
    emp.isArchived = true;
    emp.archivedAt = now;
    emp.archiveReason = reason;
    emp.deactivatedAt = emp.deactivatedAt || now;
    emp.employmentHistory = Array.isArray(emp.employmentHistory) ? emp.employmentHistory : [];
    const lastOpen = [...emp.employmentHistory].reverse().find((h) => !h.endedAt);
    if (lastOpen) {
      lastOpen.endedAt = now;
      lastOpen.status = 'archived';
      lastOpen.reason = reason;
      lastOpen.actorName = actorName;
      lastOpen.updatedAt = now;
    }
    await emp.save();

    await syncLinkedUserForEmployeeStatus(emp, 'archived', {
      actorName,
      actorRole: req.user?.primaryRole || 'hr',
      reason,
    });

    // Close active biometric mappings while preserving mapping & raw punch history
    await BiometricEmployeeMapping.updateMany(
      { employeeId: emp._id, isActive: true, isArchived: false },
      {
        $set: {
          isActive: false,
          effectiveTo: now,
          updatedBy: req.user?._id || null,
          unmappedReason: `Employee archived (${emp.employeeCode}): ${reason}`.slice(0, 300),
        },
      }
    );

    const empIdFilter = { employeeId: { $in: [emp._id, emp._id.toString()] }, isArchived: { $ne: true } };
    const cascadeMeta = { isArchived: true, archivedAt: now.toISOString(), archiveReason: 'Cascade: Employee archived' };
    await Promise.all([
      getModel('lenstalk_hr_documents_v1').updateMany(empIdFilter, cascadeMeta),
      getModel('leave_requests').updateMany(empIdFilter, cascadeMeta),
    ]);

    auditLog.write({
      action: 'DATA_ARCHIVE',
      actor: actorName,
      details: `Archived employee: ${emp.fullName} (${emp.employeeCode}) | ID: ${emp._id} | Reason: ${reason}`,
      module: 'HR System',
      ip: getClientIp(req),
    });

    res.json({ message: `${emp.fullName} archived safely (login disabled, history preserved).`, employee: emp });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/**
 * POST /api/employees/:id/restore
 * Restore a soft-archived employee (HR / Admin / Super Admin).
 */
exports.restore = async (req, res) => {
  try {
    const emp = await Employee.findById(req.params.id);
    if (!emp) return res.status(404).json({ message: 'Employee not found.' });
    if (emp.supersededByEmployeeId) {
      return res.status(409).json({ message: 'Superseded duplicate profile cannot be restored.' });
    }

    const actorName = req.user?.name || req.user?.loginId || 'HR';
    const now = new Date();
    emp.status = 'active';
    emp.isArchived = false;
    emp.archivedAt = null;
    emp.archiveReason = '';
    emp.deactivatedAt = null;
    emp.deactivationReason = '';
    emp.employmentHistory = Array.isArray(emp.employmentHistory) ? emp.employmentHistory : [];
    emp.employmentHistory.push({
      startedAt: now,
      endedAt: null,
      status: 'active',
      reason: 'Restored from archive',
      actorName,
      updatedAt: now,
    });
    await emp.save();

    const syncResult = await syncLinkedUserForEmployeeStatus(emp, 'active', {
      actorName,
      actorRole: req.user?.primaryRole || 'hr',
      reason: 'Employee restored from archive',
    });

    const empIdRestoreFilter = {
      employeeId: { $in: [emp._id, emp._id.toString()] },
      archiveReason: 'Cascade: Employee archived',
    };
    await Promise.all([
      getModel('lenstalk_hr_documents_v1').updateMany(empIdRestoreFilter, { isArchived: false, $unset: { archivedAt: 1, archiveReason: 1 } }),
      getModel('leave_requests').updateMany(empIdRestoreFilter, { isArchived: false, $unset: { archivedAt: 1, archiveReason: 1 } }),
    ]);

    auditLog.write({
      action: 'DATA_RESTORE',
      actor: actorName,
      details: `Restored employee: ${emp.fullName} (${emp.employeeCode}) | ID: ${emp._id} | Account: ${syncResult.accountState.accountStatus}`,
      module: 'HR System',
      ip: getClientIp(req),
    });

    res.json({
      message: syncResult.accountState.requiresSuperAdminAction
        ? `${emp.fullName} restored, but login requires Super Admin review (${syncResult.accountState.accountStatusLabel}).`
        : `${emp.fullName} restored successfully.`,
      requiresSuperAdminAction: syncResult.accountState.requiresSuperAdminAction,
      employee: { ...emp.toObject(), ...syncResult.accountState },
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/**
 * DELETE /api/employees/:id
 * Permanent delete: SUPER ADMIN ONLY and STRICTLY blocked if any historical/financial/biometric/operational dependency exists.
 */
exports.remove = async (req, res) => {
  try {
    const emp = await Employee.findById(req.params.id);
    if (!emp) return res.status(404).json({ message: 'Employee not found.' });

    if (req.query.permanent !== 'true') {
      return res.status(400).json({ message: 'Missing ?permanent=true parameter. For safe archival, use POST /api/employees/:id/archive.' });
    }
    if (req.user?.primaryRole !== 'super_admin') {
      return res.status(403).json({ message: 'Forbidden: Permanent delete is restricted to Super Admin only via Archive Vault.' });
    }

    const deps = await scanEmployeeDependencies(emp._id);
    if (deps.totalDependencies > 0) {
      return res.status(409).json({
        blocked: true,
        code: 'EMPLOYEE_HAS_DEPENDENCIES',
        dependencies: deps.breakdown,
        message: `Permanent deletion blocked: "${emp.fullName}" (${emp.employeeCode}) has ${deps.totalDependencies} linked historical/operational record(s) (${Object.entries(deps.breakdown).filter(([, v]) => v > 0).map(([k, v]) => `${k}: ${v}`).join(', ')}). Archive or deactivate the profile instead to protect system integrity.`,
      });
    }

    // Zero dependencies confirmed — safe to delete unused/mistaken profile & clean unlinked User stub
    if (emp.userId) {
      await User.findByIdAndDelete(emp.userId);
    } else {
      await User.deleteMany({ linkedEmployeeId: emp._id });
    }
    await Employee.findByIdAndDelete(req.params.id);

    auditLog.write({
      action: 'DATA_PERM_DELETE',
      actor: req.user?.name || req.user?.loginId || 'Super Admin',
      details: `PERMANENT DELETE zero-dependency employee: ${emp.fullName} (${emp.employeeCode}) | ID: ${emp._id}`,
      module: 'HR System',
      ip: getClientIp(req),
    });
    return res.json({ message: 'Unused employee profile permanently deleted (zero historical dependencies confirmed).' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/**
 * GET /api/employees/eligible-cinematographers
 */
exports.getEligibleCinematographers = async (req, res) => {
  try {
    const users = await User.find({
      primaryRole: 'cinematographer',
      status: 'active',
      isActive: { $ne: false },
      suspensionLock: { $ne: true },
      accessRoles: { $in: ['Employee Workspace (With My Shoots)'] },
    }).populate('linkedEmployeeId');

    const eligibleEmployees = users
      .map((u) => u.linkedEmployeeId)
      .filter((emp) => isCanonicalActiveEmployee(emp));

    res.json(eligibleEmployees);
  } catch (err) {
    console.error('getEligibleCinematographers error:', err);
    res.status(500).json({ message: err.message });
  }
};
