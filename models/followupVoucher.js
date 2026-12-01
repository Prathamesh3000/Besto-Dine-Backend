const mongoose = require('mongoose');

// The per-customer code for one offer. Unique per (restaurant, offer, phone hash): that is the
// one-code-per-customer rule, the one-use rule and the send idempotency key. A reminder reuses the
// same voucher and code (reminderCount, at most 2). Redemption fields are filled by the redeem slice.
const followupVoucherSchema = new mongoose.Schema({
    restaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    offer:      { type: mongoose.Schema.Types.ObjectId, ref: 'FollowupOffer', required: true },
    contact:    { type: mongoose.Schema.Types.ObjectId, ref: 'FollowupContact', required: true },
    phoneHash:  { type: String, required: true },
    code:       { type: String, required: true, match: /^[A-HJ-NP-Z2-9]{8}$/ },   // stored without the dash
    status:     { type: String, enum: ['issued', 'redeemed', 'expired', 'void'], default: 'issued' },
    issuedAt:   { type: Date, default: Date.now },
    reminderCount:  { type: Number, default: 0, min: 0, max: 2 },
    lastReminderAt: { type: Date, default: null },
    redeemedAt: { type: Date, default: null },
    redeemedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    guests:     { type: Number, default: null },
    billRef:    { type: String, trim: true, maxlength: 120, default: '' },   // the table or bill note typed at the counter
    billAmount: { type: Number, default: null },
    // Owner "void redemption": each void moves the redemption it undid here, then the voucher is 'issued' again.
    // The same voucher (same code, same unique key) is reused; it is never replaced by a second code.
    redemptionHistory: [{
        _id: false,
        redeemedAt: Date, redeemedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        guests: Number, note: { type: String, maxlength: 120, default: '' },
        voidedAt: Date, voidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        reason: { type: String, maxlength: 200 },
    }],
    redemptionsVoided: { type: Number, default: 0, min: 0 },
}, { timestamps: true });

followupVoucherSchema.index({ restaurant: 1, offer: 1, phoneHash: 1 }, { unique: true });
followupVoucherSchema.index({ restaurant: 1, code: 1 }, { unique: true });
followupVoucherSchema.index({ restaurant: 1, offer: 1, status: 1 });

followupVoucherSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('FollowupVoucher', followupVoucherSchema);
