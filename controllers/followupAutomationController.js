'use strict';

/**
 * Customer Follow-up automations (Slice 4): list, edit, preview, run now, log. Logic lives in
 * services/followupAutomation. Nothing here returns a phone number (previews show masked numbers) or a message body.
 */
const { tenantId } = require('../utils/tenantScope');
const { FollowupError } = require('../utils/followupPhone');
const send = require('../services/followupSend');
const auto = require('../services/followupAutomation');
const { handler } = require('./followupSendController');
const { recordTenantAudit } = require('../services/tenantAuditService');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = (message) => new FollowupError('AUTOMATION_INVALID', message, 400);

function typeOf(req) {
    if (!auto.TYPES.includes(req.params.type)) throw new FollowupError('NOT_FOUND', 'Automation not found', 404);
    return req.params.type;
}

function intParam(v, def, min, max) {
    if (v === undefined || v === '') return def;
    const n = Number(v);
    return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : def;
}

// @route GET /api/v1/followup/automations
exports.list = handler(async (req, res) => {
    const cfg = await send.loadConfig(tenantId(req));
    res.status(200).json({ success: true, mode: cfg.mode, canAutoSend: auto.isProviderMode(cfg.mode), automations: await auto.listAutomations(tenantId(req)) });
}, 'Failed to fetch automations');

// @route PUT /api/v1/followup/automations/:type   { enabled, offerId?, params? }
exports.update = handler(async (req, res) => {
    const type = typeOf(req);
    const { before, automation } = await auto.saveAutomation(tenantId(req), type, req.body, req.user._id);
    await recordTenantAudit(req, {
        action: 'followup.automation_changed', entityType: 'followup_automation', entityId: type,
        summary: `${automation.enabled ? 'Saved (on)' : 'Saved (off)'}: ${automation.label}`,
        before: { enabled: before.enabled, offerId: before.offerId }, after: { enabled: automation.enabled, offerId: automation.offerId },
    });
    res.status(200).json({ success: true, automation });
}, 'Failed to save the automation');

// @route POST /api/v1/followup/automations/:type/preview   (optional body { offerId, params } to try settings before saving)
exports.preview = handler(async (req, res) => {
    const type = typeOf(req);
    if (req.body !== undefined && req.body !== null && !isObj(req.body)) throw bad('Send a JSON body');
    const r = await auto.previewTenant(req.restaurant, type, req.body && Object.keys(req.body).length ? req.body : null, { now: send.now() });
    res.status(200).json({ success: true, ...r });
}, 'Failed to preview the automation');

// @route POST /api/v1/followup/automations/run-now   { type? }
exports.runNow = handler(async (req, res) => {
    const body = req.body === undefined || req.body === null ? {} : req.body;
    if (!isObj(body)) throw bad('Send a JSON body');
    if (Object.keys(body).some((k) => k !== 'type')) throw bad('Only type can be sent');
    let types = null;
    if (body.type !== undefined && body.type !== null) {
        if (!auto.TYPES.includes(body.type)) throw bad('Unknown automation type');
        const row = (await auto.listAutomations(tenantId(req))).find((a) => a.type === body.type);
        if (!row.enabled) throw bad('Turn this automation on before running it');
        types = [body.type];
    }
    const r = await auto.evaluateTenant(req.restaurant, { now: send.now(), types, trigger: 'manual', userId: req.user._id });
    if (r.gated) throw new FollowupError('AUTOMATION_UNAVAILABLE', 'Automations cannot run for this restaurant right now', 409);
    await recordTenantAudit(req, {
        action: 'followup.automation_run', entityType: 'followup_automation', entityId: body.type || 'all',
        summary: `Ran automations by hand: ${r.results.reduce((s, x) => s + x.queued, 0)} queued`,
        after: { results: r.results.map((x) => ({ type: x.type, queued: x.queued, skipped: x.skipped })) },
    });
    res.status(200).json({ success: true, results: r.results.map((x) => ({ type: x.type, queued: x.queued, skipped: x.skipped })) });
}, 'Failed to run the automations');

// @route GET /api/v1/followup/automations/log?page&limit
exports.log = handler(async (req, res) => {
    const page = intParam(req.query.page, 1, 1, 100000);
    const limit = intParam(req.query.limit, 25, 1, 100);
    const { items, total } = await auto.listLog(tenantId(req), { page, limit });
    res.status(200).json({ success: true, items, total, page, limit });
}, 'Failed to fetch the automation log');
