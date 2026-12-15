/**
 * Lenstalk OS — Centralized Employee Eligibility & Lifecycle Service
 *
 * Single source of truth for:
 *  - Normalized email/mobile duplicate detection (across active/inactive/archived)
 *  - Cryptographic temporary credential generation
 *  - Account state derivation (HR-disabled vs Super Admin suspended vs Missing user)
 *  - Context-specific employee eligibility (directory_active, payroll_regular,
 *    payroll_history, pending_settlement, historical_lookup, biometric)
 *  - Verified canonical personal ownership filters (prevents cross-user exposure)
 *  - Employee deletion dependency checks (Zero Data Loss protection)
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const Employee = require('./employee.model');
const User = require('../users/user.model');
const getModel = require('../generic/generic.model');

const IST_OFFSET_MS = 330 * 60 * 1000;

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizeMobile(mobile) {
  const digits = String(mobile || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function generateSecureTempPassword() {
  // Cryptographically random 12-char password with uppercase, lowercase, digit, symbol
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const nums = '23456789';
  const sym = '!@#$%';
  const all = upper + lower + nums + sym;
  const pick = (charset) => charset[crypto.randomInt(0, charset.length)];
  const chars = [pick(upper), pick(upper), pick(lower), pick(lower), pick(nums), pick(nums), pick(sym)];
  while (chars.length < 12) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

function isCanonicalActiveEmployee(emp) {
  return Boolean(
    emp &&
    emp.status === 'active' &&
    emp.isArchived !== true &&
    !emp.supersededByEmployeeId
  );
}

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Checks for an existing employee across active, inactive, terminated, and archived records
 * (excluding superseded duplicate stubs).
 */
async function findDuplicateEmployee({ email, mobile, excludeEmployeeId = null }) {
  const normEmail = normalizeEmail(email);
  const normMobile = normalizeMobile(mobile);
  const baseExclude = {
    supersededByEmployeeId: null,
    ...(excludeEmployeeId && mongoose.isValidObjectId(excludeEmployeeId)
      ? { _id: { $ne: new mongoose.Types.ObjectId(excludeEmployeeId) } }
      : {}),
  };

  let emailMatch = null;
  if (normEmail) {
    emailMatch = await Employee.findOne({
      ...baseExclude,
      $or: [
        { normalizedEmail: normEmail },
        { email: { $regex: `^${escapeRegex(normEmail)}$`, $options: 'i' } },
      ],
    })
      .select('_id employeeCode fullName email mobile status isArchived deactivatedAt')
      .lean();
  }

  let mobileMatch = null;
  if (normMobile && normMobile.length >= 10) {
    mobileMatch = await Employee.findOne({
      ...baseExclude,
      $or: [
        { normalizedMobile: normMobile },
        { mobile: { $regex: `${escapeRegex(normMobile)}$` } },
      ],
    })
      .select('_id employeeCode fullName email mobile status isArchived deactivatedAt')
      .lean();
  }

  return { normEmail, normMobile, emailMatch, mobileMatch };
}

/**
 * Derives account connectivity state for HR and Super Admin display without exposing secrets.
 */
