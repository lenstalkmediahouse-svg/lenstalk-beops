/**
 * Lenstalk OS — Sales Module Controller
 * Handles all lead CRUD + stage transitions + WON auto-client-creation.
 */
const mongoose      = require('mongoose');
const Lead            = require('./lead.model');
const { STAGES }      = require('./lead.model');
const Client          = require('../clients/client.model');
const LeadCategory    = require('./leadCategory.model');
const getGenericModel = require('../generic/generic.model');

const ALLOWED_ROLES = ['super_admin', 'admin', 'sales_head', 'sales_executive', 'telecaller'];

function checkAccess(req, res) {
  const role        = req.user?.primaryRole;
  const accessRoles = req.user?.accessRoles || [];
  const allowed =
    ALLOWED_ROLES.includes(role) ||
    accessRoles.includes('Sales') ||
    accessRoles.includes('Sales Head') ||
    accessRoles.includes('sales');
  if (!allowed) {
    res.status(403).json({ message: 'Access denied.' });
    return false;
  }
  return true;
}

const SENTINEL_CATEGORY_VALUES = new Set(['__all__', 'all', 'uncategorized', 'none', 'null', 'undefined', '']);

async function resolveValidCategoryId(rawCatId) {
  if (rawCatId === undefined || rawCatId === null) {
    return { ok: true, value: null };
  }
  const str = String(rawCatId).trim();
  if (SENTINEL_CATEGORY_VALUES.has(str)) {
    return { ok: true, value: null };
  }
  if (!mongoose.isValidObjectId(str)) {
    return { ok: false, status: 400, message: 'Invalid lead category selected.' };
  }
  const cat = await LeadCategory.findOne({ _id: str, isArchived: { $ne: true } }).select('_id').lean();
  if (!cat) {
    return { ok: false, status: 400, message: 'Selected lead category does not exist or has been removed.' };
  }
  return { ok: true, value: cat._id };
}

function parseOptionalNumber(val, fieldLabel) {
  if (val === undefined || val === null || val === '') return { ok: true, value: null };
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, status: 400, message: `${fieldLabel} must be a valid non-negative number.` };
  }
  return { ok: true, value: n };
}

function parseOptionalDate(val, fieldLabel) {
  if (val === undefined || val === null || val === '') return { ok: true, value: null };
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) {
    return { ok: false, status: 400, message: `${fieldLabel} must be a valid date.` };
  }
  return { ok: true, value: d };
}

/** Is this user an admin-level viewer (sees all leads, not just own)? */
function isAdminViewer(req) {
  const role        = req.user?.primaryRole;
  const accessRoles = req.user?.accessRoles || [];
  return ['super_admin', 'admin', 'sales_head'].includes(role) ||
         accessRoles.includes('Sales Head');
}

/** Can this user assign leads to other users? */
function canAssign(req) {
  const role        = req.user?.primaryRole;
  const accessRoles = req.user?.accessRoles || [];
  return ['super_admin', 'admin', 'sales_head'].includes(role) ||
         accessRoles.includes('Sales Head');
}

/**
 * Validates that a target sales assignee User is active and not linked to an inactive/archived Employee.
 */
async function assertEligibleSalesAssignee(assignedToId) {
  if (!assignedToId) return { ok: true };
  if (!mongoose.isValidObjectId(assignedToId)) {
    return { ok: false, status: 400, message: 'Invalid assigned sales user ID.' };
  }
  const User = require('../users/user.model');
  const Employee = require('../employees/employee.model');
  const { isCanonicalActiveEmployee } = require('../employees/employee.eligibility');

  const u = await User.findById(assignedToId)
    .populate('linkedEmployeeId', 'fullName employeeCode status isArchived supersededByEmployeeId')
    .select('name status isActive suspensionLock employeeCode linkedEmployeeId');
  if (!u || !u.isActive || u.status !== 'active' || u.suspensionLock) {
    return { ok: false, status: 400, message: 'Cannot assign lead to an inactive or suspended user.' };
  }
  let linkedEmp = u.linkedEmployeeId || null;
  if (!linkedEmp && u.employeeCode) {
    linkedEmp = await Employee.findOne({ employeeCode: u.employeeCode, supersededByEmployeeId: null })
      .select('fullName employeeCode status isArchived supersededByEmployeeId')
      .lean();
  }
  if (linkedEmp && !isCanonicalActiveEmployee(linkedEmp)) {
    return {
      ok: false,
      status: 400,
      message: `Cannot assign lead to "${linkedEmp.fullName || u.name}" because employee status is ${linkedEmp.isArchived ? 'archived' : linkedEmp.status}.`,
    };
  }
  return { ok: true };
}

/**
 * canAccessLead — true if non-admin user is assigned to OR created the lead.
 * Admins / sales_head always return true.
 */
function canAccessLead(req, lead) {
  if (isAdminViewer(req)) return true;
  const uid        = req.user._id.toString();
  const assignedId = lead.assignedToId?._id?.toString() || lead.assignedToId?.toString();
  const createdId  = lead.createdById?._id?.toString()  || lead.createdById?.toString();
  return assignedId === uid || createdId === uid;
}

/**
 * Write a notification to the existing generic notifications collection.
 */
async function writeNotification(message, type = 'info', targetRole = 'operations_head') {
  try {
    const NotifModel = getGenericModel('lenstalk_notifications_v1');
    await NotifModel.create({
      message,
      type,
      targetRole,
      read:      false,
      createdAt: new Date(),
    });
  } catch (err) {
    console.error('[Sales] Notification write failed:', err.message);
  }
}

// Notify all accountants (separate entry per role target)
async function notifyAccountants(message) {
  await writeNotification(message, 'warning', 'accountant');
}

/**
 * Internal: Auto-create a Client record when a lead is WON.
 * Only called when prevStage !== 'WON' && !lead.clientId to prevent duplicates.
 * NOTE: Pricing info (finalPrice, expectedPrice) is intentionally NOT passed to
 *       the Client record — pricing is Sales-confidential and must stay in Sales only.
 */
