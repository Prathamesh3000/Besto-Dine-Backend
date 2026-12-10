const mongoose = require('mongoose');

// One per restaurant. Missing row = defaults (utils/followupWindow.js DEFAULT_CONFIG). The quiet-hours
// window can only be NARROWED: start no earlier than 09:00, end no later than 21:00.
const followupConfigSchema = new mongoose.Schema({
    restaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true },
    key:        { type: String, enum: ['main'], default: 'main' },     // singleton per restaurant: unique {restaurant, key}
    mode:       { type: String, enum: ['whatsapp_link', 'mock', 'whatsapp'], default: 'whatsapp_link' },
    quietStart: { type: String, default: '09:00', match: /^([01]\d|2[0-3]):[0-5]\d$/ },   // first minute messages may go out
    quietEnd:   { type: String, default: '21:00', match: /^([01]\d|2[0-3]):[0-5]\d$/ },   // messages stop at this time
    dailyCap:   { type: Number, default: 200, min: 1, max: 5000 },
    perContactPerDay:   { type: Number, default: 1, min: 1, max: 3 },
    perContactPerMonth: { type: Number, default: 4, min: 1, max: 10 },
    requirePhoneCheck:  { type: Boolean, default: true },   // counter must enter the customer's last 4 phone digits to redeem
    maxReminders:       { type: Number, default: 2, min: 0, max: 2 },
    updatedBy:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

followupConfigSchema.index({ restaurant: 1, key: 1 }, { unique: true });

followupConfigSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('FollowupConfig', followupConfigSchema);
