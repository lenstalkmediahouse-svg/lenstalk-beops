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
const InfluencerCampaign = require('../influencer-campaigns/influencerCampaign.model');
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

// ── CREATOR PAYMENT REQUESTS COORDINATION (Zero Duplicate Ledger) ────────────
// Accounts views pending/partial creator payment requests from Operations -> Influencer Campaigns
// and records actual OUT payments into lenstalk_account_slips_v1, linking the verified slip ID back.
router.get('/creator-payment-requests', async (req, res) => {
  try {
    const includePaid = req.query.includePaid === 'true';
    const statuses = includePaid ? ['requested', 'partially_paid', 'paid'] : ['requested', 'partially_paid'];
    const campaigns = await InfluencerCampaign.find({
      isArchived: { $ne: true },
      'influencers.paymentRequestStatus': { $in: statuses },
    })
      .select('campaignName client clientId projectRef status influencers')
      .lean();

    const slipIds = [];
    for (const c of campaigns) {
      for (const inf of (c.influencers || [])) {
        if (statuses.includes(inf.paymentRequestStatus)) {
          (inf.linkedAccountSlipIds || []).forEach((sid) => slipIds.push(sid));
        }
      }
    }
    const activeSlips = slipIds.length > 0
      ? await AccountSlip().find({ _id: { $in: slipIds }, isArchived: { $ne: true } }).select('_id refNumber grandTotal date').lean()
      : [];
    const activeSlipMap = new Map(activeSlips.map((s) => [String(s._id), s]));

    const items = [];
    for (const c of campaigns) {
      for (const inf of (c.influencers || [])) {
        if (!statuses.includes(inf.paymentRequestStatus)) continue;
        const verifiedSlips = (inf.linkedAccountSlipIds || [])
          .map((sid) => activeSlipMap.get(String(sid)))
          .filter(Boolean);
        const verifiedPaid = round2(verifiedSlips.reduce((s, sl) => s + (parseFloat(sl.grandTotal) || 0), 0));
        const agreed = round2(parseFloat(inf.agreedPayment) || 0);
        const remaining = Math.max(0, round2(agreed - verifiedPaid));
        items.push({
          campaignId: c._id,
          campaignName: c.campaignName,
          client: c.client || '',
          projectRef: c.projectRef || '',
          entryId: inf._id,
          creatorName: inf.name,
          platform: inf.platform || '',
          handle: inf.handle || '',
          phone: inf.phone || '',
          agreedPayment: agreed,
          paymentRequestedAmount: round2(parseFloat(inf.paymentRequestedAmount) || remaining),
          paidAmountTotal: verifiedPaid,
          remainingAmount: remaining,
          paymentRequestStatus: verifiedPaid >= agreed && agreed > 0 ? 'paid' : (verifiedPaid > 0 ? 'partially_paid' : inf.paymentRequestStatus),
          paymentRequestedAt: inf.paymentRequestedAt || null,
          paymentRequestedBy: inf.paymentRequestedBy || '',
          paymentRequestNote: inf.paymentRequestNote || '',
          linkedSlips: verifiedSlips.map((s) => ({ _id: s._id, refNumber: s.refNumber, amount: s.grandTotal, date: s.date })),
        });
      }
    }
    items.sort((a, b) => new Date(b.paymentRequestedAt || 0) - new Date(a.paymentRequestedAt || 0));
    res.json(items);
  } catch (err) {
    console.error('[Accounts] creator-payment-requests error:', err);
    res.status(500).json({ message: err.message });
  }
});

