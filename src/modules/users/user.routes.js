const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const User = require('../users/user.model');
const Employee = require('../employees/employee.model');
const Client = require('../clients/client.model');
const auditLog = require('../../middleware/auditLogger');
const { authenticate, restrictTo } = require('../../middleware/auth');
const {
  normalizeEmail,
  generateSecureTempPassword,
  findDuplicateEmployee,
  scanEmployeeDependencies,
} = require('../employees/employee.eligibility');

function getClientIp(req) {
  return (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim() || '—';
}

/**
 * PATCH /api/users/update-password
 * Administrative password reset — SUPER ADMIN ONLY.
 */
router.patch('/update-password', authenticate, restrictTo('super_admin'), async (req, res) => {
  try {
    const { loginId, newPassword } = req.body;

    if (!loginId || !newPassword) {
      return res.status(400).json({ message: 'loginId and newPassword are required.' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ message: 'Password must be at least 6 characters.' });
    }

    const user = await User.findOne({ loginId: loginId.trim() });
    if (!user) {
      return res.status(404).json({ message: `User with loginId "${loginId}" not found.` });
    }

    user.passwordHash = newPassword;
    user.tokenVersion = Number(user.tokenVersion || 0) + 1;
    user.forceLogoutAt = new Date();
    user.updatedBy = req.user._id;
    await user.save();

    auditLog.write({
      action: 'ADMIN_PASSWORD_RESET',
      actor: req.user.name || req.user.loginId || 'Super Admin',
      details: `Super Admin reset password & revoked active sessions for "${loginId}"`,
      module: 'Access Control',
      ip: getClientIp(req),
    });

    res.json({ message: `Password updated and active sessions revoked for "${loginId}" successfully.` });
  } catch (error) {
    console.error('Password update error:', error);
    res.status(500).json({ message: 'Server error during password update.' });
  }
});

/**
 * Safe background client/legacy reconciliation (runs with 60s cooldown).
 * IMPORTANT: Never auto-clones duplicate Employee records or silently recreates deleted employee credentials.
 */
let syncRunning = false;
let lastSyncAt = 0;
const SYNC_COOLDOWN_MS = 60 * 1000;

async function syncMissingUsers(adminId) {
  const now = Date.now();
  if (syncRunning || (now - lastSyncAt) < SYNC_COOLDOWN_MS) return;
  syncRunning = true;
  lastSyncAt = now;
  try {
    // Only link pre-existing staff Users that match an existing Employee by email/code without creating duplicates
    const unlinkedEmps = await Employee.find({
      userId: null,
      isArchived: { $ne: true },
      supersededByEmployeeId: null,
      status: 'active',
    });
    for (const emp of unlinkedEmps) {
      const existingUser = await User.findOne({
        $or: [
          { linkedEmployeeId: emp._id },
          ...(emp.employeeCode ? [{ loginId: emp.employeeCode }, { employeeCode: emp.employeeCode }] : []),
        ],
      });
      if (existingUser && (!existingUser.linkedEmployeeId || String(existingUser.linkedEmployeeId) === String(emp._id))) {
        existingUser.linkedEmployeeId = emp._id;
        if (emp.employeeCode && !existingUser.employeeCode) existingUser.employeeCode = emp.employeeCode;
        await existingUser.save({ validateModifiedOnly: true });
        emp.userId = existingUser._id;
        await emp.save();
      }
    }

    // Legacy client portal backfill only
    const missingClients = await Client.find({ userId: { $exists: false }, isArchived: { $ne: true } });
    for (const client of missingClients) {
      const resolvedName = client.name || client.clientName || 'Client';
      const nameParts = resolvedName.trim().toLowerCase().replace(/[^a-z0-9 ]/g, '').split(' ').filter(Boolean);
      const slugBase = nameParts.slice(0, 2).join('_') || 'client';
      const loginId = `${slugBase}_${client._id.toString().slice(-4)}`;
      const clientEmail = client.pocEmail || client.email || `${loginId}@lenstalkclient.com`;

      const existing = await User.findOne({ $or: [{ loginId }, { email: clientEmail }] });
      if (!existing) {
        const user = new User({
          name: client.pocName || resolvedName,
          email: clientEmail,
          loginId,
          passwordHash: generateSecureTempPassword(),
          primaryRole: 'client',
          accessRoles: ['client'],
          linkedClientId: client._id,
          linkedClientName: resolvedName,
          status: client.status || 'active',
          isActive: true,
          createdBy: adminId,
        });
        await user.save();
        client.userId = user._id;
        await client.save();
      }
    }
  } catch (err) {
    console.error('Safe link sync error:', err);
  } finally {
    syncRunning = false;
  }
}

/**
 * GET /api/users
 * Supports ?includeInactive=true so deactivated/suspended accounts remain visible to Super Admin/Admin.
 */
router.get('/', authenticate, async (req, res) => {
  try {
    if (!['super_admin', 'admin'].includes(req.user.primaryRole)) {
      return res.status(403).json({ message: 'Access denied.' });
    }

    await syncMissingUsers(req.user._id);

    const includeInactive = req.query.includeInactive !== 'false';
    const filter = includeInactive ? {} : { isActive: { $ne: false } };

    const users = await User.find(filter)
      .select('-passwordHash')
      .populate('linkedClientId', 'clientCode name clientName')
      .populate('linkedEmployeeId', 'employeeCode fullName status isArchived supersededByEmployeeId deactivationReason')
      .sort({ isActive: -1, primaryRole: 1, name: 1 });

    res.json(users);
  } catch (error) {
    res.status(500).json({ message: 'Server error.' });
  }
});

/**
 * POST /api/users/restore-or-link
 * SUPER ADMIN ONLY: Safely restores a missing login account or relinks an existing User to an existing Employee.
 */
router.post('/restore-or-link', authenticate, restrictTo('super_admin'), async (req, res) => {
  try {
    const {
      employeeId,
      existingUserId,
      loginId,
      password,
      primaryRole = 'employee',
      accessRoles,
    } = req.body || {};

    if (!employeeId || !mongoose.isValidObjectId(employeeId)) {
      return res.status(400).json({ message: 'Valid target employeeId is required.' });
    }

    const emp = await Employee.findById(employeeId);
    if (!emp) return res.status(404).json({ message: 'Target employee not found.' });
    if (emp.supersededByEmployeeId) {
      return res.status(409).json({ message: 'Target employee profile is superseded. Link to the canonical profile instead.' });
    }

    // Relink existing user mode
    if (existingUserId) {
      if (!mongoose.isValidObjectId(existingUserId)) {
        return res.status(400).json({ message: 'Invalid existingUserId.' });
      }
      const user = await User.findById(existingUserId);
      if (!user) return res.status(404).json({ message: 'User account not found.' });

      // Ensure another active Employee does not already point to this User
      const otherEmp = await Employee.findOne({ userId: user._id, _id: { $ne: emp._id }, supersededByEmployeeId: null });
      if (otherEmp) {
        return res.status(409).json({
          message: `User "${user.loginId}" is currently linked to ${otherEmp.fullName} (${otherEmp.employeeCode}). Unlink or resolve that profile first.`,
        });
      }

      user.linkedEmployeeId = emp._id;
      user.employeeCode = emp.employeeCode || user.employeeCode || '';
      user.suspensionLock = false;
      user.suspensionReason = '';
      if (emp.status === 'active' && !emp.isArchived) {
        user.isActive = true;
        user.status = 'active';
        user.deactivatedByRole = '';
      } else {
        user.isActive = false;
        user.status = 'inactive';
        user.deactivatedByRole = 'hr';
      }
      if (Array.isArray(accessRoles)) user.accessRoles = accessRoles;
      if (password && password.length >= 6) {
        user.passwordHash = password;
        user.tokenVersion = Number(user.tokenVersion || 0) + 1;
        user.forceLogoutAt = new Date();
      }
      user.updatedBy = req.user._id;
      await user.save();

      emp.userId = user._id;
      await emp.save();

      auditLog.write({
        action: 'USER_EMPLOYEE_RELINK',
        actor: req.user.name || req.user.loginId || 'Super Admin',
        details: `Super Admin relinked user "${user.loginId}" (${user._id}) -> [${emp.employeeCode}] ${emp.fullName}`,
        module: 'Access Control',
        ip: getClientIp(req),
      });

      return res.json({
        message: `User "${user.loginId}" linked cleanly to ${emp.fullName} (${emp.employeeCode}).`,
        user: user.toJSON(),
      });
    }

    // Re-enable existing disabled user if linked & present
    if (emp.userId) {
      const existingLinked = await User.findById(emp.userId);
      if (existingLinked) {
        existingLinked.suspensionLock = false;
        existingLinked.suspensionReason = '';
        existingLinked.isActive = emp.status === 'active' && !emp.isArchived;
        existingLinked.status = existingLinked.isActive ? 'active' : 'inactive';
        existingLinked.deactivatedByRole = '';
        let issuedTempPassword = null;
        if (password) {
          if (password.length < 6) return res.status(400).json({ message: 'Password must be at least 6 characters.' });
          existingLinked.passwordHash = password;
          existingLinked.tokenVersion = Number(existingLinked.tokenVersion || 0) + 1;
          existingLinked.forceLogoutAt = new Date();
        }
        await existingLinked.save();

        auditLog.write({
          action: 'USER_LOGIN_RESTORED',
          actor: req.user.name || req.user.loginId || 'Super Admin',
          details: `Super Admin restored login "${existingLinked.loginId}" for [${emp.employeeCode}] ${emp.fullName}`,
          module: 'Access Control',
          ip: getClientIp(req),
        });

        return res.json({
          message: `Existing login "${existingLinked.loginId}" restored for ${emp.fullName}.`,
          user: existingLinked.toJSON(),
          tempPassword: issuedTempPassword,
        });
      }
    }

    // Create fresh missing login for existing Employee
    const chosenLoginId = String(loginId || emp.employeeCode || '').trim();
    if (!chosenLoginId) {
      return res.status(400).json({ message: 'loginId or employeeCode is required.' });
    }
    const cleanEmail = normalizeEmail(emp.email);
    const conflict = await User.findOne({ $or: [{ loginId: chosenLoginId }, { email: cleanEmail }] });
    if (conflict) {
      return res.status(409).json({
        conflictUser: { _id: conflict._id, loginId: conflict.loginId, email: conflict.email },
        message: `A User account ("${conflict.loginId}") already exists matching this Login ID or Email. Relink that account instead.`,
      });
    }

    const tempPassword = password && password.length >= 6 ? password : generateSecureTempPassword();
    const newUser = new User({
      name: emp.fullName,
      email: cleanEmail,
      mobile: emp.mobile || '',
      loginId: chosenLoginId,
      employeeCode: emp.employeeCode || '',
      passwordHash: tempPassword,
      primaryRole: primaryRole || 'employee',
      accessRoles: Array.isArray(accessRoles) && accessRoles.length > 0 ? accessRoles : [primaryRole || 'employee'],
      linkedEmployeeId: emp._id,
      status: emp.status === 'active' && !emp.isArchived ? 'active' : 'inactive',
      isActive: emp.status === 'active' && !emp.isArchived,
      createdBy: req.user._id,
    });
    await newUser.save();

    emp.userId = newUser._id;
    await emp.save();

    auditLog.write({
      action: 'USER_LOGIN_RECREATED',
      actor: req.user.name || req.user.loginId || 'Super Admin',
      details: `Super Admin recreated missing login "${newUser.loginId}" for [${emp.employeeCode}] ${emp.fullName}`,
      module: 'Access Control',
      ip: getClientIp(req),
    });

    res.status(201).json({
      message: `Login account created and linked to ${emp.fullName} (${emp.employeeCode}).`,
      user: newUser.toJSON(),
      tempPassword,
    });
  } catch (err) {
    console.error('restore-or-link error:', err);
    res.status(500).json({ message: err.message });
  }
});

/**
 * POST /api/users/:id/suspend & /unsuspend
 * SUPER ADMIN ONLY: Independent account security suspension that HR reactivation cannot override.
 */
router.post('/:id/suspend', authenticate, restrictTo('super_admin'), async (req, res) => {
  try {
    const reason = String((req.body && req.body.reason) || 'Security restriction by Super Admin').trim();
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found.' });
    if (String(user._id) === String(req.user._id)) {
      return res.status(400).json({ message: 'You cannot suspend your own Super Admin account.' });
    }

    user.isActive = false;
    user.status = 'suspended';
    user.suspensionLock = true;
    user.suspensionReason = reason.slice(0, 300);
    user.deactivatedByRole = 'super_admin';
    user.tokenVersion = Number(user.tokenVersion || 0) + 1;
    user.forceLogoutAt = new Date();
    user.updatedBy = req.user._id;
    await user.save({ validateModifiedOnly: true });

    auditLog.write({
      action: 'USER_SECURITY_SUSPEND',
      actor: req.user.name || req.user.loginId || 'Super Admin',
      details: `Super Admin suspended login "${user.loginId}" (sessions revoked). Reason: ${user.suspensionReason}`,
      module: 'Access Control',
      ip: getClientIp(req),
    });

    res.json({ message: `User "${user.loginId}" suspended and all sessions revoked.`, user: user.toJSON() });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.post('/:id/unsuspend', authenticate, restrictTo('super_admin'), async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    let empActive = true;
    if (user.linkedEmployeeId) {
      const emp = await Employee.findById(user.linkedEmployeeId).select('status isArchived supersededByEmployeeId').lean();
      empActive = Boolean(emp && emp.status === 'active' && !emp.isArchived && !emp.supersededByEmployeeId);
    }

    user.suspensionLock = false;
    user.suspensionReason = '';
    user.deactivatedByRole = empActive ? '' : 'hr';
    user.isActive = empActive;
    user.status = empActive ? 'active' : 'inactive';
    user.updatedBy = req.user._id;
    await user.save({ validateModifiedOnly: true });

    auditLog.write({
      action: 'USER_SECURITY_UNSUSPEND',
      actor: req.user.name || req.user.loginId || 'Super Admin',
      details: `Super Admin lifted security suspension for "${user.loginId}" (active=${empActive})`,
      module: 'Access Control',
      ip: getClientIp(req),
    });

    res.json({
      message: empActive
        ? `Suspension lifted and login enabled for "${user.loginId}".`
        : `Security suspension lifted for "${user.loginId}", but login remains inactive because employee status is not active.`,
      user: user.toJSON(),
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

/**
 * POST /api/users
 * Create a new user. Super Admin ONLY for roles/module permissions; checks duplicate Employees safely.
 */
router.post('/', authenticate, async (req, res) => {
  try {
    if (req.user.primaryRole !== 'super_admin') {
      return res.status(403).json({ message: 'Forbidden: Only Super Admin can create login accounts and assign roles/module permissions.' });
    }

    const { name, email, loginId, password, primaryRole, accessRoles, status, linkedClientName, assignedBrands, employeeCode, linkedEmployeeId } = req.body;

    if (!name || !email || !loginId || !password || !primaryRole) {
      return res.status(400).json({ message: 'Missing required fields' });
    }
    if (password.length < 6) {
      return res.status(400).json({ message: 'Password must be at least 6 characters.' });
    }

    const cleanEmail = normalizeEmail(email);
    const existing = await User.findOne({ $or: [{ loginId: loginId.trim() }, { email: cleanEmail }] });
    if (existing) {
      return res.status(400).json({ message: 'User with this Email or Login ID already exists.' });
    }

    const EMPLOYEE_ROLES = ['employee', 'cinematographer', 'hr', 'operations_head', 'ads_manager_creators', 'accountant', 'sales_head', 'sales_executive', 'telecaller'];

    let resolvedEmpId = linkedEmployeeId || null;
    if (!resolvedEmpId && EMPLOYEE_ROLES.includes(primaryRole)) {
      const dup = await findDuplicateEmployee({ email: cleanEmail });
      if (dup.emailMatch) {
        return res.status(409).json({
          duplicate: true,
          existingEmployee: dup.emailMatch,
          message: `An employee profile (${dup.emailMatch.fullName} / ${dup.emailMatch.employeeCode}, status: ${dup.emailMatch.status}) already uses "${cleanEmail}". Use Restore / Link Login instead of creating a duplicate employee.`,
        });
      }
    }

    const user = new User({
      name,
      email: cleanEmail,
      loginId: loginId.trim(),
      passwordHash: password,
      primaryRole,
      accessRoles: accessRoles || [primaryRole],
      status: status || 'active',
      isActive: (status || 'active') === 'active',
      linkedClientName: linkedClientName || '',
      linkedEmployeeId: resolvedEmpId,
      assignedBrands: Array.isArray(assignedBrands) ? Array.from(new Set(assignedBrands.map((b) => b?.trim()).filter(Boolean))) : [],
      employeeCode: employeeCode ? employeeCode.trim().toUpperCase() : '',
      createdBy: req.user._id,
    });

    await user.save();

    if (resolvedEmpId) {
      await Employee.findByIdAndUpdate(resolvedEmpId, { userId: user._id });
    } else if (EMPLOYEE_ROLES.includes(primaryRole)) {
      const employee = new Employee({
        ...(employeeCode ? { employeeCode: employeeCode.trim().toUpperCase() } : {}),
        fullName: name,
        email: cleanEmail,
        normalizedEmail: cleanEmail,
        mobile: '',
        roleTitle: primaryRole.replace(/_/g, ' '),
        department: 'Operations',
        joiningDate: new Date(),
        employmentType: 'full_time',
        status: status || 'active',
        userId: user._id,
        employmentHistory: [{ startedAt: new Date(), endedAt: null, status: status || 'active', reason: 'Created via Access Control', actorName: req.user.name || 'Super Admin' }],
      });
      await employee.save();
      user.linkedEmployeeId = employee._id;
      if (!user.employeeCode && employee.employeeCode) user.employeeCode = employee.employeeCode;
      await user.save();
    }

    res.status(201).json(user.toJSON());
  } catch (error) {
    console.error('Create user error:', error);
    res.status(500).json({ message: 'Server error creating user.' });
  }
});

/**
 * PUT /api/users/:id
 * Update user — Super Admin exclusively controls primaryRole, accessRoles, employee linking, suspension.
 */
router.put('/:id', authenticate, async (req, res) => {
  try {
    if (!['super_admin', 'admin'].includes(req.user.primaryRole)) {
      return res.status(403).json({ message: 'Access denied.' });
    }

    const { name, email, loginId, primaryRole, accessRoles, status, isActive, linkedClientName, assignedBrands, employeeCode } = req.body;
    const isSuperAdmin = req.user.primaryRole === 'super_admin';

    if (!isSuperAdmin && (primaryRole !== undefined || accessRoles !== undefined || employeeCode !== undefined || status !== undefined || isActive !== undefined || loginId !== undefined)) {
      return res.status(403).json({
        message: 'Forbidden: Only Super Admin can modify roles, module access, login status, loginId, or employee code linkage.',
      });
    }

    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (!isSuperAdmin && user.primaryRole === 'super_admin') {
      return res.status(403).json({ message: 'Forbidden: Admin cannot modify a Super Admin account.' });
    }

    if (name) user.name = name;
    if (email) user.email = normalizeEmail(email);
    if (loginId) user.loginId = loginId.trim();
    if (primaryRole) user.primaryRole = primaryRole;
    if (accessRoles) user.accessRoles = accessRoles;
    if (linkedClientName !== undefined) user.linkedClientName = linkedClientName || '';
    if (employeeCode !== undefined) user.employeeCode = employeeCode ? employeeCode.trim().toUpperCase() : '';

    if (status) {
      user.status = status;
      if (status === 'suspended') {
        user.isActive = false;
        user.suspensionLock = true;
        user.deactivatedByRole = 'super_admin';
        user.tokenVersion = Number(user.tokenVersion || 0) + 1;
        user.forceLogoutAt = new Date();
      } else if (status === 'inactive') {
        user.isActive = false;
        user.tokenVersion = Number(user.tokenVersion || 0) + 1;
        user.forceLogoutAt = new Date();
      } else if (status === 'active') {
        user.isActive = true;
        if (isSuperAdmin) {
          user.suspensionLock = false;
          user.suspensionReason = '';
          user.deactivatedByRole = '';
        }
      }
    }
    if (isActive !== undefined) {
      user.isActive = Boolean(isActive);
      if (!user.isActive) {
        user.tokenVersion = Number(user.tokenVersion || 0) + 1;
        user.forceLogoutAt = new Date();
      }
    }

    if (assignedBrands !== undefined) {
      const rawBrands = Array.isArray(assignedBrands) ? assignedBrands : [];
      user.assignedBrands = Array.from(new Set(rawBrands.map((b) => b?.trim()).filter(Boolean)));
    }
    user.updatedBy = req.user._id;
    await user.save();

    if (status && ['active', 'inactive'].includes(status) && user.linkedEmployeeId) {
      await Employee.findByIdAndUpdate(user.linkedEmployeeId, {
        status,
        ...(status === 'inactive' ? { deactivatedAt: new Date() } : { deactivatedAt: null }),
      });
    }

    res.json(user.toJSON());
  } catch (error) {
    console.error('Update user error:', error);
    res.status(500).json({ message: 'Server error updating user.' });
  }
});

/**
 * GET /api/users/backup/download — SUPER ADMIN ONLY
 */
router.get('/backup/download', authenticate, async (req, res) => {
  try {
    if (req.user?.primaryRole !== 'super_admin') {
      return res.status(403).json({ message: 'Forbidden: Backups can only be downloaded by Super Admin.' });
    }

    const db = mongoose.connection.db;
    const collections = await db.listCollections().toArray();

    const backupData = {
      backupDate: new Date().toISOString(),
      database: db.databaseName,
      collections: {},
    };

    for (const col of collections) {
      const colName = col.name;
      if (colName.startsWith('system.')) continue;
      const docs = await db.collection(colName).find({}).toArray();
      backupData.collections[colName] = docs;
    }

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=lenstalk_db_backup_${new Date().toISOString().slice(0, 10)}.json`);
    res.status(200).send(JSON.stringify(backupData, null, 2));
  } catch (error) {
    console.error('Backup download error:', error);
    res.status(500).json({ message: 'Server error generating backup download.' });
  }
});

/**
 * DELETE /api/users/:id
 * Soft-deactivate user & revoke sessions cleanly.
 * Permanent delete (?permanent=true, SUPER ADMIN ONLY) blocked if linked employee has historical dependencies.
 */
router.delete('/:id', authenticate, async (req, res) => {
  try {
    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ message: 'User not found.' });

    if (String(target._id) === String(req.user._id)) {
      return res.status(400).json({ message: 'You cannot delete or deactivate your own account.' });
    }

    if (req.query.permanent === 'true') {
      if (req.user?.primaryRole !== 'super_admin') {
        return res.status(403).json({ message: 'Forbidden: Permanent delete restricted to Super Admin only.' });
      }
      if (target.linkedEmployeeId) {
        const deps = await scanEmployeeDependencies(target.linkedEmployeeId);
        if (deps.totalDependencies > 0) {
          return res.status(409).json({
            blocked: true,
            code: 'USER_LINKED_TO_HISTORICAL_EMPLOYEE',
            message: `Cannot permanently delete login "${target.loginId}" because linked employee has ${deps.totalDependencies} historical record(s). Use Suspend / Deactivate Login instead to preserve audit trail & workspace links.`,
          });
        }
        await Employee.findByIdAndUpdate(target.linkedEmployeeId, { userId: null });
      }
      await User.findByIdAndDelete(req.params.id);
      auditLog.write({
        action: 'DATA_PERM_DELETE',
        actor: req.user?.name || 'Super Admin',
        details: `PERMANENT DELETE unlinked user | ID: ${req.params.id} | loginId: ${target.loginId}`,
        module: 'Access Control',
        ip: getClientIp(req),
      });
      return res.json({ message: 'User permanently deleted.' });
    }

    if (req.user.primaryRole !== 'super_admin') {
      return res.status(403).json({ message: 'Forbidden: Only Super Admin can deactivate or suspend accounts from Access Control.' });
    }

    const suspendFlag = req.query.suspend === 'true' || Boolean(req.body && req.body.suspend);
    target.isActive = false;
    target.status = suspendFlag ? 'suspended' : 'inactive';
    if (suspendFlag) {
      target.suspensionLock = true;
      target.suspensionReason = String((req.body && req.body.reason) || 'Suspended in Access Control').slice(0, 300);
    }
    target.deactivatedByRole = 'super_admin';
    target.tokenVersion = Number(target.tokenVersion || 0) + 1;
    target.forceLogoutAt = new Date();
    target.updatedBy = req.user._id;
    await target.save({ validateModifiedOnly: true });

    auditLog.write({
      action: suspendFlag ? 'USER_SECURITY_SUSPEND' : 'DATA_ARCHIVE',
      actor: req.user?.name || 'Super Admin',
      details: `${suspendFlag ? 'Suspended' : 'Deactivated'} user "${target.loginId}" and revoked active sessions | ID: ${req.params.id}`,
      module: 'Access Control',
      ip: getClientIp(req),
    });

    res.json({ message: 'User login deactivated and active sessions revoked (history preserved).' });
  } catch (err) {
    res.status(500).json({ message: 'Server error deleting user.' });
  }
});

module.exports = router;
