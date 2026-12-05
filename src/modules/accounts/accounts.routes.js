/**
 * Lenstalk OS — Accounts Module Routes (/api/accounts)
 *
 * Hierarchy without data duplication:
 *   Client (lenstalk_account_clients_v1)
 *     -> Projects (lenstalk_account_logs_v1 — single source of truth for project revenue & IN payments)
 *     -> Expenses (lenstalk_account_slips_v1 — single source of truth for OUT expenses)
 */
const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const { authenticate } = require('../../middleware/auth');
const getModel = require('../generic/generic.model');
const auditLog = require('../../middleware/auditLogger');
const {
  round2,
  getGstRate,
  getTdsRate,
  calcGstAmount,
  calcTdsAmount,
  calcNetReceivable,
  calcTotalReceived,
  calcPending,
  autoPaymentStatus,
  generateAccountRef,
} = require('./account.utils');

const AccountClient = () => getModel('lenstalk_account_clients_v1');
const AccountLog = () => getModel('lenstalk_account_logs_v1');
const AccountSlip = () => getModel('lenstalk_account_slips_v1');

const ALLOWED_ROLES = ['super_admin', 'admin', 'accountant', 'Accounts', 'Admin', 'Super Admin'];

function checkAccountsAccess(req, res, next) {
  const user = req.user;
  if (!user) return res.status(401).json({ message: 'Not authenticated.' });
  const userRoles = [user.primaryRole, ...(user.accessRoles || [])];
  if (!ALLOWED_ROLES.some(r => userRoles.includes(r))) {
    return res.status(403).json({ message: 'Access denied. Accounts module is restricted to Accountant/Admin.' });
  }
  next();
}

