const jwt = require('jsonwebtoken');
const config = require('../../config');
const User = require('../users/user.model');
const Employee = require('../employees/employee.model');
const auditLog = require('../../middleware/auditLogger');

// HIGH-2: In-memory rate limiting to prevent credential brute-forcing per loginId
const loginAttempts = new Map(); // loginId -> { count, resetAt }
const MAX_FAILED_ATTEMPTS = 10;
const LOCKOUT_TIME = 15 * 60 * 1000; // 15 minutes

// Periodic garbage collection for expired locks (runs every 15 minutes)
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of loginAttempts.entries()) {
    if (val.resetAt <= now) {
      loginAttempts.delete(key);
    }
  }
}, 15 * 60 * 1000).unref();

function recordFailedAttempt(key) {
  const now = Date.now();
  const attempt = loginAttempts.get(key);
  if (!attempt || attempt.resetAt <= now) {
    loginAttempts.set(key, { count: 1, resetAt: now + LOCKOUT_TIME });
  } else {
    attempt.count += 1;
    loginAttempts.set(key, attempt);
  }
}

/**
 * POST /auth/login
 */
const login = async (req, res) => {
  try {
    const { loginId, password } = req.body;
    const rawLoginId = typeof loginId === 'string' ? loginId.trim() : '';
    const normalizedLoginId = typeof loginId === 'string' ? loginId.trim().toLowerCase() : '';

    if (!rawLoginId || !password) {
      return res.status(400).json({ message: 'Login ID and password are required.' });
    }

    const attemptKey = normalizedLoginId || rawLoginId;
    const attempt = loginAttempts.get(attemptKey);
    const now = Date.now();

    if (attempt && attempt.count >= MAX_FAILED_ATTEMPTS && attempt.resetAt > now) {
      const remainingSec = Math.ceil((attempt.resetAt - now) / 1000);
      const remainingMin = Math.ceil(remainingSec / 60);
      return res.status(429).json({
        message: `Too many failed login attempts. Account locked. Try again in ${remainingMin} minute(s).`
      });
    }

    const candidates = await User.find({
      $or: [
        { loginId: { $in: [rawLoginId, normalizedLoginId] } },
        { email: normalizedLoginId },
        { employeeCode: { $in: [rawLoginId, rawLoginId.toUpperCase(), rawLoginId.toLowerCase()] } },
      ],
      isActive: { $ne: false },
      suspensionLock: { $ne: true },
      status: { $nin: ['inactive', 'suspended'] },
    });

    if (candidates.length > 1) {
      auditLog.write({
        action: 'AUTH_AMBIGUOUS_LOGIN_BLOCKED',
        actor: rawLoginId,
        details: `Blocked login for ambiguous identifier matching ${candidates.length} accounts`,
        module: 'Auth',
        ip: req.ip || req.headers['x-forwarded-for'] || '—',
      });
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    const user = candidates[0] || null;

    if (!user) {
      recordFailedAttempt(attemptKey);
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    if (user.primaryRole !== 'super_admin' && user.linkedEmployeeId) {
      const emp = await Employee.findById(user.linkedEmployeeId)
        .select('status isArchived supersededByEmployeeId')
        .lean();
      if (!emp || emp.status !== 'active' || emp.isArchived === true || emp.supersededByEmployeeId) {
        recordFailedAttempt(attemptKey);
        return res.status(401).json({ message: 'Employee account is currently inactive.' });
      }
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      recordFailedAttempt(attemptKey);
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    // Success! Clear attempt history for this loginId
    loginAttempts.delete(attemptKey);

    // Update last login
    user.lastLoginAt = new Date();
    await user.save({ validateModifiedOnly: true });

    // Generate JWT stamped with tokenVersion (tv) for session revocation
    const token = jwt.sign(
      { userId: user._id, role: user.primaryRole, tv: Number(user.tokenVersion || 0) },
      config.jwtSecret,
      { expiresIn: config.jwtExpiresIn }
    );

    // Fire login audit log (async, non-blocking)
    auditLog.write({
      action: 'USER_LOGIN',
      actor: user.name || user.loginId,
      details: `${user.name || user.loginId} logged in (role: ${user.primaryRole})`,
      module: 'Auth',
      ip: req.ip || req.headers['x-forwarded-for'] || '—',
    });

    res.json({
      token,
      user: user.toJSON(),
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ message: 'Server error during login.' });
  }
};

/**
 * GET /auth/me
 */
const getMe = async (req, res) => {
  try {
    res.json({ user: req.user });
  } catch (error) {
    res.status(500).json({ message: 'Server error.' });
  }
};

/**
 * POST /auth/logout
 */
const logout = async (req, res) => {
  // With JWT in localStorage, logout is client-side
  // Log the logout event if a user token was decoded
  if (req.user) {
    auditLog.write({
      action: 'USER_LOGOUT',
      actor: req.user.name || req.user.loginId,
      details: `${req.user.name || req.user.loginId} logged out`,
      module: 'Auth',
      ip: req.ip || req.headers['x-forwarded-for'] || '—',
    });
  }
  res.json({ message: 'Logged out successfully.' });
};

module.exports = { login, getMe, logout };
