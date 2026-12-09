const mongoose = require('mongoose');

// One summary per evaluator run that did something (queued a message) or that the owner started by hand.
// ids and counts only. Expires after 180 days.
const followupAutomationLogSchema = new mongoose.Schema({
    restaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    type:       { type: String, enum: ['birthday', 'anniversary', 'inactive', 'code_expiry', 'first_visit'], required: true },
    at:         { type: Date, default: Date.now },
    trigger:    { type: String, enum: ['timer', 'manual'], default: 'timer' },
    queued:     { type: Number, default: 0, min: 0 },
    skipped:    { type: Number, default: 0, min: 0 },
    reasons:    { type: mongoose.Schema.Types.Mixed, default: {} },
}, { timestamps: false });

followupAutomationLogSchema.index({ restaurant: 1, at: -1 });
followupAutomationLogSchema.index({ at: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60 });

followupAutomationLogSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('FollowupAutomationLog', followupAutomationLogSchema);
