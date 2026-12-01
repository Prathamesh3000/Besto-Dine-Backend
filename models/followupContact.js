const mongoose = require('mongoose');

// One person (by phone) that a restaurant may follow up with. Created when consent is first recorded
// or when staff add a customer. Holds the only readable copy of the phone in the follow-up module and
// the per-restaurant birthday / anniversary (month and day only, never a year). User.dob and
// User.anniversary are never read. The dates are cleared when consent is withdrawn.
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const monthValidator = { validator: (v) => v === null || v === undefined || (Number.isInteger(v) && v >= 1 && v <= 12), message: 'month must be 1-12' };
const dayValidator = { validator: (v) => v === null || v === undefined || (Number.isInteger(v) && v >= 1 && v <= 31), message: 'day must be 1-31' };

const followupContactSchema = new mongoose.Schema({
    restaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true, index: true },
    phoneKey:   { type: String, required: true, match: /^\+91[6-9]\d{9}$/ },
    phoneHash:  { type: String, required: true },
    name:       { type: String, trim: true, maxlength: 100, default: '' },
    user:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    source:     { type: String, enum: ['crm', 'staff', 'checkout', 'signup', 'profile'], default: 'staff' },
    birthdayMonth:    { type: Number, default: null, validate: monthValidator },
    birthdayDay:      { type: Number, default: null, validate: dayValidator },
    anniversaryMonth: { type: Number, default: null, validate: monthValidator },
    anniversaryDay:   { type: Number, default: null, validate: dayValidator },
}, { timestamps: true });

followupContactSchema.pre('validate', function () {
    for (const [m, d] of [['birthdayMonth', 'birthdayDay'], ['anniversaryMonth', 'anniversaryDay']]) {
        const hasM = this[m] !== null && this[m] !== undefined;
        const hasD = this[d] !== null && this[d] !== undefined;
        if (hasM !== hasD) this.invalidate(m, 'month and day must be set together');
        else if (hasM && this[d] > DAYS_IN_MONTH[this[m] - 1]) this.invalidate(d, 'day does not exist in that month');
    }
});

followupContactSchema.index({ restaurant: 1, phoneKey: 1 }, { unique: true });
followupContactSchema.index({ restaurant: 1, phoneHash: 1 });
followupContactSchema.index({ restaurant: 1, user: 1 });

followupContactSchema.plugin(require('../utils/tenantScopePlugin'));

module.exports = mongoose.model('FollowupContact', followupContactSchema);
