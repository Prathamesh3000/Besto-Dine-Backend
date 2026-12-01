const mongoose = require('mongoose');

// Per restaurant, per business day (restaurant timezone) counters. Owner decision D5: wa.me link opens
// count toward the DAILY cap and the count is recorded here; they never count toward the monthly plan
// quota (that quota is for provider sends, a later slice). Incremented atomically, guarded by the cap.
const messageUsageSchema = new mongoose.Schema({
    restaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    day:        { type: String, required: true },                 // YYYY-MM-DD (day doc) or YYYY-MM (month doc), Restaurant.timezone
    waLinkOpened: { type: Number, default: 0, min: 0 },
    // Provider (mock / whatsapp / sms) sends reserved today. Counts toward the DAILY cap with waLinkOpened.
    providerSent: { type: Number, min: 0 },   // no default: only set once a provider send is reserved
    // A second doc per month is keyed day = 'YYYY-MM' (restaurant timezone): monthSent counts PROVIDER sends only
    // (never wa.me opens, decision D5) against the plan limit limits.messagesPerMonth. See services/followupQuota.js.
    monthSent:  { type: Number, min: 0 },     // month documents only
}, { timestamps: true });

messageUsageSchema.index({ restaurant: 1, day: 1 }, { unique: true });
// Keep daily counters for a year.
messageUsageSchema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 24 * 60 * 60 });

messageUsageSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('MessageUsage', messageUsageSchema);
