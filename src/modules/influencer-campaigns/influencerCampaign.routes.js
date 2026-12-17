const express = require('express');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const InfluencerCampaign = require('./influencerCampaign.model');
const Client = require('../clients/client.model');
const { authenticate, restrictTo, requireInfluencerAccess, hasInfluencerModuleAccess } = require('../../middleware/auth');
const getGenericModel = require('../generic/generic.model');
const auditLog = require('../../middleware/auditLogger');

const CONFIDENTIAL_KEYS = [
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

function hasConfidentialWriteKeys(body) {
  if (!body || typeof body !== 'object') return false;
  return CONFIDENTIAL_KEYS.some((k) => body[k] !== undefined);
}

function rejectConfidentialWrites(req, res, next) {
  if (hasConfidentialWriteKeys(req.body)) {
    return res.status(403).json({
      message: 'Confidential agency financial fields cannot be modified through operational influencer endpoints. Use the Accounts module instead.',
    });
  }
  next();
}

function deriveContentStageFromLegacy(inf) {
  if (inf?.contentStage) return inf.contentStage;
  const st = String(inf?.status || 'planning').toLowerCase();
  if (st === 'completed') return 'completed';
  if (st === 'active') return 'in_production';
  if (st === 'cancelled') return 'cancelled';
  return 'shortlisted';
}

function mapContentStageToLegacyStatus(contentStage, fallbackStatus = 'planning') {
  switch (contentStage) {
    case 'completed':
    case 'published':
      return 'completed';
    case 'briefed':
    case 'in_production':
    case 'pending_approval':
    case 'approved':
      return 'active';
    case 'cancelled':
      return 'cancelled';
    case 'shortlisted':
      return 'planning';
    default:
      return fallbackStatus || 'planning';
  }
}

/**
 * Operational allowlist serializer for Influencers & Influencer Campaigns.
 * Strictly omits confidential brand billing, agencyFee, margin, and internalFinancialNotes
 * for ALL roles (including Admin/Super Admin) on operational routes.
 */
function serializeOperationalInfluencerEntry(inf) {
  if (!inf) return null;
  const o = typeof inf.toObject === 'function' ? inf.toObject() : inf;
  const agreed = Number(o.agreedPayment) || 0;
  const paid = Number(o.paidAmountTotal) || 0;
  let reqStatus = o.paymentRequestStatus || 'none';
  if (paid > 0) {
    reqStatus = paid >= agreed && agreed > 0 ? 'paid' : 'partially_paid';
  }
  return {
    _id: o._id,
    directoryInfluencerId: o.directoryInfluencerId || null,
    name: o.name || '',
    phone: o.phone || '',
    email: o.email || '',
    location: o.location || '',
    platforms: Array.isArray(o.platforms) ? o.platforms : [],
    handles: o.handles || {},
    followers: o.followers || {},
    profileLinks: o.profileLinks || {},
    totalFollowers: o.totalFollowers || '',
    currentEngagement: o.currentEngagement || '',
    niches: Array.isArray(o.niches) ? o.niches : [],
    categories: Array.isArray(o.categories) ? o.categories : [],
    platform: o.platform || '',
    handle: o.handle || '',
    niche: o.niche || '',
    quotedRate: o.quotedRate || '',
    negotiatedRate: Number(o.negotiatedRate) || 0,
    agreedPayment: agreed,
    deliverableSummary: o.deliverableSummary || '',
    dueDate: o.dueDate || null,
    contentStage: deriveContentStageFromLegacy(o),
    liveLink: o.liveLink || '',
    paymentRequestStatus: reqStatus,
    paymentRequestedAmount: Number(o.paymentRequestedAmount) || 0,
    paymentRequestedAt: o.paymentRequestedAt || null,
    paymentRequestedBy: o.paymentRequestedBy || '',
    paymentRequestNote: o.paymentRequestNote || '',
    linkedAccountSlipIds: Array.isArray(o.linkedAccountSlipIds) ? o.linkedAccountSlipIds : [],
    paidAmountTotal: paid,
    lastPaymentAt: o.lastPaymentAt || null,
    notes: o.notes || '',
    status: o.status || 'planning',
    addedAt: o.addedAt || null,
  };
}

function serializeOperationalRegistration(reg) {
  if (!reg) return null;
  const o = typeof reg.toObject === 'function' ? reg.toObject() : reg;
  return {
    _id: o._id,
    name: o.name || '',
    phone: o.phone || '',
    email: o.email || '',
    location: o.location || '',
    platforms: Array.isArray(o.platforms) ? o.platforms : [],
    handles: o.handles || {},
    followers: o.followers || {},
    profileLinks: o.profileLinks || {},
    role: o.role || 'influencer',
    niche: o.niche || '',
    niches: Array.isArray(o.niches) ? o.niches : [],
    categories: Array.isArray(o.categories) ? o.categories : [],
    influencerType: o.influencerType || '',
    totalFollowers: o.totalFollowers || '',
    currentEngagement: o.currentEngagement || '',
    quotedRate: o.quotedRate || '',
    agreedPayment: Number(o.agreedPayment) || 0,
    notes: o.notes || '',
    registeredAt: o.registeredAt || null,
    reviewStatus: o.reviewStatus || 'pending',
    promoted: Boolean(o.promoted),
    promotedAt: o.promotedAt || null,
  };
}

function serializeCampaignForOperations(campaign) {
  if (!campaign) return null;
  const c = typeof campaign.toObject === 'function' ? campaign.toObject() : campaign;
  return {
    _id: c._id,
    campaignName: c.campaignName || '',
    clientId: c.clientId || null,
    client: c.client || '',
    projectRef: c.projectRef || '',
    engagementRole: c.engagementRole || 'influencer',
    brandType: c.brandType || '',
    category: c.category || '',
    niche: c.niche || '',
    influencerNiche: c.influencerNiche || '',
    influencerNiches: Array.isArray(c.influencerNiches) ? c.influencerNiches : [],
    platforms: Array.isArray(c.platforms) ? c.platforms : [],
    creatorBrief: c.creatorBrief || '',
    notes: c.notes || '',
    deliverables: c.deliverables || '',
    startingPayment: Number(c.startingPayment) || 0,
    fromDate: c.fromDate || null,
    toDate: c.toDate || null,
    linkDeadline: c.linkDeadline || null,
    status: c.status || 'planning',
    source: c.source || 'manual',
    shootRef: c.shootRef || null,
    createdBy: c.createdBy || '',
    isArchived: Boolean(c.isArchived),
    archivedAt: c.archivedAt || null,
    createdAt: c.createdAt || null,
    updatedAt: c.updatedAt || null,
    influencers: (Array.isArray(c.influencers) ? c.influencers : []).map(serializeOperationalInfluencerEntry),
    registrations: (Array.isArray(c.registrations) ? c.registrations : []).map(serializeOperationalRegistration),
  };
}

function normalizeIdentityKey(str) {
  return String(str || '').trim().toLowerCase().replace(/^@+/, '');
}

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function resolveVerifiedClientOwnership(user) {
  if (!user || user.primaryRole !== 'client') return { ok: false, message: 'Forbidden.' };
  let clientDoc = null;
  if (user.linkedClientId && mongoose.isValidObjectId(user.linkedClientId)) {
    clientDoc = await Client.findOne({ _id: user.linkedClientId, isArchived: { $ne: true } })
      .select('_id name status')
      .lean();
  } else if (user.linkedClientName && String(user.linkedClientName).trim()) {
    const exactRegex = new RegExp(`^${escapeRegex(String(user.linkedClientName).trim())}$`, 'i');
    const matches = await Client.find({ name: exactRegex, isArchived: { $ne: true } })
      .select('_id name status')
      .limit(2)
      .lean();
    if (matches.length !== 1) {
      return { ok: false, message: 'Ambiguous or missing client ownership mapping.' };
    }
    clientDoc = matches[0];
  }
  if (!clientDoc) {
    return { ok: false, message: 'Client account has no verified active client profile.' };
  }
  const exactName = String(clientDoc.name || '').trim();
  const exactRegex = exactName ? new RegExp(`^${escapeRegex(exactName)}$`, 'i') : null;
  const sameNameCount = exactRegex
    ? await Client.countDocuments({ name: exactRegex, isArchived: { $ne: true } })
    : 0;

  return {
    ok: true,
    clientId: clientDoc._id,
    exactName,
    exactRegex,
    nameUnique: sameNameCount === 1,
  };
}

function isCampaignOwnedByClient(campaign, ownership) {
  if (!campaign || !ownership?.ok) return false;
  if (campaign.clientId) {
    return String(campaign.clientId) === String(ownership.clientId);
  }
  if (!ownership.nameUnique || !ownership.exactRegex) {
    return false;
  }
  return ownership.exactRegex.test(String(campaign.client || '').trim());
}

function sanitizeCampaignForClient(campaign) {
  const c = campaign && typeof campaign.toObject === 'function' ? campaign.toObject() : { ...(campaign || {}) };
  return {
    _id: c._id,
    campaignName: c.campaignName,
    client: c.client,
    engagementRole: c.engagementRole,
    brandType: c.brandType,
    category: c.category,
    niche: c.niche,
    influencerNiche: c.influencerNiche,
    influencerNiches: Array.isArray(c.influencerNiches) ? c.influencerNiches : [],
    platforms: Array.isArray(c.platforms) ? c.platforms : [],
    deliverables: c.deliverables,
    fromDate: c.fromDate,
    toDate: c.toDate,
    linkDeadline: c.linkDeadline,
    status: c.status,
    createdAt: c.createdAt,
    influencers: (Array.isArray(c.influencers) ? c.influencers : []).map((inf) => ({
      _id: inf._id,
      name: inf.name,
      platform: inf.platform,
      platforms: inf.platforms || [],
      handle: inf.handle,
      handles: inf.handles || {},
      followers: inf.followers || {},
      profileLinks: inf.profileLinks || {},
      totalFollowers: inf.totalFollowers || '',
      niche: inf.niche || '',
      niches: inf.niches || [],
      categories: inf.categories || [],
      status: inf.status,
      addedAt: inf.addedAt,
    })),
    registrations: [],
  };
}

async function resolveClientIdForCampaignWrite({ clientId, clientName }) {
  if (clientId && mongoose.isValidObjectId(clientId)) {
    const found = await Client.findOne({ _id: clientId, isArchived: { $ne: true } }).select('_id name').lean();
    if (found) return { clientId: found._id, client: clientName || found.name };
  }
  const cleanName = String(clientName || '').trim();
  if (cleanName) {
    const matches = await Client.find({ name: new RegExp(`^${escapeRegex(cleanName)}$`, 'i'), isArchived: { $ne: true } })
      .select('_id name')
      .limit(2)
      .lean();
    if (matches.length === 1) {
      return { clientId: matches[0]._id, client: cleanName };
    }
  }
  return { clientId: null, client: cleanName };
}

// Rate limiter for public registration (5 per hour per IP)
const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { message: 'Too many applications from this IP. Please try again after an hour.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ─── PUBLIC: Get dynamic configs for public application form ──────────────────
// MUST be declared BEFORE /public/:id to prevent 'configs' being matched as an :id param
router.get('/public/configs', async (req, res) => {
  try {
    const NicheModel = getGenericModel('lenstalk_influencer_niches_v1');
    const niches = await NicheModel.find().lean();
    res.json({
      niches: niches.map(n => n.name).sort(),
    });
  } catch (err) {
    console.error('[public/configs] error:', err.message);
    res.status(500).json({ message: 'Failed to load configurations.' });
  }
});

// ─── PUBLIC: Get campaign brief (no auth — for influencer form) ───────────────
// Security: NEVER expose internal `notes`, `client`, `agencyFee`, or `internalFinancialNotes`.
// Returns only explicitly set `creatorBrief`.
router.get('/public/:id', async (req, res) => {
  try {
    const campaign = await InfluencerCampaign.findById(req.params.id).select(
      'campaignName brandType engagementRole platforms creatorBrief deliverables startingPayment toDate status isArchived category niche influencerNiche influencerNiches'
    );
    if (!campaign || campaign.isArchived) {
      return res.status(404).json({ message: 'Campaign not found.' });
    }
    const now = new Date();
    const expired = campaign.toDate && new Date(campaign.toDate) < now;
    res.json({
      _id:             campaign._id,
      campaignName:    campaign.campaignName,
      brandType:       campaign.brandType,
      engagementRole:  campaign.engagementRole,
      platforms:       campaign.platforms,
      creatorBrief:    campaign.creatorBrief || '',
      deliverables:    campaign.deliverables,
      startingPayment: campaign.startingPayment,
      toDate:          campaign.toDate,
      status:          campaign.status,
      // Campaign classification tags — shown in public apply form header
      category:         campaign.category,
      niche:            campaign.niche,
      influencerNiche:  campaign.influencerNiche,
      influencerNiches: Array.isArray(campaign.influencerNiches) ? campaign.influencerNiches : [],
      expired,
    });
  } catch (err) {
    if (err.name === 'CastError') return res.status(404).json({ message: 'Campaign not found.' });
    res.status(500).json({ message: err.message });
  }
});

// ─── PUBLIC: Register as influencer via link (rate-limited, no auth) ──────────
router.post('/public/:id/register', registerLimiter, async (req, res) => {
  try {
    const campaign = await InfluencerCampaign.findById(req.params.id);
    if (!campaign || campaign.isArchived) {
      return res.status(404).json({ message: 'Campaign not found.' });
    }
    // Check if application deadline has passed
    const deadline = campaign.linkDeadline || campaign.toDate;
    if (deadline && new Date(deadline) < new Date()) {
      return res.status(410).json({ message: 'This campaign is no longer accepting applications.' });
    }
    const { name, phone, email, location, platforms, handles, followers, profileLinks, role, quotedRate, notes, currentEngagement, totalFollowers, niche, niches, categories, influencerType } = req.body;
    if (!name?.trim() || !phone?.trim()) {
      return res.status(400).json({ message: 'Name and phone are required.' });
    }
    const newRegistration = { name, phone, email, location, platforms: platforms || [], handles: handles || {}, followers: followers || {}, profileLinks: profileLinks || {}, role: role || 'influencer', quotedRate: quotedRate || '', notes, currentEngagement, totalFollowers, niche, niches: niches || [], categories: categories || [], influencerType };
    await InfluencerCampaign.findByIdAndUpdate(req.params.id, { $push: { registrations: newRegistration } });
    res.status(201).json({ message: 'Application submitted successfully!' });
  } catch (err) {
    if (err.name === 'CastError') return res.status(404).json({ message: 'Campaign not found.' });
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED (HR Report Auto-Fill ONLY): Minimal read-only summary ───────
// Declared BEFORE /:id so 'hr-summary' is never matched as an :id param.
// Never exposes financials, agency fees, notes, or applicant PII.
router.get('/hr-summary', authenticate, restrictTo('super_admin', 'admin', 'hr', 'operations_head'), async (req, res) => {
  try {
    const campaigns = await InfluencerCampaign.find({ isArchived: { $ne: true } })
      .sort({ createdAt: -1 })
      .select('campaignName brandType status fromDate toDate influencers.status')
      .lean();
    const summary = campaigns.map((c) => {
      const infs = Array.isArray(c.influencers) ? c.influencers : [];
      return {
        _id: c._id,
        campaignName: c.campaignName || '',
        brandType: c.brandType || '',
        status: c.status || 'planning',
        fromDate: c.fromDate || null,
        toDate: c.toDate || null,
        creatorsCount: infs.length,
        postsLive: infs.filter((i) => i.status === 'active' || i.status === 'completed').length,
      };
    });
    res.json(summary);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Past collaboration counts per creator (financial-free) ────
router.get('/directory-stats', authenticate, requireInfluencerAccess(), async (req, res) => {
  try {
    const campaigns = await InfluencerCampaign.find({ isArchived: { $ne: true } })
      .select('campaignName client status influencers.directoryInfluencerId influencers.name influencers.phone influencers.email influencers.handle influencers.handles influencers.contentStage influencers.status')
      .lean();

    const byKey = {};
    const recordHit = (key, hit) => {
      if (!key) return;
      if (!byKey[key]) byKey[key] = { totalCampaigns: 0, activeCampaigns: 0, campaigns: [] };
      const bucket = byKey[key];
      if (!bucket.campaigns.some((c) => String(c._id) === String(hit._id))) {
        bucket.campaigns.push(hit);
        bucket.totalCampaigns += 1;
        if (hit.campaignStatus === 'active' || hit.campaignStatus === 'planning') {
          bucket.activeCampaigns += 1;
        }
      }
    };

    for (const c of campaigns) {
      for (const inf of (c.influencers || [])) {
        const hit = {
          _id: c._id,
          campaignName: c.campaignName,
          client: c.client || '',
          campaignStatus: c.status,
          creatorStage: deriveContentStageFromLegacy(inf),
        };
        if (inf.directoryInfluencerId) recordHit(`id:${inf.directoryInfluencerId}`, hit);
        if (inf.phone) recordHit(`phone:${String(inf.phone).replace(/\D/g, '')}`, hit);
        if (inf.email) recordHit(`email:${normalizeIdentityKey(inf.email)}`, hit);
        const h = inf.handle || (inf.handles && Object.values(inf.handles)[0]) || '';
        if (h) recordHit(`handle:${normalizeIdentityKey(h)}`, hit);
        if (inf.name) recordHit(`name:${normalizeIdentityKey(inf.name)}`, hit);
      }
    }

    res.json({ byKey });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED (Accounts / Admin / Super Admin ONLY): Historical agency financials ───
// Operational endpoints NEVER return agencyFee / internalFinancialNotes; this restricted read-only
// endpoint preserves audit access to historical pre-upgrade records exclusively for authorized roles.
router.get('/:id/historical-agency-financials', authenticate, restrictTo('super_admin', 'admin', 'accountant'), async (req, res) => {
  try {
    const campaign = await InfluencerCampaign.findById(req.params.id)
      .select('campaignName client internalFinancialNotes influencers._id influencers.name influencers.agreedPayment influencers.agencyFee registrations._id registrations.name registrations.agreedPayment registrations.agencyFee')
      .lean();
    if (!campaign) return res.status(404).json({ message: 'Campaign not found.' });
    res.json(campaign);
  } catch (err) {
    if (err.name === 'CastError') return res.status(404).json({ message: 'Campaign not found.' });
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Get all campaigns (operational allowlist, zero agency financials) ─
router.get('/', authenticate, requireInfluencerAccess({ allowClientRead: true }), async (req, res) => {
  try {
    const showArchived = req.query.archived === 'true';

    if (req.user.primaryRole === 'client') {
      if (showArchived) {
        return res.status(403).json({ message: 'Forbidden: Archived campaigns are restricted.' });
      }
      const ownership = await resolveVerifiedClientOwnership(req.user);
      if (!ownership.ok) {
        return res.status(403).json({ message: ownership.message });
      }
      const query = {
        isArchived: { $ne: true },
        $or: [
          { clientId: ownership.clientId },
          ...(ownership.nameUnique && ownership.exactRegex
            ? [{ clientId: null, client: ownership.exactRegex }, { clientId: { $exists: false }, client: ownership.exactRegex }]
            : []),
        ],
      };
      const campaigns = await InfluencerCampaign.find(query).sort({ createdAt: -1 }).lean();
      return res.json(campaigns.map(sanitizeCampaignForClient));
    }

    const campaigns = await InfluencerCampaign.find({ isArchived: showArchived })
      .sort({ createdAt: -1 })
      .select('-internalFinancialNotes -influencers.agencyFee -registrations.agencyFee')
      .lean();
    res.json(campaigns.map(serializeCampaignForOperations));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Get single campaign (operational allowlist, zero agency financials) ─
router.get('/:id', authenticate, requireInfluencerAccess({ allowClientRead: true }), async (req, res) => {
  try {
    const campaign = await InfluencerCampaign.findById(req.params.id)
      .select('-internalFinancialNotes -influencers.agencyFee -registrations.agencyFee');
    if (!campaign || campaign.isArchived) {
      return res.status(404).json({ message: 'Campaign not found.' });
    }
    if (req.user.primaryRole === 'client') {
      const ownership = await resolveVerifiedClientOwnership(req.user);
      if (!ownership.ok || !isCampaignOwnedByClient(campaign, ownership)) {
        return res.status(403).json({ message: 'Forbidden: You do not have access to this campaign.' });
      }
      return res.json(sanitizeCampaignForClient(campaign));
    }
    if (!hasInfluencerModuleAccess(req.user)) {
      return res.status(403).json({ message: 'Forbidden.' });
    }
    res.json(serializeCampaignForOperations(campaign));
  } catch (err) {
    if (err.name === 'CastError') return res.status(404).json({ message: 'Campaign not found.' });
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Create new campaign ───────────────────────────────────────
router.post('/', authenticate, requireInfluencerAccess(), rejectConfidentialWrites, async (req, res) => {
  try {
    const {
      campaignName, client, clientId, projectRef, engagementRole, brandType, category, niche,
      influencerNiche, influencerNiches, platforms, creatorBrief, notes, deliverables,
      startingPayment, fromDate, toDate, linkDeadline, status, source, shootRef
    } = req.body;
    if (!campaignName?.trim()) {
      return res.status(400).json({ message: 'Campaign name is required.' });
    }
    const resolvedClient = await resolveClientIdForCampaignWrite({ clientId, clientName: client });
    const nichesArr = Array.isArray(influencerNiches) ? influencerNiches : (influencerNiche ? [influencerNiche] : []);
    const campaign = new InfluencerCampaign({
      campaignName:     campaignName.trim(),
      clientId:         resolvedClient.clientId,
      client:           resolvedClient.client,
      projectRef:       projectRef?.trim() || '',
      engagementRole:   engagementRole || 'influencer',
      brandType:        brandType?.trim() || '',
      category:         category?.trim() || '',
      niche:            niche?.trim() || nichesArr[0] || '',
      influencerNiche:  influencerNiche?.trim() || nichesArr[0] || '',
      influencerNiches: nichesArr,
      platforms:        Array.isArray(platforms) ? platforms : [],
      creatorBrief:     creatorBrief?.trim() || '',
      notes:            notes?.trim() || '',
      deliverables:     deliverables?.trim() || '',
      startingPayment:  Number(startingPayment) || 0,
      fromDate:         fromDate || null,
      toDate:           toDate || null,
      linkDeadline:     linkDeadline || null,
      status:           status || 'planning',
      source:           source || 'manual',
      shootRef:         shootRef || null,
      createdBy:        req.user?.name || req.user?.loginId || 'unknown',
    });
    await campaign.save();
    res.status(201).json(serializeCampaignForOperations(campaign));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Update campaign details ────────────────────────────────────
router.patch('/:id', authenticate, requireInfluencerAccess(), rejectConfidentialWrites, async (req, res) => {
  try {
    const allowed = ['campaignName', 'client', 'clientId', 'projectRef', 'engagementRole', 'brandType', 'category', 'niche', 'influencerNiche', 'influencerNiches', 'platforms', 'creatorBrief', 'notes', 'deliverables', 'startingPayment', 'fromDate', 'toDate', 'linkDeadline', 'status'];
    const update = {};
    allowed.forEach(k => { if (req.body[k] !== undefined) update[k] = req.body[k]; });
    if (req.body.client !== undefined || req.body.clientId !== undefined) {
      const resolvedClient = await resolveClientIdForCampaignWrite({ clientId: req.body.clientId, clientName: req.body.client });
      update.clientId = resolvedClient.clientId;
      update.client = resolvedClient.client;
    }
    const campaign = await InfluencerCampaign.findByIdAndUpdate(req.params.id, { $set: update }, { new: true })
      .select('-internalFinancialNotes -influencers.agencyFee -registrations.agencyFee');
    if (!campaign) return res.status(404).json({ message: 'Campaign not found.' });
    res.json(serializeCampaignForOperations(campaign));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Edit a link registration (name, phone, email, etc.) ───────
router.patch('/:id/registrations/:regId', authenticate, requireInfluencerAccess(), rejectConfidentialWrites, async (req, res) => {
  try {
    const allowed = ['name', 'phone', 'email', 'location', 'totalFollowers', 'currentEngagement', 'quotedRate', 'notes', 'platforms', 'handles', 'followers', 'profileLinks', 'niche', 'niches', 'categories'];
    const updateSet = {};
    allowed.forEach(k => { if (req.body[k] !== undefined) updateSet[`registrations.$.${k}`] = req.body[k]; });
    const updatedCampaign = await InfluencerCampaign.findOneAndUpdate(
      { _id: req.params.id, 'registrations._id': req.params.regId },
      { $set: updateSet },
      { new: true }
    ).select('-internalFinancialNotes -influencers.agencyFee -registrations.agencyFee');
    if (!updatedCampaign) return res.status(404).json({ message: 'Campaign or Registration not found.' });
    res.json(serializeCampaignForOperations(updatedCampaign));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Soft-archive or permanently delete campaign ─────────────────
router.delete('/:id', authenticate, requireInfluencerAccess(), async (req, res) => {
  try {
    if (req.query.permanent === 'true') {
      // ZERO DATA LOSS — Permanent delete: SUPER ADMIN ONLY
      if (req.user?.primaryRole !== 'super_admin') {
        return res.status(403).json({ message: 'Forbidden: Permanent delete is restricted to Super Admin only.' });
      }
      const campaign = await InfluencerCampaign.findByIdAndDelete(req.params.id);
      if (!campaign) return res.status(404).json({ message: 'Campaign not found.' });

      auditLog.write({
        action: 'DATA_PERM_DELETE',
        actor: req.user?.name || 'Super Admin',
        details: `PERMANENT DELETE influencer campaign: ${campaign.campaignName} | ID: ${campaign._id}`,
        module: 'Ads & Creators',
        ip: req.ip || '—',
      });
      return res.json({ message: 'Campaign permanently deleted.' });
    } else {
      const campaign = await InfluencerCampaign.findByIdAndUpdate(
        req.params.id,
        { isArchived: true, archivedAt: new Date() },
        { new: true }
      );
      if (!campaign) return res.status(404).json({ message: 'Campaign not found.' });

      auditLog.write({
        action: 'DATA_ARCHIVE',
        actor: req.user?.name || 'Unknown',
        details: `Archived influencer campaign: ${campaign.campaignName} | ID: ${campaign._id}`,
        module: 'Ads & Creators',
        ip: req.ip || '—',
      });
      res.json({ message: 'Campaign safely archived (Zero Data Loss Policy enforced).' });
    }
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Restore archived campaign — SUPER ADMIN ONLY ─────────────
router.patch('/:id/restore', authenticate, restrictTo('super_admin'), async (req, res) => {
  try {
    const campaign = await InfluencerCampaign.findByIdAndUpdate(
      req.params.id,
      { isArchived: false, archivedAt: null },
      { new: true }
    );
    if (!campaign) return res.status(404).json({ message: 'Campaign not found.' });

    auditLog.write({
      action: 'DATA_RESTORE',
      actor: req.user?.name || 'Super Admin',
      details: `Restored influencer campaign: ${campaign.campaignName} | ID: ${campaign._id}`,
      module: 'Ads & Creators',
      ip: req.ip || '—',
    });

    res.json({ message: 'Campaign restored successfully.', data: campaign });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Permanent delete campaign — SUPER ADMIN ONLY ─────────────
router.delete('/:id/permanent', authenticate, restrictTo('super_admin'), async (req, res) => {
  try {
    let campaign;
    if (req.query.permanent === 'true') {
      campaign = await InfluencerCampaign.findByIdAndDelete(req.params.id);
      if (!campaign) return res.status(404).json({ message: 'Campaign not found.' });

      auditLog.write({
        action: 'DATA_PERM_DELETE',
        actor: req.user?.name || 'Super Admin',
        details: `PERMANENT DELETE influencer campaign: ${campaign.campaignName} | ID: ${campaign._id}`,
        module: 'Ads & Creators',
        ip: req.ip || '—',
      });

      return res.json({ message: 'Campaign permanently deleted.' });
    } else {
      campaign = await InfluencerCampaign.findByIdAndUpdate(req.params.id, { isArchived: true, archivedAt: new Date() }, { new: true });
      if (!campaign) return res.status(404).json({ message: 'Campaign not found.' });

      auditLog.write({
        action: 'DATA_ARCHIVE',
        actor: req.user?.name || 'Unknown',
        details: `Archived influencer campaign: ${campaign.campaignName} | ID: ${campaign._id}`,
        module: 'Ads & Creators',
        ip: req.ip || '—',
      });

      res.json({ message: 'Campaign safely archived (Zero Data Loss Policy enforced).' });
    }
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});


// ─── AUTHENTICATED: Add influencer entry to campaign (with duplicate prevention) ─
router.post('/:id/influencers', authenticate, requireInfluencerAccess(), rejectConfidentialWrites, async (req, res) => {
  try {
    const {
      directoryInfluencerId, name, phone, email, location, platform, platforms, handle, handles, followers,
      profileLinks, totalFollowers, currentEngagement, niche, niches, categories,
      quotedRate, negotiatedRate, agreedPayment, deliverableSummary, dueDate, contentStage, liveLink,
      notes, status,
    } = req.body;
    if (!name?.trim()) return res.status(400).json({ message: 'Influencer name is required.' });

    const campaign = await InfluencerCampaign.findById(req.params.id);
    if (!campaign || campaign.isArchived) return res.status(404).json({ message: 'Campaign not found.' });

    const normName = normalizeIdentityKey(name);
    const normPhone = phone ? String(phone).replace(/\D/g, '') : '';
    const normEmail = normalizeIdentityKey(email);
    const dup = (campaign.influencers || []).find((inf) => {
      if (directoryInfluencerId && inf.directoryInfluencerId && String(inf.directoryInfluencerId) === String(directoryInfluencerId)) return true;
      if (normPhone && inf.phone && String(inf.phone).replace(/\D/g, '') === normPhone) return true;
      if (normEmail && inf.email && normalizeIdentityKey(inf.email) === normEmail) return true;
      return normalizeIdentityKey(inf.name) === normName;
    });
    if (dup) {
      return res.status(409).json({ message: `"${dup.name}" is already assigned to this campaign.` });
    }

    const stageVal = contentStage || mapContentStageToLegacyStatus(null, status) === 'completed' ? 'completed' : (contentStage || 'shortlisted');
    const resolvedStage = ['shortlisted', 'briefed', 'in_production', 'pending_approval', 'approved', 'published', 'completed', 'cancelled'].includes(contentStage)
      ? contentStage
      : deriveContentStageFromLegacy({ status: status || 'planning' });

    const newInfluencer = {
      directoryInfluencerId: directoryInfluencerId && mongoose.isValidObjectId(directoryInfluencerId) ? directoryInfluencerId : null,
      name: name.trim(),
      phone: phone?.trim() || '',
      email: email?.trim() || '',
      location: location?.trim() || '',
      platform: platform || (Array.isArray(platforms) && platforms[0]) || 'Instagram',
      handle: handle || '',
      followers: followers || {},
      platforms: Array.isArray(platforms) ? platforms : [],
      handles: handles || {},
      profileLinks: profileLinks || {},
      totalFollowers: totalFollowers || '',
      currentEngagement: currentEngagement || '',
      niche: niche || (Array.isArray(niches) && niches[0]) || '',
      niches: Array.isArray(niches) ? niches : [],
      categories: Array.isArray(categories) ? categories : [],
      quotedRate: quotedRate || '',
      negotiatedRate: Number(negotiatedRate) || 0,
      agreedPayment: Number(agreedPayment) || 0,
      deliverableSummary: deliverableSummary?.trim() || '',
      dueDate: dueDate || null,
      contentStage: resolvedStage || stageVal,
      liveLink: liveLink?.trim() || '',
      notes: notes?.trim() || '',
      status: status || mapContentStageToLegacyStatus(resolvedStage),
    };

    const updatedCampaign = await InfluencerCampaign.findByIdAndUpdate(
      req.params.id,
      { $push: { influencers: newInfluencer } },
      { new: true }
    ).select('-internalFinancialNotes -influencers.agencyFee -registrations.agencyFee');

    res.status(201).json(serializeCampaignForOperations(updatedCampaign));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Atomic edit of campaign creator entry (preserves _id, addedAt, payment refs) ─
router.patch('/:id/influencers/:entryId', authenticate, requireInfluencerAccess(), rejectConfidentialWrites, async (req, res) => {
  try {
    const campaign = await InfluencerCampaign.findById(req.params.id);
    if (!campaign || campaign.isArchived) return res.status(404).json({ message: 'Campaign not found.' });
    const existingEntry = campaign.influencers.id(req.params.entryId);
    if (!existingEntry) return res.status(404).json({ message: 'Creator entry not found in campaign.' });

    const editable = [
      'name', 'phone', 'email', 'location', 'platform', 'platforms', 'handle', 'handles',
      'followers', 'profileLinks', 'totalFollowers', 'currentEngagement', 'niche', 'niches',
      'categories', 'quotedRate', 'negotiatedRate', 'agreedPayment', 'deliverableSummary',
      'dueDate', 'contentStage', 'liveLink', 'notes', 'status',
    ];
    const updateSet = {};
    for (const k of editable) {
      if (req.body[k] !== undefined) {
        if (['agreedPayment', 'negotiatedRate'].includes(k)) {
          const val = Number(req.body[k]) || 0;
          if (k === 'agreedPayment' && Number(existingEntry.paidAmountTotal || 0) > val) {
            return res.status(400).json({
              message: `Agreed payment cannot be reduced below already recorded Accounts payments (Rs. ${existingEntry.paidAmountTotal}).`,
            });
          }
          updateSet[`influencers.$.${k}`] = val;
        } else if (k === 'dueDate') {
          updateSet['influencers.$.dueDate'] = req.body.dueDate || null;
        } else {
          updateSet[`influencers.$.${k}`] = req.body[k];
        }
      }
    }

    if (req.body.contentStage !== undefined && req.body.status === undefined) {
      updateSet['influencers.$.status'] = mapContentStageToLegacyStatus(req.body.contentStage, existingEntry.status);
    }

    // Recompute payment status cleanly if agreedPayment changed after partial/full payment
    if (req.body.agreedPayment !== undefined && Number(existingEntry.paidAmountTotal || 0) > 0) {
      const nextAgreed = Number(req.body.agreedPayment) || 0;
      const paid = Number(existingEntry.paidAmountTotal || 0);
      updateSet['influencers.$.paymentRequestStatus'] = paid >= nextAgreed && nextAgreed > 0 ? 'paid' : 'partially_paid';
    }

    const updatedCampaign = await InfluencerCampaign.findOneAndUpdate(
      { _id: req.params.id, 'influencers._id': req.params.entryId },
      { $set: updateSet },
      { new: true, runValidators: true }
    ).select('-internalFinancialNotes -influencers.agencyFee -registrations.agencyFee');

    res.json(serializeCampaignForOperations(updatedCampaign));
  } catch (err) {
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ message: err.message });
    }
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Campaign Manager requests payment (does NOT create an Accounts slip) ──
router.post('/:id/influencers/:entryId/request-payment', authenticate, requireInfluencerAccess(), rejectConfidentialWrites, async (req, res) => {
  try {
    const campaign = await InfluencerCampaign.findById(req.params.id);
    if (!campaign || campaign.isArchived) return res.status(404).json({ message: 'Campaign not found.' });
    const entry = campaign.influencers.id(req.params.entryId);
    if (!entry) return res.status(404).json({ message: 'Creator entry not found in campaign.' });

    const agreed = Number(entry.agreedPayment) || 0;
    const paid = Number(entry.paidAmountTotal) || 0;
    const remaining = Math.max(0, agreed - paid);
    if (agreed <= 0) {
      return res.status(400).json({ message: 'Finalize the creator Agreed Payment amount before requesting payment.' });
    }
    if (paid >= agreed) {
      return res.status(400).json({ message: 'This creator payment is already marked Paid by Accounts.' });
    }
    if (entry.paymentRequestStatus === 'requested') {
      return res.status(409).json({ message: 'A payment request for this creator is already pending with Accounts.' });
    }

    const requestedAmt = req.body.requestedAmount !== undefined && req.body.requestedAmount !== ''
      ? Number(req.body.requestedAmount)
      : remaining;
    if (!Number.isFinite(requestedAmt) || requestedAmt <= 0 || requestedAmt > remaining) {
      return res.status(400).json({ message: `Requested amount must be between ₹1 and remaining ₹${remaining}.` });
    }

    const actor = req.user?.name || req.user?.loginId || 'Campaign Manager';
    const note = String(req.body.note || '').trim();
    const nextStatus = paid > 0 ? 'partially_paid' : 'requested';

    const updatedCampaign = await InfluencerCampaign.findOneAndUpdate(
      { _id: req.params.id, 'influencers._id': req.params.entryId },
      {
        $set: {
          'influencers.$.paymentRequestStatus': nextStatus,
          'influencers.$.paymentRequestedAmount': requestedAmt,
          'influencers.$.paymentRequestedAt': new Date(),
          'influencers.$.paymentRequestedBy': actor,
          'influencers.$.paymentRequestNote': note,
        },
      },
      { new: true }
    ).select('-internalFinancialNotes -influencers.agencyFee -registrations.agencyFee');

    try {
      const NotifModel = getGenericModel('lenstalk_notifications_v1');
      await NotifModel.create({
        message: `Creator payment requested: ${entry.name} (₹${requestedAmt}) for campaign "${campaign.campaignName}" (${campaign.client || 'Internal'}) — requested by ${actor}`,
        type: 'warning',
        targetRole: 'accountant',
        read: false,
        createdAt: new Date(),
      });
    } catch (_) { /* non-blocking notification */ }

    auditLog.write({
      action: 'CREATOR_PAYMENT_REQUEST',
      actor,
      details: `Requested ₹${requestedAmt} for creator ${entry.name} in campaign "${campaign.campaignName}"`,
      module: 'Operations',
      ip: req.ip || '—',
    });

    res.json(serializeCampaignForOperations(updatedCampaign));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Remove manual influencer entry ────────────────────────────
router.delete('/:id/influencers/:entryId', authenticate, requireInfluencerAccess(), async (req, res) => {
  try {
    const campaign = await InfluencerCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ message: 'Campaign not found.' });
    const entry = campaign.influencers.id(req.params.entryId);
    if (entry && (Number(entry.paidAmountTotal) > 0 || (entry.linkedAccountSlipIds || []).length > 0)) {
      return res.status(400).json({
        message: 'Cannot remove a creator who already has verified Accounts payment slips linked.',
      });
    }
    const updatedCampaign = await InfluencerCampaign.findByIdAndUpdate(
      req.params.id,
      { $pull: { influencers: { _id: req.params.entryId } } },
      { new: true }
    ).select('-internalFinancialNotes -influencers.agencyFee -registrations.agencyFee');
    if (!updatedCampaign) return res.status(404).json({ message: 'Campaign not found.' });
    res.json(serializeCampaignForOperations(updatedCampaign));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Promote link registration → confirmed influencer ──────────
router.patch('/:id/registrations/:regId/promote', authenticate, requireInfluencerAccess(), rejectConfidentialWrites, async (req, res) => {
  try {
    const campaign = await InfluencerCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ message: 'Campaign not found.' });
    const reg = campaign.registrations.id(req.params.regId);
    if (!reg) return res.status(404).json({ message: 'Registration not found.' });
    if (reg.promoted) {
      return res.status(409).json({ message: 'This applicant has already been shortlisted.' });
    }
    const { agreedPayment, deliverableSummary, dueDate, negotiatedRate } = req.body;
    const mainPlatform = reg.platforms?.[0] || 'Instagram';
    const newInfluencer = {
      name:          reg.name,
      phone:         reg.phone,
      email:         reg.email,
      location:      reg.location,
      platform:      mainPlatform,
      handle:        reg.handles?.[mainPlatform] || '',
      followers:     reg.followers || {},
      platforms:     reg.platforms || [],
      handles:       reg.handles || {},
      profileLinks:  reg.profileLinks || {},
      totalFollowers: reg.totalFollowers || '',
      currentEngagement: reg.currentEngagement || '',
      niche:         reg.niche || (reg.niches && reg.niches[0]) || '',
      niches:        reg.niches || [],
      categories:    reg.categories || [],
      quotedRate:    reg.quotedRate || '',
      negotiatedRate: Number(negotiatedRate) || Number(agreedPayment) || 0,
      agreedPayment: Number(agreedPayment) || 0,
      deliverableSummary: deliverableSummary?.trim() || '',
      dueDate:       dueDate || null,
      contentStage:  'shortlisted',
      notes:         reg.notes || '',
      status:        'planning',
    };

    const updatedCampaign = await InfluencerCampaign.findOneAndUpdate(
      { _id: req.params.id, 'registrations._id': req.params.regId },
      {
        $set: {
          'registrations.$.agreedPayment': Number(agreedPayment) || 0,
          'registrations.$.reviewStatus': 'shortlisted',
          'registrations.$.promoted': true,
          'registrations.$.promotedAt': new Date()
        },
        $push: { influencers: newInfluencer }
      },
      { new: true }
    ).select('-internalFinancialNotes -influencers.agencyFee -registrations.agencyFee');
    res.json(serializeCampaignForOperations(updatedCampaign));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Update registration status (shortlisted / rejected) ──────
router.patch('/:id/registrations/:regId/status', authenticate, requireInfluencerAccess(), async (req, res) => {
  try {
    const { status } = req.body; // CRIT-4 FIX: was missing, causing undefined/outer-scope status to be used
    if (!status) return res.status(400).json({ message: 'status is required.' });
    const updatedCampaign = await InfluencerCampaign.findOneAndUpdate(
      { _id: req.params.id, 'registrations._id': req.params.regId },
      { $set: { 'registrations.$.reviewStatus': status } },
      { new: true }
    ).select('-internalFinancialNotes -influencers.agencyFee -registrations.agencyFee');
    if (!updatedCampaign) return res.status(404).json({ message: 'Campaign or Registration not found.' });
    res.json(serializeCampaignForOperations(updatedCampaign));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── AUTHENTICATED: Delete a registration ─────────────────────────────────────
router.delete('/:id/registrations/:regId', authenticate, requireInfluencerAccess(), async (req, res) => {
  try {
    const updatedCampaign = await InfluencerCampaign.findByIdAndUpdate(
      req.params.id,
      { $pull: { registrations: { _id: req.params.regId } } },
      { new: true }
    ).select('-internalFinancialNotes -influencers.agencyFee -registrations.agencyFee');
    if (!updatedCampaign) return res.status(404).json({ message: 'Campaign not found.' });
    res.json(serializeCampaignForOperations(updatedCampaign));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;

