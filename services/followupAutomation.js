'use strict';

/**
 * Customer Follow-up automations (Slice 4): rules that queue messages by themselves.
 *
 *   birthday / anniversary  the stored month and day (consented customers only) is today + daysBefore
 *   inactive                last PAID visit more than inactiveDays ago (utils/customerVisits.js), not messaged by
 *                           this rule within cooldownDays
 *   code_expiry             an issued, unredeemed voucher whose offer ends in daysBefore days (one reminder)
 *   first_visit             first PAID order at least delayHours ago and less than 7 days ago: a thank-you with the
 *                           restaurant's review link (no offer, no code)
 *
 * Messages are queued exactly like manual sends: same outbox, same worker, same gates at send time. Mode 'mock' or
 * 'whatsapp' -> 'pending' rows the worker sends (at the next window opening when queued in quiet hours); mode
 * 'whatsapp_link' -> 'ready' rows the owner opens from the Send log. The platform sends nothing in that mode.
 *
 * RACE SAFETY: every message first claims a FollowupAutomationRun row (unique {restaurant, type, phoneHash,
 * periodKey}); only the inserter goes on to queue. Offer vouchers are one per (offer, customer) (unique index).
 * A code_expiry reminder also claims the voucher's reminderCount like a manual reminder does.
 *
 * Tenant rules: the cross-tenant scan is the only runAsSystem call (which tenants have something on); every
 * evaluation runs in runAsTenant and every query carries a literal `restaurant`. No phone number or message body
 * is stored or logged; the outbox keeps phoneHash + masked phone only.
 */
const FollowupAutomation = require('../models/followupAutomation');
const FollowupAutomationRun = require('../models/followupAutomationRun');
const FollowupAutomationLog = require('../models/followupAutomationLog');
const FollowupOffer = require('../models/followupOffer');
const FollowupVoucher = require('../models/followupVoucher');
const FollowupContact = require('../models/followupContact');
const MessageOutbox = require('../models/messageOutbox');
const MessageUsage = require('../models/messageUsage');
const Restaurant = require('../models/restaurant');
const consent = require('./followupConsent');
const send = require('./followupSend');
const view = require('./followupCustomerView');
const config = require('../config');
const logger = require('../utils/logger');
const dates = require('../utils/followupAutomationDates');
const { hasFeature } = require('../utils/featureAccess');
const { trialState } = require('../utils/trialLock');
const { FollowupError, maskPhone } = require('../utils/followupPhone');
const { sendWindowStatus } = require('../utils/followupWindow');
const { safeTz, businessDateOf } = require('../utils/businessDate');
const { runAsSystem, runAsTenant } = require('../utils/tenantSafe');
const { runWithoutContext } = require('../utils/requestContext');
const { refOwned, toIdString } = require('../utils/tenantRefs');

const TYPES = FollowupAutomation.TYPES;
const OFFER_TYPES = ['birthday', 'anniversary', 'inactive'];
const LABELS = {
    birthday: 'Birthday offer',
    anniversary: 'Anniversary offer',
    inactive: 'Win back customers who stopped visiting',
    code_expiry: 'Offer ending soon reminder',
    first_visit: 'Thank you and review request after a first visit',
};
const DEFAULT_PARAMS = Object.freeze({
    birthday: { daysBefore: 0 },
    anniversary: { daysBefore: 0 },
    inactive: { inactiveDays: 30, cooldownDays: 90 },
    code_expiry: { daysBefore: 2 },
    first_visit: { delayHours: 3, reviewUrl: '' },
});
const RANGES = Object.freeze({
    daysBefore: { birthday: [0, 7], anniversary: [0, 7], code_expiry: [1, 7] },
    inactiveDays: [14, 365], cooldownDays: [30, 365], delayHours: [1, 72],
});
const INTERVAL_MS = 15 * 60 * 1000;
const FIRST_VISIT_WINDOW_DAYS = 7;
const SENT_OK = ['opened', 'sent', 'delivered', 'read'];
const CHUNK = 500;
const PARALLEL = 10;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isDup = (e) => !!e && e.code === 11000;
const bad = (message) => new FollowupError('AUTOMATION_INVALID', message, 400);
const templateKeyFor = (type) => `automation_${type}`;
const chunks = (arr, n = CHUNK) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };
const isProviderMode = (mode) => mode === 'mock' || mode === 'whatsapp';

