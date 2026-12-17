const mongoose = require('mongoose');

const biometricDeviceSchema = new mongoose.Schema(
  {
    deviceSerial: { type: String, required: true, unique: true, trim: true },
    brand: { type: String, default: 'Secureye', trim: true },
    model: { type: String, default: 'S-B8CB', trim: true },
    softwareVersion: { type: String, default: 'WS450C1 ST v2.00', trim: true },
    firmware: { type: String, default: 'EASY A1', trim: true },
    firmwareRelease: { type: String, default: '2024-04-08', trim: true },
    deviceIp: { type: String, default: '192.168.29.11', trim: true },
    devicePort: { type: Number, default: 5005 },
    machineNumber: { type: Number, default: 1 },
    pollIntervalSeconds: { type: Number, default: 300 },
    heartbeatIntervalSeconds: { type: Number, default: 15 },
    capacityEstimate: { type: Number, default: 100000 },
    capacityWarnThresholdPercent: { type: Number, default: 80 },
    status: { type: String, enum: ['ACTIVE', 'PAUSED', 'RETIRED'], default: 'ACTIVE' },
    manualSyncRequested: { type: Boolean, default: false },
    manualSyncRequestedAt: { type: Date, default: null },
    manualSyncRequestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    forceFullResyncRequested: { type: Boolean, default: false },
    manualSyncState: {
      type: String,
      enum: ['IDLE', 'REQUESTED', 'SYNCING', 'COMPLETED', 'FAILED'],
      default: 'IDLE',
    },
    manualSyncMessage: { type: String, default: '' },
    manualSyncCompletedAt: { type: Date, default: null },
    lastSyncDurationMs: { type: Number, default: 0 },
    lastTelemetry: {
      reportedSerial: { type: String, default: '' },
      productName: { type: String, default: '' },
      productCode: { type: String, default: '' },
      deviceClockLocal: { type: String, default: '' },
      enrolledUsersCount: { type: Number, default: 0 },
      storedAttendanceLogs: { type: Number, default: 0 },
      unreadAttendanceLogs: { type: Number, default: -1 },
      capacityEstimate: { type: Number, default: 100000 },
      capacityUsedPercent: { type: Number, default: 0 },
      deviceWarningThreshold: { type: Number, default: 0 },
      capacityWarning: { type: Boolean, default: false },
      updatedAt: { type: Date, default: null },
    },
    lastSuccessfulSyncAt: { type: Date, default: null },
    lastAttemptedSyncAt: { type: Date, default: null },
    lastSuccessfulConnectionAt: { type: Date, default: null },
    lastCompletePunchSyncAt: { type: Date, default: null },
    lastCompleteSyncCoverageFromIst: { type: String, default: '' },
    lastCompleteSyncCoverageToIst: { type: String, default: '' },
    deviceMemoryStartIst: { type: String, default: '' },
    deviceReachable: { type: Boolean, default: null },
    deviceConnectionError: { type: String, default: '' },
    syncVerificationStatus: {
      type: String,
      enum: ['UNKNOWN', 'VERIFIED_COMPLETE', 'VERIFICATION_PENDING', 'FAILED'],
      default: 'UNKNOWN',
    },
    syncVerificationMessage: { type: String, default: '' },
    currentSyncOperation: { type: String, default: 'IDLE' },
    lastUserSyncAt: { type: Date, default: null },
    lastCompleteUserSyncAt: { type: Date, default: null },
    lastUserSyncStatus: {
      type: String,
      enum: ['NEVER', 'SUCCESS', 'INCOMPLETE_SKIPPED', 'BULK_REMOVAL_HOLD', 'FAILED'],
      default: 'NEVER',
    },
    lastUserSyncMessage: { type: String, default: '' },
    pendingBulkRemoval: {
      isPending: { type: Boolean, default: false },
      detectedAt: { type: Date, default: null },
      snapshotAt: { type: Date, default: null },
      missingUserIds: [{ type: Number }],
      missingCount: { type: Number, default: 0 },
      activeUsersBefore: { type: Number, default: 0 },
      expectedUsersCount: { type: Number, default: 0 },
      reason: { type: String, default: '' },
    },
    registeredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    isArchived: { type: Boolean, default: false, required: true },
  },
  { timestamps: true }
);

