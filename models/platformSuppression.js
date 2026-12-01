const mongoose = require('mongoose');

// Platform-wide STOP (a reply to a shared sender number, owner decision D4). Platform-global: no
// restaurant, no tenant plugin. Holds only a phone hash and why, never a name or a phone number.
// Scope is configurable (config.followup.stopReplyScope) pending legal review.
const platformSuppressionSchema = new mongoose.Schema({
    phoneHash: { type: String, required: true, unique: true },
    reason:    { type: String, enum: ['stop', 'complaint', 'admin'], default: 'stop' },
    source:    { type: String, default: '' },
    at:        { type: Date, default: Date.now },
}, { timestamps: false });

module.exports = mongoose.model('PlatformSuppression', platformSuppressionSchema);