// ---------------------------------------------------------------- definitions and validation

/** The API shape of one automation (a missing row = off with defaults). */
function automationJson(type, row) {
    return {
        type, label: LABELS[type], enabled: !!(row && row.enabled),
        offerId: row && row.offer ? String(row.offer) : null,
        templateKey: (row && row.templateKey) || templateKeyFor(type),
        params: { ...DEFAULT_PARAMS[type], ...((row && row.params) || {}) },
        lastRunAt: (row && row.lastRunAt) || null,
        lastRun: row && row.lastRun && row.lastRun.at ? { queued: row.lastRun.queued, skipped: row.lastRun.skipped, at: row.lastRun.at } : null,
    };
}

const WORDS = {
    daysBefore: 'Days before', inactiveDays: 'Days without a visit', cooldownDays: 'Days between messages', delayHours: 'Hours after the visit',
};

function intParam(type, name, v) {
    const range = name === 'daysBefore' ? RANGES.daysBefore[type] : RANGES[name];
    if (!Number.isInteger(v) || v < range[0] || v > range[1]) throw bad(`${WORDS[name]} must be a whole number from ${range[0]} to ${range[1]}`);
    return v;
}

function parseUrl(v) {
    if (typeof v !== 'string' || !v.trim()) throw bad('Enter the link customers should use to leave a review');
    const s = v.trim();
    let u;
    try { u = new URL(s); } catch (_e) { throw bad('The review link must be a full web address starting with https://'); }
    if (u.protocol !== 'https:' || s.length > 500 || /\s/.test(s)) throw bad('The review link must be a full web address starting with https://');
    return s;
}

/**
 * Validate a PUT body (or a preview override) against the saved automation. Returns the values to save:
 * { enabled, offer (id|null), params }. Enabling needs a usable offer / link; saving while off may be partial.
 */
async function parseInput(restaurantId, type, body, current) {
    if (!isObj(body)) throw bad('Send a JSON body');
    const unknown = Object.keys(body).filter((k) => !['enabled', 'offerId', 'params'].includes(k));
    if (unknown.length) throw bad(`Unknown field: ${unknown[0].slice(0, 40)}`);
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw bad('enabled must be true or false');
    const enabled = body.enabled === undefined ? current.enabled : body.enabled;

    let offer = current.offerId;
    if (body.offerId !== undefined) {
        if (!OFFER_TYPES.includes(type)) {
            if (body.offerId !== null && body.offerId !== '') throw bad('This automation does not use a fixed offer');
            offer = null;
        } else if (body.offerId === null || body.offerId === '') offer = null;
        else if (!toIdString(body.offerId) || !(await refOwned(FollowupOffer, body.offerId, restaurantId))) throw bad('That offer was not found');
        else offer = toIdString(body.offerId);
    }

    let params = { ...DEFAULT_PARAMS[type], ...(current.params || {}) };
    if (body.params !== undefined) {
        if (!isObj(body.params)) throw bad('params must be an object');
        const allowed = Object.keys(DEFAULT_PARAMS[type]);
        const extra = Object.keys(body.params).filter((k) => !allowed.includes(k));
        if (extra.length) throw bad(`Unknown setting: ${extra[0].slice(0, 40)}`);
        for (const [k, v] of Object.entries(body.params)) {
            params[k] = k === 'reviewUrl' ? (v === '' || v === null ? '' : parseUrl(v)) : intParam(type, k, v);
        }
    }
    if (enabled) {
        if (OFFER_TYPES.includes(type)) {
            if (!offer) throw bad('Choose the offer this message should carry');
            const o = await FollowupOffer.findOne({ restaurant: restaurantId, _id: offer }).select('status').lean();
            if (!o) throw bad('That offer was not found');
            if (o.status !== 'active') throw bad('Choose an active offer');
        }
        if (type === 'first_visit') params.reviewUrl = parseUrl(params.reviewUrl);
    }
    return { enabled, offer, params };
}

async function loadAll(restaurantId) {
    return FollowupAutomation.find({ restaurant: restaurantId }).lean();
}

