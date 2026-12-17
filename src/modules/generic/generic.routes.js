const express = require('express');
const router = express.Router({ mergeParams: true });
const genericController = require('./generic.controller');
const { authenticate, getValidatedUserModules } = require('../../middleware/auth');
const auditLog = require('../../middleware/auditLogger');
const { assertAssigneesEligible } = require('../employees/employee.eligibility');

const ASSIGNMENT_CHECK_COLLECTIONS = new Set([
  'lenstalk_ops_tasks_v1',
  'lenstalk_shoots_v1',
  'content_tasks',
  'lenstalk_equipment_v1',
  'lenstalk_hr_documents_v1',
]);
async function operationalAssignmentGuard(req, res, next) {
  if (!['POST', 'PATCH', 'PUT'].includes(req.method)) return next();
  if (!ASSIGNMENT_CHECK_COLLECTIONS.has(req.params.module)) return next();
  // Allow archive / restore toggles from Archive Vault without re-checking historical assignees
  const keys = req.body ? Object.keys(req.body) : [];
  if (req.body && req.body.isArchived !== undefined && keys.length <= 3) return next();
  const elig = await assertAssigneesEligible(req.body);
  if (!elig.ok) return res.status(elig.status).json({ message: elig.message });
  return next();
}

// H-4 FIX: Collection-level role allowlist.
// Defines which roles can access which collections.
// Anything not listed here is restricted to admin/super_admin only.
const OPS_MODULES = ['Operations (With Influencer Campaign)', 'Operations (Without Influencer Campaign)', 'Operations'];

