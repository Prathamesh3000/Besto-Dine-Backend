'use strict';

/**
 * Customer Follow-up: offers (input validation, JSON shape, computed state), message templates and
 * config helpers (docs/customer-followup.md sections 3 and 4). Pure functions plus a few small queries.
 * The send side does NOT depend on this file.
 */
const MessageTemplate = require('../models/messageTemplate');
const MessageOutbox = require('../models/messageOutbox');
const FollowupVoucher = require('../models/followupVoucher');
const MessageUsage = require('../models/messageUsage');
const FollowupConfig = require('../models/followupConfig');
const { isValidYmd, addDays } = require('../utils/businessDate');
const { ALLOWED_PLACEHOLDERS, DEFAULT_TEMPLATES } = require('../utils/followupTemplates');
const { windowError, resolveConfig } = require('../utils/followupWindow');
const { MODES } = require('../utils/messaging');

const OCCASIONS = ['birthday', 'anniversary', 'general', 'winback'];
const TEMPLATE_KEYS = ['offer', 'reminder', 'automation_birthday', 'automation_anniversary', 'automation_inactive', 'automation_code_expiry', 'automation_first_visit'];
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

class SettingsError extends Error {
    constructor(code, message, status = 400) { super(message); this.name = 'SettingsError'; this.code = code; this.status = status; }
}

const INT_RANGES = Object.freeze({
    dailyCap: [1, 5000], perContactPerDay: [1, 3], perContactPerMonth: [1, 10], maxReminders: [0, 2],
});

/** 'draft' | 'paused' | 'archived' as stored, else 'upcoming' | 'live' | 'expired' from `today` (YYYY-MM-DD). */
function offerState(offer, today) {
    if (['draft', 'paused', 'archived'].includes(offer.status)) return offer.status;
    if (today < offer.validFrom) return 'upcoming';
    if (today > offer.validTo) return 'expired';
    return 'live';
}

/** Sendable / redeemable: active and today within validFrom..validTo inclusive. */
const isOfferLive = (offer, today) => offer.status === 'active' && today >= offer.validFrom && today <= offer.validTo;

function offerJson(o, today, counts) {
    return {
        id: String(o._id), title: o.title, description: o.description || '', occasion: o.occasion,
        validFrom: o.validFrom, validTo: o.validTo,
        terms: { minGuests: (o.terms && o.terms.minGuests) || 0, daysOfWeek: [...((o.terms && o.terms.daysOfWeek) || [])], note: (o.terms && o.terms.note) || '' },
        status: o.status, state: offerState(o, today), createdAt: o.createdAt,
        counts: counts || { queued: 0, opened: 0, markedSent: 0, redeemed: 0 },
    };
}

/**
 * Validate a create/update body. `existing` (plain offer or null) supplies fields the body omits on update.
 * Returns the clean fields to $set. Unknown keys are ignored; throws SettingsError(OFFER_INVALID).
 */