/** All five automations (defaults for the ones never saved). */
async function listAutomations(restaurantId) {
    const rows = await loadAll(restaurantId);
    return TYPES.map((t) => automationJson(t, rows.find((r) => r.type === t)));
}

async function saveAutomation(restaurantId, type, body, userId) {
    const row = await FollowupAutomation.findOne({ restaurant: restaurantId, type }).lean();
    const before = automationJson(type, row);
    const clean = await parseInput(restaurantId, type, body, before);
    const saved = await FollowupAutomation.findOneAndUpdate(
        { restaurant: restaurantId, type },
        {
            $set: { enabled: clean.enabled, offer: clean.offer || null, params: clean.params, updatedBy: userId || null },
            $setOnInsert: { templateKey: templateKeyFor(type) },
        },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    ).lean();
    return { before, automation: automationJson(type, saved) };
}

/** Template keys of the enabled automations (for "every template in use must be approved" checks elsewhere). */
async function enabledTemplateKeys(restaurantId) {
    const rows = await FollowupAutomation.find({ restaurant: restaurantId, enabled: true }).select('templateKey').lean();
    return rows.map((r) => r.templateKey);
}

/** Extra template variables of an outbox row at render time ({review_link}); {} for non-automation rows. */
async function extraVariables(restaurantId, row) {
    if (!row || row.kind !== 'automation') return {};
    const fv = await FollowupAutomation.findOne({ restaurant: restaurantId, type: 'first_visit' }).select('params').lean();
    return { review_link: (fv && fv.params && fv.params.reviewUrl) || '' };
}

// ---------------------------------------------------------------- gates and context

/** '' when the tenant may send, else the reason (same gates as the outbox worker). */
function gateReason(restaurant, at) {
    if (!restaurant || ['suspended', 'cancelled'].includes(restaurant.status)) return 'RESTAURANT_INACTIVE';
    const trial = trialState(restaurant, at).state;
    if (trial === 'locked') return 'TRIAL_LOCKED';
    if (trial === 'read_only') return 'TRIAL_READ_ONLY';
    if (!hasFeature(restaurant, 'customerFollowup', at)) return 'FEATURE_OFF';
    return '';
}

async function buildCtx(restaurant, at, userId) {
    const tz = safeTz(restaurant.timezone);
    return {
        restaurantId: restaurant._id, restaurantName: restaurant.name, tz, at, userId: userId || null,
        cfg: await send.loadConfig(restaurant._id),
        scope: { restaurantId: restaurant._id, branchMatch: {}, isPinned: false, tz },
    };
}

/** Channel + initial fields of a new automation row for the configured mode (see the file header). */
function modeRow(ctx) {
    if (!isProviderMode(ctx.cfg.mode)) return { channel: 'whatsapp_link', status: 'ready' };
    const win = sendWindowStatus(ctx.at, ctx.tz, ctx.cfg.quietStart, ctx.cfg.quietEnd);
    return { channel: ctx.cfg.mode, status: 'pending', nextAttemptAt: win.open ? ctx.at : win.nextOpenAt };
}

// ---------------------------------------------------------------- candidates (who the rule is about)

const recOfContact = (c) => ({ key: c.phoneHash, phoneKey: c.phoneKey, name: c.name || '', contact: c });

async function occasionCandidates(ctx, type, a) {
    const prefix = type === 'birthday' ? 'birthday' : 'anniversary';
    const today = businessDateOf(ctx.at, ctx.tz);
    const target = dates.occasionDate(today, a.params.daysBefore);
    const contacts = await FollowupContact.find({ restaurant: ctx.restaurantId, ...dates.occasionFilter(prefix, target) }).lean();
    const periodKey = dates.occasionYear(target);
    return contacts.map((c) => ({ key: c.phoneHash, rec: recOfContact(c), periodKey }));
}

async function inactiveCandidates(ctx, a) {
    const today = businessDateOf(ctx.at, ctx.tz);
    const bucket = dates.cooldownBucket(today, a.params.cooldownDays);
    const out = [];
    for (const r of await view.loadRecords(ctx.scope)) {
        if (!r.visits || !r.last) continue;
        if (dates.daysBetween(businessDateOf(r.last, ctx.tz), today) > a.params.inactiveDays) out.push({ key: r.key, rec: r, periodKey: bucket });
    }
    return out;
}

