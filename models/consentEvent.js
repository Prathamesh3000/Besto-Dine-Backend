const mongoose = require('mongoose');

// Append-only evidence of a consent decision, per restaurant and phone (hash). `text` is the wording
// the server holds for `textVersion` at the time (never client-supplied). Never updated or deleted
// through the application: the hooks below refuse it.
const consentEventSchema = new mongoose.Schema({
    restaurant:  { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true },
    phoneHash:   { type: String, required: true },
    channel:     { type: String, enum: ['whatsapp', 'sms'], required: true },
    action:      { type: String, enum: ['granted', 'withdrawn'], required: true },
    source:      { type: String, enum: ['signup', 'profile', 'takeaway_checkout', 'staff_entry', 'stop_reply', 'staff_removed'], required: true },
    textVersion: { type: String, default: '' },
    text:        { type: String, default: '' },
    user:        { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    enteredBy:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    ip:          { type: String, default: '' },
    userAgent:   { type: String, default: '', maxlength: 300 },
    at:          { type: Date, default: Date.now },
}, { timestamps: false });

consentEventSchema.index({ restaurant: 1, phoneHash: 1, at: -1 });

const refuse = function () { throw new Error('ConsentEvent is append-only'); };
['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete']
    .forEach((op) => consentEventSchema.pre(op, refuse));

consentEventSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('ConsentEvent', consentEventSchema);
