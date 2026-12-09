const mongoose = require('mongoose');

// The per-(rule, customer, period) claim. The unique index is what stops two evaluator runs (the timer on two
// instances, or run-now racing the timer) from queueing the same message twice: whoever inserts the row first
// owns that message. periodKey: birthday / anniversary = year of the occasion; inactive = a cooldown bucket;
// code_expiry = the voucher id; first_visit = 'first'. No phone number is stored, only the hash.
const followupAutomationRunSchema = new mongoose.Schema({
    restaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    type:       { type: String, enum: ['birthday', 'anniversary', 'inactive', 'code_expiry', 'first_visit'], required: true },
    phoneHash:  { type: String, required: true },
    periodKey:  { type: String, required: true },
    ranAt:      { type: Date, default: Date.now },
}, { timestamps: false });

followupAutomationRunSchema.index({ restaurant: 1, type: 1, phoneHash: 1, periodKey: 1 }, { unique: true });
followupAutomationRunSchema.index({ restaurant: 1, type: 1, phoneHash: 1, ranAt: -1 });
// Claims expire after two years (the longest period is a year; the cooldown is at most 365 days).
followupAutomationRunSchema.index({ ranAt: 1 }, { expireAfterSeconds: 2 * 365 * 24 * 60 * 60 });

followupAutomationRunSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('FollowupAutomationRun', followupAutomationRunSchema);