async function firstVisitCandidates(ctx, a) {
    const from = ctx.at.getTime() - FIRST_VISIT_WINDOW_DAYS * 86400000;
    const to = ctx.at.getTime() - a.params.delayHours * 3600000;
    const out = [];
    for (const r of await view.loadRecords(ctx.scope)) {
        if (!r.visits || !r.first) continue;
        const t = new Date(r.first).getTime();
        if (t > from && t <= to) out.push({ key: r.key, rec: r, periodKey: 'first' });
    }
    return out;
}

async function codeExpiryCandidates(ctx, a) {
    const today = businessDateOf(ctx.at, ctx.tz);
    const target = dates.occasionDate(today, a.params.daysBefore);
    const offers = await FollowupOffer.find({ restaurant: ctx.restaurantId, status: 'active', validTo: target, validFrom: { $lte: today } }).lean();
    if (!offers.length) return [];
    const offerIds = offers.map((o) => o._id);
    const vouchers = await FollowupVoucher.find({ restaurant: ctx.restaurantId, offer: { $in: offerIds }, status: 'issued' }).lean();
    const contacts = new Map();
    for (const part of chunks(vouchers.map((v) => v.contact))) {
        for (const c of await FollowupContact.find({ restaurant: ctx.restaurantId, _id: { $in: part } }).lean()) contacts.set(String(c._id), c);
    }
    const offerById = new Map(offers.map((o) => [String(o._id), o]));
    const out = [];
    for (const v of vouchers) {
        const c = contacts.get(String(v.contact));
        if (!c) continue;
        out.push({ key: v.phoneHash, rec: recOfContact(c), periodKey: String(v._id), voucher: v, offer: offerById.get(String(v.offer)) });
    }
    return out;
}

async function candidatesFor(ctx, type, a) {
    if (type === 'birthday' || type === 'anniversary') return occasionCandidates(ctx, type, a);
    if (type === 'inactive') return inactiveCandidates(ctx, a);
    if (type === 'first_visit') return firstVisitCandidates(ctx, a);
    return codeExpiryCandidates(ctx, a);
}

// ---------------------------------------------------------------- filtering (why someone is skipped)

async function consentOutcomes(restaurantId, keys) {
    const states = new Map();
    for (const part of chunks(keys)) for (const [k, v] of await consent.getConsentStates(restaurantId, part)) states.set(k, v);
    return states;
}

/** Messages already committed today against the daily cap: counted opens / sends plus automation rows still waiting. */
async function dailyCommitted(ctx) {
    const { dayStart, today } = send.periodStarts(ctx.at, ctx.tz);
    const [usage, waiting] = await Promise.all([
        MessageUsage.findOne({ restaurant: ctx.restaurantId, day: today }).lean(),
        MessageOutbox.countDocuments({ restaurant: ctx.restaurantId, kind: 'automation', status: { $in: ['pending', 'claimed', 'ready'] }, createdAt: { $gte: dayStart } }),
    ]);
    return ((usage && usage.waLinkOpened) || 0) + ((usage && usage.providerSent) || 0) + waiting;
}

/**
 * Split the candidates into { eligible: [...], reasons: { code: n } }. The first failing check wins, in this order:
 * consent, already queued for this period (and the inactive cooldown), offer voucher already issued, reminder rules,
 * per-customer caps, the restaurant's daily cap.
 */
