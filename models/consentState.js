const mongoose = require('mongoose');

// Current consent per restaurant, phone (hash) and channel. Derived: written together with the
// ConsentEvent that caused it.
const consentStateSchema = new mongoose.Schema({
    restaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true },
    phoneHash:  { type: String, required: true },
    channel:    { type: String, enum: ['whatsapp', 'sms'], required: true },
    status:     { type: String, enum: ['granted', 'withdrawn'], required: true },
    source:     { type: String, default: '' },
    since:      { type: Date, default: Date.now },
}, { timestamps: true });

consentStateSchema.index({ restaurant: 1, phoneHash: 1, channel: 1 }, { unique: true });

consentStateSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('ConsentState', consentStateSchema);
