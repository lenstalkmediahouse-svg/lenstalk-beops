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

---

## 7. Attendance Automation, Reconciliation, PDF Report & Access Control UI Update (`2026-12-15`)

- **Backend Commit:** `ae38bce15e5081e0b1e930f6b70b572db7007fe7` (`main` — `lenstalk-beops`)
- **Frontend Commit:** `72b390dd56890223512b3d17b1c0b590fe37557d` (`main` — `lenstalk_ops`, bundle `assets/index-DnTlyRor.js`)
- **VPS Backup & Rollback Directory:** `/root/backups/pre-att-auto-20261215_103801/`

### 7.1 Server-Side 7:00 PM IST Auto-Absent & Missed-Job Recovery
- Scheduler [`src/cron/attendanceCron.js`](../src/cron/attendanceCron.js) + service [`src/modules/attendance/attendance.automation.js`](../src/modules/attendance/attendance.automation.js):
  - Daily cron at **19:00 `Asia/Kolkata`** (`0 19 * * *`), plus startup catch-up and 15-minute recovery check (`runScheduledAutoAbsentCheck`) guarded by an in-process mutex and `autoAbsentActivationDateIst: "2026-12-15"` on `BiometricConfigSettings` (`key: 'global'`).
  - Never retroactively marks historical dates prior to `autoAbsentActivationDateIst` absent, and never marks today absent prior to 19:00 IST.
  - Excludes inactive/archived/superseded staff, pre-joining dates, approved leaves, holidays (`lenstalk_holidays_v1`), Sundays (`dayOfWeek === 0`), HR manual/outdoor overrides, existing attendance records, and any employee with a raw biometric punch on that date.
- **Reversible Auto-Absent Reconciliation (`biometric.processor.js`):**
  - System-generated `source: 'auto_absent'` records are no longer treated as manual overrides; when delayed or post-7 PM biometric punches arrive, `processShadowMode` reconciles the `auto_absent` record in-place into `source: 'biometric'` (`previousAutoAbsent: true`, `autoAbsentReversedAt`, immutable `correctionHistory` entry, and `BIOMETRIC_AUTO_ABSENT_RECONCILED` audit log).
  - Manual/HR corrections (`isManualOverride`, `hr_correction`, `manual`) and finalized payroll records remain protected and instead flag conflicts on `BiometricShadowDaily` (`requiresHrReview: true`, `wouldConflictWithManualOverride: true`).
  - Afternoon/evening check-ins (e.g., 4 PM to 6 PM -> `2h 0m`, `SHORT_DURATION`, `requiresHrReview: true`) are recorded cleanly without restriction and never classified as no-punch Absent.

### 7.2 HR Attendance Overview & A4 PDF Reporting
- Endpoints `GET /api/attendance/daily-overview` and `GET /api/attendance/report-data` (RBAC: `super_admin`, `admin`, `hr`, `operations_head`; employees `403`).
- `AttendancePage.jsx` displays the Biometric Sync Agent offline warning banner when heartbeat is stale, date-wise status pills (`Not Marked`, `Checked In`, `Full Day / Present`, `Half Day`, `Late`, `Absent`, `HR Review Required`, `Missing Checkout`, `Leave`, `Holiday / Weekly Off`), and a **Download Report** A4 PDF modal (`src/utils/attendancePdfReport.js` + `pdfService.js`) with searchable employee selection (including relevant historical staff), Individual / All Employees toggle, Month / Custom Date Range filter, repeated `<thead>` pagination, Lenstalk Media letterhead, HR remarks, late marks, and full summary metrics.

### 7.3 Super Admin Sidebar & Access Control Filter UI
- `src/config/navigation.jsx`: Positioned **Access Control** immediately below **Archive Vault** in Super Admin / Admin navigation.
- `src/pages/admin/AccessControlPage.jsx`: Reordered status filters to **Active**, **Inactive**, **All**, **Suspended** with **Active** selected by default (`useState('active')`), excluding independently suspended accounts from **Inactive**, and applying search strictly within the active filter without altering Super Admin exclusivity.