async function filterCandidates(ctx, type, a, list) {
    const reasons = {};
    const skip = (code) => { reasons[code] = (reasons[code] || 0) + 1; };
    const keys = [...new Set(list.map((c) => c.key))];
    const states = await consentOutcomes(ctx.restaurantId, keys);

    const done = new Set();
    const cooling = new Set();
    for (const part of chunks(keys)) {
        for (const r of await FollowupAutomationRun.find({ restaurant: ctx.restaurantId, type, phoneHash: { $in: part } }).select('phoneHash periodKey ranAt').lean()) {
            done.add(`${r.phoneHash}|${r.periodKey}`);
            if (type === 'inactive' && r.ranAt.getTime() > ctx.at.getTime() - a.params.cooldownDays * 86400000) cooling.add(r.phoneHash);
        }
    }
    const issued = new Set();
    if (OFFER_TYPES.includes(type)) {
        for (const part of chunks(keys)) {
            for (const v of await FollowupVoucher.find({ restaurant: ctx.restaurantId, offer: a.offer, phoneHash: { $in: part } }).select('phoneHash').lean()) issued.add(v.phoneHash);
        }
    }
    // code_expiry: the earlier message of this voucher must have gone out, and the reminder allowance must be left
    const sentRows = new Set();
    const maxN = Math.min(ctx.cfg.maxReminders, 2);
    if (type === 'code_expiry') {
        for (const part of chunks(keys)) {
            for (const r of await MessageOutbox.find({ restaurant: ctx.restaurantId, phoneHash: { $in: part }, status: { $in: SENT_OK } }).select('offer phoneHash reminderNumber').lean()) {
                sentRows.add(`${r.offer}|${r.phoneHash}|${r.reminderNumber}`);
            }
        }
    }

    const stage = [];
    for (const c of list) {
        const st = states.get(c.key) || { status: 'not_asked' };
        if (st.status === 'suppressed') { skip('suppressed'); continue; }
        if (!consent.isSendable(st)) { skip('noConsent'); continue; }
        if (done.has(`${c.key}|${c.periodKey}`) || cooling.has(c.key) || issued.has(c.key)) { skip('alreadySent'); continue; }
        if (type === 'code_expiry') {
            const n = (c.voucher.reminderCount || 0) + 1;
            if (n > maxN) { skip('maxReminders'); continue; }
            if (!sentRows.has(`${c.voucher.offer}|${c.key}|${n - 1}`)) { skip('notSentYet'); continue; }
            c.n = n;
        }
        stage.push(c);
    }

    const usage = await send.openedCounts(ctx.restaurantId, stage.map((c) => c.key), ctx.tz, ctx.at);
    let budget = ctx.cfg.dailyCap - (await dailyCommitted(ctx));
    const eligible = [];
    for (const c of stage) {
        if (send.atCap(usage.get(c.key), ctx.cfg) || budget <= 0) { skip('capped'); continue; }
        budget -= 1;
        eligible.push(c);
    }
    return { eligible, reasons };
}

// ---------------------------------------------------------------- queueing

async function queueCandidate(ctx, type, a, offer, c) {
    const { restaurantId, userId } = ctx;
    const claim = { restaurant: restaurantId, type, phoneHash: c.key, periodKey: c.periodKey };
    try {
        await FollowupAutomationRun.create({ ...claim, ranAt: ctx.at });
    } catch (e) {
        if (isDup(e)) return { ok: false, reason: 'alreadySent' };
        throw e;
    }
    const undo = () => FollowupAutomationRun.deleteOne(claim).catch(() => {});
    let counterClaimed = null;
    try {
        const contact = await send.ensureContact(restaurantId, c.rec);
        const row = {
            restaurant: restaurantId, contact: contact._id, phoneHash: c.key, phoneMasked: maskPhone(c.rec.phoneKey), ...modeRow(ctx),
            kind: 'automation', automationType: type, reminderNumber: 0, templateKey: a.templateKey,
            dedupeKey: `auto:${type}:${c.key}:${c.periodKey}`, createdBy: userId || null,
        };
        if (OFFER_TYPES.includes(type)) {
            const voucher = await send.issueVoucher(restaurantId, offer, c.rec, contact);
            if (voucher.status !== 'issued') return { ok: false, reason: 'alreadySent' }; // closed: the claim stays so it is not retried
            Object.assign(row, { offer: offer._id, voucher: voucher._id });
        } else if (type === 'code_expiry') {
            const claimed = await FollowupVoucher.findOneAndUpdate(
                { restaurant: restaurantId, _id: c.voucher._id, status: 'issued', reminderCount: c.n - 1 },
                { $set: { reminderCount: c.n, lastReminderAt: ctx.at } }, { returnDocument: 'after' },
            );
            if (!claimed) { await undo(); return { ok: false, reason: 'notSentYet' }; } // a manual reminder took this number
            counterClaimed = { id: c.voucher._id, n: c.n };
            Object.assign(row, { offer: c.voucher.offer, voucher: c.voucher._id, reminderNumber: c.n });
        }
        const created = await MessageOutbox.create(row);
        return { ok: true, outboxId: created._id };
    } catch (e) {
        if (counterClaimed) {
            await FollowupVoucher.updateOne({ restaurant: restaurantId, _id: counterClaimed.id, reminderCount: counterClaimed.n }, { $set: { reminderCount: counterClaimed.n - 1 } }).catch(() => {});
        }
        if (isDup(e)) return { ok: false, reason: 'alreadySent' }; // the outbox row of this period exists
        await undo();
        logger.warn('followup.automation.row_error', { type, error: e && e.message });
        return { ok: false, reason: 'error' };
    }
}

