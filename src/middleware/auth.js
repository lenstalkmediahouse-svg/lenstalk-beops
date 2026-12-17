const jwt = require('jsonwebtoken');
const config = require('../config');
const User = require('../modules/users/user.model');
const Employee = require('../modules/employees/employee.model');
const { ROLE_PERMISSIONS } = require('../config/roles');

/**
 * Authenticate JWT token from Authorization header
 * Enforces:
 *  - User active status & Super Admin suspension lock
 *  - tokenVersion + forceLogoutAt session revocation (backward-compatible for active legacy tokens)
 *  - Linked canonical Employee employment status for employee-linked accounts
 */
const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'Access denied. No token provided.' });
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, config.jwtSecret);

    const user = await User.findById(decoded.userId).select('-passwordHash');
    if (
      !user ||
      user.isActive === false ||
      user.suspensionLock === true ||
      ['inactive', 'suspended'].includes(user.status)
    ) {
      return res.status(401).json({ message: 'User account is inactive, suspended, or not found.' });
    }

    // Session revocation check (supports both tokenVersion-stamped and pre-upgrade legacy JWTs)
    const currentTv = Number(user.tokenVersion || 0);
    if (typeof decoded.tv === 'number') {
      if (decoded.tv !== currentTv) {
        return res.status(401).json({ message: 'Session has been revoked. Please sign in again.' });
      }
    } else if (user.forceLogoutAt) {
      const issuedAtMs = typeof decoded.iat === 'number' ? decoded.iat * 1000 : 0;
      if (issuedAtMs <= new Date(user.forceLogoutAt).getTime()) {
        return res.status(401).json({ message: 'Session has been revoked. Please sign in again.' });
      }
    }

    // Check linked Employee lifecycle state (cannot retain active API access after deactivation/archival)
    if (user.primaryRole !== 'super_admin' && user.linkedEmployeeId) {
      const emp = await Employee.findById(user.linkedEmployeeId)
        .select('status isArchived supersededByEmployeeId')
        .lean();
      if (!emp || emp.status !== 'active' || emp.isArchived === true || emp.supersededByEmployeeId) {
        return res.status(401).json({ message: 'Employee employment profile is inactive or archived.' });
      }
    }

    req.user = user;
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ message: 'Token expired.' });
    }
    return res.status(401).json({ message: 'Invalid token.' });
  }
};

/**
 * Authorize by required permissions
 * Usage: authorize('employee.read', 'employee.create')
 */
const authorize = (...requiredPermissions) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Not authenticated.' });
    }

    const userRole = req.user.primaryRole;
    const userPermissions = ROLE_PERMISSIONS[userRole] || [];

    const hasPermission = requiredPermissions.every((perm) =>
      userPermissions.includes(perm)
    );

    if (!hasPermission) {
      return res.status(403).json({
        message: 'Forbidden. You do not have the required permissions.',
        required: requiredPermissions,
      });
    }

    next();
  };
};

/**
 * Restrict to specific roles — checks ONLY primaryRole.
 *
 * SECURITY FIX: accessRoles is a free-text array used by the frontend for
 * sidebar/workspace panel visibility. It has no enum validation and must NOT
 * be used for server-side authorization — an admin could accidentally (or
 * maliciously) add "super_admin" to accessRoles and bypass guards.
 *
 * Only req.user.primaryRole is authoritative for backend permissions.
 *
 * Usage: restrictTo('admin', 'super_admin')
 */
const restrictTo = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Not authenticated.' });
    }

    // SECURITY: Only primaryRole is checked — accessRoles is FE-only (workspace panels)
    const hasRole = roles.some((role) => role === req.user.primaryRole);

    if (!hasRole) {
      return res.status(403).json({ message: 'Forbidden. Insufficient role.' });
    }

    next();
  };
};

const SAFE_UI_MODULES = new Set([
  'HR System',
  'Operations (With Influencer Campaign)',
  'Operations (Without Influencer Campaign)',
  'Operations',
  'Accounts',
  'Ads Manager',
  'Ads & Creators',
  'Document Generator',
  'Employee Workspace (With My Shoots)',
  'Employee Workspace (Without My Shoots)',
  'Client Portal',
  'PRM',
  'Sales',
  'Sales Head',
  'Admin',
  'Super Admin',
]);

function getValidatedUserModules(user) {
  if (!user || !Array.isArray(user.accessRoles)) return [];
  return user.accessRoles.filter((r) => SAFE_UI_MODULES.has(r));
}

function hasInfluencerModuleAccess(user) {
  if (!user) return false;
  if (['super_admin', 'admin'].includes(user.primaryRole)) return true;
  const mods = getValidatedUserModules(user);
  return mods.includes('Operations (With Influencer Campaign)');
}

function hasAdsManagerModuleAccess(user) {
  if (!user) return false;
  if (['super_admin', 'admin'].includes(user.primaryRole)) return true;
  const mods = getValidatedUserModules(user);
  if (mods.length > 0) {
    return mods.includes('Ads Manager') || mods.includes('Ads & Creators');
  }
  return user.primaryRole === 'ads_manager_creators';
}

function requireInfluencerAccess({ allowClientRead = false } = {}) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Not authenticated.' });
    }
    if (hasInfluencerModuleAccess(req.user)) {
      return next();
    }
    if (allowClientRead && req.user.primaryRole === 'client' && req.method === 'GET') {
      return next();
    }
    return res.status(403).json({
      message: 'Forbidden. Operations (With Influencer Campaign) access is required.',
    });
  };
}

module.exports = {
  authenticate,
  authorize,
  restrictTo,
  SAFE_UI_MODULES,
  getValidatedUserModules,
  hasInfluencerModuleAccess,
  hasAdsManagerModuleAccess,
  requireInfluencerAccess,
};
