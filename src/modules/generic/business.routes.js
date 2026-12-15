/**
 * Content Tasks, Task Approvals, Shoot Campaigns — Dedicated API Routes
 * C-1 FIX: Replaces replaceCollection (delete-all + reinsert) with atomic
 * per-document CRUD operations so concurrent multi-user edits don't cause data loss.
 */
const express = require('express');
const router = express.Router();
const { authenticate, restrictTo } = require('../../middleware/auth');
const getModel = require('../generic/generic.model');
const auditLog = require('../../middleware/auditLogger');
const { assertAssigneesEligible } = require('../employees/employee.eligibility');

// ── Helper to get models ──
const getContentTasksModel  = () => getModel('content_tasks');
const getTaskApprovalsModel = () => getModel('task_approvals');
const getShootCampaignsModel= () => getModel('shoot_campaigns');

// ────────────────────────────────────────────────
// CONTENT TASKS  /api/content-tasks
// ────────────────────────────────────────────────
router.get('/content-tasks', authenticate, async (req, res) => {
  try {
    const Model = getContentTasksModel();
    const filter = {};
    if (req.query.client) filter.client = req.query.client;
    if (req.query.assignedTo) filter.assignedTo = req.query.assignedTo;
    const docs = await Model.find({ ...filter, isArchived: { $ne: true } }).sort({ createdAt: -1 });
    res.json(docs);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

router.post('/content-tasks', authenticate, async (req, res) => {
  try {
    const elig = await assertAssigneesEligible(req.body);
    if (!elig.ok) return res.status(elig.status).json({ message: elig.message });
    const Model = getContentTasksModel();
    const doc = new Model({ ...req.body, createdAt: new Date() });
    await doc.save();
    res.status(201).json(doc);
  } catch (err) { res.status(400).json({ message: err.message }); }
});

// D2: Bulk create — POST /api/content-tasks/bulk
// Body: { tasks: [...], clientId?, client? }
// Returns: { created, skipped, errors }
router.post('/content-tasks/bulk', authenticate, async (req, res) => {
  try {
    const Model = getContentTasksModel();
    const rows = Array.isArray(req.body.tasks) ? req.body.tasks : [];
    if (rows.length === 0) return res.status(400).json({ message: 'No tasks provided.' });
    if (rows.length > 500) return res.status(400).json({ message: 'Maximum 500 rows per import.' });

    // Load existing for dedup (same client + title + deadline)
    const clientName = req.body.client || rows[0]?.client || '';
    const existing = await Model.find({ client: clientName, isArchived: { $ne: true } }).lean();
    const existingKeys = new Set(existing.map(d =>
      `${(d.client || '').toLowerCase()}|${(d.title || '').toLowerCase()}|${(d.deadline || '').slice(0, 10)}`
    ));

    const toInsert = [];
    const skippedRows = [];
    const errors = [];

    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx];
      const key = `${(row.client || '').toLowerCase()}|${(row.title || '').toLowerCase()}|${(row.deadline || '').slice(0, 10)}`;
      if (existingKeys.has(key)) {
        skippedRows.push({ row: idx + 1, reason: 'Duplicate (same client, title, deadline)' });
        continue;
      }
      if (row.assignedToId || row.assignedTo) {
        const elig = await assertAssigneesEligible(row);
        if (!elig.ok) {
          errors.push({ row: idx + 1, reason: elig.message });
          continue;
        }
      }
      // CSV-injection guard
      const sanitize = v => typeof v === 'string' && /^[=+\-@]/.test(v) ? `'${v}` : v;
      toInsert.push({
        ...row,
        title: sanitize(row.title),
        notes: sanitize(row.notes),
        workflowStatus: row.workflowStatus || 'planned',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      existingKeys.add(key); // prevent within-batch dups too
    }

    let inserted = [];
    if (toInsert.length > 0) {
      const result = await Model.insertMany(toInsert, { ordered: false });
      inserted = result;
    }

    res.status(201).json({
      created: inserted.length,
      skipped: skippedRows.length,
      errors,
      skippedDetails: skippedRows,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});


router.patch('/content-tasks/:id', authenticate, async (req, res) => {
  try {
    const elig = await assertAssigneesEligible(req.body);
    if (!elig.ok) return res.status(elig.status).json({ message: elig.message });
    const Model = getContentTasksModel();
    const doc = await Model.findByIdAndUpdate(req.params.id, { ...req.body, updatedAt: new Date() }, { new: true });
    if (!doc) return res.status(404).json({ message: 'Content task not found.' });
    res.json(doc);
  } catch (err) { res.status(400).json({ message: err.message }); }
});

router.delete('/content-tasks/:id', authenticate, async (req, res) => {
  try {
    const Model = getContentTasksModel();
    if (req.query.permanent === 'true') {
      // ZERO DATA LOSS — Permanent delete: SUPER ADMIN ONLY
      if (req.user?.primaryRole !== 'super_admin') {
        return res.status(403).json({ message: 'Forbidden: Permanent delete restricted to Super Admin only.' });
      }
      await Model.findByIdAndDelete(req.params.id);
      auditLog.write({ action: 'DATA_PERM_DELETE', actor: req.user?.name || 'Super Admin', details: `PERMANENT DELETE content task | ID: ${req.params.id}`, module: 'Content Planner', ip: req.ip || '—' });
      return res.json({ message: 'Content task permanently deleted.' });
    } else {
      await Model.findByIdAndUpdate(req.params.id, { isArchived: true, archivedAt: new Date() });
      auditLog.write({ action: 'DATA_ARCHIVE', actor: req.user?.name || 'Unknown', details: `Archived content task | ID: ${req.params.id}`, module: 'Content Planner', ip: req.ip || '—' });
      res.json({ message: 'Content task safely archived.' });
    }
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// ────────────────────────────────────────────────
// TASK APPROVALS  /api/task-approvals
// ────────────────────────────────────────────────
router.get('/task-approvals', authenticate, async (req, res) => {
  try {
    const Model = getTaskApprovalsModel();
    const docs = await Model.find({ isArchived: { $ne: true } }).sort({ submittedAt: -1 });
    res.json(docs);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

router.post('/task-approvals', authenticate, async (req, res) => {
  try {
    const Model = getTaskApprovalsModel();
    // Upsert: if same employee + title already pending, update it
    const existing = await Model.findOne({ employee: req.body.employee, title: req.body.title });
    if (existing) {
      const updated = await Model.findByIdAndUpdate(existing._id, {
        ...req.body, status: 'pending_approval', submittedAt: new Date(), rejectNote: '', approveNote: ''
      }, { new: true });
      return res.json(updated);
    }
    const doc = new Model({ ...req.body, submittedAt: new Date(), status: 'pending_approval' });
    await doc.save();
    res.status(201).json(doc);
  } catch (err) { res.status(400).json({ message: err.message }); }
});

router.patch('/task-approvals/:id', authenticate, async (req, res) => {
  try {
    const Model = getTaskApprovalsModel();
    const doc = await Model.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!doc) return res.status(404).json({ message: 'Task approval not found.' });
    res.json(doc);
  } catch (err) { res.status(400).json({ message: err.message }); }
});

router.delete('/task-approvals/:id', authenticate, async (req, res) => {
  try {
    const Model = getTaskApprovalsModel();
    if (req.query.permanent === 'true') {
      // ZERO DATA LOSS — Permanent delete: SUPER ADMIN ONLY
      if (req.user?.primaryRole !== 'super_admin') {
        return res.status(403).json({ message: 'Forbidden: Permanent delete restricted to Super Admin only.' });
      }
      await Model.findByIdAndDelete(req.params.id);
      auditLog.write({ action: 'DATA_PERM_DELETE', actor: req.user?.name || 'Super Admin', details: `PERMANENT DELETE task approval | ID: ${req.params.id}`, module: 'Operations', ip: req.ip || '—' });
      return res.json({ message: 'Task approval permanently deleted.' });
    } else {
      await Model.findByIdAndUpdate(req.params.id, { isArchived: true, archivedAt: new Date() });
      auditLog.write({ action: 'DATA_ARCHIVE', actor: req.user?.name || 'Unknown', details: `Archived task approval | ID: ${req.params.id}`, module: 'Operations', ip: req.ip || '—' });
      res.json({ message: 'Task approval safely archived.' });
    }
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// ────────────────────────────────────────────────
// SHOOT CAMPAIGNS  /api/shoot-campaigns
// ────────────────────────────────────────────────
router.get('/shoot-campaigns', authenticate, async (req, res) => {
  try {
    const Model = getShootCampaignsModel();
    const filter = {};
    if (req.query.shootCode) filter.shootCode = req.query.shootCode;
    const docs = await Model.find({ ...filter, isArchived: { $ne: true } }).sort({ createdAt: -1 });
    res.json(docs);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

router.post('/shoot-campaigns', authenticate, async (req, res) => {
  try {
    const Model = getShootCampaignsModel();
    const doc = new Model({ ...req.body, createdAt: new Date() });
    await doc.save();
    res.status(201).json(doc);
  } catch (err) { res.status(400).json({ message: err.message }); }
});

router.post('/shoot-campaigns/bulk', authenticate, async (req, res) => {
  // Bulk upsert campaigns for a shoot. Always archives old then inserts new — never hard-deletes.
  try {
    const Model = getShootCampaignsModel();
    const { shootCode, campaigns } = req.body;
    if (!shootCode) return res.status(400).json({ message: 'shootCode is required.' });
    // Zero Data Loss: always soft-archive old campaigns, never hard-delete
    await Model.updateMany({ shootCode }, { isArchived: true, archivedAt: new Date() });
    if (campaigns && campaigns.length > 0) {
      const inserted = await Model.insertMany(campaigns.map(c => ({ ...c, shootCode })));
      return res.json(inserted);
    }
    res.json([]);
  } catch (err) { res.status(400).json({ message: err.message }); }
});

router.patch('/shoot-campaigns/:id', authenticate, async (req, res) => {
  try {
    const Model = getShootCampaignsModel();
    const doc = await Model.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!doc) return res.status(404).json({ message: 'Shoot campaign not found.' });
    res.json(doc);
  } catch (err) { res.status(400).json({ message: err.message }); }
});

router.delete('/shoot-campaigns/:id', authenticate, async (req, res) => {
  try {
    const Model = getShootCampaignsModel();
    if (req.query.permanent === 'true') {
      // ZERO DATA LOSS — Permanent delete: SUPER ADMIN ONLY
      if (req.user?.primaryRole !== 'super_admin') {
        return res.status(403).json({ message: 'Forbidden: Permanent delete restricted to Super Admin only.' });
      }
      await Model.findByIdAndDelete(req.params.id);
      auditLog.write({ action: 'DATA_PERM_DELETE', actor: req.user?.name || 'Super Admin', details: `PERMANENT DELETE shoot campaign | ID: ${req.params.id}`, module: 'Operations', ip: req.ip || '—' });
      return res.json({ message: 'Shoot campaign permanently deleted.' });
    } else {
      await Model.findByIdAndUpdate(req.params.id, { isArchived: true, archivedAt: new Date() });
      auditLog.write({ action: 'DATA_ARCHIVE', actor: req.user?.name || 'Unknown', details: `Archived shoot campaign | ID: ${req.params.id}`, module: 'Operations', ip: req.ip || '—' });
      res.json({ message: 'Shoot campaign safely archived.' });
    }
  } catch (err) { res.status(500).json({ message: err.message }); }
});

module.exports = router;