const biometricAgentSchema = new mongoose.Schema(
  {
    agentId: { type: String, required: true, unique: true, trim: true },
    deviceSerial: { type: String, required: true, trim: true },
    agentLabel: { type: String, default: '', trim: true },
    agentVersion: { type: String, default: '', trim: true },
    osVersion: { type: String, default: '', trim: true },
    status: { type: String, enum: ['ACTIVE', 'REVOKED'], default: 'ACTIVE', index: true },
    keyVersion: { type: Number, default: 1 },
    hmacSecretEnc: {
      iv: { type: String, required: true, select: false },
      tag: { type: String, required: true, select: false },
      ct: { type: String, required: true, select: false },
      _id: false,
    },
    lastHeartbeatAt: { type: Date, default: null },
    lastSyncAt: { type: Date, default: null },
    lastSyncError: { type: String, default: '' },
    lastQueueDepth: { type: Number, default: 0 },
    lastSeenIp: { type: String, default: '' },
    activatedAt: { type: Date, default: Date.now },
    activatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    revokedReason: { type: String, default: '' },
    replacedByAgentId: { type: String, default: '' },
    isArchived: { type: Boolean, default: false, required: true },
  },
  { timestamps: true }
);
biometricAgentSchema.index({ deviceSerial: 1, status: 1 });
// Guarantee atomically in MongoDB that at most ONE non-archived ACTIVE agent exists per physical device
biometricAgentSchema.index(
  { deviceSerial: 1 },
  { unique: true, partialFilterExpression: { status: 'ACTIVE', isArchived: false } }
);

const biometricProvisioningTokenSchema = new mongoose.Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    deviceSerial: { type: String, required: true, trim: true },
    purpose: { type: String, enum: ['INITIAL', 'REPLACEMENT', 'ROTATE'], default: 'INITIAL' },
    issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    issuedByName: { type: String, default: '' },
    expiresAt: { type: Date, required: true, index: true },
    consumedAt: { type: Date, default: null },
    consumedByAgentId: { type: String, default: null },
    revokedAt: { type: Date, default: null },
    notes: { type: String, default: '' },
  },
  { timestamps: true }
);

const biometricNonceSchema = new mongoose.Schema(
  {
    agentId: { type: String, required: true },
    nonce: { type: String, required: true },
    createdAt: { type: Date, default: Date.now, expires: 900 },
  },
  { timestamps: false }
);
biometricNonceSchema.index({ agentId: 1, nonce: 1 }, { unique: true });

const biometricDeviceUserSchema = new mongoose.Schema(
  {
    deviceSerial: { type: String, required: true, trim: true },
    biometricUserId: { type: Number, required: true },
    registeredName: { type: String, default: '', trim: true },
    previousRegisteredName: { type: String, default: '', trim: true },
    lastNameChangeAt: { type: Date, default: null },
    privilege: { type: Number, default: 0 },
    enabled: { type: Boolean, default: true },
    deviceStatus: {
      type: String,
      enum: ['ACTIVE', 'REMOVED_FROM_DEVICE', 'RE_MAPPING_REQUIRED'],
      default: 'ACTIVE',
      index: true,
    },
    removedFromDeviceAt: { type: Date, default: null },
    reEnrolledAt: { type: Date, default: null },
    lastCompleteSyncAt: { type: Date, default: null },
    identityReviewRequired: { type: Boolean, default: false },
    identityReviewReason: { type: String, default: '' },
    ownershipQuarantineAfterUtc: { type: Date, default: null },
    lastSeenOnDeviceAt: { type: Date, default: Date.now },
    lastPunchAt: { type: Date, default: null },
    isArchived: { type: Boolean, default: false, required: true },
  },
  { timestamps: true }
);
biometricDeviceUserSchema.index({ deviceSerial: 1, biometricUserId: 1 }, { unique: true });

