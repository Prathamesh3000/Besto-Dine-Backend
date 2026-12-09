'use strict';

/**
 * Customer Follow-up send engine, wa.me mode (docs/customer-followup.md sections 4, 5, 7).
 * The platform sends NOTHING: queueing creates a voucher + a 'ready' outbox row; the owner later taps
 * "open" (a wa.me link in their own WhatsApp). No phone number or message body is stored or logged:
 * the outbox keeps phoneHash + masked phone only, the number is read from FollowupContact at open time.
 *
 * RACE SAFETY (all enforced by the database, never by read-then-write):
 *   - one voucher per (restaurant, offer, phoneHash): unique index; E11000 on it = someone else issued it.
 *   - one outbox row per dedupeKey `offer:{offer}:{hash}:{n}`: unique index; E11000 = already queued.
 *   - a voucher whose send row is missing (crash between the two writes) is repaired, not reported sent.
 *   - reminder number is claimed with findOneAndUpdate({reminderCount: n-1} -> n) before its row is made.
 *   - open: atomic ready->opened (only the winner counts), then a cap-guarded $inc on the day's
 *     MessageUsage ({waLinkOpened < dailyCap}); on a failed guard the row goes back to 'ready'.
 *   - per-contact caps are checked before AND after the transition (a tie reverts both: never over cap).
 *   - requeue: atomic cancelled->ready on the SAME row (same voucher, code, dedupeKey); only one of two
 *     parallel requeues wins (the loser gets 409). Gates are re-checked first; no cap is consumed.
 */
const FollowupOffer = require('../models/followupOffer');
const FollowupVoucher = require('../models/followupVoucher');
const FollowupContact = require('../models/followupContact');
const FollowupConfig = require('../models/followupConfig');
const MessageOutbox = require('../models/messageOutbox');
const MessageUsage = require('../models/messageUsage');
const MessageTemplate = require('../models/messageTemplate');
const consent = require('./followupConsent');
const view = require('./followupCustomerView');
const { FollowupError, maskPhone } = require('../utils/followupPhone');
const { resolveConfig, sendWindowStatus } = require('../utils/followupWindow');
const { DEFAULT_TEMPLATES, renderTemplate, buildWaLink, formatYmd } = require('../utils/followupTemplates');
const { generateCode, formatCode } = require('../utils/followupVoucherCode');
const { safeTz, businessDateOf, startOfBusinessDate } = require('../utils/businessDate');
const { isProviderChannel } = require('../utils/messaging');

const MAX_KEYS = 2000;
const CHUNK = 500;
const PARALLEL = 10;

const now = () => new Date(Date.now());
const isDup = (e) => !!e && e.code === 11000;
const chunks = (arr, n = CHUNK) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };
const err = (code, message, status = 409, extra) => { const e = new FollowupError(code, message, status); if (extra) e.extra = extra; return e; };

const SEND_OUTCOMES = ['eligible', 'not_found', 'no_consent', 'suppressed', 'already_sent', 'capped', 'offer_inactive'];
const REMIND_OUTCOMES = ['eligible', 'not_found', 'no_consent', 'suppressed', 'no_voucher', 'voucher_closed', 'not_sent_yet', 'max_reminders', 'capped', 'offer_inactive'];

function emptyCounts(list) {
    const c = { selected: 0 };
    for (const k of list) c[k] = 0;
    return c;
}

async function loadConfig(restaurantId) {
    return resolveConfig(await FollowupConfig.findOne({ restaurant: restaurantId, key: 'main' }).lean());
}

/** Offer is usable now: status 'active' and today (restaurant tz) within validFrom..validTo (whole of validTo). */
function offerIsLive(offer, tz, at) {
    if (!offer || offer.status !== 'active') return false;
    const today = businessDateOf(at, tz);
    return today >= offer.validFrom && today <= offer.validTo;
}

/** Day / month starts of `at` in tz. */
function periodStarts(at, tz) {
    const today = businessDateOf(at, tz);
    return { today, dayStart: startOfBusinessDate(today, tz), monthStart: startOfBusinessDate(`${today.slice(0, 7)}-01`, tz) };
}