router.post('/creator-payment-requests/record-slip', async (req, res) => {
  try {
    const {
      campaignId, entryId, accountClientId, linkedLogId,
      paymentAmount, date, mode, remarks, idempotencyKey,
    } = req.body;

    if (!mongoose.isValidObjectId(campaignId) || !mongoose.isValidObjectId(entryId)) {
      return res.status(400).json({ message: 'Valid campaignId and entryId are required.' });
    }
    const amt = round2(parseFloat(paymentAmount));
    if (!Number.isFinite(amt) || amt <= 0) {
      return res.status(400).json({ message: 'Valid positive payment amount is required.' });
    }
    if (!accountClientId || !mongoose.isValidObjectId(accountClientId)) {
      return res.status(400).json({ message: 'Valid Accounts Client selection is required.' });
    }

    const clientDoc = await AccountClient().findOne({ _id: accountClientId, isArchived: { $ne: true } }).lean();
    if (!clientDoc) {
      return res.status(404).json({ message: 'Accounts client not found.' });
    }

    let logDoc = null;
    if (linkedLogId) {
      if (!mongoose.isValidObjectId(linkedLogId)) {
        return res.status(400).json({ message: 'Invalid linked Project ID.' });
      }
      logDoc = await AccountLog().findOne({ _id: linkedLogId, isArchived: { $ne: true } }).lean();
      if (!logDoc) {
        return res.status(404).json({ message: 'Selected Accounts Project not found.' });
      }
      const logClientId = logDoc.accountClientId ? String(logDoc.accountClientId) : null;
      const logClientKey = resolveDocClientKey(logDoc);
      if ((logClientId && logClientId !== String(clientDoc._id)) || (!logClientId && logClientKey !== (clientDoc.normalizedKey || normalizeKey(clientDoc.clientName)))) {
        return res.status(403).json({ message: 'Forbidden: Selected project does not belong to the chosen Accounts client.' });
      }
    }

    const campaign = await InfluencerCampaign.findOne({ _id: campaignId, isArchived: { $ne: true } });
    if (!campaign) return res.status(404).json({ message: 'Influencer campaign not found.' });
    const entry = campaign.influencers.id(entryId);
    if (!entry) return res.status(404).json({ message: 'Creator entry not found in campaign.' });

    // Idempotency check prevents duplicate AccountSlip creation on retries / double-clicks
    const cleanIdem = idempotencyKey ? String(idempotencyKey).trim() : '';
    if (cleanIdem) {
      const existingSlip = await AccountSlip().findOne({ idempotencyKey: cleanIdem, isArchived: { $ne: true } }).lean();
      if (existingSlip) {
        return res.status(200).json({
          duplicatePrevented: true,
          slip: existingSlip,
          message: `Existing OUT slip ${existingSlip.refNumber} returned (idempotent).`,
        });
      }
    }

    const existingSlipIds = Array.isArray(entry.linkedAccountSlipIds) ? entry.linkedAccountSlipIds : [];
    const existingActiveSlips = existingSlipIds.length > 0
      ? await AccountSlip().find({ _id: { $in: existingSlipIds }, isArchived: { $ne: true } }).select('grandTotal').lean()
      : [];
    const alreadyPaid = round2(existingActiveSlips.reduce((s, sl) => s + (parseFloat(sl.grandTotal) || 0), 0));
    const agreed = round2(parseFloat(entry.agreedPayment) || 0);
    const remaining = Math.max(0, round2(agreed - alreadyPaid));
    if (agreed > 0 && amt > remaining + 0.01) {
      return res.status(400).json({
        message: `Payment amount (₹${amt}) exceeds remaining creator balance (₹${remaining}). Already paid: ₹${alreadyPaid}.`,
      });
    }

    const payDate = date && /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const txTime = `${payDate}T12:00`;
    const newSlip = await AccountSlip().create({
      refNumber: generateAccountRef('AS'),
      date: payDate,
      accountClientId: clientDoc._id,
      clientName: clientDoc.clientName,
      companyName: clientDoc.companyName || clientDoc.clientName,
      linkedLogId: logDoc ? logDoc._id : '',
      linkedLogRef: logDoc ? (logDoc.refNumber || '') : '',
      serviceDetails: `${campaign.campaignName} — Creator Payout (${entry.name})`,
      remarks: String(remarks || entry.paymentRequestNote || '').trim(),
      paymentMode: String(mode || '').trim(),
      categories: [
        {
          id: uid(),
          name: 'Influencer Expense',
          items: [
            {
              id: uid(),
              name: `${entry.name}${entry.handle ? ` (${entry.handle})` : ''} — ${campaign.campaignName}`,
              amount: String(amt),
              timestamp: txTime,
            },
          ],
        },
      ],
      grandTotal: amt,
      creatorCampaignRef: { campaignId: String(campaign._id), entryId: String(entry._id) },
      ...(cleanIdem ? { idempotencyKey: cleanIdem } : {}),
      isArchived: false,
      archivedAt: null,
    });

    const newPaidTotal = round2(alreadyPaid + amt);
    const nextStatus = agreed > 0 && newPaidTotal >= agreed ? 'paid' : 'partially_paid';

    await InfluencerCampaign.updateOne(
      { _id: campaign._id, 'influencers._id': entry._id },
      {
        $addToSet: { 'influencers.$.linkedAccountSlipIds': newSlip._id },
        $set: {
          'influencers.$.paidAmountTotal': newPaidTotal,
          'influencers.$.paymentRequestStatus': nextStatus,
          'influencers.$.lastPaymentAt': new Date(),
        },
      }
    );

    auditLog.write({
      action: 'CREATOR_PAYMENT_SLIP_RECORDED',
      actor: req.user?.name || req.user?.loginId || 'Accountant',
      details: `Recorded OUT slip ${newSlip.refNumber} (₹${amt}) for creator ${entry.name} (${campaign.campaignName}) under client ${clientDoc.clientName}`,
      module: 'Accounts',
      ip: req.ip || '—',
    });

    res.status(201).json({
      slip: newSlip,
      paidAmountTotal: newPaidTotal,
      paymentRequestStatus: nextStatus,
      remainingAmount: Math.max(0, round2(agreed - newPaidTotal)),
    });
  } catch (err) {
    console.error('[Accounts] record-slip error:', err);
    res.status(500).json({ message: err.message });
  }
});

