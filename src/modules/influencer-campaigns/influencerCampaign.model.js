const mongoose = require('mongoose');

// ── Manual / Confirmed Influencer Entry inside a Campaign ────────────────────
const influencerEntrySchema = new mongoose.Schema({
  directoryInfluencerId: { type: mongoose.Schema.Types.ObjectId, default: null },
  name:          { type: String, required: true, trim: true },
  phone:         { type: String, trim: true },
  email:         { type: String, trim: true, lowercase: true },
  location:      { type: String, trim: true },
  platforms:     [{ type: String }],
  handles:       { type: mongoose.Schema.Types.Mixed, default: {} },
  followers:     { type: mongoose.Schema.Types.Mixed, default: {} },
  profileLinks:  { type: mongoose.Schema.Types.Mixed, default: {} },
  totalFollowers:{ type: String, trim: true },
  currentEngagement: { type: String, trim: true },
  niches:        [{ type: String, trim: true }],
  categories:    [{ type: String, trim: true }],

  // Backward compatibility fields
  platform:      { type: String, trim: true },
  handle:        { type: String, trim: true },
  niche:         { type: String, trim: true },

  // Creator-side commercial fields (visible to Operations With Influencer Campaign)
  quotedRate:     { type: String, trim: true, default: '' },
  negotiatedRate: { type: Number, default: 0 },
  agreedPayment:  { type: Number, default: 0 },

  // Historical internal agency field — RETAINED IN DB ONLY, NEVER EXPOSED OR WRITABLE IN OPERATIONAL ROUTES
  agencyFee:      { type: Number, default: 0 },

  // Deliverable & production tracking
  deliverableSummary: { type: String, trim: true, default: '' },
  dueDate:            { type: Date, default: null },
  contentStage: {
    type: String,
    enum: ['shortlisted', 'briefed', 'in_production', 'pending_approval', 'approved', 'published', 'completed', 'cancelled'],
    default: 'shortlisted',
  },
  liveLink: { type: String, trim: true, default: '' },

  // Creator Payment Coordination (read/request in Ops; settled ONLY via Accounts OUT Slips)
  paymentRequestStatus: {
    type: String,
    enum: ['none', 'requested', 'partially_paid', 'paid'],
    default: 'none',
  },
  paymentRequestedAmount: { type: Number, default: 0 },
  paymentRequestedAt:     { type: Date, default: null },
  paymentRequestedBy:     { type: String, trim: true, default: '' },
  paymentRequestNote:     { type: String, trim: true, default: '' },
  linkedAccountSlipIds:   [{ type: mongoose.Schema.Types.ObjectId }],
  paidAmountTotal:        { type: Number, default: 0 },
  lastPaymentAt:          { type: Date, default: null },

  notes:         { type: String, trim: true },
  status:        { type: String, enum: ['planning', 'active', 'paused', 'completed', 'cancelled'], default: 'planning' },
  addedAt:       { type: Date, default: Date.now },
}, { _id: true });

// ── Public Link Registration (influencer self-applies via link) ────────────────
const registrationSchema = new mongoose.Schema({
  name:          { type: String, required: true, trim: true },
  phone:         { type: String, required: true, trim: true },
  email:         { type: String, trim: true, lowercase: true },
  location:      { type: String, trim: true },
  platforms:     [{ type: String }],
  handles:       { type: mongoose.Schema.Types.Mixed, default: {} },
  followers:     { type: mongoose.Schema.Types.Mixed, default: {} },
  profileLinks:  { type: mongoose.Schema.Types.Mixed, default: {} },
  role:          { type: String, default: 'influencer' },
  niche:         { type: String, trim: true },          // Legacy niche field
  niches:        [{ type: String, trim: true }],
  categories:    [{ type: String, trim: true }],
  influencerType:{ type: String, trim: true },          // e.g. Fashion Influencer, Tech Influencer etc.
  totalFollowers:{ type: String, trim: true },          // overall followers count
  currentEngagement: { type: String, trim: true },      // current engagement rate/box
  quotedRate:    { type: String, trim: true, default: '' },
  notes:         { type: String, trim: true },
  registeredAt:  { type: Date, default: Date.now },
  reviewStatus:  { type: String, enum: ['pending', 'shortlisted', 'rejected'], default: 'pending' },
  agreedPayment: { type: Number, default: 0 },
  agencyFee:     { type: Number, default: 0 },          // Retained in DB only; stripped from operational APIs
  promoted:      { type: Boolean, default: false },
  promotedAt:    { type: Date },
}, { _id: true });


// ── Main Campaign Schema ───────────────────────────────────────────────────────
const influencerCampaignSchema = new mongoose.Schema({
  campaignName:    { type: String, required: true, trim: true },
  clientId:        { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null },
  client:          { type: String, trim: true },           // INTERNAL — hidden from public & influencer
  projectRef:      { type: String, trim: true, default: '' }, // Optional operational project/shoot label
  engagementRole:  { type: String, default: 'influencer' },
  brandType:       { type: String, trim: true },           // Shown to influencer via public form
  category:        { type: String, trim: true },
  niche:           { type: String, trim: true },
  influencerNiche: { type: String, trim: true },
  influencerNiches: [{ type: String, trim: true }],   // Multi-niche support
  platforms:       [{ type: String }],                     // Required platforms for this campaign
  creatorBrief:    { type: String, trim: true, default: '' }, // Explicitly safe brief for creators / public apply
  notes:           { type: String, trim: true },           // Internal operational brief/remarks (never exposed publicly)
  internalFinancialNotes: { type: String, trim: true, default: '' }, // Retained / admin-only if historical
  deliverables:    { type: String, trim: true },           // e.g. "3 Reels + 5 Stories"
  startingPayment: { type: Number, default: 0 },           // "Starting from ₹X" shown to influencer
  fromDate:        { type: Date },
  toDate:          { type: Date },                         // Campaign end date
  linkDeadline:    { type: Date },                         // Application link closes on this date
  status:          { type: String, enum: ['planning', 'active', 'paused', 'completed', 'cancelled'], default: 'planning' },
  source:          { type: String, enum: ['manual', 'from_shoot', 'link_campaign'], default: 'manual' },
  shootRef:        { type: String },                       // Original shoot _id if source = from_shoot
  createdBy:       { type: String },
  isArchived:      { type: Boolean, default: false },
  archivedAt:      { type: Date },
  influencers:     [influencerEntrySchema],                // Confirmed/shortlisted creator entries
  registrations:   [registrationSchema],                   // Public link form submissions
}, { timestamps: true });

influencerCampaignSchema.index({ clientId: 1 });
influencerCampaignSchema.index({ isArchived: 1, createdAt: -1 });

module.exports = mongoose.model('InfluencerCampaign', influencerCampaignSchema);
