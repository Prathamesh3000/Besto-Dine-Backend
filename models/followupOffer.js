const mongoose = require('mongoose');
const { isValidYmd } = require('../utils/businessDate');

// A non-monetary offer a restaurant sends to customers who opted in (free dessert for couples on an
// anniversary, free decoration for group birthdays). Coupons are untouched. Dates are calendar dates
// ('YYYY-MM-DD') read in Restaurant.timezone; the offer is valid through the whole of validTo.
const followupOfferSchema = new mongoose.Schema({
    restaurant:  { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    title:       { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 1000, default: '' },
    occasion:    { type: String, enum: ['birthday', 'anniversary', 'general', 'winback'], default: 'general' },
    validFrom:   { type: String, required: true, validate: { validator: isValidYmd, message: 'validFrom must be YYYY-MM-DD' } },
    validTo:     { type: String, required: true, validate: { validator: isValidYmd, message: 'validTo must be YYYY-MM-DD' } },
    terms: {
        minGuests:  { type: Number, min: 0, max: 500, default: 0 },
        daysOfWeek: { type: [Number], default: [] },          // 0 = Sunday .. 6 = Saturday; empty = every day
        note:       { type: String, trim: true, maxlength: 500, default: '' },
    },
    status:      { type: String, enum: ['draft', 'active', 'paused', 'archived'], default: 'draft' },
    createdBy:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

followupOfferSchema.pre('validate', function () {
    if (this.validFrom && this.validTo && this.validTo < this.validFrom) this.invalidate('validTo', 'validTo cannot be before validFrom');
    const days = this.terms && this.terms.daysOfWeek;
    if (Array.isArray(days) && (days.some((d) => !Number.isInteger(d) || d < 0 || d > 6) || new Set(days).size !== days.length)) {
        this.invalidate('terms.daysOfWeek', 'daysOfWeek must be unique numbers 0-6');
    }
});

followupOfferSchema.index({ restaurant: 1, status: 1, createdAt: -1 });

followupOfferSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('FollowupOffer', followupOfferSchema);