/** Map hash -> { day, month } of rows OPENED in the current day / month. */
async function openedCounts(restaurantId, hashes, tz, at) {
    const { dayStart, monthStart } = periodStarts(at, tz);
    const out = new Map();
    for (const part of chunks(hashes)) {
        const rows = await MessageOutbox.aggregate([
            // a message counts at its opened time (wa.me) or, for provider channels, at its sent time
            { $match: { restaurant: restaurantId, phoneHash: { $in: part }, $or: [{ openedAt: { $gte: monthStart } }, { sentAt: { $gte: monthStart }, channel: { $ne: 'whatsapp_link' } }] } },
            { $group: { _id: '$phoneHash', month: { $sum: 1 }, day: { $sum: { $cond: [{ $gte: [{ $ifNull: ['$openedAt', '$sentAt'] }, dayStart] }, 1, 0] } } } },
        ]);
        for (const r of rows) out.set(r._id, { day: r.day, month: r.month });
    }
    return out;
}

const atCap = (u, cfg) => !!u && (u.day >= cfg.perContactPerDay || u.month >= cfg.perContactPerMonth);

/** Resolve the selected keys to customer records. Throws TOO_MANY (400). */
async function resolveSelection(scope, sel, { fullPhoneSearch, at }) {
    let keys;
    if (sel.contactKeys) keys = [...new Set(sel.contactKeys)];
    else {
        const f = sel.filter || {};
        const { rows, total } = await view.listCustomers(scope, {
            search: f.search || '', filter: f.filter || 'all', lapsedDays: f.lapsedDays || 30,
            page: 1, limit: MAX_KEYS + 1, fullPhoneSearch, now: at,
        });
        if (total > MAX_KEYS) throw err('TOO_MANY', `Select at most ${MAX_KEYS} customers per batch`, 400);
        keys = rows.map((r) => r.key);
    }
    const recs = new Map();
    if (keys.length) for (const r of await view.loadRecords(scope)) recs.set(r.key, r);
    return { keys, recs };
}

/** First applicable outcome among not_found / suppressed / no_consent, else null. (Customers without a phone are never loaded.) */
async function consentOutcomes(restaurantId, keys, recs) {
    const found = keys.filter((k) => recs.has(k));
    const states = new Map();
    for (const part of chunks(found)) for (const [k, v] of await consent.getConsentStates(restaurantId, part)) states.set(k, v);
    const out = new Map();
    for (const k of keys) {
        const rec = recs.get(k);
        if (!rec) { out.set(k, 'not_found'); continue; }
        const st = states.get(k) || { status: 'not_asked' };
        if (st.status === 'suppressed') out.set(k, 'suppressed');
        else if (!consent.isSendable(st)) out.set(k, 'no_consent');
        else out.set(k, null);
    }
    return out;
}

/** Contact row for a customer record (created from the CRM phone on first use). */
async function ensureContact(restaurantId, rec) {
    if (rec.contact && rec.contact._id) return rec.contact;
    try {
        return await FollowupContact.findOneAndUpdate(
            { restaurant: restaurantId, phoneKey: rec.phoneKey },
            { $set: { phoneHash: rec.key, ...(rec.name ? { name: rec.name } : {}) }, $setOnInsert: { source: 'crm' } },
            { upsert: true, returnDocument: 'after' },
        );
    } catch (e) {
        if (isDup(e)) return FollowupContact.findOne({ restaurant: restaurantId, phoneKey: rec.phoneKey });
        throw e;
    }
}

async function mapLimited(items, fn) {
    const out = [];
    for (let i = 0; i < items.length; i += PARALLEL) out.push(...await Promise.all(items.slice(i, i + PARALLEL).map(fn)));
    return out;
}

// ---------------------------------------------------------------- send

