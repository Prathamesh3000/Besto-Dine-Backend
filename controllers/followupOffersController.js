'use strict';

/**
 * Customer Follow-up: offers, message templates, config and usage (docs/customer-followup.md sections 3, 4, 7).
 * Send / outbox live in followupSendController.
 */
const FollowupOffer = require('../models/followupOffer');
const MessageTemplate = require('../models/messageTemplate');
const FollowupConfig = require('../models/followupConfig');
const asyncHandler = require('../utils/asyncHandler');
const { tenantId } = require('../utils/tenantScope');
const { isPlainId, toIdString } = require('../utils/tenantRefs');
const { safeTz, businessDateOf } = require('../utils/businessDate');
const { validateTemplateBody, renderTemplate, formatYmd, DEFAULT_TEMPLATES } = require('../utils/followupTemplates');
const { sendWindowStatus, resolveConfig } = require('../utils/followupWindow');
const S = require('../services/followupSettings');
const quota = require('../services/followupQuota');
const whatsappSvc = require('../services/followupWhatsapp');
const { recordTenantAudit } = require('../services/tenantAuditService');

const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const NOT_FOUND = (res) => fail(res, 404, 'NOT_FOUND', 'Offer not found');
const tzOf = (req) => safeTz(req.restaurant && req.restaurant.timezone);
const todayOf = (req) => businessDateOf(new Date(), tzOf(req));

/** Wraps a handler: SettingsError -> { success:false, code, message } with its status. */
const h = (fn, msg) => asyncHandler(async (req, res) => {
    if (!tenantId(req)) return fail(res, 400, 'NO_RESTAURANT', 'No restaurant selected');
    try {
        return await fn(req, res);
    } catch (e) {
        if (e && e.name === 'SettingsError') return fail(res, e.status || 400, e.code, e.message);
        throw e;
    }
}, msg);

function intParam(v, def, min, max) {
    if (v === undefined || v === '') return def;
    const n = Number(v);
    return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : def;
}

/** Loads the tenant's offer from :id; sends 400/404 and returns null when it cannot. */
async function loadOffer(req, res) {
    if (!isPlainId(req.params.id)) { fail(res, 400, 'INVALID_ID', 'Invalid offer id'); return null; }
    const offer = await FollowupOffer.findOne({ _id: toIdString(req.params.id), restaurant: tenantId(req) }).lean();
    if (!offer) { NOT_FOUND(res); return null; }
    return offer;
}

async function oneOfferJson(req, offer) {
    const counts = (await S.countsForOffers(offer.restaurant, [offer._id])).get(String(offer._id));
    return S.offerJson(offer, todayOf(req), counts);
}

// @route GET /api/v1/followup/offers
exports.listOffers = h(async (req, res) => {
    const q = req.query;
    const filter = { restaurant: tenantId(req) };
    if (q.status !== undefined && q.status !== '') {
        if (typeof q.status !== 'string' || !['draft', 'active', 'paused', 'archived'].includes(q.status)) return fail(res, 400, 'INVALID_STATUS', 'Unknown status');
        filter.status = q.status;
    }
    const page = intParam(q.page, 1, 1, 100000);
    const limit = intParam(q.limit, 25, 1, 100);
    const [rows, total] = await Promise.all([
        FollowupOffer.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        FollowupOffer.countDocuments(filter),
    ]);
    const counts = await S.countsForOffers(tenantId(req), rows.map((r) => r._id));
    const today = todayOf(req);
    res.status(200).json({ success: true, offers: rows.map((r) => S.offerJson(r, today, counts.get(String(r._id)))), total, page, limit });
}, 'Failed to fetch offers');

