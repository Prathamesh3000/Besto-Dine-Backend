const mongoose = require('mongoose');

// A restaurant's edited copy of a message template. Built-in defaults live in utils/followupTemplates.js
// and are used when no row exists. Only the placeholders {name} {offer} {code} {valid_till} {restaurant}
// are allowed, and the body must contain {code} and a STOP opt-out line (checked on save).
const messageTemplateSchema = new mongoose.Schema({
    restaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    key:        { type: String, enum: ['offer', 'reminder'], required: true },
    channel:    { type: String, enum: ['whatsapp', 'sms'], default: 'whatsapp' },
    language:   { type: String, default: 'en', maxlength: 8 },
    body:       { type: String, required: true, trim: true, maxlength: 1000 },
    category:   { type: String, enum: ['marketing'], default: 'marketing' },
    providerTemplateId: { type: String, default: '' },     // empty until a real provider exists (not integrated)
    providerStatus:     { type: String, default: '' },
    updatedBy:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

messageTemplateSchema.index({ restaurant: 1, key: 1, channel: 1, language: 1 }, { unique: true });

messageTemplateSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('MessageTemplate', messageTemplateSchema);
