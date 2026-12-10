'use strict';

/**
 * Customer Follow-up slice 1c: counter redemption (voucher state evaluation, JSON shape, lookup rate limit).
 *
 * LOOKUP RATE LIMIT (DB backed via models/followupLookupGuard), counted at three scopes inside one restaurant:
 *   per staff user (30 lookups/min, 8 misses), per caller IP (60 / 24) and restaurant-wide (120 / 60). The IP and
 *   restaurant limits are higher because several staff share the till's wifi. A call is refused when ANY scope is
 *   over its per-minute budget or locked.
 *   - at most N lookups per calendar minute per scope
 *   - a scope's miss threshold (unknown / malformed / other-tenant code, or a redeem of a malformed or
 *     unknown id) inside any LIMITS.missWindowMinutes (10) minute stretch locks lookups for
 *     LIMITS.lockMinutes (15) minutes; while locked even a valid code is refused (429 LOOKUP_RATE_LIMITED)
 *   - a successful lookup never resets the miss count
 * Redeem itself is not rate limited (voucher ids are unguessable).
 * Thresholds are only changeable through the test-only setter __setLimitsForTest.
 */
const crypto = require('crypto');
const FollowupVoucher = require('../models/followupVoucher');
const FollowupOffer = require('../models/followupOffer');
const FollowupContact = require('../models/followupContact');
const FollowupLookupGuard = require('../models/followupLookupGuard');
const { formatCode } = require('../utils/followupVoucherCode');
const { businessDateOf } = require('../utils/businessDate');

const MINUTE = 60 * 1000;
const DEFAULT_LIMITS = Object.freeze({
    lookupsPerMinute: 30, missesToLock: 8,                                  // per staff user
    ipLookupsPerMinute: 60, ipMissesToLock: 24,                             // per caller IP (a till's wifi is shared by several staff)
    restaurantLookupsPerMinute: 120, restaurantMissesToLock: 60,            // whole restaurant ceiling
    missWindowMinutes: 10, lockMinutes: 15,
});
let LIMITS = { ...DEFAULT_LIMITS };
/** Test-only: override thresholds; call with no argument to restore the defaults. */
function __setLimitsForTest(over) { LIMITS = { ...DEFAULT_LIMITS, ...(over || {}) }; }
const getLimits = () => ({ ...LIMITS });

class RedeemError extends Error {
    constructor(status, code, message, extra = {}) { super(message); this.name = 'RedeemError'; this.status = status; this.code = code; this.extra = extra; }
}

const NOT_FOUND = () => new RedeemError(404, 'VOUCHER_NOT_FOUND', 'We could not find that code');

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const REFUSALS = {
    redeemed: ['ALREADY_REDEEMED', 'This code has already been used'],
    void: ['VOUCHER_VOID', 'This code has been cancelled'],
    offer_archived: ['OFFER_ARCHIVED', 'This offer has been archived and can no longer be redeemed'],
    offer_paused: ['OFFER_PAUSED', 'This offer is paused right now'],
    offer_draft: ['OFFER_DRAFT', 'This offer is not live yet'],
    expired: ['OFFER_EXPIRED', 'This offer has expired'],
    not_started: ['OFFER_NOT_STARTED', 'This offer has not started yet'],
    wrong_day: ['WRONG_DAY', 'This offer is not valid today'],
};

const weekdayOf = (ymd) => new Date(`${ymd}T00:00:00Z`).getUTCDay();

/** The voucher's redeemability, evaluated in the documented order. `today` = YYYY-MM-DD in the restaurant tz. */
function evaluate(voucher, offer, today) {
    if (voucher.status === 'redeemed') return 'redeemed';
    if (voucher.status === 'void') return 'void';
    if (offer.status === 'archived') return 'offer_archived';
    if (offer.status === 'paused') return 'offer_paused';
    if (offer.status === 'draft') return 'offer_draft';
    if (voucher.status === 'expired' || today > offer.validTo) return 'expired';
    if (today < offer.validFrom) return 'not_started';
    const days = (offer.terms && offer.terms.daysOfWeek) || [];
    if (days.length && !days.includes(weekdayOf(today))) return 'wrong_day';
    return 'redeemable';
}

function refusalFor(state, offer) {
    if (state === 'redeemable') return null;
    const [code, message] = REFUSALS[state];
    if (state === 'wrong_day') {
        const days = [...((offer.terms && offer.terms.daysOfWeek) || [])].sort((a, b) => a - b).map((d) => DAY_NAMES[d]);
        return { code, message: `This offer is only valid on ${days.join(', ')}` };
    }
    return { code, message };
}

const todayIn = (tz) => businessDateOf(new Date(Date.now()), tz);

async function loadContext(restaurantId, voucher) {
    const [offer, contact] = await Promise.all([
        FollowupOffer.findOne({ _id: voucher.offer, restaurant: restaurantId }).lean(),
        FollowupContact.findOne({ _id: voucher.contact, restaurant: restaurantId }).select('name phoneKey createdAt').lean(),
    ]);
    return { offer, contact };
}

const firstName = (contact) => {
    const w = contact && typeof contact.name === 'string' ? contact.name.trim().split(/\s+/)[0] : '';
    return w || 'Customer';
};