async function _onWon(lead, byUserId) {
  try {
    const newClient = await Client.create({
      name:      lead.companyName,
      pocName:   lead.contactPerson || '',
      pocMobile: lead.phone || '',
      status:    'active',
      // No finalPrice or notes with pricing — Sales data stays in Sales
      notes:     `Auto-created from Sales lead ${lead.leadCode}`,
    });
    lead.clientId = newClient._id;
    await writeNotification(
      `Naya client onboard hua — ${lead.companyName} (${lead.leadCode}) — Sales se aaya`,
      'success'
    );
  } catch (err) {
    console.error('[Sales] WON client auto-create failed:', err.message);
    // Don't block the transition — log and continue
  }
}


// ── GET /api/sales ────────────────────────────────────────────────────────────
exports.getLeads = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    const { stage, search, categoryId } = req.query;

    const filter = { isArchived: { $ne: true } };

    // Role-scoped: sales_executive / telecaller see only their own leads
    if (!isAdminViewer(req)) {
      filter.$and = [
        { $or: [{ assignedToId: req.user._id }, { createdById: req.user._id }] },
      ];
    }

    if (stage && STAGES.includes(stage)) filter.stage = stage;

    // Category filter — cast string to ObjectId for proper matching
    if (categoryId) {
      if (categoryId === 'uncategorized') {
        filter.categoryId = null;
      } else {
        try {
          filter.categoryId = new mongoose.Types.ObjectId(categoryId);
        } catch {
          // invalid id — no results
          return res.json([]);
        }
      }
    }

    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchOr = [
        { companyName:   { $regex: escaped, $options: 'i' } },
        { contactPerson: { $regex: escaped, $options: 'i' } },
        { leadCode:      { $regex: escaped, $options: 'i' } },
      ];
      if (filter.$and) filter.$and.push({ $or: searchOr });
      else filter.$or = searchOr;
    }

    const leads = await Lead.find(filter)
      .populate('assignedToId', 'name email')
      .populate('createdById',  'name')
      .populate('categoryId',   'name color')
      .sort({ createdAt: -1 });

    res.json(leads);
  } catch (err) {
    console.error('[Sales] getLeads error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// ── GET /api/sales/leads/:id ──────────────────────────────────────────────────
exports.getLeadById = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    const lead = await Lead.findById(req.params.id)
      .populate('assignedToId', 'name email')
      .populate('createdById', 'name')
      .populate('clientId', 'clientCode name');
    if (!lead) return res.status(404).json({ message: 'Lead not found.' });

    // Role-scoped: user must be assigned to OR creator of this lead
    if (!canAccessLead(req, lead)) {
      return res.status(403).json({ message: 'Access denied.' });
    }
    res.json(lead);
  } catch (err) {
    console.error('[Sales] getLeadById error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// ── POST /api/sales/leads ─────────────────────────────────────────────────────
exports.createLead = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    const {
      companyName, contactPerson, email, phone, source,
      categoryId,
      assignedToId, nextFollowUpDate, meetingDate,
      meetingStatus, meetingNotes, proposalAmount, proposalFileUrl, proposalStatus,
      notes, expectedPrice, finalPrice,
    } = req.body;

    if (!companyName?.trim()) return res.status(400).json({ message: 'Company name is required.' });
    if (!phone?.trim())       return res.status(400).json({ message: 'Phone number is required.' });

    const catCheck = await resolveValidCategoryId(categoryId);
    if (!catCheck.ok) return res.status(catCheck.status).json({ message: catCheck.message });

    const cleanAssigneeId = assignedToId && String(assignedToId).trim() ? String(assignedToId).trim() : null;
    const role = req.user?.primaryRole;
    const selfAssign = ['sales_executive', 'telecaller'].includes(role);
    const resolvedAssignee = cleanAssigneeId || (selfAssign ? req.user._id : null);
    if (cleanAssigneeId) {
      const assignCheck = await assertEligibleSalesAssignee(cleanAssigneeId);
      if (!assignCheck.ok) {
        return res.status(assignCheck.status).json({ message: assignCheck.message });
      }
    }

    const followUpCheck = parseOptionalDate(nextFollowUpDate, 'Next Follow-up Date');
    if (!followUpCheck.ok) return res.status(followUpCheck.status).json({ message: followUpCheck.message });
    const meetingDateCheck = parseOptionalDate(meetingDate, 'Meeting Date');
    if (!meetingDateCheck.ok) return res.status(meetingDateCheck.status).json({ message: meetingDateCheck.message });
    const proposalAmtCheck = parseOptionalNumber(proposalAmount, 'Proposal Amount');
    if (!proposalAmtCheck.ok) return res.status(proposalAmtCheck.status).json({ message: proposalAmtCheck.message });
    const expectedPriceCheck = parseOptionalNumber(expectedPrice, 'Expected Price');
    if (!expectedPriceCheck.ok) return res.status(expectedPriceCheck.status).json({ message: expectedPriceCheck.message });
    const finalPriceCheck = parseOptionalNumber(finalPrice, 'Final Price');
    if (!finalPriceCheck.ok) return res.status(finalPriceCheck.status).json({ message: finalPriceCheck.message });

    const lead = await Lead.create({
      companyName: companyName.trim(),
      contactPerson: contactPerson?.trim() || '',
      email: email?.trim() || null,
      phone: phone.trim(),
      source: source || 'Manual',
      categoryId: catCheck.value,
      assignedToId: resolvedAssignee,
      nextFollowUpDate: followUpCheck.value,
      meetingDate: meetingDateCheck.value,
      meetingStatus: meetingStatus || 'NOT_SCHEDULED',
      meetingNotes: meetingNotes?.trim() || '',
      proposalAmount: proposalAmtCheck.value,
      proposalFileUrl: proposalFileUrl?.trim() || '',
      proposalStatus: proposalStatus || 'NOT_SENT',
      notes: notes?.trim() || '',
      expectedPrice: expectedPriceCheck.value,
      finalPrice: finalPriceCheck.value,
      createdById: req.user._id,
      activityLog: [{
        stage: 'NEW_LEAD',
        note:  'Lead created',
        byUserId: req.user._id,
      }],
    });

    // Notify operations_head about new lead
    await writeNotification(
      `Naya lead add hua — ${lead.companyName} (${lead.leadCode}) — ${req.user.name || 'Sales Team'} dwara`,
      'info'
    );

    res.status(201).json(lead);
  } catch (err) {
    console.error('[Sales] createLead error:', err);
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ message: err.message || 'Invalid lead data.' });
    }
    res.status(500).json({ message: 'Server error.' });
  }
};