### 7.4 Attendance UI/UX Fix — Native jsPDF Reporting, Mark Absent Removal & Monthly Views (`2026-12-15`)
- **Backend Commit:** `3692c207da4121ed928f0b7a2d89e2b29455d883` (`GET /api/attendance/monthly-overview`)
- **Frontend Commit:** `608b383a04fdaf0d0b107c4fc4c1ba634692884b` (bundle `assets/index-D01crIKI.js`)
- **VPS Backup:** `/root/backups/pre-att-ui-fix-20261215_110656/`
- **PDF Root Cause & Fix (`src/utils/attendancePdfReport.js`):**
  - Replaced external-CDN `html2pdf.js` DOM rasterization in `attendancePdfReport.js` (which suffered from CDN/CORS failures and Chromium's `32,767px` max `<canvas>` height limit on multi-page monthly/all-employee exports, while `AttendancePage.jsx` ignored `false` returns) with bundled **native vector `jsPDF`** (`import { jsPDF } from 'jspdf'`, `/lenstalk-logo.png` cached by alias `'lenstalk-logo'`).
  - Generates crisp multi-page A4 PDFs with repeated column headers across page breaks, Lenstalk letterhead, complete employee metadata, HR remarks, late marks, and summary totals (`Working Days`, `Full Days`, `Half Days`, `Absent`, `Approved Leave`, `Holidays / Off`, `Pending Reviews`, `Late Marks`, `Total Working Hours`).
- **Removed Manual Mark Absent Button:** Removed the manual `Mark Absents` button from `AttendancePage.jsx` while keeping the server-side 7:00 PM IST scheduler (`attendanceCron.js`) and HR correction controls fully active.
- **Daily (`Today` default, `By Date`) & Monthly (`By Month`) Attendance Views:**
  - Responsive toolbar combines `Today` (default), `By Date`, and `By Month` filter modes, searchable Employee filter (`All Employees` / individual selectable staff), and visible `Download Report` button.
  - `GET /api/attendance/monthly-overview?month=YYYY-MM&employeeId=...` serves complete date-wise monthly attendance including eligible working days without punches (`Not Marked`), approved leaves, holidays/Sundays, and `Total Working Hours`, without marking future dates absent.
- **Browser & Live Verification (`2026-12-15`):**
  - Verified in headless Google Chrome CDP (`consoleErrorsCount: 0`) across `Individual Employee → By Month` (`2` pages, `9h 15m`), `All Employees → By Month` (`5` pages), and `Historical Employee → Custom Date Range` (`1` page, `5h 0m`) with actual downloaded `.pdf` stream text verified.
  - Live `https://ops.lenstalkmedia.com/` (`200`), `monthlyOverviewStatus: 200` (`135` rows, `423h 21m`), `reportDataStatus: 200` (`21` employee reports), biometric live (`shadowModeOnly: false`, `biometricAttendanceEnabled: true`, agent online).

---

## 8. Global Active Employee Filter Cleanup & Live Synchronization (`2026-12-15`)

- **Backend Commit:** `493213c` (`main` — `lenstalk-beops`)
- **Frontend Commit:** `1741987` (`main` — `lenstalk_ops`, bundle `assets/index-C8vFc6_r.js`)
- **VPS Backup Directory:** `/root/backups/pre-global-active-filter-20261215_115210/`

### 8.1 Canonical Active-Only Filtering Across Backend Modules
- **`attendance.automation.js`:** Restricted `getDailyAttendanceOverview`, `getMonthlyAttendanceOverview`, and `getAttendanceReportData` (`selectableEmployees`, `All Employees` view, and `Individual`/`All Employees` PDF report queries) strictly to canonical active employees (`status: 'active'`, `isArchived: { $ne: true }`, `supersededByEmployeeId: null` checked via `isCanonicalActiveEmployee`). Direct queries for an inactive employee return empty `reports: []` / `rows: []` while preserving all historical `attendance_records` documents intact in MongoDB.
- **`sales.controller.js`:** Hardened `getSalesTeam` (checking both `linkedEmployeeId` and fallback `employeeCode`) and added `assertEligibleSalesAssignee` across `createLead`, `updateLead`, and `bulkAssignCategory` so inactive/suspended/archived employees cannot be selected or newly assigned to sales leads.
- **`performance.routes.js` & `generic.routes.js` / `employee.eligibility.js`:** Restricted `POST /api/performance` strictly to canonical active employees (`isCanonicalActiveEmployee`), added `checkedOutTo` to `assertAssigneesEligible`, and added `lenstalk_equipment_v1` and `lenstalk_hr_documents_v1` to `ASSIGNMENT_CHECK_COLLECTIONS` (preserving pure Archive Vault `isArchived` toggles).

### 8.2 Global Frontend Filtering & Live Deactivate/Reactivate Sync
- **`AppContext.jsx` & `Header.jsx`:** Switched global `AppContext` employee fetches to `employeeAPI.getAll({ context: 'directory_active' })` and auto-cleared `adminEmployeeView` if a viewed employee becomes inactive.
- **Module Selectors & Auto-Clear Effects:** Updated `AttendancePage.jsx`, `SalaryPage.jsx` (keeping regular Monthly Ledger dropdown active-only while isolating separated staff inside `Pending Settlement`), `PerformancePage.jsx`, `LeavesPage.jsx`, `DPRPage.jsx`, `DocumentsPage.jsx`, `BiometricManagementPage.jsx`, `TaskAssignmentPage.jsx`, `ContentPlannerPage.jsx`, `ShootsPage.jsx`, `EquipmentPage.jsx`, `SalesPage.jsx`, `SalesReportPage.jsx`, and employee workspace admin filters (`employee/AttendancePage.jsx`, `employee/LeavePage.jsx`, `employee/MyShootsPage.jsx`) to consume active-only employee lists, refresh on `useAutoSync`, and auto-clear any selected or form-bound employee if deactivated live.

### 8.3 Automated & Production Verification (`2026-12-15`)
- **All 6 Backend Suites Passed (`exit code 0`):** `test_attendance_automation_and_ui.js`, `test_employee_lifecycle.js`, `test_phase3c_biometric_backend.js`, `test_phase3e_filo_and_sync.js`, `test_phase3f1_employee_lifecycle.js`, and `test_phase3g_live_attendance.js`.
- **Headless Chrome CDP & PDF Verification (`consoleErrorsCount: 0`):** Verified `Individual_By_Month` (`96,985` bytes, `2` pages), `All_Employees_By_Month` (`146,326` bytes, `4` pages, active-only), `Active_Custom_Range` (`77,044` bytes, `1` page), `Pending Settlement (1)` isolation vs regular Monthly Ledger, Performance dropdown active-only exclusion, and live API deactivation auto-clearing `Aarav Patel` back to `'all'` followed by automatic restoration upon reactivation.
- **Live Production (`https://ops.lenstalkmedia.com`):** `OPS_FE=200`, `STAGING=503`, `PUBLIC=200`, `/api/health` (`databaseReadyState: 1`), `directoryActiveCount: 9` (`0` non-active leaks across daily overview, monthly selectable/rows, and PDF report selectable), `pendingSettlementCandidates: 12`, live biometric `shadowModeOnly: false`, `biometricAttendanceEnabled: true`, `CONNECTED` agent heartbeat, and historical counts preserved (`employees: 22`, `attendance_records: 1,059`, `salary_slips: 52`).

