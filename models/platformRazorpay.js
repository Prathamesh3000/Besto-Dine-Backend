const mongoose = require('mongoose');

// The PLATFORM's own Razorpay account, set by the super admin, used to collect restaurant subscription
// payments. One document (key 'main'). Platform-global: it holds no tenant data. Secrets are encrypted
// (utils/followupCrypto) and never selected by default.
const platformRazorpaySchema = new mongoose.Schema({
    key:              { type: String, required: true, default: 'main', unique: true },
    keyId:            { type: String, required: true, trim: true, maxlength: 60 },
    keySecretEnc:     { type: String, required: true, select: false },
    secretLast4:      { type: String, default: '' },
    webhookSecretEnc: { type: String, default: '', select: false },
    updatedBy:        { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

module.exports = mongoose.model('PlatformRazorpay', platformRazorpaySchema);