async function planSend(ctx, offer, sel) {
    const { restaurantId, tz, cfg, at } = ctx;
    const { keys, recs } = await resolveSelection(ctx.scope, sel, { fullPhoneSearch: ctx.fullPhoneSearch, at });
    const outcomes = new Map();
    if (!offerIsLive(offer, tz, at)) {
        for (const k of keys) outcomes.set(k, 'offer_inactive');
        return { keys, recs, outcomes };
    }
    const base = await consentOutcomes(restaurantId, keys, recs);
    const open = keys.filter((k) => base.get(k) === null);
    const vouchers = new Map();
    const sendRows = new Set();
    for (const part of chunks(open)) {
        for (const v of await FollowupVoucher.find({ restaurant: restaurantId, offer: offer._id, phoneHash: { $in: part } }).select('phoneHash status').lean()) vouchers.set(v.phoneHash, v);
        for (const r of await MessageOutbox.find({ restaurant: restaurantId, dedupeKey: { $in: part.map((k) => sendKey(offer._id, k, 0)) } }).select('phoneHash').lean()) sendRows.add(r.phoneHash);
    }
    const usage = await openedCounts(restaurantId, open, tz, at);
    for (const k of keys) {
        let o = base.get(k);
        if (o === null) {
            const v = vouchers.get(k);
            if (v && (sendRows.has(k) || v.status !== 'issued')) o = 'already_sent';
            else if (atCap(usage.get(k), cfg)) o = 'capped';
            else o = 'eligible';
        }
        outcomes.set(k, o);
    }
    return { keys, recs, outcomes };
}

const sendKey = (offerId, hash, n) => `offer:${offerId}:${hash}:${n}`;

/**
 * Channel and initial fields of a new outbox row for the configured mode. wa.me: 'ready' (the owner taps it).
 * mock: 'pending' for the worker, due now, or at the next window opening when queued outside the quiet hours.
 */
function rowMode(ctx) {
    if (ctx.cfg.mode !== 'mock' && ctx.cfg.mode !== 'whatsapp') return { channel: 'whatsapp_link', status: 'ready' };
    const win = sendWindowStatus(ctx.at, ctx.tz, ctx.cfg.quietStart, ctx.cfg.quietEnd);
    return { channel: ctx.cfg.mode, status: 'pending', nextAttemptAt: win.open ? ctx.at : win.nextOpenAt };
}

/** The voucher for (offer, customer): found or issued (one code per customer per offer). Shared with the automations. */
async function issueVoucher(restaurantId, offer, rec, contact) {
    let voucher = null;
    for (let attempt = 0; attempt < 6 && !voucher; attempt++) {
        voucher = await FollowupVoucher.findOne({ restaurant: restaurantId, offer: offer._id, phoneHash: rec.key });
        if (voucher) break;
        try {
            voucher = await FollowupVoucher.create({
                restaurant: restaurantId, offer: offer._id, contact: contact._id, phoneHash: rec.key, code: generateCode(),
            });
        } catch (e) {
            if (!isDup(e)) throw e; // code collision: loop and try a new code; (offer, hash) collision: the findOne above finds it
        }
    }
    if (!voucher) throw new Error('Could not issue a voucher code');
    return voucher;
}

/** Create (or repair) the voucher and the send row. { ok:true, outboxId } or { ok:false } when already queued. */
async function queueOne(ctx, offer, rec) {
    const { restaurantId, userId } = ctx;
    const contact = await ensureContact(restaurantId, rec);
    const voucher = await issueVoucher(restaurantId, offer, rec, contact);
    if (voucher.status !== 'issued') return { ok: false };
    try {
        const row = await MessageOutbox.create({
            restaurant: restaurantId, offer: offer._id, voucher: voucher._id, contact: contact._id, phoneHash: rec.key,
            phoneMasked: maskPhone(rec.phoneKey), ...rowMode(ctx), kind: 'send', reminderNumber: 0, templateKey: 'offer',
            dedupeKey: sendKey(offer._id, rec.key, 0), createdBy: userId || null,
        });
        return { ok: true, outboxId: row._id };
    } catch (e) {
        if (isDup(e)) return { ok: false };
        throw e;
    }
}

async function runSend(ctx, offer, sel, { preview }) {
    const plan = await planSend(ctx, offer, sel);
    const outcomes = new Map(plan.outcomes);
    const items = [];
    if (!preview) {
        const eligible = plan.keys.filter((k) => outcomes.get(k) === 'eligible');
        const results = await mapLimited(eligible, (k) => queueOne(ctx, offer, plan.recs.get(k)));
        eligible.forEach((k, i) => {
            if (results[i].ok) items.push({ outboxId: String(results[i].outboxId), key: k, status: rowMode(ctx).status });
            else outcomes.set(k, 'already_sent');
        });
    }
    return finish(SEND_OUTCOMES, plan.keys, outcomes, items, preview);
}

