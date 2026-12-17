
const mongoose = require('mongoose');
const getModel = require('./generic.model');
const Client = require('../clients/client.model');
const auditLog = require('../../middleware/auditLogger');

function escRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function resolveClientScope(user) {
  if (!user || user.primaryRole !== 'client') return null;
  let cDoc = null;
  if (user.linkedClientId && mongoose.isValidObjectId(user.linkedClientId)) {
    cDoc = await Client.findOne({ _id: user.linkedClientId, isArchived: { $ne: true } }).select('_id name').lean();
  } else if (user.linkedClientName && String(user.linkedClientName).trim()) {
    const rx = new RegExp(`^${escRegex(String(user.linkedClientName).trim())}$`, 'i');
    const hits = await Client.find({ name: rx, isArchived: { $ne: true } }).select('_id name').limit(2).lean();
    if (hits.length === 1) cDoc = hits[0];
  }
  if (!cDoc) return { ok: false };
  const exactRx = new RegExp(`^${escRegex(String(cDoc.name || '').trim())}$`, 'i');
  const dupCount = await Client.countDocuments({ name: exactRx, isArchived: { $ne: true } });
  return { ok: true, clientId: cDoc._id, exactRx, nameUnique: dupCount === 1 };
}

const CONFIDENTIAL_AGENCY_FIELDS = [
  'agencyFee',
  'agencyCommission',
  'clientBillingAmount',
  'agencyMarkup',
  'agencyMargin',
  'agencyRevenue',
  'agencyProfit',
  'profitMargin',
  'internalFinancialNotes',
];

const INFLUENCER_GENERIC_COLS = new Set([
  'lenstalk_influencers_v1',
  'lenstalk_influencer_manual_v1',
  'lenstalk_influencer_edits_v1',
  'influencers',
  'shoot_campaigns',
]);

function stripConfidentialAgencyFields(col, doc) {
  const obj = doc && typeof doc.toObject === 'function' ? doc.toObject() : { ...(doc || {}) };
  if (INFLUENCER_GENERIC_COLS.has(col)) {
    for (const key of CONFIDENTIAL_AGENCY_FIELDS) {
      delete obj[key];
    }
  }
  return obj;
}

function sanitizeGenericDocForClient(col, doc) {
  const obj = stripConfidentialAgencyFields(col, doc);
  if (col === 'lenstalk_ads_v1') {
    delete obj.actualSpend;
    delete obj.notes;
  }
  if (['lenstalk_influencer_manual_v1', 'lenstalk_influencer_edits_v1'].includes(col)) {
    delete obj.agreedPayment;
    delete obj.notes;
  }
  return obj;
}

/**
 * CONFIRMED PERMISSION RULES (2026-06-14):
 *  - getAll: excludes isArchived records by default (pass ?archived=true to get archived, ?all=true to get everything)
 *  - remove: always soft-archives UNLESS permanent=true AND user is super_admin
 *  - permanent=true without super_admin → 403 Forbidden
 *
 * DATA PROTECTION (post-incident fix 2026-06-14):
 *  - replaceCollection is PERMANENTLY DISABLED (HTTP 405)
 *  - All deletes are soft-archive
 *  - Permanent delete requires super_admin + explicit ?permanent=true
 *  - All data mutations are now audit-logged
 */

