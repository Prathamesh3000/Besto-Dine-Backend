'use strict';

/**
 * Send window ("quiet hours") and follow-up defaults. Marketing messages may only go out between
 * quietStart and quietEnd in Restaurant.timezone (default 09:00 to 21:00, owner decision D2). The window
 * can only be narrowed, never widened.
 */
const { safeTz, businessDateOf, startOfBusinessDate, addDays } = require('./businessDate');

const HARD_START = '09:00';
const HARD_END = '21:00';
const DEFAULT_CONFIG = Object.freeze({
    mode: 'whatsapp_link', quietStart: HARD_START, quietEnd: HARD_END,
    dailyCap: 200, perContactPerDay: 1, perContactPerMonth: 4, maxReminders: 2,
});

const toMinutes = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };

/** Merge a stored config (or null) over the defaults. */
const resolveConfig = (row) => ({ ...DEFAULT_CONFIG, ...(row ? {
    mode: row.mode, quietStart: row.quietStart, quietEnd: row.quietEnd, dailyCap: row.dailyCap,
    perContactPerDay: row.perContactPerDay, perContactPerMonth: row.perContactPerMonth, maxReminders: row.maxReminders,
} : {}) });

/** Is [start, end] a legal (equal or narrower) window? Returns an error string or ''. */
function windowError(start, end) {
    const re = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (!re.test(start) || !re.test(end)) return 'Times must look like 09:00';
    if (toMinutes(start) < toMinutes(HARD_START)) return `Messages cannot start before ${HARD_START}`;
    if (toMinutes(end) > toMinutes(HARD_END)) return `Messages cannot continue after ${HARD_END}`;
    if (toMinutes(start) >= toMinutes(end)) return 'The start time must be before the end time';
    return '';
}

function minutesInTz(date, tz) {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: safeTz(tz), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
    return Number(parts.find((p) => p.type === 'hour').value) * 60 + Number(parts.find((p) => p.type === 'minute').value);
}

/**
 * { open: boolean, nextOpenAt: Date|null, opensAtLabel } for `now` in `tz`.
 * When closed, nextOpenAt is the next start time (today if before it, otherwise tomorrow).
 */
function sendWindowStatus(now, tz, start = HARD_START, end = HARD_END) {
    const zone = safeTz(tz);
    const mins = minutesInTz(now, zone);
    const s = toMinutes(start);
    const e = toMinutes(end);
    if (mins >= s && mins < e) return { open: true, nextOpenAt: null, opensAtLabel: '' };
    const today = businessDateOf(now, zone);
    const day = mins < s ? today : addDays(today, 1);
    const nextOpenAt = new Date(startOfBusinessDate(day, zone).getTime() + s * 60000);
    return { open: false, nextOpenAt, opensAtLabel: `${start} (${zone})` };
}

module.exports = { HARD_START, HARD_END, DEFAULT_CONFIG, resolveConfig, windowError, sendWindowStatus, minutesInTz };
