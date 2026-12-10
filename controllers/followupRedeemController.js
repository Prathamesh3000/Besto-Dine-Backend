'use strict';

/**
 * Customer Follow-up slice 1c: counter redemption. Look a code up (never consumes it), redeem it with the
 * guest count and a table / bill note, list redemptions. Lookup is rate limited per staff user, IP and restaurant
 * (services/followupRedeem.js). Phone numbers are never read, logged or returned here.
 */
const FollowupVoucher = require('../models/followupVoucher');
const FollowupOffer = require('../models/followupOffer');
const FollowupContact = require('../models/followupContact');
const FollowupConfig = require('../models/followupConfig');
const User = require('../models/user');
const asyncHandler = require('../utils/asyncHandler');
const { tenantId } = require('../utils/tenantScope');
const { isPlainId, toIdString } = require('../utils/tenantRefs');
const { safeTz } = require('../utils/businessDate');
const { normalizeCode, formatCode } = require('../utils/followupVoucherCode');
const R = require('../services/followupRedeem');
const { recordTenantAudit } = require('../services/tenantAuditService');

const STATUSES = ['issued', 'redeemed', 'void', 'expired'];
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (res, status, code, message, extra = {}) => res.status(status).json({ success: false, code, message, ...extra });
const tzOf = (req) => safeTz(req.restaurant && req.restaurant.timezone);

const h = (fn, msg) => asyncHandler(async (req, res) => {
    if (!tenantId(req)) return fail(res, 400, 'NO_RESTAURANT', 'No restaurant selected');
    try {
        return await fn(req, res);
    } catch (e) {
        if (e && e.name === 'RedeemError') {
            if (e.status === 429) res.set('Retry-After', String(e.extra.retryAfterSeconds));
            return fail(res, e.status, e.code, e.message, e.extra);
        }
        throw e;
    }
}, msg);

const userName = async (restaurant, id) => {
    if (!id) return null;
    const u = await User.findOne({ _id: id, restaurant: restaurant }).select('name').lean();
    return u || { name: '' };
};

// Identity check is on unless the restaurant switched it off in the follow-up config.
const phoneCheckOn = async (restaurant) => {
    const cfg = await FollowupConfig.findOne({ restaurant: restaurant, key: 'main' }).select('requirePhoneCheck').lean();
    return !cfg || cfg.requirePhoneCheck !== false;
};

async function fullJson(restaurant, voucher, tz, forcedState) {
    const { offer, contact } = await R.loadContext(restaurant, voucher);
    if (!offer) throw R.NOT_FOUND();
    const state = forcedState || R.evaluate(voucher, offer, R.todayIn(tz));
    const [redeemedBefore, lastDigitsRequired] = await Promise.all([
        FollowupVoucher.countDocuments({ restaurant: restaurant, contact: voucher.contact, status: 'redeemed' }),
        phoneCheckOn(restaurant),
    ]);
    return { json: R.voucherJson(voucher, offer, contact, state, await userName(restaurant, voucher.redeemedBy), { redeemedBefore, lastDigitsRequired }), offer, state };
}

// @route POST /api/v1/followup/vouchers/lookup
exports.lookup = h(async (req, res) => {
    const restaurant = tenantId(req);
    const userId = req.user._id;
    const caller = { user: userId, ip: req.ip };
    await R.checkLookupAllowed(restaurant, caller);
    const code = normalizeCode(isObj(req.body) ? req.body.code : undefined);
    const voucher = code ? await FollowupVoucher.findOne({ restaurant: restaurant, code }).lean() : null;
    if (!voucher) {
        await R.recordMiss(restaurant, caller);
        throw R.NOT_FOUND();
    }
    const { json } = await fullJson(restaurant, voucher, tzOf(req));
    res.status(200).json({ success: true, voucher: json });
}, 'Failed to look up the code');

function parseRedeemBody(body) {
    const b = isObj(body) ? body : {};
    const g = b.guests;
    if (typeof g !== 'number' || !Number.isInteger(g) || g < 1 || g > 500) throw new R.RedeemError(400, 'INVALID_GUESTS', 'Guests must be a whole number from 1 to 500');
    let note = '';
    if (b.note !== undefined && b.note !== null) {
        if (typeof b.note !== 'string') throw new R.RedeemError(400, 'INVALID_NOTE', 'The note must be text');
        note = b.note.trim();
        if (note.length > 120) throw new R.RedeemError(400, 'INVALID_NOTE', 'The note is too long (120 characters at most)');
    }
    let phoneLast4 = '';
    if (b.phoneLast4 !== undefined && b.phoneLast4 !== null) {
        if (typeof b.phoneLast4 !== 'string' || !/^\d{4}$/.test(b.phoneLast4.trim())) throw new R.RedeemError(400, 'INVALID_PHONE_CHECK', 'Enter the last 4 digits of the mobile number');
        phoneLast4 = b.phoneLast4.trim();
    }
    return { guests: g, note, phoneLast4 };
}

