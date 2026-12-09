const mongoose = require('mongoose');

// One automation rule per (restaurant, type). Missing row = the type is off with default parameters.
// `params` is Mixed and validated in services/followupAutomation.js (parseInput) before it is saved:
//   birthday / anniversary { daysBefore }, inactive { inactiveDays, cooldownDays },
//   code_expiry { daysBefore }, first_visit { delayHours, reviewUrl }.
const TYPES = ['birthday', 'anniversary', 'inactive', 'code_expiry', 'first_visit'];

const followupAutomationSchema = new mongoose.Schema({
    restaurant:  { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    type:        { type: String, enum: TYPES, required: true },
    enabled:     { type: Boolean, default: false },
    offer:       { type: mongoose.Schema.Types.ObjectId, ref: 'FollowupOffer', default: null },
    templateKey: { type: String, required: true },
    params:      { type: mongoose.Schema.Types.Mixed, default: {} },
    lastRunAt:   { type: Date, default: null },
    lastRun:     { type: new mongoose.Schema({ queued: Number, skipped: Number, at: Date }, { _id: false }), default: null },
    updatedBy:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

followupAutomationSchema.index({ restaurant: 1, type: 1 }, { unique: true });
// Evaluator scan (system scope): which tenants have anything enabled.
followupAutomationSchema.index({ enabled: 1, restaurant: 1 });

followupAutomationSchema.plugin(require('../utils/tenantScopePlugin'));

const Model = mongoose.model('FollowupAutomation', followupAutomationSchema);
Model.TYPES = TYPES;
module.exports = Model;