async function mapLimited(items, fn) {
    const out = [];
    for (let i = 0; i < items.length; i += PARALLEL) out.push(...await Promise.all(items.slice(i, i + PARALLEL).map(fn)));
    return out;
}

const sum = (reasons) => Object.values(reasons).reduce((s, n) => s + n, 0);

/**
 * Evaluate one automation. preview = nothing is written. Returns
 * { type, queued, skipped, reasons, eligible, sample, deferred }.
 */
async function evaluateOne(ctx, type, a, { preview = false } = {}) {
    const empty = { type, queued: 0, skipped: 0, reasons: {}, eligible: 0, sample: [], deferred: 0 };
    let offer = null;
    if (OFFER_TYPES.includes(type)) {
        offer = a.offer ? await FollowupOffer.findOne({ restaurant: ctx.restaurantId, _id: a.offer }).lean() : null;
        if (!send.offerIsLive(offer, ctx.tz, ctx.at)) return { ...empty, skipped: 1, reasons: { offerInactive: 1 } };
    }
    const { eligible, reasons } = await filterCandidates(ctx, type, a, await candidatesFor(ctx, type, a));
    const win = isProviderMode(ctx.cfg.mode) ? sendWindowStatus(ctx.at, ctx.tz, ctx.cfg.quietStart, ctx.cfg.quietEnd) : { open: true };
    if (preview) {
        return {
            ...empty, skipped: sum(reasons), reasons, eligible: eligible.length, deferred: win.open ? 0 : eligible.length,
            sample: eligible.slice(0, 5).map((c) => ({ name: c.rec.name || '', phoneMasked: maskPhone(c.rec.phoneKey) })),
        };
    }
    const results = await mapLimited(eligible, (c) => queueCandidate(ctx, type, a, offer, c));
    let queued = 0;
    for (const r of results) {
        if (r.ok) queued += 1;
        else reasons[r.reason] = (reasons[r.reason] || 0) + 1;
    }
    return { ...empty, queued, skipped: sum(reasons), reasons, eligible: eligible.length, deferred: win.open ? 0 : queued };
}

// ---------------------------------------------------------------- run (one tenant)

/** The automation as the evaluator sees it: { type, enabled, offer (ObjectId|null), params, templateKey }. */
const effective = (type, row) => ({
    type, enabled: !!(row && row.enabled), offer: (row && row.offer) || null, templateKey: (row && row.templateKey) || templateKeyFor(type),
    params: { ...DEFAULT_PARAMS[type], ...((row && row.params) || {}) },
});

/**
 * Run the evaluator for one restaurant (a lean Restaurant doc). `types` limits it (default: every enabled automation).
 * `trigger` 'timer' | 'manual'. Returns { gated: reason|'', results: [{ type, queued, skipped, reasons }] }.
 */
async function evaluateTenant(restaurant, { now = new Date(Date.now()), types = null, trigger = 'timer', userId = null } = {}) {
    const gated = gateReason(restaurant, now);
    if (gated) return { gated, results: [] };
    return runAsTenant(restaurant._id, async () => {
        const ctx = await buildCtx(restaurant, now, userId);
        const rows = await loadAll(ctx.restaurantId);
        const results = [];
        for (const type of TYPES) {
            if (types && !types.includes(type)) continue;
            const a = effective(type, rows.find((r) => r.type === type));
            if (!a.enabled) continue;
            const r = await evaluateOne(ctx, type, a);
            results.push(r);
            const logIt = trigger === 'manual' || r.queued > 0;
            await FollowupAutomation.updateOne(
                { restaurant: ctx.restaurantId, type },
                { $set: { lastRunAt: now, ...(logIt ? { lastRun: { queued: r.queued, skipped: r.skipped, at: now } } : {}) } },
            );
            if (logIt) {
                await FollowupAutomationLog.create({ restaurant: ctx.restaurantId, type, at: now, trigger, queued: r.queued, skipped: r.skipped, reasons: r.reasons });
            }
        }
        return { gated: '', results };
    });
}

