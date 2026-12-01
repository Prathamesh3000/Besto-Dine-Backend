'use strict';

/**
 * Customer Follow-up slice 3: "due this week" list. Pure date math (next occurrence of a month/day in the
 * restaurant's timezone) plus the query. Birthday / anniversary come from FollowupContact only, and only
 * customers whose consent is currently granted (and not suppressed) are listed.
 */
const FollowupContact = require('../models/followupContact');
const consent = require('./followupConsent');
const { maskPhone } = require('../utils/followupPhone');
const { businessDateOf } = require('../utils/businessDate');

const DAY = 86400000;
const pad = (n) => String(n).padStart(2, '0');
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const dayNum = (y, m, d) => Math.floor(Date.UTC(y, m - 1, d) / DAY);

/**
 * Next date on or after `today` ('YYYY-MM-DD') that falls on month/day. A Feb 29 date is celebrated on Feb 28
 * in years that have no Feb 29. Returns { date: 'YYYY-MM-DD', daysAway }.
 */
function nextOccurrence(today, month, day) {
    const [ty, tm, td] = today.split('-').map(Number);
    const todayN = dayNum(ty, tm, td);
    for (let y = ty; y <= ty + 1; y++) {
        const d = (month === 2 && day === 29 && !isLeap(y)) ? 28 : day;
        const n = dayNum(y, month, d);
        if (n >= todayN) return { date: `${y}-${pad(month)}-${pad(d)}`, daysAway: n - todayN };
    }
    return null; // unreachable: next year always qualifies
}

/** Items due within `days` days (today included: daysAway 0..days-1), soonest first. */
async function dueItems({ restaurantId, tz, days, now = new Date(), allowedKeys = null }) {
    const today = businessDateOf(now, tz);
    const contacts = await FollowupContact.find({
        restaurant: restaurantId,
        $or: [{ birthdayMonth: { $ne: null } }, { anniversaryMonth: { $ne: null } }],
    }).select('name phoneKey phoneHash birthdayMonth birthdayDay anniversaryMonth anniversaryDay').lean();

    const candidates = [];
    for (const c of contacts) {
        if (allowedKeys && !allowedKeys.has(c.phoneHash)) continue;
        for (const [kind, m, d] of [['birthday', c.birthdayMonth, c.birthdayDay], ['anniversary', c.anniversaryMonth, c.anniversaryDay]]) {
            if (!m || !d) continue;
            const next = nextOccurrence(today, m, d);
            if (next && next.daysAway < days) candidates.push({ c, kind, m, d, ...next });
        }
    }
    if (!candidates.length) return [];

    const states = await consent.getConsentStates(restaurantId, [...new Set(candidates.map((x) => x.c.phoneHash))]);
    return candidates
        .filter((x) => consent.isSendable(states.get(x.c.phoneHash)))
        .map((x) => ({
            key: x.c.phoneHash, name: x.c.name || '', kind: x.kind, month: x.m, day: x.d,
            date: x.date, daysAway: x.daysAway, phoneMasked: maskPhone(x.c.phoneKey), marketingConsent: 'granted',
        }))
        .sort((a, b) => a.daysAway - b.daysAway || a.name.localeCompare(b.name) || (a.kind < b.kind ? -1 : 1));
}

module.exports = { nextOccurrence, dueItems };