const COLLECTION_ACCESS = {
  // Shared read-write collections (Ops + Admin)
  content_tasks:              ['super_admin', 'admin', 'operations_head', 'hr', 'ads_manager_creators', 'employee', 'cinematographer', 'client', 'smm', ...OPS_MODULES, 'HR System', 'Ads Manager'],
  gear_requests:              ['super_admin', 'admin', 'operations_head', 'employee', 'cinematographer', ...OPS_MODULES, 'Employee Workspace (With My Shoots)'],
  task_approvals:             ['super_admin', 'admin', 'operations_head', 'hr', 'employee', 'cinematographer', 'smm', ...OPS_MODULES, 'HR System'],
  shoot_campaigns:            ['super_admin', 'admin', 'operations_head', 'client', ...OPS_MODULES],

  // Equipment & Shoots
  lenstalk_shoots_v1:         ['super_admin', 'admin', 'operations_head', 'hr', 'employee', 'cinematographer', 'smm', ...OPS_MODULES, 'HR System'],
  lenstalk_equipment_v1:      ['super_admin', 'admin', 'operations_head', 'hr', 'employee', 'cinematographer', ...OPS_MODULES, 'HR System'],

  // HR Documents (HR + Admin only)
  lenstalk_hr_documents_v1:   ['super_admin', 'admin', 'hr', 'HR System'],
  lenstalk_freelancers_v1:    ['super_admin', 'admin', 'hr', 'operations_head', 'HR System', ...OPS_MODULES],
  lenstalk_hiring_v1:         ['super_admin', 'admin', 'hr', 'HR System'],

  // DPR & Leave Request collections — used by Archive Vault (HR/Admin only)
  dpr_entries:                ['super_admin', 'admin', 'hr', 'operations_head', 'HR System'],
  leave_requests:             ['super_admin', 'admin', 'hr', 'operations_head', 'HR System'],

  // ── HOLIDAYS ── was missing entirely — caused 403 for ALL non-admin roles
  // Every authenticated role can READ holidays (shown in Attendance calendar)
  // Only HR/Admin can write new holidays (enforced by HR panel UI, not here)
  lenstalk_holidays_v1:       ['super_admin', 'admin', 'hr', 'operations_head', 'employee', 'cinematographer', 'ads_manager_creators', 'smm', 'HR System'],

  // Ops modules — smm can read reports/tasks for their assigned brands (brand filter applied in controller)
  lenstalk_reports_v1:        ['super_admin', 'admin', 'operations_head', 'hr', 'ads_manager_creators', 'client', 'smm', ...OPS_MODULES, 'Ads Manager'],
  lenstalk_ads_v1:            ['super_admin', 'admin', 'ads_manager_creators', 'client', 'Ads Manager', 'Ads & Creators'],
  // Influencer management & campaign taxonomies — STRICTLY restricted to Operations (With Influencer Campaign) / Admin / Super Admin
  lenstalk_influencers_v1:         ['super_admin', 'admin', 'Operations (With Influencer Campaign)'],
  lenstalk_influencer_niches_v1:   ['super_admin', 'admin', 'Operations (With Influencer Campaign)'],
  lenstalk_influencer_categories_v1: ['super_admin', 'admin', 'Operations (With Influencer Campaign)'],
  lenstalk_engagement_roles_v1:    ['super_admin', 'admin', 'Operations (With Influencer Campaign)'],
  // Client Portal needs READ access to see their own influencer campaigns
  lenstalk_influencer_manual_v1:   ['super_admin', 'admin', 'Operations (With Influencer Campaign)', 'client'],
  lenstalk_influencer_edits_v1:    ['super_admin', 'admin', 'Operations (With Influencer Campaign)', 'client'],
  lenstalk_documents_v2:      ['super_admin', 'admin', 'operations_head', 'hr', 'ads_manager_creators', 'Document Generator'],

  // OPS & Personal Tasks — smm can read tasks (brand-filtered in controller)
  lenstalk_ops_tasks_v1:      ['super_admin', 'admin', 'operations_head', 'hr', 'employee', 'cinematographer', 'ads_manager_creators', 'smm', 'sales_executive', 'telecaller', ...OPS_MODULES, 'HR System', 'Employee Workspace (With My Shoots)', 'Employee Workspace (Without My Shoots)', 'Ads Manager'],
  lenstalk_personal_tasks_v1: ['super_admin', 'admin', 'operations_head', 'hr', 'employee', 'cinematographer', 'ads_manager_creators', 'smm', 'sales_executive', 'telecaller', 'Employee Workspace (With My Shoots)', 'Employee Workspace (Without My Shoots)'],

  // Notifications — all authenticated users can read/send relevant notifications
  lenstalk_notifications_v1:  ['super_admin', 'admin', 'hr', 'operations_head', 'employee', 'cinematographer', 'ads_manager_creators', 'accountant', 'Accounts', 'prm', 'client', 'smm', 'sales_executive', 'telecaller'],

  // Audit Logs — admin/super_admin only (read-only via UI, write via system)
  lenstalk_audit_logs_v1:     ['super_admin', 'admin', 'Admin'],

  // Settings — all authenticated roles can read company settings
  lenstalk_company_settings:  ['super_admin', 'admin', 'hr', 'operations_head', 'employee', 'cinematographer', 'ads_manager', 'ads_creators', 'accountant', 'Accounts', 'prm', 'client', 'smm', 'sales_executive', 'telecaller'],

  // Credentials — admin only (sensitive data)
  lenstalk_credentials_v1:    ['super_admin', 'admin'],

  // Archive Vault — admin manages permanently, ops/hr can restore their own
  archive_vault:              ['super_admin', 'admin', 'hr', 'operations_head'],

  // Accounts — PHASE 4: Restricted to Accountant, Admin, Super Admin ONLY
  lenstalk_account_clients_v1:['super_admin', 'admin', 'accountant', 'Accounts', 'Admin', 'Super Admin'],
  lenstalk_account_logs_v1:   ['super_admin', 'admin', 'accountant', 'Accounts', 'Admin', 'Super Admin'],
  // Accounts — Account Slips (project expense sheets)
  lenstalk_account_slips_v1:  ['super_admin', 'admin', 'accountant', 'Accounts', 'Admin', 'Super Admin'],
  // Accounts — Tax Invoices
  lenstalk_invoices_v1:       ['super_admin', 'admin', 'accountant', 'Accounts', 'Admin', 'Super Admin'],
  // Salaries — HR and Accounts
  lenstalk_salaries_v1:       ['super_admin', 'admin', 'hr', 'accountant', 'HR System', 'Accounts', 'Admin', 'Super Admin'],
};

// Strictly block generic CRUD bypass on attendance and biometric collections.
// Every read/write on attendance/biometric records must flow through dedicated audited routes.
const BIOMETRIC_AND_ATTENDANCE_COLLECTIONS = new Set([
  'attendance_records',
  'biometric_devices',
  'biometric_agents',
  'biometric_provisioning_tokens',
  'biometric_replay_nonces',
  'biometric_device_users',
  'biometric_employee_mappings',
  'raw_biometric_punches',
  'biometric_shadow_daily',
  'biometric_sync_runs',
  'biometric_config_settings',
]);

