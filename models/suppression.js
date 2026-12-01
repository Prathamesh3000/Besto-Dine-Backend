const mongoose = require('mongoose');

// A number that must not be messaged by this restaurant (STOP, withdrawal, complaint, admin). Stores
// only the phone hash. Kept indefinitely. While a row exists nothing is sent, whatever ConsentState
// says. Lifting it needs a new customer-originated opt-in (staff entries cannot).
const suppressionSchema = new mongoose.Schema({
    restaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true },
    phoneHash:  { type: String, required: true },
    reason:     { type: String, enum: ['stop', 'withdrawn', 'complaint', 'admin'], required: true },
    source:     { type: String, default: '' },
    at:         { type: Date, default: Date.now },
}, { timestamps: false });

suppressionSchema.index({ restaurant: 1, phoneHash: 1 }, { unique: true });

suppressionSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('Suppression', suppressionSchema);