// @route POST /api/v1/followup/vouchers/:id/redeem
exports.redeem = h(async (req, res) => {
    const restaurant = tenantId(req);
    const tz = tzOf(req);
    if (!isPlainId(req.params.id)) {
        await R.recordMiss(restaurant, { user: req.user._id, ip: req.ip });
        throw new R.RedeemError(400, 'INVALID_ID', 'Invalid voucher id');
    }
    const id = toIdString(req.params.id);
    const voucher = await FollowupVoucher.findOne({ _id: id, restaurant: restaurant }).lean();
    if (!voucher) {
        await R.recordMiss(restaurant, { user: req.user._id, ip: req.ip });
        throw R.NOT_FOUND();
    }
    const { guests, note, phoneLast4 } = parseRedeemBody(req.body);
    const { offer, contact } = await R.loadContext(restaurant, voucher);
    if (!offer) throw R.NOT_FOUND();

    const refuse = async (v) => {
        const state = R.evaluate(v, offer, R.todayIn(tz));
        if (state === 'redeemable') return;
        const r = R.refusalFor(state, offer);
        const extra = {};
        if (state === 'redeemed') {
            extra.redeemedAt = v.redeemedAt || null;
            extra.redeemedBy = v.redeemedBy ? { name: ((await userName(restaurant, v.redeemedBy)) || {}).name || '' } : null;
        }
        throw new R.RedeemError(409, r.code, r.message, extra);
    };
    await refuse(voucher);
    const min = (offer.terms && offer.terms.minGuests) || 0;
    if (guests < min) throw new R.RedeemError(409, 'MIN_GUESTS', `This offer needs at least ${min} guest${min === 1 ? '' : 's'}`);

    // Customer-specific: the code only works for the person it was issued to. The counter asks them for the
    // last 4 digits of their mobile; wrong guesses count against the same lookup rate limit as unknown codes.
    if (await phoneCheckOn(restaurant)) {
        if (!phoneLast4) throw new R.RedeemError(400, 'PHONE_CHECK_REQUIRED', 'Ask the customer for the last 4 digits of their mobile number');
        const last4 = String((contact && contact.phoneKey) || '').slice(-4);
        if (!last4 || phoneLast4 !== last4) {
            await R.recordMiss(restaurant, { user: req.user._id, ip: req.ip });
            throw new R.RedeemError(403, 'PHONE_MISMATCH', 'Those digits do not match this customer. This offer is only for the customer it was sent to');
        }
    }

    // One atomic write: only one of two concurrent staff flips status issued -> redeemed.
    const won = await FollowupVoucher.findOneAndUpdate(
        { _id: id, restaurant: restaurant, status: 'issued' },
        { $set: { status: 'redeemed', redeemedAt: new Date(Date.now()), redeemedBy: req.user._id, guests, billRef: note } },
        { returnDocument: 'after' },
    ).lean();
    if (!won) {
        const now = await FollowupVoucher.findOne({ _id: id, restaurant: restaurant }).lean();
        if (!now) throw R.NOT_FOUND();
        await refuse(now);
        throw new R.RedeemError(409, 'ALREADY_REDEEMED', 'This code has already been used');
    }
    await recordTenantAudit(req, {
        action: 'followup.voucher_redeemed', entityType: 'followup_voucher', entityId: String(won._id),
        summary: `Voucher for "${offer.title}" redeemed for ${guests} guest${guests === 1 ? '' : 's'}`,
    });
    res.status(200).json({
        success: true,
        voucher: R.voucherJson(won, offer, contact, 'redeemed', { name: req.user.name || '' }),
    });
}, 'Failed to redeem the code');