// @route POST /api/v1/followup/offers
exports.createOffer = h(async (req, res) => {
    const body = isObj(req.body) ? req.body : {};
    const status = S.parseNewStatus(body.status);
    const clean = S.parseOfferInput(body, { today: todayOf(req) });
    const doc = { restaurant: tenantId(req), createdBy: req.user._id, status, terms: {} };
    for (const [k, v] of Object.entries(clean)) {
        if (k.startsWith('terms.')) doc.terms[k.slice(6)] = v; else doc[k] = v;
    }
    const offer = (await FollowupOffer.create(doc)).toObject();
    await recordTenantAudit(req, {
        action: 'followup.offer_created', entityType: 'followup_offer', entityId: String(offer._id),
        summary: `Created offer "${offer.title}"`,
    });
    res.status(201).json({ success: true, offer: await oneOfferJson(req, offer) });
}, 'Failed to create offer');

// @route GET /api/v1/followup/offers/:id
exports.getOffer = h(async (req, res) => {
    const offer = await loadOffer(req, res);
    if (!offer) return;
    res.status(200).json({ success: true, offer: await oneOfferJson(req, offer), stats: await S.offerStats(offer.restaurant, offer._id) });
}, 'Failed to fetch offer');

// @route PUT /api/v1/followup/offers/:id
exports.updateOffer = h(async (req, res) => {
    const existing = await loadOffer(req, res);
    if (!existing) return;
    if (existing.status === 'archived') return fail(res, 409, 'OFFER_ARCHIVED', 'An archived offer cannot be edited');
    const clean = S.parseOfferInput(req.body, { today: todayOf(req), existing });
    const updated = await FollowupOffer.findOneAndUpdate(
        { _id: existing._id, restaurant: existing.restaurant, status: { $ne: 'archived' } },
        { $set: clean }, { returnDocument: 'after' },
    ).lean();
    if (!updated) return fail(res, 409, 'OFFER_ARCHIVED', 'An archived offer cannot be edited');
    await recordTenantAudit(req, {
        action: 'followup.offer_updated', entityType: 'followup_offer', entityId: String(existing._id),
        summary: `Edited offer "${updated.title}"`,
    });
    res.status(200).json({ success: true, offer: await oneOfferJson(req, updated) });
}, 'Failed to update offer');

const TRANSITIONS = {
    activate: { from: ['draft', 'paused'], to: 'active', verb: 'Activated' },
    pause: { from: ['active'], to: 'paused', verb: 'Paused' },
    archive: { from: ['draft', 'active', 'paused'], to: 'archived', verb: 'Archived' },
};

const transition = (name) => h(async (req, res) => {
    const t = TRANSITIONS[name];
    const existing = await loadOffer(req, res);
    if (!existing) return;
    if (!t.from.includes(existing.status)) return fail(res, 409, 'INVALID_TRANSITION', `A ${existing.status} offer cannot be ${t.to === 'archived' ? 'archived' : t.to === 'active' ? 'activated' : 'paused'}`);
    if (name === 'activate' && existing.validTo < todayOf(req)) return fail(res, 409, 'OFFER_EXPIRED', 'This offer has already ended; change its dates first');
    const updated = await FollowupOffer.findOneAndUpdate(
        { _id: existing._id, restaurant: existing.restaurant, status: { $in: t.from } },
        { $set: { status: t.to } }, { returnDocument: 'after' },
    ).lean();
    if (!updated) return fail(res, 409, 'INVALID_TRANSITION', 'The offer changed, please reload');
    await recordTenantAudit(req, {
        action: 'followup.offer_updated', entityType: 'followup_offer', entityId: String(existing._id),
        summary: `${t.verb} offer "${updated.title}"`,
    });
    res.status(200).json({ success: true, offer: await oneOfferJson(req, updated) });
}, 'Failed to change offer status');
exports.activateOffer = transition('activate');
exports.pauseOffer = transition('pause');
exports.archiveOffer = transition('archive');

// @route GET /api/v1/followup/offers/:id/stats
exports.offerStats = h(async (req, res) => {
    const offer = await loadOffer(req, res);
    if (!offer) return;
    res.status(200).json({ success: true, stats: await S.offerStats(offer.restaurant, offer._id) });
}, 'Failed to fetch offer stats');

// ---- templates ----
const keyOk = (req, res) => {
    if (typeof req.params.key === 'string' && S.TEMPLATE_KEYS.includes(req.params.key)) return req.params.key;
    fail(res, 404, 'NOT_FOUND', 'Template not found');
    return null;
};

