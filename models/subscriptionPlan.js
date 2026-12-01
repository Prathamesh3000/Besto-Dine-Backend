const mongoose = require('mongoose');
const { priceForPlan, availableCycles } = require('../utils/billingCycles');

/**
 * SubscriptionPlan — SaaS billing plan / package tier
 *
 * Defines what a tenant on this plan is allowed to do (features) and how
 * much of each resource they may consume (limits). Super Admin manages
 * these via /api/v1/superadmin/plans.
 *
 * NOTE: This is intentionally NOT named `Package` because the existing
 * `Backend/models/package.js` already defines an event/decoration package
 * used by Advance Bookings. The two domains share the word but mean very
 * different things — keeping them on distinct Mongoose model names avoids
 * a destructive name collision.
 */

const FEATURE_KEYS = [
    'dineIn',
    'takeaway',
    'kitchenDisplay',
    'waiterDashboard',
    'advanceBookingTable',
    'advanceBookingHall',
    'walletLoyalty',
    'couponPromotions',
    'inventory',
    'crm',
    'tipManagement',
    'multiBranch',
    'staffPerformance',
    'paymentGateway',
    'dataExport',
    'webhooks',
    'kiosk',
    // Added with the Silver / Gold / Premium line-up (PRICING_PACKAGING §4).
    // campaigns used to ride on couponPromotions — tenants whose snapshot
    // pre-dates the key fall back to that (utils/featureAccess).
    'campaigns',
    'aggregatorOrders',
    'accountingExport',
    'eInvoice',
    'whiteLabelBranding',
    // Staff item-wise incentives (CAPTAIN_FLOW_UPDATE_PLAN Phase 5, D11): off
    // by default on every plan, sold as an add-on / Super Admin override.
    'incentives',
    // Tenant API keys, read-only public API and signed webhooks (Gold+ or add-on).
    'publicApi',
    // Customer Follow-up (docs/customer-followup.md): Gold and Premium.
    'customerFollowup',
];

// Build the features sub-schema dynamically so adding a new feature key
// only requires touching FEATURE_KEYS above.
const featuresSchemaDefinition = FEATURE_KEYS.reduce((acc, key) => {
    acc[key] = { type: Boolean, default: false };
    return acc;
}, {});
// `revenueAnalytics` is tiered, not a boolean
featuresSchemaDefinition.revenueAnalytics = {
    type: String,
    enum: ['none', 'basic', 'standard', 'advanced'],
    default: 'none',
};

const subscriptionPlanSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true,
        maxlength: [60, 'Plan name cannot exceed 60 characters'],
    },
    slug: {
        type: String,
        required: true,
        unique: true,
        lowercase: true,
        trim: true,
        match: [/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Slug may only contain lowercase letters, digits and hyphens'],
    },
    description: {
        type: String,
        default: '',
        maxlength: [500, 'Description cannot exceed 500 characters'],
    },
    price: {
        type: Number,
        required: true,
        min: [0, 'Price cannot be negative'],
    },
    // Per-billing-cycle list prices in rupees, BEFORE GST (PRICING_PACKAGING §3).
    // null / missing = the plan does not sell that cycle. `price` above stays
    // the MONTHLY list price for every older reader (MRR, sorting, public
    // listing); when `prices.monthly` is set the two should agree.
    prices: {
        monthly:  { type: Number, default: null, min: [0, 'Price cannot be negative'] },
        annual:   { type: Number, default: null, min: [0, 'Price cannot be negative'] },
        biennial: { type: Number, default: null, min: [0, 'Price cannot be negative'] },
    },
    currency: {
        type: String,
        default: 'INR',
        uppercase: true,
        maxlength: 3,
    },
    billingCycle: {
        type: String,
        enum: ['monthly', 'quarterly', 'yearly'],
        default: 'monthly',
    },
    // Legacy trial length. SYNCED from `trial` by the pre-validate hook
    // below (trialDays = trial.enabled ? trial.durationDays : 0). Old
    // clients may still send only trialDays; the hook then fills `trial`.
    trialDays: {
        type: Number,
        default: 0,
        min: [0, 'Trial days cannot be negative'],
    },
    // Free-trial switch (TRIAL_SIGNUP_AND_LEADS_PLAN.md §2). `enabled` is the
    // single flag that makes a plan show "Start Free Trial"; durationDays is
    // the trial length offered on this plan.
    trial: {
        enabled:      { type: Boolean, default: false },
        durationDays: { type: Number, default: 14, min: 0, max: 3650 },
    },
    // Numeric rank, higher = higher plan (free 0, silver 10, gold 20,
    // premium 25, enterprise 30). Drives upgrade-vs-downgrade and the
    // "Contact Sales" CTA (tier >= 30). 0 is a valid value — callers must
    // test `!== undefined`, never `||`.
    tier: {
        type: Number,
        required: true,
        default: 0,
        min: [0, 'Tier cannot be negative'],
    },
    // Short marketing badge on the public card, e.g. "Most popular".
    badge: { type: String, default: '', maxlength: 40, trim: true },
    // Bullet points on the public card (max 8).
    highlights: {
        type: [{ type: String, maxlength: 120, trim: true }],
        default: [],
        validate: { validator: (v) => !v || v.length <= 8, message: 'At most 8 highlights' },
    },
    limits: {
        maxBranches:  { type: Number, default: 1, min: 0 },
        maxStaff:     { type: Number, default: 5, min: 0 },
        maxMenuItems: { type: Number, default: 50, min: 0 },
        maxTables:    { type: Number, default: 10, min: 0 },
        apiRateLimit: { type: Number, default: 100, min: 0 },
        // Phase 7.5 — audit log retention window in days. After this
        // many days, audit entries for tenants on this plan become
        // eligible for purging by the Super Admin retention endpoint.
        // 0 = unlimited (never purge). Defaults to 365 for paid
        // plans; Super Admin can set shorter/longer per tier.
        auditRetentionDays: { type: Number, default: 365, min: 0 },
        // Customer Follow-up provider messages per month (internal, never on the public card).
        // 0 = no provider channel (only wa.me / mock modes).
        messagesPerMonth: { type: Number, default: 0, min: 0, validate: { validator: Number.isInteger, message: 'messagesPerMonth must be a whole number' } },
    },
    features: featuresSchemaDefinition,
    isActive: {
        type: Boolean,
        default: true,
        index: true,
    },
    // Public plans appear in the tenant upgrade catalog (and any DB-driven
    // public pricing). Private plans are bespoke deals crafted for a single
    // tenant — the Super Admin assigns them directly; they never surface in
    // any tenant-facing list or on the marketing site.
    isPublic: {
        type: Boolean,
        default: true,
    },
    sortOrder: {
        type: Number,
        default: 0,
    },
    // Marketing emphasis on the public pricing list (GET /public/plans),
    // e.g. "Most popular". Purely presentational.
    highlight: {
        type: Boolean,
        default: false,
    },
    // ── Razorpay billing (Phase 2) ─────────────────────────────────
    // razorpayPlanId is stamped the first time a paid assignment
    // references this plan. We do not create a Razorpay plan eagerly
    // at seed time because free plans (price: 0) don't need one and
    // a Razorpay account may not be configured in dev.
    // The MONTHLY Razorpay plan id (older readers) — mirrors razorpayPlanIds.monthly.
    razorpayPlanId: {
        type: String,
        default: '',
    },
    // One Razorpay plan per billing cycle (Razorpay plans are immutable, so a
    // price change needs a NEW plan). razorpayPlanAmounts records the paise the
    // id was created at; utils/razorpayBilling re-creates the id whenever the
    // expected GST-inclusive amount differs (stale-price guard).
    razorpayPlanIds: {
        monthly:  { type: String, default: '' },
        annual:   { type: String, default: '' },
        biennial: { type: String, default: '' },
    },
    razorpayPlanAmounts: {
        monthly:  { type: Number, default: null },
        annual:   { type: Number, default: null },
        biennial: { type: Number, default: null },
    },
}, { timestamps: true });

// Keep the legacy `trialDays` and the `trial` object in step whichever one a
// writer touched. `trial` wins when both changed in the same save.
subscriptionPlanSchema.pre('validate', function () {
    if (!this.trial) this.trial = { enabled: false, durationDays: 14 };
    const trialChanged = this.isModified('trial.enabled') || this.isModified('trial.durationDays');
    const legacyChanged = this.isModified('trialDays');
    if (legacyChanged && !trialChanged) {
        const d = Number(this.trialDays) || 0;
        this.trial.enabled = d > 0;
        if (d > 0) this.trial.durationDays = d;
    }
    this.trialDays = this.trial.enabled ? (Number(this.trial.durationDays) || 0) : 0;
});

// Base price (rupees, excl. GST) for a billing cycle, or null if not sold.
subscriptionPlanSchema.methods.priceFor = function (cycle) {
    return priceForPlan(this, cycle);
};
subscriptionPlanSchema.methods.cycles = function () {
    return availableCycles(this);
};

subscriptionPlanSchema.index({ isActive: 1, sortOrder: 1 });

// Expose feature keys to consumers (controllers, validators, frontend).
subscriptionPlanSchema.statics.FEATURE_KEYS = FEATURE_KEYS;

module.exports = mongoose.model('SubscriptionPlan', subscriptionPlanSchema);