// ── ACCOUNTS CLIENTS: READ-ONLY MULTI-PROJECT FINANCIAL STATEMENT API ────────
// Single authoritative source for Print IN Receipt, Print OUT Receipt, Print IN & OUT Summary.
function extractIstDateOnly(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && !s.endsWith('Z') && !/[+-]\d{2}:\d{2}$/.test(s)) {
    return s.slice(0, 10);
  }
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s.slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
}

router.get('/clients/:id/statement', async (req, res) => {
  try {
    const clientId = req.params.id;
    if (!mongoose.isValidObjectId(clientId)) {
      return res.status(400).json({ message: 'Invalid Accounts Client ID.' });
    }
    const clientDoc = await AccountClient().findOne({ _id: clientId, isArchived: { $ne: true } }).lean();
    if (!clientDoc) {
      return res.status(404).json({ message: 'Accounts client not found.' });
    }

    const projectScopeRaw = String(req.query.projectScope || 'all').toLowerCase();
    const projectScope = ['all', 'single', 'multi'].includes(projectScopeRaw) ? projectScopeRaw : 'all';
    const requestedProjectIds = String(req.query.projectIds || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const periodModeRaw = String(req.query.periodMode || 'all').toLowerCase();
    const periodMode = ['all', 'month', 'range'].includes(periodModeRaw) ? periodModeRaw : 'all';
    const monthParam = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : '';
    const fromParam = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? String(req.query.from) : '';
    const toParam = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || '')) ? String(req.query.to) : '';

    const inPeriod = (dateVal) => {
      if (periodMode === 'all') return true;
      const dStr = extractIstDateOnly(dateVal);
      if (!dStr) return false;
      if (periodMode === 'month') return monthParam ? dStr.startsWith(monthParam) : true;
      if (fromParam && dStr < fromParam) return false;
      if (toParam && dStr > toParam) return false;
      return true;
    };

    const clientKey = clientDoc.normalizedKey || normalizeKey(clientDoc.clientName || clientDoc.companyName);
    const [allActiveClients, allActiveLogs, allActiveSlips] = await Promise.all([
      AccountClient().find({ isArchived: { $ne: true } }).select('_id normalizedKey clientName companyName').lean(),
      AccountLog().find({ isArchived: { $ne: true } }).sort({ date: 1, createdAt: 1 }).lean(),
      AccountSlip().find({ isArchived: { $ne: true } }).sort({ date: 1, createdAt: 1 }).lean(),
    ]);

    const duplicateKeyCount = allActiveClients.filter(
      (c) => (c.normalizedKey || normalizeKey(c.clientName || c.companyName)) === clientKey
    ).length;
    const isClientKeyUnique = Boolean(clientKey) && duplicateKeyCount === 1;

    const clientProjects = allActiveLogs
      .map(enrichProject)
      .filter((p) => {
        if (p.accountClientId) return String(p.accountClientId) === String(clientDoc._id);
        return isClientKeyUnique && resolveDocClientKey(p) === clientKey;
      });

    const ownedProjectById = new Map(clientProjects.map((p) => [String(p._id), p]));

    let selectedProjects = clientProjects;
    if (projectScope === 'single' || projectScope === 'multi') {
      if (requestedProjectIds.length === 0) {
        return res.status(400).json({ message: 'Select at least one project for this report scope.' });
      }
      for (const pid of requestedProjectIds) {
        if (!ownedProjectById.has(pid)) {
          return res.status(403).json({
            message: 'Forbidden: Selected project does not belong to the chosen client.',
          });
        }
      }
      const uniqueSelectedIds = Array.from(new Set(requestedProjectIds));
      selectedProjects = uniqueSelectedIds.map((pid) => ownedProjectById.get(pid));
    }

    const selectedProjectIdSet = new Set(selectedProjects.map((p) => String(p._id)));

    // Build IN Transactions cleanly (strictly paymentEntries[] = cash actually received)
    const inTransactions = [];
    const projectInTotals = new Map();
    for (const p of selectedProjects) {
      let projPeriodIn = 0;
      const entries = Array.isArray(p.paymentEntries) ? [...p.paymentEntries] : [];
      entries.sort((a, b) => new Date(a?.date || 0) - new Date(b?.date || 0));
      entries.forEach((ev, idx) => {
        const amt = round2(parseFloat(ev?.amount));
        if (!Number.isFinite(amt) || amt <= 0) return;
        const rawDate = ev?.date || p.date || p.createdAt;
        if (!inPeriod(rawDate)) return;
        projPeriodIn = round2(projPeriodIn + amt);
        inTransactions.push({
          projectId: String(p._id),
          projectName: p.projectName || '—',
          projectRef: p.refNumber || '—',
          txnRef: ev?.id || `TXN-${idx + 1}`,
          date: rawDate,
          dateIst: extractIstDateOnly(rawDate),
          mode: ev?.mode || '—',
          description: ev?.remarks || p.serviceDetails || p.projectName || 'Incoming payment',
          amount: amt,
        });
      });
      projectInTotals.set(String(p._id), projPeriodIn);
    }

    // Deduplicate OUT Slips by _id across linked project slips + unlinked client slips
    const seenSlipIds = new Set();
    const projectOutTransactions = new Map(); // projectId -> []
    const projectOutTotals = new Map(); // projectId -> number
    const unlinkedOutTransactions = [];
    let unlinkedOutTotal = 0;

    const pushValidSlipItems = (slip, targetList, targetProjectId = null, targetProjectName = 'Unlinked Client Expense', targetProjectRef = '—') => {
      let slipInPeriodSum = 0;
      const cats = Array.isArray(slip.categories) ? slip.categories : [];
      cats.forEach((cat) => {
        const catName = String(cat?.name || 'General Expense').trim();
        (cat?.items || []).forEach((it) => {
          const itemAmt = round2(parseFloat(it?.amount));
          const itemName = String(it?.name || '').trim();
          // Exclude empty placeholder rows cleanly (observed in live production slips)
          if ((!itemName && !(itemAmt > 0)) || itemAmt <= 0) return;
          const txDate = it?.timestamp || slip.date || slip.createdAt;
          if (!inPeriod(txDate)) return;
          slipInPeriodSum = round2(slipInPeriodSum + itemAmt);
          targetList.push({
            slipId: String(slip._id),
            slipRef: slip.refNumber || '—',
            projectId: targetProjectId,
            projectName: targetProjectName,
            projectRef: targetProjectRef,
            date: txDate,
            dateIst: extractIstDateOnly(txDate),
            payee: itemName || catName,
            category: catName,
            description: slip.remarks || slip.serviceDetails || itemName || '—',
            mode: String(slip.paymentMode || '').trim() || '—',
            amount: itemAmt,
          });
        });
      });
      return slipInPeriodSum;
    };

    for (const s of allActiveSlips) {
      const sid = String(s._id);
      if (seenSlipIds.has(sid)) continue;
      if (s.linkedLogId && ownedProjectById.has(String(s.linkedLogId))) {
        const pid = String(s.linkedLogId);
        if (!selectedProjectIdSet.has(pid)) continue;
        seenSlipIds.add(sid);
        const proj = ownedProjectById.get(pid);
        if (!projectOutTransactions.has(pid)) projectOutTransactions.set(pid, []);
        const added = pushValidSlipItems(s, projectOutTransactions.get(pid), pid, proj.projectName, proj.refNumber);
        projectOutTotals.set(pid, round2((projectOutTotals.get(pid) || 0) + added));
      }
    }

    if (projectScope === 'all' && req.query.includeUnlinked !== 'false') {
      for (const s of allActiveSlips) {
        const sid = String(s._id);
        if (seenSlipIds.has(sid)) continue;
        if (s.linkedLogId) continue;
        const belongsById = s.accountClientId && String(s.accountClientId) === String(clientDoc._id);
        const belongsByName = !s.accountClientId && isClientKeyUnique && resolveDocClientKey(s) === clientKey;
        if (!belongsById && !belongsByName) continue;
        seenSlipIds.add(sid);
        const added = pushValidSlipItems(s, unlinkedOutTransactions, null, 'Unlinked Client Expenses', '—');
        unlinkedOutTotal = round2(unlinkedOutTotal + added);
      }
    }

    const totalInReceived = round2(inTransactions.reduce((sum, t) => sum + t.amount, 0));
    const totalLinkedOutPaid = round2(Array.from(projectOutTotals.values()).reduce((sum, v) => sum + v, 0));
    const totalOutPaid = round2(totalLinkedOutPaid + unlinkedOutTotal);
    const netCashBalance = round2(totalInReceived - totalOutPaid);

    const projectBreakdowns = selectedProjects.map((p) => {
      const pid = String(p._id);
      const inAmt = projectInTotals.get(pid) || 0;
      const outAmt = projectOutTotals.get(pid) || 0;
      const outList = projectOutTransactions.get(pid) || [];
      const inList = inTransactions.filter((t) => t.projectId === pid);
      const baseExGst = round2(parseFloat(p.totalAmount) || 0);
      const estimatedMargin = periodMode === 'all' ? round2(baseExGst - outAmt) : null;
      return {
        projectId: pid,
        refNumber: p.refNumber || '—',
        projectName: p.projectName || '—',
        serviceDetails: p.serviceDetails || '',
        date: p.date || p.createdAt || null,
        dueDate: p.dueDate || null,
        accountClearance: p.accountClearance,
        paymentStatus: p.paymentStatus,
        contractValueExGst: baseExGst,
        gstEnabled: !!p.gstEnabled,
        gstRate: p.gstRate,
        gstAmount: p.gstAmount,
        tdsEnabled: !!p.tdsEnabled,
        tdsRate: p.tdsRate,
        tdsAmount: p.tdsAmount,
        netReceivable: p.netReceivable,
        allTimeReceived: p.totalReceived,
        outstandingReceivable: p.pendingAmount,
        periodInReceived: inAmt,
        periodOutPaid: outAmt,
        periodNetCash: round2(inAmt - outAmt),
        estimatedGrossMargin: estimatedMargin,
        inTransactions: inList,
        outTransactions: outList,
      };
    });

    const contractValueExGst = round2(selectedProjects.reduce((sum, p) => sum + (parseFloat(p.totalAmount) || 0), 0));
    const totalGstAmount = round2(selectedProjects.reduce((sum, p) => sum + p.gstAmount, 0));
    const totalTdsAmount = round2(selectedProjects.reduce((sum, p) => sum + p.tdsAmount, 0));
    const totalNetReceivable = round2(selectedProjects.reduce((sum, p) => sum + p.netReceivable, 0));
    const outstandingReceivables = round2(selectedProjects.reduce((sum, p) => sum + p.pendingAmount, 0));

    // Only compute Accrual Gross Margin on All Dates, explicitly excluding GST & warning on overheads
    const estimatedProjectMargin = periodMode === 'all'
      ? round2(contractValueExGst - totalOutPaid)
      : null;

    res.json({
      generatedAtIst: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
      client: {
        _id: clientDoc._id,
        clientName: clientDoc.clientName,
        companyName: clientDoc.companyName || clientDoc.clientName,
        contactPerson: clientDoc.contactPerson || '',
        phone: clientDoc.phone || '',
        email: clientDoc.email || '',
        gstin: clientDoc.gstin || '',
        address: clientDoc.address || '',
      },
      filters: {
        projectScope,
        selectedProjectCount: selectedProjects.length,
        periodMode,
        month: monthParam,
        from: fromParam,
        to: toParam,
        includesUnlinkedExpenses: projectScope === 'all' && req.query.includeUnlinked !== 'false',
      },
      summary: {
        totalInReceived,
        totalLinkedOutPaid,
        unlinkedOutPaid: unlinkedOutTotal,
        totalOutPaid,
        netCashBalance,
        contractValueExGst,
        totalGstAmount,
        totalTdsAmount,
        totalNetReceivable,
        outstandingReceivables,
        estimatedProjectMargin,
        marginNote: periodMode === 'all'
          ? 'Accrual Gross Margin = Contract Value (Ex-GST) minus Recorded Project & Client OUT Slips. Excludes indirect agency overheads, salaries, GST liabilities, and unrecorded payables.'
          : 'Estimated Project Margin is omitted on Month / Custom Date Range views so partial cash timing does not misrepresent profitability. Net Cash Balance reflects actual Cash IN minus Recorded OUT in the selected period.',
      },
      projects: projectBreakdowns,
      inTransactions,
      outTransactions: [
        ...projectBreakdowns.flatMap((pb) => pb.outTransactions),
        ...unlinkedOutTransactions,
      ],
      unlinkedOutTransactions,
    });
  } catch (err) {
    console.error('[Accounts] client statement error:', err);
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