const biometricEmployeeMappingSchema = new mongoose.Schema(
  {
    deviceSerial: { type: String, required: true, trim: true },
    biometricUserId: { type: Number, required: true },
    employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    employeeCode: { type: String, default: '' },
    employeeName: { type: String, default: '' },
    isActive: { type: Boolean, default: true, required: true },
    effectiveFrom: { type: Date, default: Date.now, required: true },
    effectiveTo: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    createdByName: { type: String, default: '' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    unmappedReason: { type: String, default: '' },
    isArchived: { type: Boolean, default: false, required: true },
  },
  { timestamps: true }
);
// Supported MongoDB equality partial filters (no $ne operator)
biometricEmployeeMappingSchema.index(
  { deviceSerial: 1, biometricUserId: 1 },
  { unique: true, partialFilterExpression: { isActive: true, isArchived: false } }
);
biometricEmployeeMappingSchema.index(
  { deviceSerial: 1, employeeId: 1 },
  { unique: true, partialFilterExpression: { isActive: true, isArchived: false } }
);
biometricEmployeeMappingSchema.index({ deviceSerial: 1, biometricUserId: 1, effectiveFrom: -1 });

const rawBiometricPunchSchema = new mongoose.Schema(
  {
    // Immutable raw biometric fields (protected at Mongoose schema level)
    deviceSerial: { type: String, required: true, trim: true, immutable: true },
    biometricUserId: { type: Number, required: true, immutable: true },
    punchTimeUtc: { type: Date, required: true, immutable: true },
    punchTimeLocal: { type: String, required: true, immutable: true },
    punchDateIst: { type: String, required: true, immutable: true }, // YYYY-MM-DD in Asia/Kolkata
    verifyMode: { type: Number, default: 0, immutable: true },
    verifyModeLabel: { type: String, default: '', immutable: true },
    inOutMode: { type: Number, default: 0, immutable: true },
    inOutModeLabel: { type: String, default: '', immutable: true },
    punchHash: { type: String, required: true, immutable: true },
    receivedFromAgentId: { type: String, required: true, immutable: true },
    ingestBatchId: { type: String, default: '', immutable: true },
    receivedAt: { type: Date, default: Date.now, immutable: true },

    // Companion processing metadata (kept separate from immutable punch facts)
    processingStatus: {
      type: String,
      enum: ['UNMAPPED', 'SHADOW_READY', 'QUARANTINED_OWNERSHIP', 'APPLIED', 'IMPORTED_HISTORICAL', 'IGNORED'],
      default: 'UNMAPPED',
    },
    ownershipVerified: { type: Boolean, default: true },
    quarantineReason: { type: String, default: '' },
    mappedEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
    attendanceRecordId: { type: mongoose.Schema.Types.ObjectId, default: null },
    shadowDayId: { type: mongoose.Schema.Types.ObjectId, default: null },
    processedAt: { type: Date, default: null },
    processingNote: { type: String, default: '' },
  },
  { timestamps: false }
);
rawBiometricPunchSchema.index({ deviceSerial: 1, punchHash: 1 }, { unique: true });
rawBiometricPunchSchema.index({ deviceSerial: 1, biometricUserId: 1, punchTimeUtc: -1 });
rawBiometricPunchSchema.index({ punchDateIst: -1, processingStatus: 1 });

const biometricShadowDailySchema = new mongoose.Schema(
  {
    deviceSerial: { type: String, required: true },
    biometricUserId: { type: Number, required: true },
    employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    employeeCode: { type: String, default: '' },
    employeeName: { type: String, default: '' },
    date: { type: String, required: true }, // YYYY-MM-DD
    month: { type: String, required: true }, // YYYY-MM
    firstPunchUtc: { type: Date, required: true },
    lastPunchUtc: { type: Date, default: null },
    firstPunchIst: { type: String, required: true }, // HH:mm
    lastPunchIst: { type: String, default: '' },     // HH:mm (empty when Checked In / Missing Checkout)
    punchCount: { type: Number, default: 1 },
    eligibleCheckoutCount: { type: Number, default: 0 },
    ignoredWithinGapCount: { type: Number, default: 0 },
    debouncedPunchesCount: { type: Number, default: 0 },
    elapsedMinutes: { type: Number, default: 0 },
    durationLabel: { type: String, default: '' },
    classification: {
      type: String,
      enum: ['CHECKED_IN', 'FULL_DAY_ELIGIBLE', 'HALF_DAY_ELIGIBLE', 'SHORT_DURATION', 'MISSING_CHECKOUT'],
      default: 'CHECKED_IN',
    },
    classificationLabel: { type: String, default: 'Checked In' },
    requiresHrReview: { type: Boolean, default: false },
    overnightException: { type: Boolean, default: false },
    reviewReasons: [{ type: String }],
    approvedLeaveType: { type: String, default: '' },
    holidayName: { type: String, default: '' },
    finalizationState: {
      type: String,
      enum: ['PROVISIONAL', 'HR_REVIEW_REQUIRED', 'HR_PROTECTED', 'FINALIZED', 'FINALIZED_LOCKED'],
      default: 'PROVISIONAL',
    },
    attendanceFinalized: { type: Boolean, default: false },
    affectsGeneratedPayroll: { type: Boolean, default: false },
    affectsFinalizedPayroll: { type: Boolean, default: false },
    derivedStatus: { type: String, default: 'present' },
    existingAttendanceId: { type: mongoose.Schema.Types.ObjectId, default: null },
    existingAttendanceStatus: { type: String, default: '' },
    existingAttendanceSource: { type: String, default: '' },
    hasHrManualOverride: { type: Boolean, default: false },
    wouldConflictWithManualOverride: { type: Boolean, default: false },
    rawPunchIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'RawBiometricPunch' }],
    appliedPolicyVersion: { type: Number, default: 1 },
    appliedFullDayMinutes: { type: Number, default: 420 },
    appliedStandardWorkingMinutes: { type: Number, default: 480 },
    computedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);
