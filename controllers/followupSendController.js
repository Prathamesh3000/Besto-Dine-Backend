'use strict';

/**
 * Customer Follow-up send endpoints (wa.me mode): send / remind (queue), outbox log, open, mark-sent, cancel, requeue.
 * Logic lives in services/followupSend. Nothing here logs or returns a full phone number or a message body
 * (the open endpoint returns the wa.me url, which the owner needs to tap).
 */
const FollowupOffer = require('../models/followupOffer');
const MessageOutbox = require('../models/messageOutbox');
const asyncHandler = require('../utils/asyncHandler');
const { tenantId, strictBranchFilter, pinnedBranchId } = require('../utils/tenantScope');
const { refOwned, toIdString } = require('../utils/tenantRefs');
const { FollowupError } = require('../utils/followupPhone');
const { canViewFullPhone } = require('../utils/followupAccess');
const { safeTz, isValidYmd, startOfBusinessDate, addDays } = require('../utils/businessDate');
const view = require('../services/followupCustomerView');
const send = require('../services/followupSend');
const { followupAvailable } = require('./followupConsentController');
const { recordTenantAudit } = require('../services/tenantAuditService');

const FILTERS = ['all', 'optedIn', 'birthdayThisMonth', 'anniversaryThisMonth', 'lapsed', 'vip'];
const STATUSES = ['pending', 'claimed', 'ready', 'opened', 'sent', 'delivered', 'read', 'cancelled', 'skipped', 'failed'];
const KINDS = ['send', 'reminder', 'automation'];
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = (code, message) => new FollowupError(code, message, 400);

const fail = (res, e) => res.status(e.status || 400).json({ success: false, code: e.code, message: e.message, ...(e.extra || {}) });

const handler = (fn, msg) => asyncHandler(async (req, res) => {
    try {
        if (!tenantId(req)) return fail(res, bad('NO_RESTAURANT', 'No restaurant selected'));
        if (!followupAvailable(req.restaurant)) {
            return fail(res, new FollowupError('FOLLOWUP_UNAVAILABLE', 'Customer Follow-up is not available for this restaurant', 403));
        }
        return await fn(req, res);
    } catch (e) {
        if (e instanceof FollowupError || (e && e.name === 'FollowupError')) return fail(res, e);
        throw e;
    }
}, msg);

async function loadCtx(req) {
    const cfg = await send.loadConfig(tenantId(req));
    return {
        restaurantId: tenantId(req), restaurantName: req.restaurant.name, tz: safeTz(req.restaurant.timezone), cfg,
        at: send.now(), userId: req.user._id, fullPhoneSearch: canViewFullPhone(req.user),
        scope: view.scopeFromReq(req, { strictBranchFilter, pinnedBranchId }),
    };
}

async function loadOffer(req, id) {
    if (!toIdString(id)) throw bad('INVALID_ID', 'Invalid offer id');
    if (!(await refOwned(FollowupOffer, id, tenantId(req)))) throw new FollowupError('NOT_FOUND', 'Offer not found', 404);
    return FollowupOffer.findOne({ _id: id, restaurant: tenantId(req) }).lean();
}

function parseSelection(body) {
    if (!isObj(body)) throw bad('INVALID_BODY', 'Send a JSON body');
    const unknown = Object.keys(body).filter((k) => !['channel', 'contactKeys', 'allMatching', 'filter'].includes(k));
    if (unknown.length) throw bad('INVALID_BODY', `Unknown field: ${unknown[0].slice(0, 40)}`);
    // The queued channel always follows the restaurant's configured mode (whatsapp_link, mock or whatsapp); a client that
    // still sends 'whatsapp_link' in mock mode is not an error.
    if (!['whatsapp_link', 'mock'].includes(body.channel)) throw bad('CHANNEL_NOT_AVAILABLE', "Only the 'whatsapp_link' and 'mock' channels are available");
    const hasKeys = body.contactKeys !== undefined;
    const hasAll = body.allMatching !== undefined;
    if (hasKeys === hasAll) throw bad('INVALID_SELECTION', 'Send either contactKeys or allMatching');
    if (hasKeys) {
        if (body.filter !== undefined) throw bad('INVALID_SELECTION', 'filter can only be used with allMatching');
        const k = body.contactKeys;
        if (!Array.isArray(k) || !k.length) throw bad('INVALID_SELECTION', 'contactKeys must be a non-empty list');
        if (k.length > send.MAX_KEYS) throw bad('TOO_MANY', `Select at most ${send.MAX_KEYS} customers per batch`);
        if (k.some((x) => typeof x !== 'string' || !x || x.length > 128)) throw bad('INVALID_SELECTION', 'contactKeys must be customer keys');
        return { contactKeys: k };
    }
    if (body.allMatching !== true) throw bad('INVALID_SELECTION', 'allMatching must be true');
    const f = body.filter === undefined ? {} : body.filter;
    if (!isObj(f)) throw bad('INVALID_FILTER', 'filter must be an object');
    if (Object.keys(f).some((x) => !['filter', 'lapsedDays', 'search'].includes(x))) throw bad('INVALID_FILTER', 'Unknown filter field');
    if (f.filter !== undefined && !FILTERS.includes(f.filter)) throw bad('INVALID_FILTER', 'Unknown filter');
    if (f.lapsedDays !== undefined && !(Number.isInteger(f.lapsedDays) && f.lapsedDays >= 1 && f.lapsedDays <= 3650)) throw bad('INVALID_FILTER', 'lapsedDays must be 1-3650');
    if (f.search !== undefined && (typeof f.search !== 'string' || f.search.length > 100)) throw bad('INVALID_FILTER', 'search must be text up to 100 characters');
    return { filter: f };
}