// @route GET /api/v1/followup/templates
exports.listTemplates = h(async (req, res) => {
    res.status(200).json({ success: true, templates: await S.listTemplates(tenantId(req)) });
}, 'Failed to fetch templates');

// @route PUT /api/v1/followup/templates/:key
exports.saveTemplate = h(async (req, res) => {
    const key = keyOk(req, res);
    if (!key) return;
    const body = isObj(req.body) ? req.body.body : undefined;
    const problem = validateTemplateBody(body, key);
    if (problem) return fail(res, 400, 'TEMPLATE_INVALID', problem);
    // editing the text of a template that was submitted to WhatsApp unregisters it: it must be submitted again
    // (under a new name: Meta never lets an approved name be re-used with other text)
    const prior = await MessageTemplate.findOne({ restaurant: tenantId(req), key: key, channel: 'whatsapp', language: 'en' }).lean();
    const registered = !!prior && prior.metaStatus !== 'none' && prior.body !== body.trim();
    const row = await MessageTemplate.findOneAndUpdate(
        { restaurant: tenantId(req), key: key, channel: 'whatsapp', language: 'en' },
        {
            $set: { body: body.trim(), updatedBy: req.user._id, ...(registered ? { metaStatus: 'none', metaId: '', metaReason: '', metaName: '' } : {}) },
            ...(registered ? { $inc: { metaVersion: 1 } } : {}),
            $setOnInsert: { category: 'marketing' },
        },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    ).lean();
    await recordTenantAudit(req, {
        action: 'followup.template_changed', entityType: 'followup_template', entityId: key, summary: `Edited the "${key}" message template`,
    });
    res.status(200).json({ success: true, template: S.templateJson(key, row) });
}, 'Failed to save template');

// @route DELETE /api/v1/followup/templates/:key
exports.resetTemplate = h(async (req, res) => {
    const key = keyOk(req, res);
    if (!key) return;
    // a template that was ever submitted keeps its row (its Meta version counter) so a later submit uses a fresh name
    const prior = await MessageTemplate.findOne({ restaurant: tenantId(req), key: key, channel: 'whatsapp', language: 'en' }).lean();
    if (prior && (prior.metaStatus !== 'none' || prior.metaName)) {
        await MessageTemplate.updateOne(
            { restaurant: tenantId(req), _id: prior._id },
            { $set: { body: DEFAULT_TEMPLATES[key], metaStatus: 'none', metaId: '', metaReason: '', metaName: '' }, $inc: { metaVersion: 1 } },
        );
    } else {
        await MessageTemplate.deleteOne({ restaurant: tenantId(req), key: key, channel: 'whatsapp', language: 'en' });
    }
    await recordTenantAudit(req, {
        action: 'followup.template_changed', entityType: 'followup_template', entityId: key, summary: `Reset the "${key}" message template to the default`,
    });
    const kept = await MessageTemplate.findOne({ restaurant: tenantId(req), key: key, channel: 'whatsapp', language: 'en' }).lean();
    res.status(200).json({ success: true, template: S.templateJson(key, kept) });
}, 'Failed to reset template');

// @route POST /api/v1/followup/templates/preview
exports.previewTemplate = h(async (req, res) => {
    const b = isObj(req.body) ? req.body : {};
    if (typeof b.key !== 'string' || !S.TEMPLATE_KEYS.includes(b.key)) return fail(res, 400, 'INVALID_KEY', 'key must be one of: ' + S.TEMPLATE_KEYS.join(', '));
    let body;
    if (b.body !== undefined) {
        const problem = validateTemplateBody(b.body, b.key);
        if (problem) return fail(res, 400, 'TEMPLATE_INVALID', problem);
        body = b.body;
    } else {
        body = await S.getTemplateBody(tenantId(req), b.key);
    }
    let offerTitle = 'Free dessert for two';
    let validTill = S.sampleValidTill(todayOf(req));
    if (b.offerId !== undefined && b.offerId !== null && b.offerId !== '') {
        if (!isPlainId(b.offerId)) return fail(res, 400, 'INVALID_ID', 'Invalid offer id');
        const offer = await FollowupOffer.findOne({ _id: toIdString(b.offerId), restaurant: tenantId(req) }).select('title validTo').lean();
        if (!offer) return NOT_FOUND(res);
        offerTitle = offer.title; validTill = offer.validTo;
    }
    const text = renderTemplate(body, { name: 'Asha', offer: offerTitle, code: 'ABCD-2345', valid_till: formatYmd(validTill), restaurant: req.restaurant.name, review_link: 'https://example.com/review' });
    res.status(200).json({ success: true, text });
}, 'Failed to preview template');