function finish(list, keys, outcomes, items, preview) {
    const counts = emptyCounts(list);
    counts.selected = keys.length;
    for (const k of keys) counts[outcomes.get(k)] += 1;
    return preview ? { preview: true, counts } : { preview: false, counts, queued: items.length, items };
}

// ---------------------------------------------------------------- remind

async function planRemind(ctx, offer, sel) {
    const { restaurantId, tz, cfg, at } = ctx;
    const { keys, recs } = await resolveSelection(ctx.scope, sel, { fullPhoneSearch: ctx.fullPhoneSearch, at });
    const outcomes = new Map();
    const numbers = new Map(); // key -> { n, repair, voucherId }
    if (!offerIsLive(offer, tz, at)) {
        for (const k of keys) outcomes.set(k, 'offer_inactive');
        return { keys, recs, outcomes, numbers };
    }
    const base = await consentOutcomes(restaurantId, keys, recs);
    const open = keys.filter((k) => base.get(k) === null);
    const vouchers = new Map();
    const rows = new Map(); // `${hash}:${n}` -> status
    for (const part of chunks(open)) {
        for (const v of await FollowupVoucher.find({ restaurant: restaurantId, offer: offer._id, phoneHash: { $in: part } }).select('phoneHash status reminderCount').lean()) vouchers.set(v.phoneHash, v);
        for (const r of await MessageOutbox.find({ restaurant: restaurantId, offer: offer._id, phoneHash: { $in: part } }).select('phoneHash reminderNumber status').lean()) rows.set(`${r.phoneHash}:${r.reminderNumber}`, r.status);
    }
    const usage = await openedCounts(restaurantId, open, tz, at);
    const maxN = Math.min(cfg.maxReminders, 2);
    for (const k of keys) {
        let o = base.get(k);
        if (o === null) {
            const v = vouchers.get(k);
            if (!v) o = 'no_voucher';
            else if (v.status !== 'issued') o = 'voucher_closed';
            else {
                const rc = v.reminderCount || 0;
                // counter claimed but its row never written (crash): finish that reminder instead of claiming another
                const repair = rc >= 1 && !rows.has(`${k}:${rc}`);
                const n = repair ? rc : rc + 1;
                const prev = rows.get(`${k}:${n - 1}`);
                if (n > maxN) o = 'max_reminders';
                else if (prev !== 'opened' && prev !== 'sent' && prev !== 'delivered' && prev !== 'read') o = 'not_sent_yet';
                else if (atCap(usage.get(k), cfg)) o = 'capped';
                else { o = 'eligible'; numbers.set(k, { n, repair, voucherId: v._id }); }
            }
        }
        outcomes.set(k, o);
    }
    return { keys, recs, outcomes, numbers };
}

async function remindOne(ctx, offer, rec, { n, repair, voucherId }) {
    const { restaurantId, userId } = ctx;
    if (!repair) {
        const claimed = await FollowupVoucher.findOneAndUpdate(
            { restaurant: restaurantId, _id: voucherId, status: 'issued', reminderCount: n - 1 },
            { $set: { reminderCount: n, lastReminderAt: now() } }, { returnDocument: 'after' },
        );
        if (!claimed) return { ok: false, reason: 'not_sent_yet' }; // another request took this reminder number
    }
    const contact = await ensureContact(restaurantId, rec);
    try {
        const row = await MessageOutbox.create({
            restaurant: restaurantId, offer: offer._id, voucher: voucherId, contact: contact._id, phoneHash: rec.key,
            phoneMasked: maskPhone(rec.phoneKey), ...rowMode(ctx), kind: 'reminder', reminderNumber: n, templateKey: 'reminder',
            dedupeKey: sendKey(offer._id, rec.key, n), createdBy: userId || null,
        });
        return { ok: true, outboxId: row._id };
    } catch (e) {
        if (isDup(e)) return { ok: false, reason: 'not_sent_yet' }; // the row for this number exists: counter stays
        if (!repair) {
            await FollowupVoucher.updateOne({ restaurant: restaurantId, _id: voucherId, reminderCount: n }, { $set: { reminderCount: n - 1 } }).catch(() => {});
        }
        throw e;
    }
}