function parseOfferInput(body, { today, existing = null }) {
    const b = isObj(body) ? body : {};
    const bad = (m) => { throw new SettingsError('OFFER_INVALID', m); };
    const out = {};
    const str = (k, max, { required = false } = {}) => {
        if (b[k] === undefined) { if (required && !existing) bad(`${k} is required`); return; }
        if (typeof b[k] !== 'string') bad(`${k} must be text`);
        const v = b[k].trim();
        if (required && !v) bad(`${k} is required`);
        if (v.length > max) bad(`${k} is too long (${max} characters at most)`);
        out[k] = v;
    };
    str('title', 120, { required: true });
    str('description', 1000);
    if (b.occasion !== undefined) {
        if (!OCCASIONS.includes(b.occasion)) bad(`occasion must be one of ${OCCASIONS.join(', ')}`);
        out.occasion = b.occasion;
    }
    for (const k of ['validFrom', 'validTo']) {
        if (b[k] === undefined) { if (!existing) bad(`${k} is required`); continue; }
        if (typeof b[k] !== 'string' || !isValidYmd(b[k])) bad(`${k} must be a real date like 2026-12-31`);
        out[k] = b[k];
    }
    if (b.terms !== undefined) {
        if (!isObj(b.terms)) bad('terms must be an object');
        const t = b.terms;
        if (t.minGuests !== undefined) {
            if (typeof t.minGuests !== 'number' || !Number.isInteger(t.minGuests) || t.minGuests < 0 || t.minGuests > 500) bad('minGuests must be a whole number from 0 to 500');
            out['terms.minGuests'] = t.minGuests;
        }
        if (t.daysOfWeek !== undefined) {
            const d = t.daysOfWeek;
            if (!Array.isArray(d) || d.length > 7 || d.some((x) => typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > 6) || new Set(d).size !== d.length) bad('daysOfWeek must be unique numbers 0 (Sunday) to 6 (Saturday)');
            out['terms.daysOfWeek'] = [...d].sort((a, c) => a - c);
        }
        if (t.note !== undefined) {
            if (typeof t.note !== 'string') bad('note must be text');
            if (t.note.trim().length > 500) bad('note is too long (500 characters at most)');
            out['terms.note'] = t.note.trim();
        }
    }
    const from = out.validFrom || (existing && existing.validFrom);
    const to = out.validTo || (existing && existing.validTo);
    if (from && to && to < from) bad('validTo cannot be before validFrom');
    // A new offer, or an update that changes validTo, must not end in the past.
    if (to && today && to < today && (!existing || out.validTo !== undefined && out.validTo !== existing.validTo)) bad('validTo cannot be in the past');
    return out;
}

/** Status for a new offer: 'draft' (default) or 'active'. */
function parseNewStatus(v) {
    if (v === undefined) return 'draft';
    if (v === 'draft' || v === 'active') return v;
    throw new SettingsError('OFFER_INVALID', "status must be 'draft' or 'active'");
}

/** Counts per offer id (strings) for the list: { queued, opened, markedSent, redeemed }. */
async function countsForOffers(restaurant, offerIds) {
    const map = new Map(offerIds.map((id) => [String(id), { queued: 0, opened: 0, markedSent: 0, sent: 0, redeemed: 0 }]));
    if (!offerIds.length) return map;
    const rows = await MessageOutbox.aggregate([
        { $match: { restaurant: restaurant, offer: { $in: offerIds }, kind: 'send', status: { $nin: ['cancelled', 'skipped'] } } },
        { $group: {
            _id: '$offer', queued: { $sum: 1 },
            // opened / markedSent are the wa.me owner actions; provider (mock) sends are counted as `sent`
            opened: { $sum: { $cond: [{ $and: [{ $eq: ['$channel', 'whatsapp_link'] }, { $in: ['$status', ['opened', 'sent']] }] }, 1, 0] } },
            markedSent: { $sum: { $cond: [{ $and: [{ $eq: ['$channel', 'whatsapp_link'] }, { $eq: ['$status', 'sent'] }] }, 1, 0] } },
            sent: { $sum: { $cond: [{ $and: [{ $ne: ['$channel', 'whatsapp_link'] }, { $in: ['$status', ['sent', 'delivered', 'read']] }] }, 1, 0] } },
        } },
    ]);
    for (const r of rows) Object.assign(map.get(String(r._id)), { queued: r.queued, opened: r.opened, markedSent: r.markedSent, sent: r.sent });
    const red = await FollowupVoucher.aggregate([
        { $match: { restaurant: restaurant, offer: { $in: offerIds }, status: 'redeemed' } },
        { $group: { _id: '$offer', n: { $sum: 1 } } },
    ]);
    for (const r of red) map.get(String(r._id)).redeemed = r.n;
    return map;
}