// H-4 middleware: check that the user's role is allowed for this collection
function collectionRoleCheck(req, res, next) {
  const user = req.user;
  if (!user) return res.status(401).json({ message: 'Not authenticated.' });

  const collection = req.params.module;

  if (BIOMETRIC_AND_ATTENDANCE_COLLECTIONS.has(collection)) {
    if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) || collection !== 'attendance_records') {
      auditLog.write({
        action: 'BLOCKED_GENERIC_ATTENDANCE_BIOMETRIC',
        actor: user.name || user.loginId || 'Unknown',
        details: `Blocked generic ${req.method} on protected collection "${collection}"`,
        module: 'Security',
        ip: req.ip || '—',
      });
      return res.status(403).json({
        message: `Access denied. Direct generic ${req.method} on "${collection}" is disabled for data integrity; use the dedicated API module.`,
      });
    }
  }

  // Super admin and admin always pass
  if (['super_admin', 'admin'].includes(user.primaryRole)) return next();

  const allowedRoles = COLLECTION_ACCESS[collection];

  if (!allowedRoles) {
    // Collection not in allowlist — restrict to admin only
    return res.status(403).json({
      message: `Access denied. Collection "${collection}" is restricted to administrators only.`,
    });
  }

  // Check primary role OR validated UI modules (never trust arbitrary strings in accessRoles)
  const validatedModules = getValidatedUserModules(user);
  // If an ads_manager_creators user was explicitly configured with accessRoles modules, require Ads Manager explicitly for ads
  const effectiveRoles = [
    ...(collection === 'lenstalk_ads_v1' && validatedModules.length > 0 ? [] : [user.primaryRole]),
    ...validatedModules,
  ];
  const hasAccess = allowedRoles.some(r => effectiveRoles.includes(r));

  // Client portal users have strictly read-only access on portal collections
  if (user.primaryRole === 'client' && req.method !== 'GET' && ['lenstalk_ads_v1', 'lenstalk_influencer_manual_v1', 'lenstalk_influencer_edits_v1', 'lenstalk_reports_v1', 'shoot_campaigns'].includes(collection)) {
    return res.status(403).json({
      message: `Access denied. Client portal users cannot modify "${collection}".`,
    });
  }

  if (!hasAccess) {
    return res.status(403).json({
      message: `Access denied. Your role does not have permission to access "${collection}".`,
    });
  }

  next();
}

router.use(authenticate);

// Sensitive collection map: collection name -> { action, module }
const AUDIT_WRITE_MAP = {
  lenstalk_hiring_v1:            { action: 'HIRING_UPDATE',      module: 'HR' },
  lenstalk_influencers_v1:       { action: 'INFLUENCER_UPDATE',  module: 'Operations' },
  lenstalk_influencer_manual_v1: { action: 'CAMPAIGN_UPDATE',    module: 'Operations' },
  lenstalk_influencer_edits_v1:  { action: 'CAMPAIGN_UPDATE',    module: 'Operations' },
  lenstalk_ads_v1:               { action: 'ADS_UPDATE',         module: 'Ads Manager' },
  lenstalk_ops_tasks_v1:         { action: 'TASK_UPDATE',        module: 'Operations' },
  lenstalk_notifications_v1:     { action: 'NOTIFICATION_SEND',  module: 'System' },
};

// Generic audit middleware: fires for POST/PATCH on watched collections only
function conditionalAudit(req, res, next) {
  const col = req.params.module;
  const entry = AUDIT_WRITE_MAP[col];
  if (!entry || !['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) return next();

  const originalJson = res.json.bind(res);
  res.json = function(body) {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      const verb = req.method === 'DELETE' ? 'deleted' : (req.method === 'POST' ? 'created' : 'updated');
      auditLog.write({
        action: entry.action,
        actor: req.user?.name || req.user?.loginId || 'System',
        details: `${req.user?.name || 'User'} ${verb} record in ${col}`,
        module: entry.module,
        ip: req.ip || '—',
      });
    }
    return originalJson(body);
  };
  next();
}

// IMPORTANT: collectionRoleCheck must be inline per-route (NOT router.use()) because
// req.params.module is only populated AFTER Express matches the route pattern /:module.
// Using router.use(collectionRoleCheck) causes req.params.module to always be undefined,
// making COLLECTION_ACCESS[undefined] = undefined → 403 for every non-admin user.
router.get('/:module',         collectionRoleCheck, genericController.getAll);
router.get('/:module/:id',     collectionRoleCheck, genericController.getById);
router.post('/:module',        collectionRoleCheck, operationalAssignmentGuard, conditionalAudit, genericController.create);
router.put('/:module/replace', collectionRoleCheck, conditionalAudit, genericController.replaceCollection);
router.patch('/:module/:id',   collectionRoleCheck, operationalAssignmentGuard, conditionalAudit, genericController.update);
router.delete('/:module/:id',  collectionRoleCheck, conditionalAudit, genericController.remove);

module.exports = router;