async function runRemind(ctx, offer, sel, { preview }) {
    const plan = await planRemind(ctx, offer, sel);
    const outcomes = new Map(plan.outcomes);
    const items = [];
    if (!preview) {
        const eligible = plan.keys.filter((k) => outcomes.get(k) === 'eligible');
        const results = await mapLimited(eligible, (k) => remindOne(ctx, offer, plan.recs.get(k), plan.numbers.get(k)));
        eligible.forEach((k, i) => {
            if (results[i].ok) items.push({ outboxId: String(results[i].outboxId), key: k, status: rowMode(ctx).status });
            else outcomes.set(k, results[i].reason);
        });
    }
    return finish(REMIND_OUTCOMES, plan.keys, outcomes, items, preview);
}

// ---------------------------------------------------------------- outbox

function serialize(row, offers, contacts) {
    const offer = offers.get(String(row.offer));
    const contact = contacts.get(String(row.contact));
    return {
        id: String(row._id), offerId: row.offer ? String(row.offer) : null, offerTitle: offer ? offer.title : '', automationType: row.automationType || null,
        key: row.phoneHash, name: contact ? contact.name || '' : '', phone: row.phoneMasked,
        channel: row.channel, kind: row.kind, reminderNumber: row.reminderNumber, status: row.status,
        skipReason: row.skipReason || '', createdAt: row.createdAt, openedAt: row.openedAt, sentAt: row.sentAt,
        attempts: row.attempts || 0, nextAttemptAt: row.nextAttemptAt || null, lastError: row.errorCode || '', costUnits: row.costUnits || 0,
        providerStatusAt: row.providerStatusAt || null,
    };
}

async function decorateRows(restaurantId, rows) {
    const offerIds = [...new Set(rows.filter((r) => r.offer).map((r) => String(r.offer)))]; // automation first_visit rows have no offer
    const contactIds = [...new Set(rows.map((r) => String(r.contact)))];
    const [offers, contacts] = await Promise.all([
        offerIds.length ? FollowupOffer.find({ restaurant: restaurantId, _id: { $in: offerIds } }).select('title').lean() : [],
        contactIds.length ? FollowupContact.find({ restaurant: restaurantId, _id: { $in: contactIds } }).select('name').lean() : [],
    ]);
    const om = new Map(offers.map((o) => [String(o._id), o]));
    const cm = new Map(contacts.map((c) => [String(c._id), c]));
    return rows.map((r) => serialize(r, om, cm));
}

async function listOutbox(restaurantId, { filter, page, limit }) {
    const [rows, total] = await Promise.all([
        MessageOutbox.find({ restaurant: restaurantId, ...filter }).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit)
            .select('-voucher -dedupeKey').lean(),
        MessageOutbox.countDocuments({ restaurant: restaurantId, ...filter }),
    ]);
    const items = await decorateRows(restaurantId, rows);
    return { items, total };
}

async function getRow(restaurantId, id) {
    return MessageOutbox.findOne({ restaurant: restaurantId, _id: id });
}

async function templateBody(restaurantId, key) {
    const t = await MessageTemplate.findOne({ restaurant: restaurantId, key, channel: 'whatsapp', language: 'en' }).select('body').lean();
    return t && t.body ? t.body : DEFAULT_TEMPLATES[key];
}

async function revert(restaurantId, row, openedAt) {
    await MessageOutbox.updateOne(
        { restaurant: restaurantId, _id: row._id, status: 'opened', openedAt },
        { $set: { status: 'ready', openedAt: null, openedBy: null } },
    );
}

/** Increment the day's counter only while below `cap`. true when counted. */
async function countDailyOpen(restaurantId, day, cap) {
    try {
        await MessageUsage.updateOne({ restaurant: restaurantId, day }, { $setOnInsert: { waLinkOpened: 0 } }, { upsert: true });
    } catch (e) { if (!isDup(e)) throw e; }
    const doc = await MessageUsage.findOneAndUpdate(
        { restaurant: restaurantId, day, $expr: { $lt: [{ $add: [{ $ifNull: ['$waLinkOpened', 0] }, { $ifNull: ['$providerSent', 0] }] }, cap] } },
        { $inc: { waLinkOpened: 1 } }, { returnDocument: 'after' },
    );
    return !!doc;
}