// ── PATCH /api/sales/leads/:id ────────────────────────────────────────────────
exports.updateLead = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    const lead = await Lead.findById(req.params.id);
    if (!lead || lead.isArchived) return res.status(404).json({ message: 'Lead not found.' });

    // Ownership check — only assigned user, creator, or admin can edit
    if (!canAccessLead(req, lead)) {
      return res.status(403).json({ message: 'Access denied — not your lead.' });
    }

    if (req.body.categoryId !== undefined) {
      const catCheck = await resolveValidCategoryId(req.body.categoryId);
      if (!catCheck.ok) return res.status(catCheck.status).json({ message: catCheck.message });
      lead.categoryId = catCheck.value;
    }

    // Only assigning roles can set assignedToId
    const EDITABLE = [
      'companyName', 'contactPerson', 'email', 'phone', 'source',
      'nextFollowUpDate', 'meetingDate', 'meetingStatus', 'meetingNotes',
      'proposalAmount', 'proposalFileUrl', 'proposalStatus',
      'notes', 'expectedPrice', 'finalPrice',
    ];
    if (isAdminViewer(req)) EDITABLE.push('assignedToId');

    if (req.body.assignedToId !== undefined && isAdminViewer(req)) {
      const cleanAss = req.body.assignedToId ? String(req.body.assignedToId).trim() : '';
      if (cleanAss && cleanAss !== String(lead.assignedToId || '')) {
        const assignCheck = await assertEligibleSalesAssignee(cleanAss);
        if (!assignCheck.ok) {
          return res.status(assignCheck.status).json({ message: assignCheck.message });
        }
      }
      req.body.assignedToId = cleanAss || null;
    }

    for (const [f, label] of [['nextFollowUpDate', 'Next Follow-up Date'], ['meetingDate', 'Meeting Date']]) {
      if (req.body[f] !== undefined) {
        const chk = parseOptionalDate(req.body[f], label);
        if (!chk.ok) return res.status(chk.status).json({ message: chk.message });
        req.body[f] = chk.value;
      }
    }
    for (const [f, label] of [['proposalAmount', 'Proposal Amount'], ['expectedPrice', 'Expected Price'], ['finalPrice', 'Final Price']]) {
      if (req.body[f] !== undefined) {
        const chk = parseOptionalNumber(req.body[f], label);
        if (!chk.ok) return res.status(chk.status).json({ message: chk.message });
        req.body[f] = chk.value;
      }
    }

    EDITABLE.forEach(f => {
      if (req.body[f] !== undefined) lead[f] = req.body[f];
    });

    await lead.save();
    res.json(lead);
  } catch (err) {
    console.error('[Sales] updateLead error:', err);
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ message: err.message || 'Invalid lead update payload.' });
    }
    res.status(500).json({ message: 'Server error.' });
  }
};