const reply = (res, result) => {
    const { counts, ...rest } = result;
    return res.status(200).json({ success: true, ...rest, counts });
};

async function batch(req, res, run, label) {
    const offer = await loadOffer(req, req.params.id);
    const sel = parseSelection(req.body);
    const preview = req.query.preview === 'true';
    const result = await run(await loadCtx(req), offer, sel, { preview });
    if (!preview) {
        await recordTenantAudit(req, {
            action: 'followup.send_batch', entityType: 'followup_offer', entityId: String(offer._id),
            summary: `${label}: ${result.queued} of ${result.counts.selected} selected customers queued for "${offer.title}"`,
            after: { kind: label, counts: result.counts },
        });
    }
    return reply(res, result);
}

// @route POST /api/v1/followup/offers/:id/send
exports.sendOffer = handler((req, res) => batch(req, res, send.runSend, 'send'), 'Failed to queue messages');

// @route POST /api/v1/followup/offers/:id/remind
exports.remindOffer = handler((req, res) => batch(req, res, send.runRemind, 'reminder'), 'Failed to queue reminders');

function intParam(v, def, min, max) {
    if (v === undefined || v === '') return def;
    const n = Number(v);
    return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : def;
}

function dateBound(v, tz, isTo) {
    if (v === undefined || v === '') return null;
    if (typeof v !== 'string') throw bad('INVALID_DATE', 'Invalid date');
    if (isValidYmd(v)) return startOfBusinessDate(isTo ? addDays(v, 1) : v, tz);
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw bad('INVALID_DATE', 'Invalid date');
    return d;
}

// @route GET /api/v1/followup/outbox
exports.listOutbox = handler(async (req, res) => {
    const q = req.query;
    const filter = {};
    if (q.status !== undefined && q.status !== '') {
        if (!STATUSES.includes(q.status)) throw bad('INVALID_STATUS', 'Unknown status');
        filter.status = q.status;
    }
    if (q.kind !== undefined && q.kind !== '') {
        if (!KINDS.includes(q.kind)) throw bad('INVALID_KIND', 'Unknown kind');
        filter.kind = q.kind;
    }
    if (q.offer !== undefined && q.offer !== '') {
        if (!toIdString(q.offer)) throw bad('INVALID_ID', 'Invalid offer id');
        filter.offer = q.offer;
    }
    const tz = safeTz(req.restaurant.timezone);
    const from = dateBound(q.from, tz, false);
    const to = dateBound(q.to, tz, true);
    if (from || to) filter.createdAt = { ...(from ? { $gte: from } : {}), ...(to ? { $lt: to } : {}) };
    const page = intParam(q.page, 1, 1, 100000);
    const limit = intParam(q.limit, 25, 1, 100);
    const { items, total } = await send.listOutbox(tenantId(req), { filter, page, limit });
    res.status(200).json({ success: true, items, total, page, limit });
}, 'Failed to fetch the send log');

function rowId(req) {
    if (!toIdString(req.params.id)) throw bad('INVALID_ID', 'Invalid message id');
    return req.params.id;
}

// @route POST /api/v1/followup/outbox/:id/open
exports.openMessage = handler(async (req, res) => {
    const id = rowId(req);
    if (!(await refOwned(MessageOutbox, id, tenantId(req)))) throw new FollowupError('NOT_FOUND', 'Message not found', 404);
    const { url, item } = await send.openRow(await loadCtx(req), id);
    await recordTenantAudit(req, {
        action: 'followup.link_opened', entityType: 'followup_message', entityId: item.id,
        summary: 'A WhatsApp message link was opened',
    });
    res.status(200).json({ success: true, url, item });
}, 'Failed to open the message');

const mutate = (fn, missing, conflictCode, conflictMsg) => handler(async (req, res) => {
    const id = rowId(req);
    if (!(await refOwned(MessageOutbox, id, tenantId(req)))) throw new FollowupError('NOT_FOUND', missing, 404);
    const r = await fn(tenantId(req), id);
    if (!r.item) throw new FollowupError(conflictCode, conflictMsg, 409);
    res.status(200).json({ success: true, item: r.item });
}, 'Failed to update the message');

// @route POST /api/v1/followup/outbox/:id/mark-sent
exports.markSent = mutate(send.markSent, 'Message not found', 'NOT_OPENED', 'Open the message first, then mark it sent');

// @route POST /api/v1/followup/outbox/:id/cancel
exports.cancelMessage = mutate(send.cancelRow, 'Message not found', 'NOT_CANCELLABLE', 'Only a waiting or opened message can be cancelled');

// @route POST /api/v1/followup/outbox/:id/requeue  (cancelled -> ready, same row and code; consent re-checked)
exports.requeueMessage = handler(async (req, res) => {
    const id = rowId(req);
    if (!(await refOwned(MessageOutbox, id, tenantId(req)))) throw new FollowupError('NOT_FOUND', 'Message not found', 404);
    const { item } = await send.requeueRow(await loadCtx(req), id);
    await recordTenantAudit(req, {
        action: 'followup.requeue', entityType: 'followup_message', entityId: item.id,
        summary: 'A cancelled message was put back in the queue',
    });
    res.status(200).json({ success: true, item });
}, 'Failed to requeue the message');

// shared with followupWorkerController (run-now, simulated inbound)
exports.handler = handler;
exports.loadCtx = loadCtx;