function resolveAccountState(emp, userDoc) {
  if (!emp || !emp.userId || !userDoc) {
    return {
      accountStatus: 'MISSING_USER',
      accountStatusLabel: 'Missing Login Account',
      requiresSuperAdminAction: true,
      actionHint: 'Super Admin must restore or link a login account from Access Control.',
    };
  }
  if (userDoc.linkedEmployeeId && String(userDoc.linkedEmployeeId) !== String(emp._id)) {
    return {
      accountStatus: 'ORPHAN_MISMATCH',
      accountStatusLabel: 'Account Link Mismatch',
      requiresSuperAdminAction: true,
      actionHint: 'Linked user points to another employee profile. Super Admin relink required.',
    };
  }
  if (userDoc.suspensionLock === true || userDoc.status === 'suspended') {
    return {
      accountStatus: 'SUSPENDED_BY_SUPER_ADMIN',
      accountStatusLabel: 'Suspended by Super Admin',
      requiresSuperAdminAction: true,
      actionHint: userDoc.suspensionReason
        ? `Security restriction: ${userDoc.suspensionReason}. Only Super Admin can unsuspend.`
        : 'Account is under a Super Admin security restriction. Only Super Admin can restore access.',
    };
  }
  if (userDoc.isActive === false || userDoc.status === 'inactive') {
    return {
      accountStatus: 'DISABLED_BY_HR',
      accountStatusLabel: 'Login Disabled',
      requiresSuperAdminAction: false,
      actionHint: 'Disabled due to inactive employee status.',
    };
  }
  return {
    accountStatus: 'ACTIVE',
    accountStatusLabel: 'Login Active',
    requiresSuperAdminAction: false,
    actionHint: '',
  };
}

function getMonthBoundsIst(ym) {
  const m = String(ym || '').trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (!year || month < 1 || month > 12) return null;
  // IST YYYY-MM-01 00:00:00 -> UTC, and end of month 23:59:59.999 -> UTC
  const startUtc = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0) - IST_OFFSET_MS);
  const endUtc = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0) - IST_OFFSET_MS - 1);
  return { startUtc, endUtc, ym: `${m[1]}-${m[2]}` };
}