/** Opens a queued row: runs every gate, marks it opened, returns { url, item }. Throws FollowupError (409) on a gate. */
async function openRow(ctx, rowId) {
    const { restaurantId, tz, cfg, userId } = ctx;
    const at = ctx.at;
    let row = await getRow(restaurantId, rowId);
    if (!row) throw err('NOT_FOUND', 'Message not found', 404);
    if (!['ready', 'opened'].includes(row.status)) throw err('NOT_OPENABLE', `This message is ${row.status} and cannot be opened`);
    const reopen = row.status === 'opened';

    const [offer, voucher, contact] = await Promise.all([
        FollowupOffer.findOne({ restaurant: restaurantId, _id: row.offer }).lean(),
        FollowupVoucher.findOne({ restaurant: restaurantId, _id: row.voucher }).lean(),
        FollowupContact.findOne({ restaurant: restaurantId, _id: row.contact }).lean(),
    ]);
    // an automation row without an offer (first_visit thank-you) has no offer / voucher to check
    if (row.offer && !offerIsLive(offer, tz, at)) throw err('OFFER_INACTIVE', 'This offer is not active, so its messages cannot go out');
    if (row.offer && (!voucher || voucher.status !== 'issued')) throw err('VOUCHER_CLOSED', 'This offer code is no longer open');
    const st = (await consent.getConsentStates(restaurantId, [row.phoneHash])).get(row.phoneHash);
    if (st.status === 'suppressed') throw err('SUPPRESSED', 'This customer asked to stop receiving messages');
    if (!consent.isSendable(st)) throw err('NO_CONSENT', 'This customer has not agreed to receive offers');
    if (!contact || !contact.phoneKey) throw err('NO_PHONE', 'This customer has no phone number');

    const win = sendWindowStatus(at, tz, cfg.quietStart, cfg.quietEnd);
    if (!win.open) {
        throw err('OUTSIDE_QUIET_HOURS', `Messages can go out from ${win.opensAtLabel}`, 409,
            { nextOpenAt: win.nextOpenAt.toISOString(), opensAtLabel: win.opensAtLabel });
    }

    let usedRow = row;
    if (!reopen) {
        const checkContactCaps = async () => {
            const { dayStart, monthStart } = periodStarts(at, tz);
            const base = { restaurant: restaurantId, phoneHash: row.phoneHash, _id: { $ne: row._id } };
            const [d, m] = await Promise.all([
                MessageOutbox.countDocuments({ ...base, $or: [{ openedAt: { $gte: dayStart } }, { sentAt: { $gte: dayStart }, channel: { $ne: 'whatsapp_link' } }] }),
                MessageOutbox.countDocuments({ ...base, $or: [{ openedAt: { $gte: monthStart } }, { sentAt: { $gte: monthStart }, channel: { $ne: 'whatsapp_link' } }] }),
            ]);
            if (d >= cfg.perContactPerDay) return err('CONTACT_CAP_DAY', 'This customer already received a message today');
            if (m >= cfg.perContactPerMonth) return err('CONTACT_CAP_MONTH', 'This customer reached the monthly message limit');
            return null;
        };
        const early = await checkContactCaps();
        if (early) throw early;

        usedRow = await MessageOutbox.findOneAndUpdate(
            { restaurant: restaurantId, _id: row._id, status: 'ready' },
            { $set: { status: 'opened', openedAt: at, openedBy: userId || null } }, { returnDocument: 'after' },
        );
        if (!usedRow) {
            // lost the race: someone opened it first. Treat as a re-open (no second count) if still opened.
            usedRow = await getRow(restaurantId, rowId);
            if (!usedRow || usedRow.status !== 'opened') throw err('NOT_OPENABLE', 'This message can no longer be opened');
        } else {
            const late = await checkContactCaps();
            if (late) { await revert(restaurantId, row, at); throw late; }
            const counted = await countDailyOpen(restaurantId, businessDateOf(at, tz), cfg.dailyCap);
            if (!counted) {
                await revert(restaurantId, row, at);
                throw err('DAILY_CAP', `The daily limit of ${cfg.dailyCap} messages has been reached`);
            }
        }
    }

    const body = await templateBody(restaurantId, usedRow.templateKey);
    const text = renderTemplate(body, {
        name: String(contact.name || '').trim().split(/\s+/)[0] || 'there',
        offer: offer ? offer.title : '', code: voucher ? formatCode(voucher.code) : '', valid_till: offer ? formatYmd(offer.validTo) : '', restaurant: ctx.restaurantName,
        ...(await require('./followupAutomation').extraVariables(restaurantId, usedRow)),
    });
    const url = buildWaLink(contact.phoneKey, text);
    const [item] = await decorateRows(restaurantId, [usedRow.toObject ? usedRow.toObject() : usedRow]);
    return { url, item };
}