/** Preview of one automation (no writes). `override` = optional { offerId, params } on top of the saved rule. */
async function previewTenant(restaurant, type, override, { now = new Date(Date.now()) } = {}) {
    return runAsTenant(restaurant._id, async () => {
        const ctx = await buildCtx(restaurant, now, null);
        const row = await FollowupAutomation.findOne({ restaurant: ctx.restaurantId, type }).lean();
        const cur = automationJson(type, row);
        // validate as if enabling, so a preview of an unusable rule says what is missing
        const clean = await parseInput(ctx.restaurantId, type, { ...(override || {}), enabled: true }, cur);
        const a = { ...effective(type, row), enabled: true, offer: clean.offer || null, params: clean.params };
        const r = await evaluateOne(ctx, type, a, { preview: true });
        const s = r.reasons;
        return {
            eligible: r.eligible,
            skipped: { noConsent: s.noConsent || 0, suppressed: s.suppressed || 0, alreadySent: s.alreadySent || 0, capped: s.capped || 0, quietHours: r.deferred, ...Object.fromEntries(Object.entries(s).filter(([k]) => !['noConsent', 'suppressed', 'alreadySent', 'capped'].includes(k))) },
            sample: r.sample,
        };
    });
}

async function listLog(restaurantId, { page, limit }) {
    const [rows, total] = await Promise.all([
        FollowupAutomationLog.find({ restaurant: restaurantId }).sort({ at: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        FollowupAutomationLog.countDocuments({ restaurant: restaurantId }),
    ]);
    return {
        total,
        items: rows.map((r) => ({ id: String(r._id), at: r.at, type: r.type, queued: r.queued, skipped: r.skipped, reasons: r.reasons || {} })),
    };
}

// ---------------------------------------------------------------- scheduler

/** One timer tick: every tenant that has an automation switched on. { tenants, queued }. */
async function runAllTenants({ now = new Date(Date.now()) } = {}) {
    // AUDIT-EXEMPT: platform-wide scan for which tenants have an automation switched on (explicit system context; each tenant is then evaluated in its own tenant scope)
    const ids = await runAsSystem('followup-automation:tenant-scan', async () => await FollowupAutomation.distinct('restaurant', { enabled: true }));
    const out = { tenants: 0, queued: 0 };
    for (const id of ids) {
        try {
            const restaurant = await runAsTenant(id, async () => Restaurant.findOne({ _id: id }).lean());
            if (!restaurant) continue;
            const r = await evaluateTenant(restaurant, { now, trigger: 'timer' });
            if (r.gated) continue;
            out.tenants += 1;
            out.queued += r.results.reduce((s, x) => s + x.queued, 0);
        } catch (e) {
            logger.warn('followup.automation.tenant_error', { restaurant: String(id), error: e && e.message });
        }
    }
    return out;
}

/** Registers the 15-minute job (server.js). FOLLOWUP_AUTOMATION_DISABLED=true switches it off on this instance. */
function startFollowupAutomationJob() {
    if (config.followup.automationDisabled) {
        logger.info('Follow-up automation job disabled via FOLLOWUP_AUTOMATION_DISABLED');
        return;
    }
    require('../utils/scheduler').scheduleJob('followup-automation', INTERVAL_MS, async () => {
        const r = await runWithoutContext(() => runAllTenants());
        if (r.queued) logger.info('followup.automation.tick', r);
    }, { initialDelayMs: 45 * 1000 });
}

module.exports = {
    TYPES, OFFER_TYPES, LABELS, DEFAULT_PARAMS, INTERVAL_MS, templateKeyFor, isProviderMode, automationJson,
    listAutomations, saveAutomation, enabledTemplateKeys, extraVariables, gateReason,
    evaluateTenant, previewTenant, listLog, runAllTenants, startFollowupAutomationJob,
};