// ---- config / usage ----
async function windowAndUsage(req, config) {
    const tz = tzOf(req);
    const now = new Date();
    const window = { ...sendWindowStatus(now, tz, config.quietStart, config.quietEnd), timezone: tz };
    const usage = await S.usageFor(tenantId(req), businessDateOf(now, tz), config.dailyCap);
    return { window: { ...window, nextOpenAt: window.nextOpenAt ? window.nextOpenAt.toISOString() : null }, usage };
}
const configOut = (c) => ({ mode: c.mode, quietStart: c.quietStart, quietEnd: c.quietEnd, dailyCap: c.dailyCap, perContactPerDay: c.perContactPerDay, perContactPerMonth: c.perContactPerMonth, maxReminders: c.maxReminders, requirePhoneCheck: c.requirePhoneCheck !== false });

// @route GET /api/v1/followup/config
exports.getConfig = h(async (req, res) => {
    const config = await S.getConfig(tenantId(req));
    const { window, usage } = await windowAndUsage(req, config);
    res.status(200).json({ success: true, config: configOut(config), window, usage });
}, 'Failed to fetch config');

// @route PUT /api/v1/followup/config
exports.updateConfig = h(async (req, res) => {
    const current = await S.getConfig(tenantId(req));
    const clean = S.parseConfigInput(req.body, current);
    if (clean.mode === 'whatsapp') {
        const ready = await whatsappSvc.readiness(tenantId(req));
        if (!ready.ready) return res.status(409).json({ success: false, code: 'WHATSAPP_NOT_READY', message: 'WhatsApp is not ready for sending yet', missing: ready.missing });
    }
    const row = await FollowupConfig.findOneAndUpdate(
        { restaurant: tenantId(req), key: 'main' },
        { $set: { ...clean, updatedBy: req.user._id }, ...(clean.mode ? {} : { $setOnInsert: { mode: 'whatsapp_link' } }) },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    ).lean();
    const config = resolveConfig(row);
    await recordTenantAudit(req, {
        action: 'followup.config_changed', entityType: 'followup_config', entityId: 'main',
        summary: `Changed follow-up settings: ${Object.keys(clean).join(', ') || 'no changes'}`,
        before: configOut(current), after: configOut(config),
    });
    res.status(200).json({ success: true, config: configOut(config) });
}, 'Failed to update config');

// @route GET /api/v1/followup/usage
exports.getUsage = h(async (req, res) => {
    const config = await S.getConfig(tenantId(req));
    const { window, usage } = await windowAndUsage(req, config);
    const tz = tzOf(req);
    const mq = await quota.getUsage(tenantId(req), { at: new Date(), tz, limit: (req.restaurant.subscription?.limits?.messagesPerMonth) || 0 });
    res.status(200).json({
        success: true,
        usage: {
            ...usage, windowOpen: window.open, nextOpenAt: window.nextOpenAt, mode: config.mode,
            today: { day: usage.day, waLinkOpened: usage.waLinkOpened, providerSent: usage.providerSent, used: usage.waLinkOpened + usage.providerSent, cap: usage.dailyCap, remaining: usage.remaining },
            // wa.me opens never count here (decision D5): only provider (mock / whatsapp / sms) sends do
            month: { period: mq.period, used: mq.used, limit: mq.limit, remaining: mq.remaining, providerChannel: config.mode !== 'whatsapp_link' },
        },
    });
}, 'Failed to fetch usage');