/** Puts a CANCELLED row back to 'ready' (same row, voucher, code, dedupeKey). Throws FollowupError 409 on a gate. */
async function requeueRow(ctx, rowId) {
    const { restaurantId, tz, at } = ctx;
    const row = await getRow(restaurantId, rowId);
    if (!row) throw err('NOT_FOUND', 'Message not found', 404);
    if (row.status !== 'cancelled') throw err('NOT_CANCELLED', 'Only a cancelled message can be put back in the queue');
    const [offer, voucher] = await Promise.all([
        FollowupOffer.findOne({ restaurant: restaurantId, _id: row.offer }).lean(),
        FollowupVoucher.findOne({ restaurant: restaurantId, _id: row.voucher }).lean(),
    ]);
    const st = (await consent.getConsentStates(restaurantId, [row.phoneHash])).get(row.phoneHash) || { status: 'not_asked' };
    if (st.status === 'suppressed') throw err('SUPPRESSED', 'This customer asked to stop receiving messages');
    if (!consent.isSendable(st)) throw err('NO_CONSENT', 'This customer has not agreed to receive offers');
    if (row.offer && !offerIsLive(offer, tz, at)) throw err('OFFER_INACTIVE', 'This offer is not active, so its messages cannot go out');
    if (row.offer && (!voucher || voucher.status !== 'issued')) throw err('VOUCHER_CLOSED', 'This offer code is no longer open');
    // a provider (mock) row goes back to the worker's queue, due now; a wa.me row waits for the owner
    const back = isProviderChannel(row.channel)
        ? { status: 'pending', nextAttemptAt: at, attempts: 0, claimedUntil: null, skipReason: '', errorCode: '' }
        : { status: 'ready' };
    const updated = await MessageOutbox.findOneAndUpdate(
        { restaurant: restaurantId, _id: row._id, status: 'cancelled' }, { $set: back }, { returnDocument: 'after' },
    );
    if (!updated) throw err('NOT_CANCELLED', 'Only a cancelled message can be put back in the queue');
    const [item] = await decorateRows(restaurantId, [updated.toObject()]);
    return { item };
}

async function transition(restaurantId, rowId, fromList, set) {
    const updated = await MessageOutbox.findOneAndUpdate(
        { restaurant: restaurantId, _id: rowId, status: { $in: fromList } }, { $set: set }, { returnDocument: 'after' },
    );
    if (updated) { const [item] = await decorateRows(restaurantId, [updated.toObject()]); return { item }; }
    const exists = await MessageOutbox.exists({ restaurant: restaurantId, _id: rowId });
    return { item: null, missing: !exists };
}

const markSent = (restaurantId, rowId) => transition(restaurantId, rowId, ['opened'], { status: 'sent', sentAt: now() });
const cancelRow = (restaurantId, rowId) => transition(restaurantId, rowId, ['ready', 'opened', 'pending'], { status: 'cancelled' });

module.exports = {
    MAX_KEYS, SEND_OUTCOMES, REMIND_OUTCOMES, now, loadConfig, offerIsLive, templateBody, periodStarts, atCap, openedCounts, ensureContact, issueVoucher, runSend, runRemind, listOutbox, openRow, markSent, cancelRow, requeueRow,
};