async function offerStats(restaurant, offerId) {
    const [rows, vouchers, redeemed] = await Promise.all([
        MessageOutbox.aggregate([
            { $match: { restaurant: restaurant, offer: offerId } },
            { $group: { _id: { kind: '$kind', status: '$status', channel: '$channel' }, n: { $sum: 1 } } },
        ]),
        FollowupVoucher.countDocuments({ restaurant: restaurant, offer: offerId }),
        FollowupVoucher.countDocuments({ restaurant: restaurant, offer: offerId, status: 'redeemed' }),
    ]);
    const s = { vouchersIssued: vouchers, queued: 0, opened: 0, markedSent: 0, reminders: 0, redeemed, skipped: 0, cancelled: 0, sent: 0, failed: 0, pending: 0 };
    for (const { _id: { kind, status, channel }, n } of rows) {
        const provider = channel !== 'whatsapp_link';
        if (status === 'skipped') s.skipped += n;
        else if (status === 'cancelled') s.cancelled += n;
        else {
            if (status === 'failed') s.failed += n;
            if (status === 'pending' || status === 'claimed') s.pending += n;
            if (provider && (status === 'sent' || status === 'delivered' || status === 'read')) s.sent += n;
            if (kind === 'send') {
                s.queued += n;
                if (!provider && (status === 'opened' || status === 'sent')) s.opened += n;
                if (!provider && status === 'sent') s.markedSent += n;
            } else if (kind === 'reminder') s.reminders += n;
        }
    }
    return s;
}

// ---- templates ----
const templateJson = (key, row) => ({
    key, channel: 'whatsapp', body: row ? row.body : DEFAULT_TEMPLATES[key], isDefault: !row || row.body === DEFAULT_TEMPLATES[key], placeholders: [...ALLOWED_PLACEHOLDERS],
    meta: {
        metaName: (row && row.metaName) || `bd_${key}_v${(row && row.metaVersion) || 1}`, language: 'en',
        metaStatus: (row && row.metaStatus) || 'none', metaReason: (row && row.metaReason) || '',
    },
});

async function listTemplates(restaurant) {
    const rows = await MessageTemplate.find({ restaurant: restaurant, channel: 'whatsapp', language: 'en' }).lean();
    return TEMPLATE_KEYS.map((k) => templateJson(k, rows.find((r) => r.key === k)));
}

async function getTemplateBody(restaurant, key) {
    const row = await MessageTemplate.findOne({ restaurant: restaurant, key, channel: 'whatsapp', language: 'en' }).lean();
    return row ? row.body : DEFAULT_TEMPLATES[key];
}

// ---- config / usage ----
function parseConfigInput(body, current) {
    const b = isObj(body) ? body : {};
    const bad = (m) => { throw new SettingsError('CONFIG_INVALID', m); };
    const out = {};
    for (const [k, [min, max]] of Object.entries(INT_RANGES)) {
        if (b[k] === undefined) continue;
        if (typeof b[k] !== 'number' || !Number.isInteger(b[k]) || b[k] < min || b[k] > max) bad(`${k} must be a whole number from ${min} to ${max}`);
        out[k] = b[k];
    }
    if (b.mode !== undefined) {
        if (!MODES.includes(b.mode)) bad(`mode must be one of ${MODES.join(', ')}`);
        out.mode = b.mode;
    }
    for (const k of ['quietStart', 'quietEnd']) {
        if (b[k] === undefined) continue;
        if (typeof b[k] !== 'string') bad(`${k} must look like 09:00`);
        out[k] = b[k];
    }
    const err = windowError(out.quietStart || current.quietStart, out.quietEnd || current.quietEnd);
    if (err) bad(err);
    return out;
}

const getConfig = async (restaurant) => resolveConfig(await FollowupConfig.findOne({ restaurant: restaurant, key: 'main' }).lean());

async function usageFor(restaurant, day, dailyCap) {
    const row = await MessageUsage.findOne({ restaurant: restaurant, day }).lean();
    const waLinkOpened = (row && row.waLinkOpened) || 0;
    const providerSent = (row && row.providerSent) || 0;
    return { day, waLinkOpened, providerSent, dailyCap, remaining: Math.max(0, dailyCap - waLinkOpened - providerSent) };
}

/** Sample date for previews: 14 days after `today`. */
const sampleValidTill = (today) => addDays(today, 14);

module.exports = {
    SettingsError, OCCASIONS, TEMPLATE_KEYS, INT_RANGES,
    offerState, isOfferLive, offerJson, parseOfferInput, parseNewStatus, countsForOffers, offerStats,
    templateJson, listTemplates, getTemplateBody, parseConfigInput, getConfig, usageFor, sampleValidTill,
};
