'use strict';

/**
 * Customer Follow-up slice 3: GET /followup/my-offers. A logged-in customer sees their OWN unredeemed codes in
 * THIS restaurant (matched by the hash of their own mobile) for offers that are active and inside their dates.
 * Never another customer's codes, never another restaurant's, never a phone number.
 */
const User = require('../models/user');
const FollowupContact = require('../models/followupContact');
const FollowupVoucher = require('../models/followupVoucher');
const FollowupOffer = require('../models/followupOffer');
const logger = require('../utils/logger');
const { FollowupError, toPhoneKey, phoneHash } = require('../utils/followupPhone');
const { safeTz, businessDateOf } = require('../utils/businessDate');
const { formatCode } = require('../utils/followupVoucherCode');
const consent = require('../services/followupConsent');
const { followupAvailable } = require('./followupConsentController');

// @route GET /api/v1/followup/my-offers
exports.myOffers = async (req, res) => {
    try {
        if (!req.user || req.user.role !== 'customer') {
            return res.status(403).json({ success: false, message: 'Only customers can view their own offers' });
        }
        if (!followupAvailable(req.restaurant)) return res.status(404).json({ success: false, code: 'FOLLOWUP_UNAVAILABLE', message: 'Not available' });
        const restaurant = req.restaurant._id;
        const mobile = (await User.findById(req.user._id).select('mobile').lean())?.mobile;
        const phoneKey = toPhoneKey(mobile);
        if (!phoneKey) return res.status(200).json({ success: true, offers: [] });
        const hash = phoneHash(phoneKey);   // throws FOLLOWUP_NOT_CONFIGURED (503) when the server has no secret

        // Withdrawn / suppressed / erased customers get nothing (no contact row, or STOP / withdrawal on record).
        const [contact, states] = await Promise.all([
            FollowupContact.findOne({ restaurant: restaurant, phoneKey }).select('_id').lean(),
            consent.getConsentStates(restaurant, [hash]),
        ]);
        const status = states.get(hash).status;
        if (!contact || status === 'suppressed' || status === 'withdrawn') return res.status(200).json({ success: true, offers: [] });

        const vouchers = await FollowupVoucher.find({ restaurant: restaurant, phoneHash: hash, status: 'issued' }).sort({ issuedAt: -1 }).limit(200).lean();
        if (!vouchers.length) return res.status(200).json({ success: true, offers: [] });
        const today = businessDateOf(new Date(Date.now()), safeTz(req.restaurant.timezone));
        const offers = await FollowupOffer.find({
            restaurant: restaurant, _id: { $in: vouchers.map((v) => v.offer) },
            status: 'active', validFrom: { $lte: today }, validTo: { $gte: today },
        }).lean();
        const byId = new Map(offers.map((o) => [String(o._id), o]));

        const out = [];
        for (const v of vouchers) {
            const o = byId.get(String(v.offer));
            if (!o) continue;
            const t = o.terms || {};
            out.push({
                voucherId: String(v._id), code: formatCode(v.code), title: o.title, description: o.description || '',
                validFrom: o.validFrom, validTo: o.validTo,
                terms: { minGuests: t.minGuests || 0, daysOfWeek: t.daysOfWeek || [], note: t.note || '' },
                restaurantName: req.restaurant.name,
            });
        }
        return res.status(200).json({ success: true, offers: out });
    } catch (err) {
        if (err instanceof FollowupError) return res.status(err.status || 400).json({ success: false, code: err.code, message: err.message });
        logger.error('Follow-up my-offers error', { error: err && err.message });
        return res.status(500).json({ success: false, message: 'Something went wrong' });
    }
};
