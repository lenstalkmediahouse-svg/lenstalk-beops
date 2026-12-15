# Lenstalk OPS — Employee Lifecycle & Access Control Technical Handoff

**Production URL:** `https://ops.lenstalkmedia.com`  
**Deploy Date (IST):** 2026-12-15  
**Backend Commit:** `3c93f3cc7836f4ccb3d68fb755427b739a974589` (`main` — `lenstalk-beops`)  
**Frontend Commit:** `a22d2c1cb3a45e2539a2013736a8569eeeb3e53c` (`main` — `lenstalk_ops`)  
**Migration Script:** `scripts/migrate-employee-lifecycle-v1.js`  
**Backup & Rollback Manifest (VPS):** `/root/backups/pre-lifecycle-20261215_094920/` and `/root/backups/lifecycle_manifest_20261215_095204.json`

---

## 1. Architecture Summary

Lenstalk OPS enforces **one canonical `Employee` identity per person (`LM-EMP-XXXX`)**, while separating five concerns that previously caused desynchronization and duplicate employee profiles:

1. **Canonical Employment Identity (`Employee` model)** — Permanent HR record (`_id`, `employeeCode`, `normalizedEmail`, `normalizedMobile`, `employmentHistory`). Never cloned upon rejoining.
2. **Employment Status (`Employee.status`, `isArchived`, `supersededByEmployeeId`)** — Managed by HR via explicit lifecycle actions (`create`, `deactivate`, `reactivate`, `archive`, `restore`).
3. **Login Account & Session State (`User` model)** — Separate authentication identity linked via bidirectional `Employee.userId <-> User.linkedEmployeeId` + `User.employeeCode`.
4. **Security & Suspension Lock (`User.suspensionLock`, `tokenVersion`, `forceLogoutAt`)** — Controlled exclusively by Super Admin.
5. **Biometric Enrollment (`BiometricDeviceUser` + `BiometricEmployeeMapping`)** — Physical device Enrollment IDs remain independent of employee reactivation/archival mapping history.