biometricShadowDailySchema.index({ employeeId: 1, date: 1, deviceSerial: 1 }, { unique: true });
biometricShadowDailySchema.index({ date: -1, deviceSerial: 1 });

const biometricSyncRunSchema = new mongoose.Schema(
  {
    deviceSerial: { type: String, required: true, index: true },
    agentId: { type: String, default: '' },
    runType: {
      type: String,
      enum: ['SCHEDULED_INGEST', 'SCHEDULED', 'STARTUP', 'FULL_RESYNC', 'MANUAL_SYNC', 'USER_SYNC', 'SHADOW_PROCESS', 'HISTORICAL_PREVIEW', 'AGENT_EVENT'],
      default: 'SCHEDULED_INGEST',
    },
    acceptedCount: { type: Number, default: 0 },
    duplicateCount: { type: Number, default: 0 },
    totalReceived: { type: Number, default: 0 },
    queueDepthAfter: { type: Number, default: 0 },
    durationMs: { type: Number, default: 0 },
    status: { type: String, enum: ['SUCCESS', 'FAILED', 'PARTIAL'], default: 'SUCCESS' },
    errorMessage: { type: String, default: '' },
    triggeredBy: { type: String, default: 'agent' },
    startedAt: { type: Date, default: Date.now },
    completedAt: { type: Date, default: Date.now },
  },
  { timestamps: false }
);
biometricSyncRunSchema.index({ deviceSerial: 1, completedAt: -1 });

const biometricConfigSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, unique: true, default: 'global' },
    shadowModeOnly: { type: Boolean, default: true },
    biometricAttendanceEnabled: { type: Boolean, default: false },
    historicalImportCutoffDate: { type: String, default: '' },
    biometricActivatedAt: { type: Date, default: null },
    biometricActivatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    biometricActivatedByName: { type: String, default: '' },
    biometricActivationCutoffUtc: { type: Date, default: null },
    biometricActivationCutoffIst: { type: String, default: '' },
    // Configurable FILO & Sync Policy Defaults
    standardWorkingMinutes: { type: Number, default: 480 },
    fullDayMinutes: { type: Number, default: 420 },
    halfDayMinutes: { type: Number, default: 240 },
    minCheckoutGapMinutes: { type: Number, default: 30 },
    debounceMinutes: { type: Number, default: 2 },
    syncIntervalSeconds: { type: Number, default: 300 },
    heartbeatIntervalSeconds: { type: Number, default: 15 },
    dashboardRefreshSeconds: { type: Number, default: 15 },
    timezone: { type: String, default: 'Asia/Kolkata' },
    policyVersion: { type: Number, default: 2 },
    policyEffectiveFromDateIst: { type: String, default: '' },
    policyHistory: [
      {
        version: { type: Number, required: true },
        effectiveFromDateIst: { type: String, required: true },
        standardWorkingMinutes: { type: Number, default: 480 },
        fullDayMinutes: { type: Number, required: true },
        halfDayMinutes: { type: Number, default: 240 },
        minCheckoutGapMinutes: { type: Number, default: 30 },
        debounceMinutes: { type: Number, default: 2 },
        updatedAt: { type: Date, default: Date.now },
        updatedByName: { type: String, default: '' },
        note: { type: String, default: '' },
      },
    ],
    // Automatic 7 PM IST Absent Marking & Missed-Run Recovery
    autoAbsentEnabled: { type: Boolean, default: true },
    autoAbsentCutoffHourIst: { type: Number, default: 19 },
    autoAbsentCutoffMinuteIst: { type: Number, default: 0 },
    autoAbsentActivationDateIst: { type: String, default: '' },
    autoAbsentCompletedDates: [{ type: String }],
    autoAbsentLastRunAt: { type: Date, default: null },
    autoAbsentLastTrigger: { type: String, default: '' },
    autoAbsentLastSummary: { type: mongoose.Schema.Types.Mixed, default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

const biometricSyncCoverageSchema = new mongoose.Schema(
  {
    deviceSerial: { type: String, required: true, trim: true },
    date: { type: String, required: true, trim: true }, // YYYY-MM-DD (Asia/Kolkata)
    verifiedComplete: { type: Boolean, default: false },
    coveredAfterCutoff: { type: Boolean, default: false },
    verifiedAt: { type: Date, default: null },
    lastAttemptedAt: { type: Date, default: null },
    earliestPunchIst: { type: String, default: '' },
    latestPunchIst: { type: String, default: '' },
    deviceClockIst: { type: String, default: '' },
    punchesObservedCount: { type: Number, default: 0 },
    incompleteReason: { type: String, default: '' },
    requiresHrReview: { type: Boolean, default: false },
    agentId: { type: String, default: '' },
  },
  { timestamps: true }
);
biometricSyncCoverageSchema.index({ deviceSerial: 1, date: 1 }, { unique: true });
biometricSyncCoverageSchema.index({ date: -1, coveredAfterCutoff: 1 });

const BiometricDevice = mongoose.models.BiometricDevice || mongoose.model('BiometricDevice', biometricDeviceSchema, 'biometric_devices');
const BiometricAgent = mongoose.models.BiometricAgent || mongoose.model('BiometricAgent', biometricAgentSchema, 'biometric_agents');
const BiometricProvisioningToken = mongoose.models.BiometricProvisioningToken || mongoose.model('BiometricProvisioningToken', biometricProvisioningTokenSchema, 'biometric_provisioning_tokens');
const BiometricNonce = mongoose.models.BiometricNonce || mongoose.model('BiometricNonce', biometricNonceSchema, 'biometric_replay_nonces');
const BiometricDeviceUser = mongoose.models.BiometricDeviceUser || mongoose.model('BiometricDeviceUser', biometricDeviceUserSchema, 'biometric_device_users');
const BiometricEmployeeMapping = mongoose.models.BiometricEmployeeMapping || mongoose.model('BiometricEmployeeMapping', biometricEmployeeMappingSchema, 'biometric_employee_mappings');
const RawBiometricPunch = mongoose.models.RawBiometricPunch || mongoose.model('RawBiometricPunch', rawBiometricPunchSchema, 'raw_biometric_punches');
const BiometricShadowDaily = mongoose.models.BiometricShadowDaily || mongoose.model('BiometricShadowDaily', biometricShadowDailySchema, 'biometric_shadow_daily');
const BiometricSyncRun = mongoose.models.BiometricSyncRun || mongoose.model('BiometricSyncRun', biometricSyncRunSchema, 'biometric_sync_runs');
const BiometricConfigSettings = mongoose.models.BiometricConfigSettings || mongoose.model('BiometricConfigSettings', biometricConfigSettingsSchema, 'biometric_config_settings');
const BiometricSyncCoverage = mongoose.models.BiometricSyncCoverage || mongoose.model('BiometricSyncCoverage', biometricSyncCoverageSchema, 'biometric_sync_coverage');

async function ensureBiometricIndexes() {
  await Promise.all([
    BiometricDevice.syncIndexes(),
    BiometricAgent.syncIndexes(),
    BiometricProvisioningToken.syncIndexes(),
    BiometricNonce.syncIndexes(),
    BiometricDeviceUser.syncIndexes(),
    BiometricEmployeeMapping.syncIndexes(),
    RawBiometricPunch.syncIndexes(),
    BiometricShadowDaily.syncIndexes(),
    BiometricSyncRun.syncIndexes(),
    BiometricConfigSettings.syncIndexes(),
    BiometricSyncCoverage.syncIndexes(),
  ]);
}

module.exports = {
  BiometricDevice,
  BiometricAgent,
  BiometricProvisioningToken,
  BiometricNonce,
  BiometricDeviceUser,
  BiometricEmployeeMapping,
  RawBiometricPunch,
  BiometricShadowDaily,
  BiometricSyncRun,
  BiometricConfigSettings,
  BiometricSyncCoverage,
  ensureBiometricIndexes,
};