function voucherJson(voucher, offer, contact, state, redeemer, extras) {
    const terms = offer.terms || {};
    const refusal = refusalFor(state, offer);
    return {
        id: String(voucher._id), code: formatCode(voucher.code), state, canRedeem: state === 'redeemable', refusal,
        offer: {
            id: String(offer._id), title: offer.title, description: offer.description || '', occasion: offer.occasion,
            validFrom: offer.validFrom, validTo: offer.validTo,
            terms: { minGuests: terms.minGuests || 0, daysOfWeek: [...(terms.daysOfWeek || [])], note: terms.note || '' },
        },
        // The phone itself never leaves the server: the counter proves identity by typing the last four digits
        // (checked in the redeem controller), so a code forwarded to someone else is useless to them.
        customer: {
            firstName: firstName(contact),
            name: (contact && typeof contact.name === 'string' && contact.name.trim()) || 'Customer',
            since: (contact && contact.createdAt) || null,
            redeemedBefore: (extras && extras.redeemedBefore) || 0,
            lastDigitsRequired: !extras || extras.lastDigitsRequired !== false,
        },
        issuedAt: voucher.issuedAt, redeemedAt: voucher.redeemedAt || null,
        redeemedBy: voucher.redeemedBy ? { name: (redeemer && redeemer.name) || '' } : null,
        guests: voucher.guests == null ? null : voucher.guests, note: voucher.billRef || null,
        redemptionsVoided: voucher.redemptionsVoided || 0,
    };
}

// ---- rate limit ----
const minuteOf = (ms) => Math.floor(ms / MINUTE);
const limited = (retryAfterSeconds) => new RedeemError(429, 'LOOKUP_RATE_LIMITED',
    'Too many lookups. Please wait a little and try again.', { retryAfterSeconds: Math.max(1, Math.ceil(retryAfterSeconds)) });

const ipSubject = (ip) => crypto.createHash('sha256').update(String(ip || 'unknown')).digest('hex').slice(0, 32);

/**
 * The counters that apply to one call: the staff user, the caller's IP (hashed) and the whole restaurant.
 * Each has its own thresholds; the IP and restaurant ones are higher because staff share one till wifi.
 * `caller` = { user, ip }.
 */
function scopesFor(caller) {
    return [
        { scope: 'user', subject: String(caller.user), lookups: LIMITS.lookupsPerMinute, misses: LIMITS.missesToLock },
        { scope: 'ip', subject: ipSubject(caller.ip), lookups: LIMITS.ipLookupsPerMinute, misses: LIMITS.ipMissesToLock },
        { scope: 'restaurant', subject: '', lookups: LIMITS.restaurantLookupsPerMinute, misses: LIMITS.restaurantMissesToLock },
    ];
}
// Every guard query is written with a literal `restaurant:` key (the tenant audit requires it): `scoped` only adds the rest.
const scoped = (sc, kind, bucket) => ({ scope: sc.scope, subject: sc.subject, kind, bucket });

/** Throws LOOKUP_RATE_LIMITED when the user, the IP or the restaurant is locked or over its per-minute budget; counts this lookup. */
async function checkLookupAllowed(restaurant, caller) {
    const now = Date.now();
    const scopes = scopesFor(caller);
    for (const sc of scopes) {
        const lock = await FollowupLookupGuard.findOne({ restaurant: restaurant, ...scoped(sc, 'lock', 0) }).lean();
        if (lock && lock.until && lock.until.getTime() > now) throw limited((lock.until.getTime() - now) / 1000);
    }
    const bucket = minuteOf(now);
    for (const sc of scopes) {
        const row = await FollowupLookupGuard.findOneAndUpdate(
            { restaurant: restaurant, ...scoped(sc, 'lookup', bucket) },
            { $inc: { n: 1 }, $setOnInsert: { expiresAt: new Date(now + 2 * MINUTE) } },
            { upsert: true, returnDocument: 'after' },
        ).lean();
        if (row.n > sc.lookups) throw limited(((bucket + 1) * MINUTE - now) / 1000);
    }
}

/** Records a miss at every scope; a scope whose misses inside the window reach its threshold locks for lockMinutes. */
async function recordMiss(restaurant, caller) {
    const now = Date.now();
    const bucket = minuteOf(now);
    for (const sc of scopesFor(caller)) {
        await FollowupLookupGuard.findOneAndUpdate(
            { restaurant: restaurant, ...scoped(sc, 'miss', bucket) },
            { $inc: { n: 1 }, $setOnInsert: { expiresAt: new Date(now + (LIMITS.missWindowMinutes + 2) * MINUTE) } },
            { upsert: true, returnDocument: 'after' },
        );
        const rows = await FollowupLookupGuard.find({
            restaurant: restaurant, scope: sc.scope, subject: sc.subject, kind: 'miss', bucket: { $gt: bucket - LIMITS.missWindowMinutes, $lte: bucket },
        }).select('n').lean();
        const misses = rows.reduce((t, r) => t + r.n, 0);
        if (misses >= sc.misses) {
            const until = new Date(now + LIMITS.lockMinutes * MINUTE);
            await FollowupLookupGuard.findOneAndUpdate(
                { restaurant: restaurant, ...scoped(sc, 'lock', 0) },
                { $max: { until }, $setOnInsert: { expiresAt: new Date(until.getTime() + MINUTE) } },
                { upsert: true },
            );
            // keep the TTL beyond the lock end even if the row already existed with an older expiry
            await FollowupLookupGuard.updateOne({ restaurant: restaurant, ...scoped(sc, 'lock', 0) }, { $max: { expiresAt: new Date(until.getTime() + MINUTE) } });
        }
    }
}

module.exports = {
    RedeemError, NOT_FOUND, DEFAULT_LIMITS, getLimits, __setLimitsForTest, DAY_NAMES, REFUSALS,
    evaluate, refusalFor, todayIn, loadContext, firstName, voucherJson, checkLookupAllowed, recordMiss,
};