function normalizeKey(str) {
  return String(str || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function resolveDocClientKey(doc) {
  const rawClient = String(doc?.clientName || '').trim();
  const rawCompany = String(doc?.companyName || '').trim();
  const usableCompany = rawCompany && rawCompany.toLowerCase() !== 'lenstalk media' ? rawCompany : '';
  return normalizeKey(rawClient || usableCompany);
}

function uid() {
  return Math.random().toString(36).slice(2, 9);
}

function enrichProject(raw) {
  const doc = typeof raw.toObject === 'function' ? raw.toObject() : { ...raw };
  const gstRate = getGstRate(doc);
  const tdsRate = getTdsRate(doc);
  const gstAmount = calcGstAmount(doc);
  const tdsAmount = calcTdsAmount(doc);
  const netReceivable = calcNetReceivable(doc);
  const totalReceived = calcTotalReceived(doc.paymentEntries);
  const pendingAmount = calcPending(doc);
  const paymentStatus = autoPaymentStatus(doc);

  return {
    ...doc,
    gstRate,
    tdsEnabled: !!doc.tdsEnabled,
    tdsRate,
    gstAmount,
    tdsAmount,
    totalWithGst: round2((parseFloat(doc.totalAmount) || 0) + gstAmount),
    netReceivable,
    totalReceived,
    pendingAmount,
    paymentStatus,
    accountClearance: doc.accountClearance === 'Yes' ? 'Yes' : 'No',
  };
}

function buildProjectWriteFields(body, existing = null) {
  const base = body.totalAmount !== undefined
    ? (parseFloat(body.totalAmount) || 0)
    : (parseFloat(existing?.totalAmount) || 0);
  const gstEnabled = body.gstEnabled !== undefined ? !!body.gstEnabled : !!existing?.gstEnabled;
  const gstRate = gstEnabled
    ? (body.gstRate !== undefined ? (parseFloat(body.gstRate) || 0) : getGstRate(existing || { gstEnabled: true, gstRate: 18 }))
    : 0;
  const tdsEnabled = body.tdsEnabled !== undefined ? !!body.tdsEnabled : !!existing?.tdsEnabled;
  const tdsRate = tdsEnabled
    ? (body.tdsRate !== undefined ? (parseFloat(body.tdsRate) || 0) : getTdsRate(existing || { tdsEnabled: true, tdsRate: 10 }))
    : 0;

  const paymentEntries = Array.isArray(body.paymentEntries)
    ? body.paymentEntries
    : (existing?.paymentEntries || []);
  const accountClearance = body.accountClearance !== undefined
    ? (body.accountClearance === 'Yes' ? 'Yes' : 'No')
    : (existing?.accountClearance === 'Yes' ? 'Yes' : 'No');

  const draft = {
    totalAmount: base,
    gstEnabled,
    gstRate,
    tdsEnabled,
    tdsRate,
    paymentEntries,
  };

  const gstAmount = calcGstAmount(draft);
  const tdsAmount = calcTdsAmount(draft);
  const pendingAmount = calcPending(draft);
  const paymentStatus = autoPaymentStatus(draft);
  const advanceVal = body.advanceAmount !== undefined
    ? (parseFloat(body.advanceAmount) || 0)
    : body.expectedAdvanceAmount !== undefined
      ? (parseFloat(body.expectedAdvanceAmount) || 0)
      : (parseFloat(existing?.expectedAdvanceAmount ?? existing?.advanceAmount) || 0);

  return {
    totalAmount: base,
    advanceAmount: advanceVal,
    expectedAdvanceAmount: advanceVal,
    gstEnabled,
    gstRate,
    gstAmount,
    tdsEnabled,
    tdsRate,
    tdsAmount,
    totalWithGst: round2(base + gstAmount),
    netReceivable: calcNetReceivable(draft),
    pendingAmount,
    paymentStatus,
    accountClearance,
    paymentEntries,
  };
}

router.use(authenticate);
router.use(checkAccountsAccess);

// ── GET /api/accounts/overview ───────────────────────────────────────────────
router.get('/overview', async (req, res) => {
  try {
    const [rawClients, rawLogs, rawSlips] = await Promise.all([
      AccountClient().find({ isArchived: { $ne: true } }).sort({ createdAt: -1, _id: -1 }).lean(),
      AccountLog().find({ isArchived: { $ne: true } }).sort({ date: -1, createdAt: -1 }).lean(),
      AccountSlip().find({ isArchived: { $ne: true } }).sort({ date: -1, createdAt: -1 }).lean(),
    ]);

    const projects = rawLogs.map(enrichProject);
    const clientById = new Map(rawClients.map(c => [String(c._id), c]));
    const clientByKey = new Map(rawClients.map(c => [c.normalizedKey || normalizeKey(c.clientName || c.companyName), c]));

    const statsByClient = new Map();
    const ensureStats = (cid) => {
      if (!statsByClient.has(cid)) {
        statsByClient.set(cid, {
          projectCount: 0,
          slipCount: 0,
          totalProjectValue: 0,
          totalGstAmount: 0,
          totalTdsAmount: 0,
          totalReceived: 0,
          totalOutstanding: 0,
          totalExpenses: 0,
          accountClearedProjects: 0,
          projects: [],
          slips: [],
        });
      }
      return statsByClient.get(cid);
    };

    const projectById = new Map();
    projects.forEach(p => {
      projectById.set(String(p._id), p);
      let matchedClient = p.accountClientId ? clientById.get(String(p.accountClientId)) : null;
      if (!matchedClient) {
        matchedClient = clientByKey.get(resolveDocClientKey(p)) || null;
      }
      if (matchedClient) {
        const st = ensureStats(String(matchedClient._id));
        st.projectCount += 1;
        st.totalProjectValue = round2(st.totalProjectValue + (parseFloat(p.totalAmount) || 0));
        st.totalGstAmount = round2(st.totalGstAmount + p.gstAmount);
        st.totalTdsAmount = round2(st.totalTdsAmount + p.tdsAmount);
        st.totalReceived = round2(st.totalReceived + p.totalReceived);
        st.totalOutstanding = round2(st.totalOutstanding + p.pendingAmount);
        if (p.accountClearance === 'Yes') st.accountClearedProjects += 1;
        st.projects.push(p);
      }
    });

    rawSlips.forEach(s => {
      let matchedClient = s.accountClientId ? clientById.get(String(s.accountClientId)) : null;
      if (!matchedClient && s.linkedLogId && projectById.has(String(s.linkedLogId))) {
        const linkedProj = projectById.get(String(s.linkedLogId));
        matchedClient = linkedProj?.accountClientId ? clientById.get(String(linkedProj.accountClientId)) : null;
      }
      if (!matchedClient) {
        matchedClient = clientByKey.get(resolveDocClientKey(s)) || null;
      }
      if (matchedClient) {
        const st = ensureStats(String(matchedClient._id));
        st.slipCount += 1;
        st.totalExpenses = round2(st.totalExpenses + (parseFloat(s.grandTotal) || 0));
        st.slips.push(s);
      }
    });

    const getTimeMs = (doc) => {
      if (!doc) return 0;
      const dt = doc.createdAt || doc.date || doc.updatedAt;
      if (dt) {
        const ms = new Date(dt).getTime();
        if (Number.isFinite(ms) && ms > 0) return ms;
      }
      if (doc._id && /^[a-f0-9]{8}/i.test(String(doc._id))) {
        return parseInt(String(doc._id).slice(0, 8), 16) * 1000;
      }
      return 0;
    };

    const clients = rawClients.map(c => {
      const st = ensureStats(String(c._id));
      const clientMs = getTimeMs(c);
      const latestProjMs = st.projects.reduce((max, p) => Math.max(max, getTimeMs(p)), 0);
      return {
        ...c,
        ...st,
        latestActivityAt: new Date(Math.max(clientMs, latestProjMs)).toISOString(),
      };
    });

    const summary = {
      totalProjectValue: round2(projects.reduce((s, p) => s + (parseFloat(p.totalAmount) || 0), 0)),
      totalReceived: round2(projects.reduce((s, p) => s + p.totalReceived, 0)),
      totalOutstanding: round2(projects.reduce((s, p) => s + p.pendingAmount, 0)),
      activeProjects: projects.length,
      totalGstAmount: round2(projects.reduce((s, p) => s + p.gstAmount, 0)),
      totalTdsAmount: round2(projects.reduce((s, p) => s + p.tdsAmount, 0)),
      totalExpenses: round2(rawSlips.reduce((s, sl) => s + (parseFloat(sl.grandTotal) || 0), 0)),
      totalClients: clients.length,
      accountClearedProjects: projects.filter(p => p.accountClearance === 'Yes').length,
    };

    res.json({ summary, clients, projects, slips: rawSlips });
  } catch (err) {
    console.error('[Accounts] overview error:', err);
    res.status(500).json({ message: err.message });
  }
});

// ── CLIENTS CRUD ─────────────────────────────────────────────────────────────
router.get('/clients', async (req, res) => {
  try {
    const query = req.query.archived === 'true' ? { isArchived: true } : { isArchived: { $ne: true } };
    const docs = await AccountClient().find(query).sort({ clientName: 1 }).lean();
    res.json(docs);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.post('/clients', async (req, res) => {
  try {
    const clientName = String(req.body.clientName || '').trim();
    if (!clientName) {
      return res.status(400).json({ message: 'Client Name is required.' });
    }
    const normalizedKey = normalizeKey(clientName);
    const existing = await AccountClient().findOne({ normalizedKey, isArchived: { $ne: true } });
    if (existing) {
      return res.status(409).json({
        message: `Client "${existing.clientName}" already exists. Add new projects under the existing client instead.`,
        existingClient: existing,
      });
    }

    const doc = await AccountClient().create({
      clientName,
      companyName: String(req.body.companyName || clientName).trim(),
      normalizedKey,
      contactPerson: String(req.body.contactPerson || '').trim(),
      phone: String(req.body.phone || '').trim(),
      email: String(req.body.email || '').trim(),
      gstin: String(req.body.gstin || '').trim().toUpperCase(),
      address: String(req.body.address || '').trim(),
      notes: String(req.body.notes || '').trim(),
      isArchived: false,
      archivedAt: null,
    });

    auditLog.write({
      action: 'DATA_CREATE',
      actor: req.user?.name || req.user?.loginId || 'Accountant',
      details: `Created Accounts Client: ${doc.clientName}`,
      module: 'Accounts',
      ip: req.ip || '—',
    });

    res.status(201).json(doc);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.patch('/clients/:id', async (req, res) => {
  try {
    const existing = await AccountClient().findById(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Accounts client not found.' });

    const updates = { ...req.body };
    delete updates._id;
    if (updates.clientName !== undefined) {
      const trimmed = String(updates.clientName).trim();
      if (!trimmed) return res.status(400).json({ message: 'Client Name cannot be empty.' });
      updates.clientName = trimmed;
      updates.normalizedKey = normalizeKey(trimmed);
    }

    const updated = await AccountClient().findByIdAndUpdate(req.params.id, { $set: updates }, { new: true });

    auditLog.write({
      action: 'DATA_UPDATE',
      actor: req.user?.name || req.user?.loginId || 'Accountant',
      details: `Updated Accounts Client: ${updated.clientName}`,
      module: 'Accounts',
      ip: req.ip || '—',
    });

    res.json(updated);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.delete('/clients/:id', async (req, res) => {
  try {
    if (req.query.permanent === 'true') {
      if (req.user?.primaryRole !== 'super_admin') {
        return res.status(403).json({ message: 'Forbidden: Permanent delete restricted to Super Admin only.' });
      }
      const deleted = await AccountClient().findByIdAndDelete(req.params.id);
      if (!deleted) return res.status(404).json({ message: 'Client not found.' });
      return res.json({ message: 'Accounts client permanently deleted.' });
    }
    const archived = await AccountClient().findByIdAndUpdate(
      req.params.id,
      { $set: { isArchived: true, archivedAt: new Date().toISOString() } },
      { new: true }
    );
    if (!archived) return res.status(404).json({ message: 'Client not found.' });
    res.json({ message: 'Client moved to Archive Vault.', data: archived });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ── PROJECTS (backed by lenstalk_account_logs_v1 — zero duplication) ─────────
router.post('/projects', async (req, res) => {
  try {
    let clientDoc = null;
    if (req.body.accountClientId) {
      clientDoc = await AccountClient().findById(req.body.accountClientId).lean();
    }
    const clientName = String(req.body.clientName || clientDoc?.clientName || '').trim();
    const companyName = String(req.body.companyName || clientDoc?.companyName || clientName).trim();
    const projectName = String(req.body.projectName || '').trim();

    if (!clientName) return res.status(400).json({ message: 'Client Name is required.' });
    if (!projectName) return res.status(400).json({ message: 'Project Name is required.' });
    if (req.body.totalAmount === undefined || req.body.totalAmount === '' || isNaN(Number(req.body.totalAmount))) {
      return res.status(400).json({ message: 'Valid Project Amount is required.' });
    }

    // Ensure client record exists if user passed a clientName without accountClientId
    if (!clientDoc) {
      const normalizedKey = normalizeKey(clientName);
      clientDoc = await AccountClient().findOne({ normalizedKey, isArchived: { $ne: true } }).lean();
      if (!clientDoc) {
        clientDoc = await AccountClient().create({
          clientName,
          companyName,
          normalizedKey,
          isArchived: false,
          archivedAt: null,
        });
      }
    }

    const financial = buildProjectWriteFields(req.body);
    const doc = await AccountLog().create({
      refNumber: req.body.refNumber || generateAccountRef('AL'),
      accountClientId: clientDoc._id,
      clientName,
      companyName,
      projectName,
      serviceDetails: String(req.body.serviceDetails || '').trim(),
      date: req.body.date || new Date().toISOString().slice(0, 16),
      dueDate: req.body.dueDate || '',
      remarks: String(req.body.remarks || '').trim(),
      ...financial,
      ...(financial.accountClearance === 'Yes' ? {
        clearanceUpdatedAt: new Date().toISOString(),
        clearanceUpdatedBy: req.user?.name || req.user?.loginId || 'Accountant',
      } : {}),
      isArchived: false,
    });

    auditLog.write({
      action: 'DATA_CREATE',
      actor: req.user?.name || req.user?.loginId || 'Accountant',
      details: `Created Project [${doc.refNumber}] "${projectName}" for ${clientName}`,
      module: 'Accounts',
      ip: req.ip || '—',
    });

    res.status(201).json(enrichProject(doc));
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.patch('/projects/:id', async (req, res) => {
  try {
    const existing = await AccountLog().findById(req.params.id).lean();
    if (!existing) return res.status(404).json({ message: 'Project not found.' });

    const financial = buildProjectWriteFields(req.body, existing);
    const updates = {
      ...req.body,
      ...financial,
    };
    delete updates._id;
    if (updates.accountClientId && mongoose.Types.ObjectId.isValid(updates.accountClientId)) {
      updates.accountClientId = new mongoose.Types.ObjectId(updates.accountClientId);
    }
    if (req.body.accountClearance !== undefined && req.body.accountClearance !== existing.accountClearance) {
      updates.clearanceUpdatedAt = new Date().toISOString();
      updates.clearanceUpdatedBy = req.user?.name || req.user?.loginId || 'Accountant';
    }

    const updated = await AccountLog().findByIdAndUpdate(req.params.id, { $set: updates }, { new: true });

    if (req.body.accountClearance !== undefined) {
      auditLog.write({
        action: 'DATA_UPDATE',
        actor: req.user?.name || req.user?.loginId || 'Accountant',
        details: `Updated Project "${updated.projectName}" Account Clearance: ${updated.accountClearance}`,
        module: 'Accounts',
        ip: req.ip || '—',
      });
    }

    res.json(enrichProject(updated));
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Add an incoming payment entry directly to an existing project/log
router.post('/projects/:id/payments', async (req, res) => {
  try {
    const existing = await AccountLog().findById(req.params.id).lean();
    if (!existing) return res.status(404).json({ message: 'Project not found.' });

    const amount = parseFloat(req.body.amount);
    if (!amount || isNaN(amount) || amount <= 0) {
      return res.status(400).json({ message: 'Valid payment amount (> 0) is required.' });
    }

    const entry = {
      id: uid(),
      date: req.body.date || new Date().toISOString().slice(0, 16),
      amount,
      mode: req.body.mode || 'Bank Transfer',
      remarks: String(req.body.remarks || '').trim(),
    };

    const nextEntries = [...(existing.paymentEntries || []), entry];
    const financial = buildProjectWriteFields({ paymentEntries: nextEntries }, existing);

    const updated = await AccountLog().findByIdAndUpdate(
      req.params.id,
      { $set: financial },
      { new: true }
    );

    auditLog.write({
      action: 'DATA_UPDATE',
      actor: req.user?.name || req.user?.loginId || 'Accountant',
      details: `Added IN payment ₹${amount} to "${existing.projectName}" (${existing.clientName})`,
      module: 'Accounts',
      ip: req.ip || '—',
    });

    res.json(enrichProject(updated));
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.delete('/projects/:id/payments/:entryId', async (req, res) => {
  try {
    const existing = await AccountLog().findById(req.params.id).lean();
    if (!existing) return res.status(404).json({ message: 'Project not found.' });

    const targetId = String(req.params.entryId);
    const currentEntries = Array.isArray(existing.paymentEntries) ? existing.paymentEntries : [];
    let removedEntry = null;

    const nextEntries = currentEntries.filter((e, idx) => {
      const hasDirectMatch = e && (
        (e.id !== undefined && e.id !== null && String(e.id) === targetId) ||
        (e._id !== undefined && e._id !== null && String(e._id) === targetId)
      );
      const isFallbackMatch = targetId === `idx_${idx}`;
      if (!removedEntry && (hasDirectMatch || isFallbackMatch)) {
        removedEntry = e;
        return false;
      }
      return true;
    });

    if (!removedEntry) {
      return res.status(404).json({ message: 'Payment entry not found.' });
    }

    const financial = buildProjectWriteFields({ paymentEntries: nextEntries }, existing);

    const updated = await AccountLog().findByIdAndUpdate(
      req.params.id,
      { $set: financial },
      { new: true }
    );

    auditLog.write({
      action: 'DATA_DELETE',
      actor: req.user?.name || req.user?.loginId || 'Accountant',
      details: `Removed IN payment ₹${removedEntry?.amount || 0} from "${existing.projectName}" (${existing.clientName})`,
      module: 'Accounts',
      ip: req.ip || '—',
    });

    res.json(enrichProject(updated));
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// ── DUE TRACKER ──────────────────────────────────────────────────────────────
router.get('/due-tracker', async (req, res) => {
  try {
    const logs = await AccountLog().find({ isArchived: { $ne: true } }).lean();
    const projects = logs.map(enrichProject);

    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const todayDate = new Date(`${todayStr}T00:00:00.000Z`);
    const sevenDaysDate = new Date(todayDate.getTime() + 7 * 24 * 60 * 60 * 1000);

    const activePending = projects.filter(p =>
      p.pendingAmount > 0 && p.followUpStatus !== 'Paid' && p.followUpStatus !== 'Resolved'
    );
    const paidProjects = projects
      .filter(p => p.pendingAmount <= 0 || p.followUpStatus === 'Paid' || p.followUpStatus === 'Resolved')
      .sort((a, b) => new Date(b.lastFollowUpDate || b.updatedAt || b.createdAt || 0) - new Date(a.lastFollowUpDate || a.updatedAt || a.createdAt || 0));

    const parseDue = (due) => {
      if (!due) return null;
      const isoPart = String(due).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(isoPart)) return null;
      return new Date(`${isoPart}T00:00:00.000Z`);
    };

    const overdue = [];
    const dueToday = [];
    const upcoming = [];
    const noDueDate = [];

    activePending.forEach(p => {
      const d = parseDue(p.dueDate);
      if (!d) {
        noDueDate.push(p);
        return;
      }
      if (d.getTime() < todayDate.getTime()) overdue.push(p);
      else if (d.getTime() === todayDate.getTime()) dueToday.push(p);
      else upcoming.push(p);
    });

    const sortByDueAsc = (a, b) => parseDue(a.dueDate).getTime() - parseDue(b.dueDate).getTime();
    overdue.sort(sortByDueAsc);
    dueToday.sort(sortByDueAsc);
    upcoming.sort(sortByDueAsc);
    noDueDate.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    const fromTodayOnwards = [...dueToday, ...upcoming].sort(sortByDueAsc);
    const nextDue = fromTodayOnwards[0] || null;
    const next5Due = fromTodayOnwards.slice(0, 5);
    const next7Days = fromTodayOnwards.filter(p => parseDue(p.dueDate).getTime() <= sevenDaysDate.getTime());

    res.json({
      today: todayStr,
      nextDue,
      next5Due,
      next7Days,
      dueToday,
      overdue,
      upcoming,
      noDueDate,
      paidProjects,
      allPendingCount: activePending.length,
    });
  } catch (err) {
    console.error('[Accounts] due-tracker error:', err);
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
