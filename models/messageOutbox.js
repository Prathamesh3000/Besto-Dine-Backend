const mongoose = require('mongoose');

// The send log. One row per message to one customer: the first send of an offer (reminderNumber 0) or a
// reminder (1 or 2). NO phone number and NO message body is stored: the number is read from
// FollowupContact when the link is opened, the body is rendered at that moment.
//   dedupeKey = `offer:{offerId}:{phoneHash}:{reminderNumber}`, unique per restaurant, so a customer
//   gets at most one row per (offer, reminder number) even under parallel requests.
// Channels: 'whatsapp_link' (owner taps a wa.me link; the platform sends nothing) and 'mock' (in-process
// provider, worker-sent, no network). 'whatsapp' is the restaurant's own WhatsApp Business Cloud API (statuses come from Meta's webhook); 'sms' is a placeholder.
const messageOutboxSchema = new mongoose.Schema({
    restaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    // Automation rows (kind 'automation') may carry no offer / voucher: the first_visit thank-you has none.
    offer:      { type: mongoose.Schema.Types.ObjectId, ref: 'FollowupOffer', default: null, required: function () { return this.kind !== 'automation'; } },
    voucher:    { type: mongoose.Schema.Types.ObjectId, ref: 'FollowupVoucher', default: null, required: function () { return this.kind !== 'automation'; } },
    contact:    { type: mongoose.Schema.Types.ObjectId, ref: 'FollowupContact', required: true },
    phoneHash:  { type: String, required: true },
    phoneMasked:{ type: String, required: true },
    channel:    { type: String, enum: ['whatsapp_link', 'mock', 'whatsapp', 'sms'], default: 'whatsapp_link' },
    kind:       { type: String, enum: ['send', 'reminder', 'automation'], default: 'send' },
    automationType: { type: String, enum: ['birthday', 'anniversary', 'inactive', 'code_expiry', 'first_visit', null], default: null },
    reminderNumber: { type: Number, default: 0, min: 0, max: 2 },
    templateKey:{ type: String, enum: ['offer', 'reminder', 'automation_birthday', 'automation_anniversary', 'automation_inactive', 'automation_code_expiry', 'automation_first_visit'], default: 'offer' },
    dedupeKey:  { type: String, required: true },
    status:     { type: String, enum: ['pending', 'claimed', 'ready', 'opened', 'sent', 'delivered', 'read', 'cancelled', 'skipped', 'failed'], default: 'ready' },
    // Provider (mock) channel only, written by services/followupWorker.js: lease + retry bookkeeping.
    attempts:   { type: Number, default: 0, min: 0 },
    nextAttemptAt: { type: Date, default: null },
    claimedUntil:  { type: Date, default: null },
    providerMessageId: { type: String, default: '' },
    costUnits:  { type: Number, default: 0, min: 0 },
    errorCode:  { type: String, default: '' },
    skipReason: { type: String, default: '' },
    openedAt:   { type: Date, default: null },
    sentAt:     { type: Date, default: null },
    providerStatusAt: { type: Date, default: null },    // last status change reported by the provider's webhook
    createdBy:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    openedBy:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

messageOutboxSchema.index({ restaurant: 1, dedupeKey: 1 }, { unique: true });
messageOutboxSchema.index({ restaurant: 1, status: 1, nextAttemptAt: 1 });
// Worker scan (system scope): due pending rows and stale claims.
messageOutboxSchema.index({ status: 1, nextAttemptAt: 1 });
messageOutboxSchema.index({ restaurant: 1, status: 1, createdAt: -1 });
messageOutboxSchema.index({ restaurant: 1, offer: 1, createdAt: -1 });
messageOutboxSchema.index({ restaurant: 1, phoneHash: 1, openedAt: -1 });
// Rows expire 90 days after creation (log retention).
messageOutboxSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

messageOutboxSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('MessageOutbox', messageOutboxSchema);
