'use strict';

/**
 * Customer Follow-up provider-send quota (docs/customer-followup.md sections 3.9 and 4 rule 5, decision D5).
 *
 *   MONTHLY plan quota  limits.messagesPerMonth, PROVIDER sends only (mock / whatsapp / sms). wa.me opens never
 *                       count here. Kept in a month document keyed { restaurant, day: 'YYYY-MM' } (restaurant
 *                       timezone) in MessageUsage; the day documents keep { restaurant, day: 'YYYY-MM-DD' }.
 *   DAILY cap           FollowupConfig.dailyCap, shared by wa.me opens (waLinkOpened) and provider sends
 *                       (providerSent) of the same day document.
 *
 * Every reservation is ONE atomic findOneAndUpdate guarded by the limit, so parallel workers can never go
 * over. A reservation is released when the provider does not confirm a send (failure, retry or crash handling
 * is the worker's job). 0 = the plan has no provider sends: QUOTA_NOT_INCLUDED.
 */
const MessageUsage = require('../models/messageUsage');
const Restaurant = require('../models/restaurant');
const { safeTz, businessDateOf } = require('../utils/businessDate');

const isDup = (e) => !!e && e.code === 11000;

/** 'YYYY-MM' of `at` in the restaurant timezone. */
const periodOf = (at, tz) => businessDateOf(at, safeTz(tz)).slice(0, 7);

async function planLimit(restaurantId) {
    const r = await Restaurant.findOne({ _id: restaurantId }).select('subscription.limits').lean();
    const v = r && r.subscription && r.subscription.limits && r.subscription.limits.messagesPerMonth;
    return typeof v === 'number' && v > 0 ? v : 0;
}

/** Make sure the counter document exists (`init` = the counter this document carries). */
async function ensureDoc(restaurantId, day, init) {
    try {
        await MessageUsage.updateOne({ restaurant: restaurantId, day }, { $setOnInsert: init }, { upsert: true });
    } catch (e) { if (!isDup(e)) throw e; }
}

/**
 * Reserve one provider send of the monthly quota.
 * @returns {{ ok: true, period } | { ok: false, reason: 'QUOTA_NOT_INCLUDED' | 'QUOTA_EXHAUSTED', period }}
 */
async function reserve(restaurantId, { at = new Date(), tz, limit } = {}) {
    const period = periodOf(at, tz);
    const cap = limit === undefined ? await planLimit(restaurantId) : limit;
    if (!(cap > 0)) return { ok: false, reason: 'QUOTA_NOT_INCLUDED', period };
    await ensureDoc(restaurantId, period, { monthSent: 0 });
    const doc = await MessageUsage.findOneAndUpdate(
        { restaurant: restaurantId, day: period, monthSent: { $lt: cap } }, { $inc: { monthSent: 1 } }, { returnDocument: 'after' },
    );
    return doc ? { ok: true, period } : { ok: false, reason: 'QUOTA_EXHAUSTED', period };
}

/** Give a reserved unit back (never below zero). */
async function release(restaurantId, { at = new Date(), tz, period } = {}) {
    const p = period || periodOf(at, tz);
    await MessageUsage.updateOne({ restaurant: restaurantId, day: p, monthSent: { $gt: 0 } }, { $inc: { monthSent: -1 } });
}

/** { period, used, limit, remaining } for the month of `at`. */
async function getUsage(restaurantId, { at = new Date(), tz, limit } = {}) {
    const period = periodOf(at, tz);
    const cap = limit === undefined ? await planLimit(restaurantId) : limit;
    const row = await MessageUsage.findOne({ restaurant: restaurantId, day: period }).lean();
    const used = (row && row.monthSent) || 0;
    return { period, used, limit: cap, remaining: Math.max(0, cap - used) };
}

/** Reserve one send of the restaurant's DAILY cap (shared with wa.me opens). true when reserved. */
async function reserveDay(restaurantId, day, cap) {
    await ensureDoc(restaurantId, day, { providerSent: 0 });
    const doc = await MessageUsage.findOneAndUpdate(
        {
            restaurant: restaurantId, day,
            $expr: { $lt: [{ $add: [{ $ifNull: ['$waLinkOpened', 0] }, { $ifNull: ['$providerSent', 0] }] }, cap] },
        },
        { $inc: { providerSent: 1 } }, { returnDocument: 'after' },
    );
    return !!doc;
}

async function releaseDay(restaurantId, day) {
    await MessageUsage.updateOne({ restaurant: restaurantId, day, providerSent: { $gt: 0 } }, { $inc: { providerSent: -1 } });
}

module.exports = { periodOf, planLimit, reserve, release, getUsage, reserveDay, releaseDay };
