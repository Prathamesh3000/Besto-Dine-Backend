'use strict';

/**
 * Pure date math for the follow-up automations (services/followupAutomation.js). Dates are business dates
 * ('YYYY-MM-DD') in the restaurant's timezone; nothing here reads the clock.
 */
const { addDays } = require('./businessDate');

const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const parts = (ymd) => ymd.split('-').map(Number);
const dayNumber = (ymd) => { const [y, m, d] = parts(ymd); return Math.floor(Date.UTC(y, m - 1, d) / 86400000); };

/** Whole days from ymd `a` to ymd `b` (b - a). */
const daysBetween = (a, b) => dayNumber(b) - dayNumber(a);

/** The date an occasion falls on when it is `daysBefore` days after `todayYmd`. */
const occasionDate = (todayYmd, daysBefore) => addDays(todayYmd, daysBefore);

/**
 * Does a stored month/day (a birthday or anniversary: no year) fall on `targetYmd`?
 * 29 Feb is celebrated on 28 Feb in a non-leap year.
 */
function matchesOccasion(month, day, targetYmd) {
    const [y, m, d] = parts(targetYmd);
    if (month === m && day === d) return true;
    return month === 2 && day === 29 && m === 2 && d === 28 && !isLeap(y);
}

/** Mongo filter on a contact's `${prefix}Month` / `${prefix}Day` fields for `targetYmd` (same rule as matchesOccasion). */
function occasionFilter(prefix, targetYmd) {
    const [y, m, d] = parts(targetYmd);
    const exact = { [`${prefix}Month`]: m, [`${prefix}Day`]: d };
    if (m === 2 && d === 28 && !isLeap(y)) return { $or: [exact, { [`${prefix}Month`]: 2, [`${prefix}Day`]: 29 }] };
    return exact;
}

/** periodKey of a birthday / anniversary message: the year the occasion falls in. */
const occasionYear = (targetYmd) => String(parts(targetYmd)[0]);

/**
 * periodKey of an inactive-customer message: a bucket `cooldownDays` wide. The evaluator also checks the actual
 * time since the last message, so the bucket is only the race guard (two runs at once get the same key).
 */
const cooldownBucket = (todayYmd, cooldownDays) => `c${Math.floor(dayNumber(todayYmd) / cooldownDays)}`;

module.exports = { isLeap, dayNumber, daysBetween, occasionDate, matchesOccasion, occasionFilter, occasionYear, cooldownBucket };