All eligibility rules are centralized in:
- Backend: [`src/modules/employees/employee.eligibility.js`](file:///Users/kanhasahoo/Documents/OPS%20PUSHED/VPS/lenstalk-beops/src/modules/employees/employee.eligibility.js)
- Frontend: [`src/utils/employeeEligibility.js`](file:///Users/kanhasahoo/Documents/OPS%20PUSHED/VPS/lenstalk_ops/src/utils/employeeEligibility.js)

---

## 2. Authority Boundaries (Enforced at Backend API Level)

| Action / Endpoint | HR (`hr` / `HR System` module) | Admin (`admin`) | Super Admin (`super_admin`) |
| --- | --- | --- | --- |
| View/Add/Edit Employees | Allowed | Allowed | Allowed |
| Deactivate / Reactivate Employee | Allowed | Allowed | Allowed |
| Archive / Restore Employee | Allowed | Allowed | Allowed |
| View Login Account Status (`loginId`, status badge) | Allowed | Allowed | Allowed |
| Override Duplicate Mobile Number | Blocked (`409`) | Blocked (`409`) | Allowed (`allowDuplicateMobile` + note) |
| Reset User Password (`PATCH /api/users/update-password`) | **Blocked (`403`)** | **Blocked (`403`)** | **Exclusive** |
| Restore / Link Missing Login (`POST /api/users/restore-or-link`) | **Blocked (`403`)** | **Blocked (`403`)** | **Exclusive** |
| Create Login Account (`POST /api/users`) | **Blocked (`403`)** | **Blocked (`403`)** | **Exclusive** |
| Modify Roles, Module Access, Login Status, `employeeCode` (`PUT /api/users/:id`) | **Blocked (`403`)** | **Blocked (`403`)** | **Exclusive** |
| Security Suspend / Unsuspend (`POST /api/users/:id/suspend`, `unsuspend`) | **Blocked (`403`)** | **Blocked (`403`)** | **Exclusive** |
| Permanent Zero-Dependency Delete (`DELETE /employees/:id?permanent=true`, `DELETE /users/:id?permanent=true`) | **Blocked (`403`)** | **Blocked (`403`)** | **Exclusive** (requires `0` dependencies, else `409`) |

> [!IMPORTANT]
> HR onboarding creates an initial `User` using `generateSecureTempPassword()` (cryptographically random temporary password displayed once in the onboarding popup and never logged or persisted in plaintext). When an existing employee needs login restoration, password reset, relinking, or unsuspension, HR sees a read-only prompt directing to **Super Admin → Access Control**.

---

## 3. Lifecycle Synchronization & Session Revocation

- **Deactivation (`POST /api/employees/:id/deactivate`) / Archival (`POST /api/employees/:id/archive`):**
  - Requires reason and closes the open `employmentHistory` interval (`endedAt`, `reason`, `actorName`).
  - Sets `User.isActive = false`, `User.status = 'inactive'`, increments `User.tokenVersion` (`+1`), and sets `User.forceLogoutAt = new Date()`.
  - Archive additionally closes any active `BiometricEmployeeMapping` (`isActive: false`, `effectiveTo`) while preserving punch history and cascades `isArchived: true` to HR documents and leaves.
  - `src/middleware/auth.js` checks `user.isActive`, `user.suspensionLock`, `tokenVersion` (`tv` claim) / `forceLogoutAt`, AND linked canonical `Employee` active status on every authenticated request -> immediate `401` across active browser/mobile sessions.
  - Frontend `useAuth.jsx` polls `/api/auth/me` every 30s and revalidates immediately on window `focus` / `visibilitychange`; `client.js` clears local storage and redirects to `/login` on `401`.
- **Reactivation (`POST /api/employees/:id/reactivate`) / Restore (`POST /api/employees/:id/restore`):**
  - Restores employment to `status: 'active'` (`isArchived: false`), appends a new open stint to `employmentHistory`.
  - Automatically restores linked `User` login **only if** `suspensionLock !== true` and `deactivatedByRole !== 'super_admin'`.
  - Never restores deleted logins and never bypasses a Super Admin `suspensionLock`.
- **Duplicate Prevention (`findDuplicateEmployee`):**
  - Pre-save hook computes `normalizedEmail` (`trim().toLowerCase()`) and `normalizedMobile` (last 10 digits for Indian mobile normalization).
  - Creating or updating an employee checks across **active, inactive, and archived** non-superseded employees and blocks duplicates with HTTP `409` citing the existing `employeeCode`, `fullName`, and `status`.

---

## 4. Context-Specific Cross-Module Eligibility Rules

- **Directory & Operational Assignments (`isCanonicalActiveEmployee`):**
  - Requires `status === 'active' && isArchived !== true && !supersededByEmployeeId`.
  - Enforced across Attendance, Leaves, Performance, DPR, Tasks, Shoots, Content Tasks (single & `/bulk`), Generic Assignments, and `GET /api/sales/team`.
  - Fixed `ShootsPage.jsx` to call `GET /api/employees/eligible-cinematographers` instead of `usersAPI.getAll()` (which previously returned `403` for Operations Head).
- **Payroll & Salary (`GET /api/employees?context=...` and `POST /api/salary`):**
  - `payroll_regular` (Monthly Slip Generation): active employees OR verified earned partial-month period for the requested month (`isEmployeeEligibleForPayrollMonth`).
  - `payroll_history` / `salary_filter` (Salary Filter dropdown on Ledger): active employees OR inactive/archived employees with `totalSlipsCount > 0`. Zero-slip inactive profiles such as **Sushree Sangita Behera (`LM-EMP-0021`, `status: 'inactive'`, `0` slips)** are excluded from the filter dropdown.
  - `pending_settlement` (Pending Settlement / Full & Final view): separated employees with unpaid slips (`9` unpaid slips across `7` inactive staff preserved cleanly) or pending Final Settlement (`settlementType: 'final_settlement'`).
- **Employee Personal Scope (`buildVerifiedPersonalFilter`):**
  - Replaced empty-filter fallbacks in `attendance.routes.js`, `salary.routes.js`, `leaves.routes.js`, `dpr.routes.js`, `performance.routes.js`, and `tasks.routes.js` so unresolved or inactive employee accounts match `{ _id: null }` rather than exposing wildcard records.

---

## 5. Production Reconciliation Results (2026-12-15)

Production MongoDB (`lenstalk_os`) runs as a standalone `mongod` instance (`supportsTransactions: false`), so `scripts/migrate-employee-lifecycle-v1.js` executes idempotent updates backed by a surgical pre-change JSON manifest:

1. **Ritwik Nanda Canonical Restoration (`LM-EMP-0009`):**
   - Restored canonical `Employee` `_id: 6a48eb1afce6b0971ad95433` (`employeeCode: 'LM-EMP-0009'`, `status: 'active'`, `isArchived: false`).
   - Preserved live `User` `_id: 6b20354e8cacc5203049f42b` (`loginId: 'LM-EMP-009'`, existing `passwordHash` and `accessRoles`) and updated `linkedEmployeeId -> 6a48eb1afce6b0971ad95433` and `employeeCode -> 'LM-EMP-0009'`.
   - Archived duplicate `LM-EMP-0030` (`_id: 6b20354e8cacc5203049f42a`) with `supersededByEmployeeId: 6a48eb1afce6b0971ad95433`.
   - Reconciled `47` attendance records (including un-archiving 6 orphaned records), `3` salary slips, `3` leave requests, `2` HR documents, and `69` DPR entries onto canonical `LM-EMP-0009`.
   - Preserved biometric Enrollment ID `12` mapping and reprocessed live punches (`liveAttendanceUpdated: 1`, `shadowDaysUpdated: 2`).
2. **Inactive Account Desync Cleanup:**
   - Resolved active-login desync for `LM-EMP-0010`, `LM-EMP-0011`, `LM-EMP-0020`, and `LM-EMP-0026`: set `User.isActive = false`, `User.status = 'inactive'`, and incremented `tokenVersion = 1` without altering employee inactive status or salary slips.
3. **Normalized Fields Backfill:**
   - Backfilled `normalizedEmail`, `normalizedMobile`, and initial `employmentHistory` across `21` existing employee profiles.

### Surgical Rollback Procedure

```bash
# On VPS (/root/lenstalk-beops) — restores pre-migration Ritwik & desynced user fields ONLY
# while preserving all post-migration attendance punches and new operational records:
NODE_ENV=production node scripts/migrate-employee-lifecycle-v1.js \
  --rollback \
  --manifest /root/backups/lifecycle_manifest_20261215_095204.json \
  --apply
```

Never run `mongorestore --drop` against `lenstalk_os` after deployment, as that would overwrite post-deployment biometric punches and operational records.

---

## 6. Verification Evidence

- **Local Isolated Automated Suites (All Passed Post-Final Edit, Exit Code `0`):**
  - `test_employee_lifecycle.js` (`ALL LIFECYCLE & MIGRATION ASSERTIONS PASSED!`): onboarding random temp password, normalized duplicate email/mobile rejection + Super Admin mobile override, HR & Admin `403` enforcement, JWT `tokenVersion` immediate revocation (`401`), `suspensionLock` non-bypass by HR, archive biometric mapping closure, `restore-or-link`, Susri zero-slip Salary Filter exclusion + `final_settlement`, task assignment rejection, zero-dep vs dependency-blocked delete, standalone `migrate-employee-lifecycle-v1.js` + targeted rollback simulation.
  - `test_phase3c_biometric_backend.js`: `ALL_PHASE_3C_ISOLATED_BACKEND_TESTS_PASSED`
  - `test_phase3e_filo_and_sync.js`: `ALL_PHASE_3E_FILO_AND_SYNC_TESTS_PASSED`
  - `test_phase3f1_employee_lifecycle.js`: `ALL_PHASE_3F1_EMPLOYEE_LIFECYCLE_TESTS_PASSED`
  - `test_phase3g_live_attendance.js`: `ALL_PHASE_3G_LIVE_ACTIVATION_TESTS_PASSED`
- **Production Verification (`2026-12-15`):**
  - `https://ops.lenstalkmedia.com/` (`200 OK`), `/api/health` (`{"status":"ok","databaseReadyState":1}`).
  - `https://staging-ops.lenstalkmedia.com/` (`503` suspended), `https://lenstalkmedia.com/` (`200 OK`).
  - `GET /api/employees?context=payroll_history` returns `18` employees (`susri0021InSalaryFilter: false`, `ritwik0009InSalaryFilter: true`, `dup0030InSalaryFilter: false`).
  - `GET /api/employees?context=pending_settlement` preserves `9` unpaid slips across `7` inactive staff.
  - Live Biometric config verified: `shadowModeOnly: false`, `biometricAttendanceEnabled: true`, agent `agt_080a8a308077c46f` `ACTIVE`, `raw_biometric_punches: 2,373`.