exports.getAll = async (req, res) => {
  try {
    const Model = getModel(req.params.module);

    let query = {};

    // PHASE 5: Default exclude archived records.
    if (req.query.archived === 'true') {
      query.isArchived = true;
    } else if (req.query.all !== 'true') {
      query.isArchived = { $ne: true };
    }

    // HIGH-2: Brand isolation for SMM users
    if (req.user?.primaryRole === 'smm') {
      const brandFilteredModules = [
        'content_tasks', 'lenstalk_reports_v1', 'lenstalk_ads_v1',
        'lenstalk_shoots_v1', 'lenstalk_ops_tasks_v1',
      ];
      if (brandFilteredModules.includes(req.params.module)) {
        query.client = { $in: req.user.assignedBrands || [] };
      }
    }

    // Verified client scoping on client-readable generic collections
    const CLIENT_SCOPED_MODULES = [
      'lenstalk_ads_v1', 'lenstalk_reports_v1', 'content_tasks',
      'shoot_campaigns', 'lenstalk_influencer_manual_v1', 'lenstalk_influencer_edits_v1',
    ];
    if (req.user?.primaryRole === 'client' && CLIENT_SCOPED_MODULES.includes(req.params.module)) {
      const scope = await resolveClientScope(req.user);
      if (!scope?.ok) {
        return res.status(403).json({ message: 'Forbidden: Client ownership could not be verified cleanly.' });
      }
      if (req.params.module === 'lenstalk_reports_v1') {
        query.status = 'published';
      }
      query.$or = [
        { clientId: scope.clientId },
        ...(scope.nameUnique ? [{ clientId: { $in: [null, ''] }, client: scope.exactRx }, { clientId: { $exists: false }, client: scope.exactRx }] : []),
      ];
    }

    const data = await Model.find(query);
    if (req.user?.primaryRole === 'client') {
      return res.status(200).json(data.map((d) => sanitizeGenericDocForClient(req.params.module, d)));
    }
    if (INFLUENCER_GENERIC_COLS.has(req.params.module)) {
      return res.status(200).json(data.map((d) => stripConfidentialAgencyFields(req.params.module, d)));
    }
    res.status(200).json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getById = async (req, res) => {
  try {
    const Model = getModel(req.params.module);
    const doc = await Model.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: 'Not found' });
    if (req.user?.primaryRole === 'client') {
      const scope = await resolveClientScope(req.user);
      if (!scope?.ok) return res.status(403).json({ message: 'Forbidden.' });
      const ownedById = doc.clientId && String(doc.clientId) === String(scope.clientId);
      const ownedByName = !doc.clientId && scope.nameUnique && scope.exactRx.test(String(doc.client || '').trim());
      if (!ownedById && !ownedByName) {
        return res.status(403).json({ message: 'Forbidden: Record belongs to another client.' });
      }
      return res.status(200).json(sanitizeGenericDocForClient(req.params.module, doc));
    }
    if (INFLUENCER_GENERIC_COLS.has(req.params.module)) {
      return res.status(200).json(stripConfidentialAgencyFields(req.params.module, doc));
    }
    res.status(200).json(doc);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.create = async (req, res) => {
  try {
    const body = { ...(req.body || {}) };
    if (INFLUENCER_GENERIC_COLS.has(req.params.module) && CONFIDENTIAL_AGENCY_FIELDS.some((k) => body[k] !== undefined)) {
      return res.status(403).json({ message: 'Confidential agency financial fields cannot be written via generic operational endpoints.' });
    }
    const Model = getModel(req.params.module);
    const doc = new Model(body);
    await doc.save();

    // Audit log: creation
    auditLog.write({
      action: 'DATA_CREATE',
      actor: req.user?.name || req.user?.loginId || 'Unknown',
      details: `Created record in [${req.params.module}] | ID: ${doc._id} | Name: ${doc.name || doc.clientName || doc.title || '—'}`,
      module: req.params.module,
      ip: req.ip || '—',
    });

    res.status(201).json(INFLUENCER_GENERIC_COLS.has(req.params.module) ? stripConfidentialAgencyFields(req.params.module, doc) : doc);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

exports.update = async (req, res) => {
  try {
    const body = { ...(req.body || {}) };
    if (INFLUENCER_GENERIC_COLS.has(req.params.module) && CONFIDENTIAL_AGENCY_FIELDS.some((k) => body[k] !== undefined)) {
      return res.status(403).json({ message: 'Confidential agency financial fields cannot be written via generic operational endpoints.' });
    }
    const Model = getModel(req.params.module);
    const doc = await Model.findByIdAndUpdate(req.params.id, body, { new: true });
    if (!doc) return res.status(404).json({ message: 'Not found' });

    // Audit log: update
    auditLog.write({
      action: 'DATA_UPDATE',
      actor: req.user?.name || req.user?.loginId || 'Unknown',
      details: `Updated record in [${req.params.module}] | ID: ${doc._id} | Name: ${doc.name || doc.clientName || doc.title || '—'}`,
      module: req.params.module,
      ip: req.ip || '—',
    });

    res.status(200).json(INFLUENCER_GENERIC_COLS.has(req.params.module) ? stripConfidentialAgencyFields(req.params.module, doc) : doc);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

exports.remove = async (req, res) => {
  try {
    const Model = getModel(req.params.module);
    let doc;

    if (req.query.permanent === 'true') {
      // ZERO DATA LOSS: Permanent delete → SUPER ADMIN ONLY
      if (req.user?.primaryRole !== 'super_admin') {
        return res.status(403).json({
          message: 'Forbidden: Permanent delete is restricted to Super Admin only. Use Archive to soft-delete records.'
        });
      }
      doc = await Model.findByIdAndDelete(req.params.id);
      if (!doc) return res.status(404).json({ message: 'Not found' });

      // Audit log: permanent delete
      auditLog.write({
        action: 'DATA_PERM_DELETE',
        actor: req.user?.name || req.user?.loginId || 'Super Admin',
        details: `PERMANENT DELETE in [${req.params.module}] | ID: ${req.params.id} | Name: ${doc.name || doc.clientName || doc.title || '—'}`,
        module: req.params.module,
        ip: req.ip || '—',
      });

      return res.status(200).json({ message: 'Item permanently deleted.' });
    } else {
      // Soft-archive: any authorized role can archive
      doc = await Model.findByIdAndUpdate(
        req.params.id,
        { isArchived: true, archivedAt: new Date().toISOString() },
        { new: true }
      );
      if (!doc) return res.status(404).json({ message: 'Not found' });

      // Audit log: soft archive
      auditLog.write({
        action: 'DATA_ARCHIVE',
        actor: req.user?.name || req.user?.loginId || 'Unknown',
        details: `Archived record in [${req.params.module}] | ID: ${doc._id} | Name: ${doc.name || doc.clientName || doc.title || '—'}`,
        module: req.params.module,
        ip: req.ip || '—',
      });

      res.status(200).json({ message: 'Item safely archived (Zero Data Loss Policy enforced).', data: doc });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * PUT /api/data/:module/replace
 * PERMANENTLY DISABLED — This endpoint caused mass data loss.
 * The replaceCollection strategy (delete-all + reinsert) destroyed historical client and employee records.
 * All modules must use atomic POST/PATCH endpoints instead.
 */
exports.replaceCollection = async (req, res) => {
  // Audit log this attempt — it should never be called
  auditLog.write({
    action: 'BLOCKED_REPLACE_COLLECTION',
    actor: req.user?.name || req.user?.loginId || 'Unknown',
    details: `BLOCKED attempt to use deprecated replaceCollection on [${req.params?.module}]. This endpoint caused historical data loss and is permanently disabled.`,
    module: req.params?.module || 'Unknown',
    ip: req.ip || '—',
  });

  return res.status(405).json({
    message: 'Method Not Allowed: Bulk replace operations are PERMANENTLY DISABLED. This endpoint caused historical data loss. Use atomic POST/PATCH endpoints.'
  });
};
