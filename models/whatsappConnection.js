const mongoose = require('mongoose');

// One per restaurant: the restaurant's OWN WhatsApp Business Cloud API connection (Meta). The access token and
// app secret are stored AES-256-GCM encrypted (utils/followupCrypto.js), `select: false`, and never leave the
// server. `hookToken` is `<restaurantId>-<random hex>`: it is the path segment of the public webhook URL, so the
// webhook can find its restaurant without a tenant context (the id prefix) and check the random part against the
// stored value. The URL alone proves nothing: every POST is also verified with the app secret signature.
const whatsappConnectionSchema = new mongoose.Schema({
    restaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true },
    key:        { type: String, enum: ['main'], default: 'main' },
    phoneNumberId: { type: String, required: true, trim: true, maxlength: 40 },
    wabaId:        { type: String, required: true, trim: true, maxlength: 40 },
    accessTokenEnc: { type: String, default: '', select: false },
    appSecretEnc:   { type: String, default: '', select: false },
    hookToken:      { type: String, default: '', select: false },
    displayPhoneNumber: { type: String, default: '' },
    verifiedName:       { type: String, default: '' },
    qualityRating:      { type: String, default: '' },
    status:        { type: String, enum: ['connected', 'error', 'unverified'], default: 'unverified' },
    statusMessage: { type: String, default: '', maxlength: 300 },
    lastCheckedAt: { type: Date, default: null },
    tokenLast4:    { type: String, default: '' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

whatsappConnectionSchema.index({ restaurant: 1, key: 1 }, { unique: true });

whatsappConnectionSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('WhatsappConnection', whatsappConnectionSchema);
