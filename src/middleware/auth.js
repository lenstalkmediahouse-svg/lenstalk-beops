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

module.exports = { authenticate, authorize, restrictTo };