// ── POST /api/sales/leads/:id/transition ──────────────────────────────────────
exports.transitionStage = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    const { toStage, note, meetingDate, proposalAmount, finalPrice } = req.body;

    if (!toStage || !STAGES.includes(toStage)) {
      return res.status(400).json({ message: `Invalid stage. Must be one of: ${STAGES.join(', ')}` });
    }

    const lead = await Lead.findById(req.params.id);
    if (!lead || lead.isArchived) return res.status(404).json({ message: 'Lead not found.' });

    // Ownership check — only assigned user, creator, or admin can transition
    if (!canAccessLead(req, lead)) {
      return res.status(403).json({ message: 'Access denied — not your lead.' });
    }

    // Apply optional inline fields BEFORE validation so the user can supply them in the same request
    if (meetingDate !== undefined)    lead.meetingDate    = meetingDate    || null;
    if (proposalAmount !== undefined) lead.proposalAmount = proposalAmount || null;
    if (finalPrice !== undefined)     lead.finalPrice     = finalPrice     || null;

    // Basic sanity validations (not a hard state machine — just key field checks)
    if (
      ['MEETING_FIXED', 'FOUNDER_REVIEW', 'PROPOSAL_SENT', 'NEGOTIATION', 'WON'].includes(toStage) &&
      !lead.meetingDate
    ) {
      return res.status(400).json({
        message: 'Meeting date is required before moving to this stage.',
        field: 'meetingDate',
      });
    }
    if (['PROPOSAL_SENT', 'NEGOTIATION', 'WON'].includes(toStage) && !lead.proposalAmount) {
      return res.status(400).json({
        message: 'Proposal amount is required before moving to PROPOSAL_SENT or beyond.',
        field: 'proposalAmount',
      });
    }
    if (toStage === 'WON' && !lead.finalPrice) {
      return res.status(400).json({
        message: 'Final price is required to mark a lead as WON.',
        field: 'finalPrice',
      });
    }

    const prevStage = lead.stage;
    lead.stage = toStage;
    lead.activityLog.push({
      stage:    toStage,
      note:     note || `Stage changed from ${prevStage} to ${toStage}`,
      byUserId: req.user._id,
      at:       new Date(),
    });

    // NEGOTIATION: auto-request account clearance
    if (toStage === 'NEGOTIATION' && prevStage !== 'NEGOTIATION') {
      lead.accountClearance = {
        status: 'pending',
        requestedAt: new Date(),
        approvedBy: null,
        approvedAt: null,
        rejectedAt: null,
        note: '',
      };
      await notifyAccountants(
        `Account clearance required — ${lead.companyName} (${lead.leadCode}) — Negotiation stage mein hai. Please approve/reject.`
      );
    }

    // WON: block if clearance is pending or rejected (unless 'not_required' = grandfathered)
    if (toStage === 'WON') {
      const cs = lead.accountClearance?.status;
      if (cs === 'pending') {
        return res.status(400).json({
          message: 'Account clearance is pending. Please wait for Accountant approval before marking WON.',
        });
      }
      if (cs === 'rejected') {
        return res.status(400).json({
          message: `Account clearance was rejected: "${lead.accountClearance?.note || 'No reason given'}". Please resolve with the Accounts team first.`,
        });
      }
      // Only auto-create client on first WON transition — prevent duplicate clients
      if (prevStage !== 'WON' && !lead.clientId) {
        await lead.save(); // save first so clientId is set on the persisted doc
        await _onWon(lead, req.user._id);
      }
    }

    // LOST: soft-archive
    if (toStage === 'LOST') {
      lead.isArchived = true;
      lead.archivedAt = new Date();
    }

    await lead.save();

    // Fire notifications for key events
    if (toStage === 'MEETING_FIXED') {
      await writeNotification(`Meeting fixed — ${lead.companyName} (${lead.leadCode})`, 'info');
    }
    if (toStage === 'PROPOSAL_SENT') {
      await writeNotification(`Proposal sent — ${lead.companyName} (${lead.leadCode})`, 'info');
    }

    res.json(lead);
  } catch (err) {
    console.error('[Sales] transitionStage error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// ── DELETE /api/sales/:id  →  soft-archive ────────────────────────────────────
exports.archiveLead = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    const lead = await Lead.findByIdAndUpdate(
      req.params.id,
      { isArchived: true, archivedAt: new Date() },
      { new: true }
    );
    if (!lead) return res.status(404).json({ message: 'Lead not found.' });
    res.json({ message: 'Lead archived.', lead });
  } catch (err) {
    console.error('[Sales] archiveLead error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// ── GET /api/sales/archived  →  archived leads list (admin/super_admin only) ──
exports.getArchived = async (req, res) => {
  try {
    const role = req.user?.primaryRole;
    if (!['super_admin', 'admin'].includes(role)) {
      return res.status(403).json({ message: 'Admin access required.' });
    }
    const leads = await Lead.find({ isArchived: true })
      .populate('assignedToId', 'name')
      .populate('createdById',  'name')
      .populate('categoryId',   'name color')
      .sort({ archivedAt: -1 });
    res.json(leads);
  } catch (err) {
    console.error('[Sales] getArchived error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// ── POST /api/sales/:id/restore  →  undo archive ──────────────────────────────
exports.restoreLead = async (req, res) => {
  try {
    const role = req.user?.primaryRole;
    if (!['super_admin', 'admin'].includes(role)) {
      return res.status(403).json({ message: 'Admin access required.' });
    }
    const lead = await Lead.findByIdAndUpdate(
      req.params.id,
      { isArchived: false, archivedAt: null },
      { new: true }
    );
    if (!lead) return res.status(404).json({ message: 'Lead not found.' });
    res.json({ message: 'Lead restored.', lead });
  } catch (err) {
    console.error('[Sales] restoreLead error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// ── DELETE /api/sales/:id/permanent  →  hard-delete (super_admin only) ────────
exports.permanentDelete = async (req, res) => {
  try {
    const role = req.user?.primaryRole;
    if (role !== 'super_admin') {
      return res.status(403).json({ message: 'Only Super Admin can permanently delete leads.' });
    }
    const lead = await Lead.findById(req.params.id);
    if (!lead) return res.status(404).json({ message: 'Lead not found.' });
    if (!lead.isArchived) {
      return res.status(400).json({ message: 'Lead must be archived before permanent deletion.' });
    }
    await Lead.findByIdAndDelete(req.params.id);
    res.json({ message: `Lead "${lead.companyName}" permanently deleted.` });
  } catch (err) {
    console.error('[Sales] permanentDelete error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// ── POST /api/sales/leads/:id/account-clearance ───────────────────────────────
exports.approveClearance = async (req, res) => {
  try {
    const role        = req.user?.primaryRole;
    const accessRoles = req.user?.accessRoles || [];
    const isAccountant = role === 'accountant' || accessRoles.includes('Accounts');
    const isAdmin      = ['super_admin', 'admin'].includes(role);

    if (!isAccountant && !isAdmin) {
      return res.status(403).json({ message: 'Only Accountants or Admins can approve account clearance.' });
    }

    const { approve, note } = req.body;
    if (typeof approve !== 'boolean') {
      return res.status(400).json({ message: '`approve` (boolean) is required.' });
    }

    const lead = await Lead.findById(req.params.id);
    if (!lead || lead.isArchived) return res.status(404).json({ message: 'Lead not found.' });

    if (lead.accountClearance?.status !== 'pending') {
      return res.status(400).json({ message: 'No pending clearance request for this lead.' });
    }

    if (approve) {
      lead.accountClearance.status     = 'approved';
      lead.accountClearance.approvedBy  = req.user._id;
      lead.accountClearance.approvedAt  = new Date();
      lead.accountClearance.note        = note || '';
      lead.activityLog.push({
        stage:    lead.stage,
        note:     `Account clearance APPROVED by ${req.user.name}${note ? ` — ${note}` : ''}`,
        byUserId: req.user._id,
        at:       new Date(),
      });
      // Notify sales team
      await writeNotification(
        `✅ Account clearance approved — ${lead.companyName} (${lead.leadCode}). Lead can now be moved to WON.`,
        'success', 'sales_executive'
      );
    } else {
      lead.accountClearance.status    = 'rejected';
      lead.accountClearance.rejectedAt = new Date();
      lead.accountClearance.note       = note || '';
      lead.activityLog.push({
        stage:    lead.stage,
        note:     `Account clearance REJECTED by ${req.user.name}${note ? ` — ${note}` : ''}`,
        byUserId: req.user._id,
        at:       new Date(),
      });
      // Notify sales team
      await writeNotification(
        `❌ Account clearance rejected — ${lead.companyName} (${lead.leadCode}). Reason: ${note || 'Not given'}`,
        'error', 'sales_executive'
      );
    }

    await lead.save();
    res.json(lead);
  } catch (err) {
    console.error('[Sales] approveClearance error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// ══════════════════════════════════════════════════════════════════════════════
// LEAD CATEGORIES — Folder system for organising leads
// ══════════════════════════════════════════════════════════════════════════════

// GET /api/sales/categories
exports.getCategories = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    const cats = await LeadCategory.find({ isArchived: false }).sort({ name: 1 });

    // Attach lead counts
    const ids  = cats.map(c => c._id);
    const aggr = await Lead.aggregate([
      { $match: { isArchived: { $ne: true }, categoryId: { $in: ids } } },
      { $group: { _id: '$categoryId', count: { $sum: 1 } } },
    ]);
    const countMap = {};
    aggr.forEach(a => { countMap[String(a._id)] = a.count; });

    const result = cats.map(c => ({
      ...c.toObject(),
      leadCount: countMap[String(c._id)] || 0,
    }));
    res.json(result);
  } catch (err) {
    console.error('[Sales] getCategories error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// POST /api/sales/categories
exports.createCategory = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    const { name, color, description } = req.body;
    if (!name?.trim()) return res.status(400).json({ message: 'Category name is required.' });

    const cat = await LeadCategory.create({
      name: name.trim(),
      color: color || '#6366F1',
      description,
      createdById: req.user._id,
    });
    cat._doc.leadCount = 0;
    res.status(201).json(cat);
  } catch (err) {
    console.error('[Sales] createCategory error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// PATCH /api/sales/categories/:id
exports.updateCategory = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    const { name, color, description } = req.body;
    const update = {};
    if (name  !== undefined) update.name  = name.trim();
    if (color !== undefined) update.color = color;
    if (description !== undefined) update.description = description;

    const cat = await LeadCategory.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
    if (!cat) return res.status(404).json({ message: 'Category not found.' });
    res.json(cat);
  } catch (err) {
    console.error('[Sales] updateCategory error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// DELETE /api/sales/categories/:id  → soft-delete; leads become uncategorized
exports.deleteCategory = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    if (!isAdminViewer(req)) {
      return res.status(403).json({ message: 'Admin access required to delete categories.' });
    }
    await LeadCategory.findByIdAndUpdate(req.params.id, { isArchived: true });
    // Uncategorize all leads in this category
    await Lead.updateMany({ categoryId: req.params.id }, { $set: { categoryId: null } });
    res.json({ message: 'Category deleted. Leads moved to Uncategorized.' });
  } catch (err) {
    console.error('[Sales] deleteCategory error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// ══════════════════════════════════════════════════════════════════════════════
// CSV EXPORT / IMPORT
// ══════════════════════════════════════════════════════════════════════════════

// GET /api/sales/export  →  download all active leads as CSV
exports.exportCSV = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    const filter = { isArchived: { $ne: true } };
    if (!isAdminViewer(req)) {
      filter.$or = [{ assignedToId: req.user._id }, { createdById: req.user._id }];
    }

    const leads = await Lead.find(filter)
      .populate('assignedToId', 'name')
      .populate('categoryId',   'name')
      .sort({ createdAt: -1 });

    const esc = (v) => {
      const s = v == null ? '' : String(v);
      // Guard against CSV injection
      const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
      if (safe.includes(',') || safe.includes('"') || safe.includes('\n')) {
        return `"${safe.replace(/"/g, '""')}"`;
      }
      return safe;
    };
    const fmt = (d) => d ? new Date(d).toLocaleDateString('en-IN') : '';

    const header = ['Lead Code','Company Name','Contact Person','Email','Phone','Source',
                    'Stage','Category','Assigned To',
                    'Expected Price','Proposal Amount','Final Price',
                    'Notes','Follow-up Date','Created At'];

    const rows = leads.map(l => [
      l.leadCode, l.companyName, l.contactPerson, l.email, l.phone, l.source,
      l.stage, l.categoryId?.name || '', l.assignedToId?.name || '',
      l.expectedPrice || '', l.proposalAmount || '', l.finalPrice || '',
      l.notes || '', fmt(l.nextFollowUpDate), fmt(l.createdAt),
    ].map(esc).join(','));

    const csv = [header.join(','), ...rows].join('\r\n');
    const date = new Date().toISOString().slice(0, 10);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="leads_${date}.csv"`);
    res.send(csv);
  } catch (err) {
    console.error('[Sales] exportCSV error:', err);
    res.status(500).json({ message: 'Export failed.' });
  }
};

// POST /api/sales/import  →  import leads from CSV text (no multer needed)
exports.importCSV = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    const { csvText } = req.body;
    if (!csvText) return res.status(400).json({ message: 'csvText is required.' });

    // Simple CSV parser (handles quoted fields)
    const parseCSVRow = (line) => {
      const result = [];
      let cur = '', inQuote = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuote && line[i + 1] === '"') { cur += '"'; i++; }
          else { inQuote = !inQuote; }
        } else if (ch === ',' && !inQuote) {
          result.push(cur.trim()); cur = '';
        } else {
          cur += ch;
        }
      }
      result.push(cur.trim());
      return result;
    };

    const lines = csvText.split(/\r?\n/).filter(l => l.trim());
    if (lines.length < 2) return res.status(400).json({ message: 'CSV is empty or has no data rows.' });

    const headerRow = parseCSVRow(lines[0]).map(h => h.toLowerCase().replace(/\s+/g, ''));
    const getIdx = (...names) => {
      for (const n of names) {
        const i = headerRow.indexOf(n);
        if (i !== -1) return i;
      }
      return -1;
    };

    const colCompany     = getIdx('companyname', 'company');
    const colPhone       = getIdx('phone', 'mobile');
    const colContact     = getIdx('contactperson', 'contact');
    const colEmail       = getIdx('email');
    const colSource      = getIdx('source');
    const colStage       = getIdx('stage');
    const colProposal    = getIdx('proposalamount', 'amount');
    const colExpected    = getIdx('expectedprice', 'expected');
    const colFinalPrice  = getIdx('finalprice', 'final');
    const colNotes       = getIdx('notes', 'note');
    const colFollowup    = getIdx('follow-update', 'followupdate', 'nextfollowup');

    if (colCompany === -1 || colPhone === -1) {
      return res.status(400).json({ message: 'CSV must have "Company Name" and "Phone" columns.' });
    }

    const VALID_SOURCES = ['Manual', 'Referral', 'Instagram/Facebook', 'Walk-in', 'Other'];

    let created = 0, skipped = 0;
    const errors = [];

    for (let i = 1; i < lines.length; i++) {
      const row = parseCSVRow(lines[i]);
      const company = row[colCompany] || '';
      const phone   = row[colPhone]   || '';

      if (!company || !phone) {
        errors.push(`Row ${i + 1}: Missing company or phone — skipped.`);
        skipped++;
        continue;
      }

      // Skip duplicates by phone
      const exists = await Lead.findOne({ phone });
      if (exists) {
        errors.push(`Row ${i + 1}: Phone ${phone} already exists (${exists.leadCode}) — skipped.`);
        skipped++;
        continue;
      }

      let source = 'Manual';
      if (colSource !== -1) {
        const s = row[colSource] || '';
        if (VALID_SOURCES.includes(s)) source = s;
      }

      let stage = 'NEW_LEAD';
      if (colStage !== -1 && STAGES.includes(row[colStage])) stage = row[colStage];

      const payload = {
        companyName:   company,
        phone,
        contactPerson: colContact  !== -1 ? row[colContact]  : undefined,
        email:         colEmail    !== -1 ? row[colEmail]     : undefined,
        source,
        stage,
        proposalAmount: colProposal  !== -1 && row[colProposal]  ? Number(row[colProposal])  || null : null,
        expectedPrice:  colExpected  !== -1 && row[colExpected]  ? Number(row[colExpected])  || null : null,
        finalPrice:     colFinalPrice !== -1 && row[colFinalPrice] ? Number(row[colFinalPrice]) || null : null,
        notes:          colNotes !== -1 ? (row[colNotes]?.trim() || '') : '',
        nextFollowUpDate: colFollowup !== -1 && row[colFollowup] ? new Date(row[colFollowup]) : null,
        createdById: req.user._id,
      };

      try {
        await Lead.create(payload);
        created++;
      } catch (createErr) {
        errors.push(`Row ${i + 1}: ${createErr.message}`);
        skipped++;
      }
    }

    res.json({ created, skipped, errors });
  } catch (err) {
    console.error('[Sales] importCSV error:', err);
    res.status(500).json({ message: 'Import failed.' });
  }
};

// ══════════════════════════════════════════════════════════════════════════════
// BULK CATEGORY ASSIGN — Sales Head / Admin / Super Admin only
// POST /api/sales/categories/:id/assign
// Body: { assignedToId: "<userId>" }  (null = unassign / remove assignment)
// ══════════════════════════════════════════════════════════════════════════════
exports.bulkAssignCategory = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    if (!canAssign(req)) {
      return res.status(403).json({ message: 'Only Sales Head / Admin can assign leads.' });
    }

    const { assignedToId } = req.body;
    const catId = req.params.id;

    // Verify category exists
    const cat = await LeadCategory.findById(catId);
    if (!cat || cat.isArchived) {
      return res.status(404).json({ message: 'Category not found.' });
    }

    if (assignedToId) {
      const assignCheck = await assertEligibleSalesAssignee(assignedToId);
      if (!assignCheck.ok) {
        return res.status(assignCheck.status).json({ message: assignCheck.message });
      }
    }

    // Bulk update all active leads in this category
    const result = await Lead.updateMany(
      { categoryId: new mongoose.Types.ObjectId(catId), isArchived: { $ne: true } },
      { $set: { assignedToId: assignedToId || null } }
    );

    res.json({
      message: `${result.modifiedCount} lead(s) in "${cat.name}" assigned successfully.`,
      modifiedCount: result.modifiedCount,
      categoryId: catId,
      assignedToId: assignedToId || null,
    });
  } catch (err) {
    console.error('[Sales] bulkAssignCategory error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// ── GET /api/sales/team — list telecallers + sales_executives for assign dropdown ──
exports.getSalesTeam = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;
    if (!canAssign(req)) {
      return res.status(403).json({ message: 'Access denied.' });
    }
    const User = require('../users/user.model');
    const Employee = require('../employees/employee.model');
    const { isCanonicalActiveEmployee } = require('../employees/employee.eligibility');
    const team = await User.find({
      $or: [
        { primaryRole: { $in: ['sales_executive', 'telecaller', 'sales_head'] } },
        { accessRoles: { $in: ['Sales', 'Sales Head'] } },
      ],
      isActive: true,
      status: 'active',
      suspensionLock: { $ne: true },
    })
      .populate('linkedEmployeeId', 'status isArchived supersededByEmployeeId')
      .select('name loginId primaryRole employeeCode linkedEmployeeId');

    const unlinkedCodes = team
      .filter((u) => !u.linkedEmployeeId && u.employeeCode)
      .map((u) => u.employeeCode);
    const codeEmpMap = new Map();
    if (unlinkedCodes.length > 0) {
      const empsByCode = await Employee.find({
        employeeCode: { $in: unlinkedCodes },
        supersededByEmployeeId: null,
      }).select('employeeCode status isArchived supersededByEmployeeId').lean();
      for (const e of empsByCode) codeEmpMap.set(e.employeeCode, e);
    }

    const eligibleTeam = team
      .filter((u) => {
        const linked = u.linkedEmployeeId || (u.employeeCode ? codeEmpMap.get(u.employeeCode) : null);
        return !linked || isCanonicalActiveEmployee(linked);
      })
      .map((u) => ({
        _id: u._id,
        name: u.name,
        loginId: u.loginId,
        primaryRole: u.primaryRole,
        employeeCode: u.employeeCode,
      }));
    res.json(eligibleTeam);
  } catch (err) {
    console.error('[Sales] getSalesTeam error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// ── GET /api/sales/report — Daily / Monthly Sales Performance Report ──────────
const istDateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });
function toISTDateStr(val) {
  if (!val) return '';
  const d = new Date(val);
  if (isNaN(d.getTime())) return '';
  return istDateFmt.format(d);
}

function getWonTimestamp(lead) {
  const wonLog = [...(lead.activityLog || [])].reverse().find(a => a.stage === 'WON');
  return wonLog?.at || lead.clientId?.createdAt || lead.updatedAt || lead.createdAt;
}

function getWeekBounds(dateStr) {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const diffToMon = (day + 6) % 7;
  const start = new Date(d.getTime() - diffToMon * 86400000);
  const end = new Date(start.getTime() + 6 * 86400000);
  return {
    startStr: start.toISOString().slice(0, 10),
    endStr: end.toISOString().slice(0, 10),
  };
}

exports.getSalesReport = async (req, res) => {
  try {
    if (!checkAccess(req, res)) return;

    const rawMode = String(req.query.mode || '').toLowerCase();
    const mode = ['daily', 'weekly', 'monthly'].includes(rawMode) ? rawMode : 'monthly';
    const todayStr = toISTDateStr(new Date());
    const dateParam = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : todayStr;
    const monthParam = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : todayStr.slice(0, 7);
    const hasCustomWeek = /^\d{4}-\d{2}-\d{2}$/.test(req.query.weekStart || '') && /^\d{4}-\d{2}-\d{2}$/.test(req.query.weekEnd || '');
    const weekBounds = hasCustomWeek
      ? { startStr: req.query.weekStart, endStr: req.query.weekEnd }
      : getWeekBounds(dateParam);
    const salespersonFilter = req.query.assignedToId || '';

    const inPeriod = (dt) => {
      const s = toISTDateStr(dt);
      if (!s) return false;
      if (mode === 'daily') return s === dateParam;
      if (mode === 'weekly') return s >= weekBounds.startStr && s <= weekBounds.endStr;
      return s.startsWith(monthParam);
    };

    // Include WON and LOST leads even if archived so historical conversion/onboarding/revenue reports stay accurate.
    const filter = {
      $or: [
        { isArchived: { $ne: true } },
        { stage: { $in: ['WON', 'LOST'] } },
      ],
    };

    if (!isAdminViewer(req)) {
      filter.$and = [
        { $or: [{ assignedToId: req.user._id }, { createdById: req.user._id }] },
      ];
    } else if (salespersonFilter && mongoose.Types.ObjectId.isValid(salespersonFilter)) {
      filter.assignedToId = new mongoose.Types.ObjectId(salespersonFilter);
    }

    const leads = await Lead.find(filter)
      .populate('assignedToId', 'name primaryRole')
      .populate('createdById', 'name primaryRole')
      .populate('categoryId', 'name color')
      .populate('clientId', 'clientCode name status createdAt')
      .sort({ createdAt: -1 })
      .lean();

    const periodCreatedLeads = leads.filter(l => inPeriod(l.createdAt));
    const periodActivityLeads = leads.filter(l =>
      inPeriod(l.createdAt) || (l.activityLog || []).some(a => inPeriod(a.at))
    );
    const periodOnboardedLeads = leads.filter(l =>
      l.stage === 'WON' && inPeriod(getWonTimestamp(l))
    );
    const periodLostLeads = leads.filter(l =>
      l.stage === 'LOST' && inPeriod(l.archivedAt || l.updatedAt)
    );

    const activeLeads = leads.filter(l => !l.isArchived && l.stage !== 'LOST');
    const wonLeadsAll = leads.filter(l => l.stage === 'WON');

    const num = (v) => Number(v) || 0;
    const wonSalesValue = periodOnboardedLeads.reduce((s, l) => s + num(l.finalPrice || l.proposalAmount || l.expectedPrice), 0);
    const expectedPipelineValue = periodActivityLeads.reduce((s, l) => s + num(l.expectedPrice), 0);
    const proposalPipelineValue = periodActivityLeads.reduce((s, l) => s + num(l.proposalAmount), 0);
    const totalActivePipelineValue = activeLeads.reduce((s, l) => s + num(l.finalPrice || l.proposalAmount || l.expectedPrice), 0);

    const denominator = periodCreatedLeads.length || periodActivityLeads.length;
    const conversionRate = denominator > 0
      ? Math.round((periodOnboardedLeads.length / denominator) * 1000) / 10
      : 0;

    // Stage breakdown (active/all vs period activity)
    const stageBreakdown = STAGES.map(stage => {
      const allInStage = leads.filter(l => l.stage === stage);
      const periodInStage = periodActivityLeads.filter(l => l.stage === stage);
      return {
        stage,
        totalCount: allInStage.length,
        periodCount: periodInStage.length,
        expectedValue: allInStage.reduce((s, l) => s + num(l.expectedPrice), 0),
        proposalValue: allInStage.reduce((s, l) => s + num(l.proposalAmount), 0),
        finalValue: allInStage.reduce((s, l) => s + num(l.finalPrice), 0),
      };
    });

    // Onboarding details
    const onboarding = periodOnboardedLeads.map(l => ({
      _id: l._id,
      leadCode: l.leadCode,
      companyName: l.companyName,
      contactPerson: l.contactPerson || '—',
      phone: l.phone || '—',
      source: l.source || 'Manual',
      category: l.categoryId?.name || 'Uncategorized',
      categoryColor: l.categoryId?.color || '#6366F1',
      stage: l.stage || 'WON',
      salesperson: l.assignedToId?.name || l.createdById?.name || 'Unassigned',
      clientCode: l.clientId?.clientCode || '—',
      clientId: l.clientId?._id || null,
      expectedPrice: num(l.expectedPrice),
      proposalAmount: num(l.proposalAmount),
      finalPrice: num(l.finalPrice),
      nextFollowUpDate: l.nextFollowUpDate || null,
      notes: l.notes || '',
      onboardedAt: getWonTimestamp(l),
    }));

    // Salesperson performance
    const spMap = new Map();
    const ensureSp = (userObj) => {
      const id = userObj?._id ? String(userObj._id) : 'unassigned';
      if (!spMap.has(id)) {
        spMap.set(id, {
          userId: id,
          name: userObj?.name || 'Unassigned',
          role: userObj?.primaryRole ? userObj.primaryRole.replace(/_/g, ' ') : '—',
          totalLeads: 0,
          periodLeads: 0,
          meetingsFixed: 0,
          proposalsSent: 0,
          wonCount: 0,
          periodWonCount: 0,
          expectedValue: 0,
          proposalValue: 0,
          wonValue: 0,
          periodWonValue: 0,
        });
      }
      return spMap.get(id);
    };

    leads.forEach(l => {
      const owner = l.assignedToId || l.createdById || null;
      const sp = ensureSp(owner);
      sp.totalLeads += 1;
      if (inPeriod(l.createdAt)) sp.periodLeads += 1;
      if (['MEETING_FIXED', 'FOUNDER_REVIEW', 'PROPOSAL_SENT', 'NEGOTIATION', 'WON'].includes(l.stage)) {
        sp.meetingsFixed += 1;
      }
      if (['PROPOSAL_SENT', 'NEGOTIATION', 'WON'].includes(l.stage)) {
        sp.proposalsSent += 1;
      }
      sp.expectedValue += num(l.expectedPrice);
      sp.proposalValue += num(l.proposalAmount);
      if (l.stage === 'WON') {
        sp.wonCount += 1;
        const deal = num(l.finalPrice || l.proposalAmount || l.expectedPrice);
        sp.wonValue += deal;
        if (inPeriod(getWonTimestamp(l))) {
          sp.periodWonCount += 1;
          sp.periodWonValue += deal;
        }
      }
    });

    const salespersonPerformance = Array.from(spMap.values())
      .map(sp => ({
        ...sp,
        conversionRate: sp.totalLeads > 0 ? Math.round((sp.wonCount / sp.totalLeads) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.wonValue - a.wonValue || b.totalLeads - a.totalLeads);

    // Daily trend (for weekly & monthly views)
    const dailyMap = new Map();
    if (mode === 'monthly' || mode === 'weekly') {
      periodCreatedLeads.forEach(l => {
        const d = toISTDateStr(l.createdAt);
        if (!dailyMap.has(d)) dailyMap.set(d, { date: d, newLeads: 0, onboarded: 0, wonValue: 0 });
        dailyMap.get(d).newLeads += 1;
      });
      periodOnboardedLeads.forEach(l => {
        const d = toISTDateStr(getWonTimestamp(l));
        if (!dailyMap.has(d)) dailyMap.set(d, { date: d, newLeads: 0, onboarded: 0, wonValue: 0 });
        dailyMap.get(d).onboarded += 1;
        dailyMap.get(d).wonValue += num(l.finalPrice || l.proposalAmount || l.expectedPrice);
      });
    }
    const dailyBreakdown = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

    const periodLeadsList = periodActivityLeads.map(l => ({
      _id: l._id,
      leadCode: l.leadCode,
      companyName: l.companyName,
      contactPerson: l.contactPerson || '—',
      phone: l.phone || '—',
      source: l.source || 'Manual',
      category: l.categoryId?.name || 'Uncategorized',
      categoryColor: l.categoryId?.color || '#6366F1',
      stage: l.stage,
      salesperson: l.assignedToId?.name || l.createdById?.name || 'Unassigned',
      expectedPrice: num(l.expectedPrice),
      proposalAmount: num(l.proposalAmount),
      finalPrice: num(l.finalPrice),
      nextFollowUpDate: l.nextFollowUpDate || null,
      meetingStatus: l.meetingStatus || 'NOT_SCHEDULED',
      proposalStatus: l.proposalStatus || 'NOT_SENT',
      notes: l.notes || '',
      createdAt: l.createdAt,
      updatedAt: l.updatedAt,
    }));

    res.json({
      mode,
      period: mode === 'daily' ? dateParam : mode === 'weekly' ? `${weekBounds.startStr}_to_${weekBounds.endStr}` : monthParam,
      weekStart: mode === 'weekly' ? weekBounds.startStr : undefined,
      weekEnd: mode === 'weekly' ? weekBounds.endStr : undefined,
      summary: {
        newLeads: periodCreatedLeads.length,
        activeInPeriod: periodActivityLeads.length,
        totalActivePipeline: activeLeads.length,
        onboardedCount: periodOnboardedLeads.length,
        allTimeWonCount: wonLeadsAll.length,
        lostCount: periodLostLeads.length,
        conversionRate,
        expectedPipelineValue,
        proposalPipelineValue,
        wonSalesValue,
        totalActivePipelineValue,
      },
      stageBreakdown,
      onboarding,
      salespersonPerformance,
      dailyBreakdown,
      leads: periodLeadsList,
    });
  } catch (err) {
    console.error('[Sales] getSalesReport error:', err);
    res.status(500).json({ message: 'Failed to generate sales report.' });
  }
};