// @route POST /api/v1/followup/vouchers/:id/void   (tenant owner only)
// Undoes a redemption: the SAME voucher (same code, same unique key) is redeemable again. The redemption it
// undid is kept in redemptionHistory; the customer's one-use rule is unchanged because no voucher is created.
exports.voidRedemption = h(async (req, res) => {
    const restaurant = tenantId(req);
    if (!isPlainId(req.params.id)) return fail(res, 400, 'INVALID_ID', 'Invalid voucher id');
    const id = toIdString(req.params.id);
    const raw = isObj(req.body) ? req.body.reason : undefined;
    const reason = typeof raw === 'string' ? raw.trim() : '';
    if (reason.length < 3) return fail(res, 400, 'REASON_REQUIRED', 'Please give a reason (at least 3 characters)');
    if (reason.length > 200) return fail(res, 400, 'INVALID_REASON', 'The reason is too long (200 characters at most)');
    const existing = await FollowupVoucher.findOne({ _id: id, restaurant: restaurant }).lean();
    if (!existing) return fail(res, 404, 'VOUCHER_NOT_FOUND', 'We could not find that code');

    // One atomic write: only a voucher that is redeemed RIGHT NOW is reopened, so two voids (or a void and a
    // redeem) can never both act on the same redemption.
    const now = new Date(Date.now());
    const before = await FollowupVoucher.findOneAndUpdate(
        { _id: id, restaurant: restaurant, status: 'redeemed' },
        {
            $set: { status: 'issued', redeemedAt: null, redeemedBy: null, guests: null, billRef: '' },
            $inc: { redemptionsVoided: 1 },
        },
        { returnDocument: 'before' },
    ).lean();
    const reopened = before ? await FollowupVoucher.findOneAndUpdate(
        { _id: id, restaurant: restaurant },
        // Keep what was undone. Only this one winner of the atomic write above gets here, and it touches nothing a
        // concurrent redeem sets, so a redeem that slips in right after the void stays correct.
        { $push: { redemptionHistory: {
            redeemedAt: before.redeemedAt, redeemedBy: before.redeemedBy, guests: before.guests, note: before.billRef || '',
            voidedAt: now, voidedBy: req.user._id, reason,
        } } },
        { returnDocument: 'after' },
    ).lean() : null;
    if (!reopened) return fail(res, 409, 'NOT_REDEEMED', 'This code is not currently redeemed');

    const { json, offer } = await fullJson(restaurant, reopened, tzOf(req));
    await recordTenantAudit(req, {
        action: 'followup.redemption_voided', entityType: 'followup_voucher', entityId: String(reopened._id),
        summary: `Redemption of "${offer.title}" voided: ${reason}`.slice(0, 300),
    });
    res.status(200).json({ success: true, voucher: json });
}, 'Failed to void the redemption');

const intParam = (v, def, min, max) => {
    if (v === undefined || v === '') return def;
    const n = Number(v);
    return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : def;
};

// @route GET /api/v1/followup/vouchers
exports.list = h(async (req, res) => {
    const restaurant = tenantId(req);
    const q = req.query;
    const filter = { restaurant: restaurant };
    if (q.status !== undefined && q.status !== '') {
        if (typeof q.status !== 'string' || !STATUSES.includes(q.status)) return fail(res, 400, 'INVALID_STATUS', 'Unknown status');
        filter.status = q.status;
    }
    if (q.offer !== undefined && q.offer !== '') {
        if (!isPlainId(q.offer)) return fail(res, 400, 'INVALID_ID', 'Invalid offer id');
        filter.offer = toIdString(q.offer);
    }
    const page = intParam(q.page, 1, 1, 100000);
    const limit = intParam(q.limit, 25, 1, 100);
    const sort = filter.status === 'redeemed' ? { redeemedAt: -1, _id: -1 } : { issuedAt: -1, _id: -1 };
    const [rows, total] = await Promise.all([
        FollowupVoucher.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean(),
        FollowupVoucher.countDocuments(filter),
    ]);
    const ids = (k) => [...new Set(rows.map((r) => r[k]).filter(Boolean).map(String))];
    const [offers, contacts, users] = await Promise.all([
        FollowupOffer.find({ restaurant: restaurant, _id: { $in: ids('offer') } }).select('title').lean(),
        FollowupContact.find({ restaurant: restaurant, _id: { $in: ids('contact') } }).select('name').lean(),
        User.find({ restaurant: restaurant, _id: { $in: ids('redeemedBy') } }).select('name').lean(),
    ]);
    const om = new Map(offers.map((o) => [String(o._id), o]));
    const cm = new Map(contacts.map((c) => [String(c._id), c]));
    const um = new Map(users.map((u) => [String(u._id), u]));
    const items = rows.map((v) => ({
        id: String(v._id), code: formatCode(v.code), offerId: String(v.offer),
        offerTitle: (om.get(String(v.offer)) || {}).title || '', customerFirstName: R.firstName(cm.get(String(v.contact))),
        status: v.status, issuedAt: v.issuedAt, redeemedAt: v.redeemedAt || null,
        redeemedByName: v.redeemedBy ? ((um.get(String(v.redeemedBy)) || {}).name || '') : null,
        guests: v.guests == null ? null : v.guests, note: v.billRef || null, redemptionsVoided: v.redemptionsVoided || 0,
    }));
    res.status(200).json({ success: true, items, total, page, limit });
}, 'Failed to list vouchers');
