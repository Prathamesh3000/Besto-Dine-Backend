const mongoose = require('mongoose');

// Rate-limit counters for the counter-side voucher lookup (services/followupRedeem.js). Counted at three
// scopes, always inside one restaurant: 'user' (subject = staff user id), 'ip' (subject = a hash of the
// caller's IP, never the raw address) and 'restaurant' (subject = '', the restaurant-wide ceiling).
// Three kinds of rows share this collection:
//   kind 'lookup': one row per minute bucket, `n` = lookups made in that minute
//   kind 'miss'  : one row per minute bucket, `n` = lookups/redeems of unknown or malformed codes
//   kind 'lock'  : one row (bucket 0), `until` = end of the miss lockout
// All writes are atomic $inc / $max upserts so every backend instance sees the same counts.
// Rows are reaped by the TTL index on `expiresAt`.
const followupLookupGuardSchema = new mongoose.Schema({
    restaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    scope:      { type: String, enum: ['user', 'ip', 'restaurant'], required: true },
    subject:    { type: String, default: '' },
    kind:       { type: String, enum: ['lookup', 'miss', 'lock'], required: true },
    bucket:     { type: Number, required: true, default: 0 },
    n:          { type: Number, default: 0, min: 0 },
    until:      { type: Date, default: null },
    expiresAt:  { type: Date, required: true },
}, { timestamps: true });

followupLookupGuardSchema.index({ restaurant: 1, scope: 1, subject: 1, kind: 1, bucket: 1 }, { unique: true });
followupLookupGuardSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

followupLookupGuardSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('FollowupLookupGuard', followupLookupGuardSchema);