function parseMonthInputToYYYYMM(monthInput) {
  const s = String(monthInput || '').trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  // Support display format like "December 2026"
  const parsed = new Date(`${s} 1`);
  if (!Number.isNaN(parsed.getTime())) {
    return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}`;
  }
  return '';
}

function getEffectiveHistoryIntervals(emp) {
  const intervals = [];
  if (Array.isArray(emp.employmentHistory) && emp.employmentHistory.length > 0) {
    for (const h of emp.employmentHistory) {
      const start = h.startedAt ? new Date(h.startedAt) : (emp.joiningDate ? new Date(emp.joiningDate) : null);
      const end = h.endedAt ? new Date(h.endedAt) : null;
      if (start && !Number.isNaN(start.getTime())) {
        intervals.push({ start, end });
      }
    }
  }
  if (intervals.length === 0) {
    const fallbackStart = emp.joiningDate ? new Date(emp.joiningDate) : (emp.createdAt ? new Date(emp.createdAt) : null);
    let fallbackEnd = null;
    if (emp.status !== 'active') {
      fallbackEnd = emp.deactivatedAt ? new Date(emp.deactivatedAt) : (emp.archivedAt ? new Date(emp.archivedAt) : null);
    }
    if (fallbackStart && !Number.isNaN(fallbackStart.getTime())) {
      intervals.push({ start: fallbackStart, end: fallbackEnd });
    }
  }
  return intervals;
}

/**
 * Determines whether an employee is eligible for payroll in a given month (YYYY-MM or "Month YYYY").
 */
function isEmployeeEligibleForPayrollMonth(emp, monthInput, allowFinalSettlement = false) {
  if (!emp || emp.supersededByEmployeeId) {
    return { eligible: false, reason: 'Superseded or missing employee profile.' };
  }
  if (isCanonicalActiveEmployee(emp)) {
    return { eligible: true, settlementMode: 'regular' };
  }
  if (emp.isArchived === true) {
    return { eligible: false, reason: 'Employee profile is archived.' };
  }
  const ym = parseMonthInputToYYYYMM(monthInput);
  const bounds = ym ? getMonthBoundsIst(ym) : null;

  if (allowFinalSettlement && ['inactive', 'terminated'].includes(emp.status)) {
    if (emp.finalSettlementCompleted === true) {
      return { eligible: false, reason: 'Final settlement is already marked completed.' };
    }
    return { eligible: true, settlementMode: 'final_settlement' };
  }

  // Earned mid-month salary eligibility: did the employee actively work during the requested month?
  if (bounds && ['inactive', 'terminated'].includes(emp.status)) {
    const intervals = getEffectiveHistoryIntervals(emp);
    const workedInMonth = intervals.some(({ start, end }) => {
      if (!end) return false; // Refuse to assume active range without reliable leaving timestamp
      return start <= bounds.endUtc && end >= bounds.startUtc;
    });
    if (workedInMonth) {
      return { eligible: true, settlementMode: 'regular_partial_period' };
    }
  }

  return {
    eligible: false,
    reason: `Employee "${emp.fullName}" is ${emp.status}. Only active employees (or verified exit-period / Final Settlement runs) are eligible for salary generation.`,
  };
}

/**
 * Evaluates biometric attendance eligibility for an employee at a punch timestamp.
 * Protects delayed punches inside a verified active employment window without fabricating dates.
 */
function evaluateBiometricEligibilityForPunch(emp, punchTimeUtc) {
  if (!emp) {
    return {
      eligible: false,
      quarantineReason: 'Mapped employee record does not exist — identity resolution required.',
    };
  }
  if (emp.supersededByEmployeeId) {
    return {
      eligible: false,
      quarantineReason: 'Mapped employee profile was superseded by a canonical profile — remap or reconcile required.',
    };
  }
  if (emp.status === 'active' && emp.isArchived !== true) {
    // Check explicit employmentHistory if previous stints exist cleanly; if active, allow
    return { eligible: true, quarantineReason: '' };
  }

  // Non-active / terminated / archived employee: allow ONLY if reliable employment interval covers punchTimeUtc
  const t = new Date(punchTimeUtc);
  if (Number.isNaN(t.getTime())) {
    return { eligible: false, quarantineReason: 'Invalid punch timestamp during eligibility evaluation.' };
  }

  const intervals = getEffectiveHistoryIntervals(emp);
  for (const { start, end } of intervals) {
    if (!end) {
      // Inactive/archived with no reliable leaving timestamp — never fabricate; quarantine for HR review
      return {
        eligible: false,
        quarantineReason: `Employee is ${emp.status}${emp.isArchived ? ' (archived)' : ''} without a verified leaving timestamp — uncertain historical punch flagged for HR review.`,
      };
    }
    // Compare using IST calendar day end so final working day punches before closing aren't dropped by hour
    const endDateIst = new Date(end.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
    const punchDateIst = new Date(t.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
    const startDateIst = new Date(start.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
    if (punchDateIst >= startDateIst && punchDateIst <= endDateIst) {
      return { eligible: true, quarantineReason: '' };
    }
  }

  return {
    eligible: false,
    quarantineReason: `Employee "${emp.fullName}" was ${emp.isArchived ? 'archived' : emp.status} on ${new Date(t.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10)} — punch preserved in raw logs.`,
  };
}

/**
 * Checks operational assignment / record creation eligibility (attendance, leaves, DPR, tasks, shoots, biometric map).
 */
async function resolveAndValidateActiveEmployee({ employeeId, employeeName, allowInactive = false }) {
  let emp = null;
  if (employeeId && mongoose.isValidObjectId(employeeId)) {
    emp = await Employee.findById(employeeId).lean();
  } else if (employeeName) {
    emp = await Employee.findOne({
      fullName: { $regex: `^${escapeRegex(String(employeeName).trim())}$`, $options: 'i' },
      supersededByEmployeeId: null,
    }).lean();
  }
  if (!emp) {
    return { ok: false, status: 404, message: 'Employee record not found.' };
  }
  if (emp.supersededByEmployeeId) {
    return { ok: false, status: 409, message: `Employee ${emp.employeeCode} is superseded; use canonical employee profile.` };
  }
  if (!allowInactive && !isCanonicalActiveEmployee(emp)) {
    return {
      ok: false,
      status: 400,
      message: `Employee "${emp.fullName}" (${emp.employeeCode}) is ${emp.isArchived ? 'archived' : emp.status} and cannot receive new assignments or attendance/leave entries.`,
    };
  }
  return { ok: true, employee: emp };
}

/**
 * Builds canonical self-scope ownership filter for Employee Workspace (attendance, salary, leaves, DPR).
 * Verifies bidirectional link (user.linkedEmployeeId <-> emp.userId) before trusting employeeId match,
 * preventing stale cross-user references from leaking another employee's records.
 */
async function buildVerifiedPersonalFilter(reqUser) {
  const userIdStr = reqUser._id.toString();
  const baseEmptyEmp = { userId: userIdStr, employeeId: { $in: [null, ''] } };

  if (!reqUser.linkedEmployeeId || !mongoose.isValidObjectId(reqUser.linkedEmployeeId)) {
    return { filter: baseEmptyEmp, employee: null };
  }

  const emp = await Employee.findById(reqUser.linkedEmployeeId)
    .select('_id userId status isArchived supersededByEmployeeId employeeCode fullName')
    .lean();

  if (
    !emp ||
    emp.supersededByEmployeeId ||
    !emp.userId ||
    String(emp.userId) !== userIdStr
  ) {
    // Link not bidirectionally verified — restrict strictly to unlinked self-created userId rows
    return { filter: baseEmptyEmp, employee: null };
  }

  return {
    filter: {
      $or: [
        { employeeId: { $in: [emp._id, emp._id.toString()] } },
        { userId: userIdStr, employeeId: { $in: [null, ''] } },
      ],
    },
    employee: emp,
  };
}

/**
 * Checks whether an employee has ANY historical, financial, biometric, or operational dependencies
 * before permitting permanent deletion (Super Admin only).
 */
async function scanEmployeeDependencies(employeeId) {
  if (!mongoose.isValidObjectId(employeeId)) {
    return { totalDependencies: 0, breakdown: {} };
  }
  const empOid = new mongoose.Types.ObjectId(employeeId);
  const empStr = empOid.toString();
  const emp = await Employee.findById(empOid).select('userId fullName employeeCode').lean();
  const idPair = [empOid, empStr];
  const userPair = emp?.userId ? [emp.userId, emp.userId.toString()] : [];

  const [
    attendance,
    salary,
    leaves,
    dpr,
    hrDocs,
    performance,
    bioMappings,
    bioPunches,
    bioShadow,
    opsTasks,
    contentTasks,
  ] = await Promise.all([
    getModel('attendance_records').countDocuments({ employeeId: { $in: idPair } }),
    getModel('salary_slips').countDocuments({ employeeId: { $in: idPair } }),
    getModel('leave_requests').countDocuments({ employeeId: { $in: idPair } }),
    getModel('dpr_entries').countDocuments({
      $or: [
        { employeeId: { $in: [...idPair, ...userPair] } },
        ...(userPair.length ? [{ userId: { $in: userPair } }] : []),
      ],
    }),
    getModel('lenstalk_hr_documents_v1').countDocuments({ employeeId: { $in: idPair } }),
    getModel('employee_performance').countDocuments({ employeeId: { $in: idPair } }),
    mongoose.connection.db.collection('biometric_employee_mappings').countDocuments({ employeeId: empOid }),
    mongoose.connection.db.collection('raw_biometric_punches').countDocuments({ mappedEmployeeId: empOid }),
    mongoose.connection.db.collection('biometric_shadow_daily').countDocuments({ employeeId: empOid }),
    getModel('lenstalk_ops_tasks_v1').countDocuments({ employeeId: { $in: idPair } }),
    emp?.fullName
      ? getModel('content_tasks').countDocuments({
          $or: [
            { assignedTo: emp.fullName },
            { assignedEditorId: emp.fullName },
            { assignedWriterId: emp.fullName },
            { assignedDesignerId: emp.fullName },
            { assignedCinematographerId: emp.fullName },
          ],
        })
      : Promise.resolve(0),
  ]);

  const breakdown = {
    attendance,
    salary,
    leaves,
    dpr,
    hrDocs,
    performance,
    bioMappings,
    bioPunches,
    bioShadow,
    opsTasks,
    contentTasks,
  };
  const totalDependencies = Object.values(breakdown).reduce((sum, n) => sum + Number(n || 0), 0);
  return { totalDependencies, breakdown };
}

/**
 * Validates that any employee referenced in assignment fields (name or ObjectId) is NOT
 * inactive, terminated, archived, or superseded.
 */
async function assertAssigneesEligible(payload) {
  if (!payload || typeof payload !== 'object') return { ok: true };
  const idFields = ['employeeId', 'cinematographerId'];
  const nameFields = [
    'assignedTo',
    'assignedEditorId',
    'assignedWriterId',
    'assignedDesignerId',
    'assignedCinematographerId',
    'checkedOutTo',
  ];

  const idsToCheck = [];
  for (const f of idFields) {
    const v = payload[f];
    if (v && mongoose.isValidObjectId(v)) idsToCheck.push(new mongoose.Types.ObjectId(v));
  }

  const namesToCheck = [];
  for (const f of nameFields) {
    const v = typeof payload[f] === 'string' ? payload[f].trim() : '';
    if (!v) continue;
    if (mongoose.isValidObjectId(v)) {
      idsToCheck.push(new mongoose.Types.ObjectId(v));
    } else {
      namesToCheck.push(v);
    }
  }

  if (idsToCheck.length > 0) {
    const empsById = await Employee.find({ _id: { $in: idsToCheck } })
      .select('fullName employeeCode status isArchived supersededByEmployeeId')
      .lean();
    for (const emp of empsById) {
      if (!isCanonicalActiveEmployee(emp)) {
        return {
          ok: false,
          status: 400,
          message: `Cannot assign "${emp.fullName}" (${emp.employeeCode}) because employee status is ${emp.isArchived ? 'archived' : emp.status}.`,
        };
      }
    }
  }

  if (namesToCheck.length > 0) {
    const uniqueNames = Array.from(new Set(namesToCheck));
    const empsByName = await Employee.find({
      $or: uniqueNames.map((n) => ({
        fullName: { $regex: `^${escapeRegex(n)}$`, $options: 'i' },
      })),
    })
      .select('fullName employeeCode status isArchived supersededByEmployeeId')
      .lean();

    // Group by lowercase name — if at least one canonical active record exists with that name, allow;
    // block if all matching records are inactive/terminated/archived/superseded.
    const byLower = new Map();
    for (const e of empsByName) {
      const k = String(e.fullName || '').trim().toLowerCase();
      if (!byLower.has(k)) byLower.set(k, []);
      byLower.get(k).push(e);
    }
    for (const [, list] of byLower.entries()) {
      const hasActive = list.some((e) => isCanonicalActiveEmployee(e));
      if (!hasActive) {
        const sample = list[0];
        return {
          ok: false,
          status: 400,
          message: `Cannot assign "${sample.fullName}" (${sample.employeeCode}) because employee status is ${sample.isArchived ? 'archived' : sample.status}.`,
        };
      }
    }
  }

  return { ok: true };
}

module.exports = {
  normalizeEmail,
  normalizeMobile,
  generateSecureTempPassword,
  isCanonicalActiveEmployee,
  findDuplicateEmployee,
  resolveAccountState,
  parseMonthInputToYYYYMM,
  getMonthBoundsIst,
  isEmployeeEligibleForPayrollMonth,
  evaluateBiometricEligibilityForPunch,
  resolveAndValidateActiveEmployee,
  buildVerifiedPersonalFilter,
  scanEmployeeDependencies,
  assertAssigneesEligible,
};
