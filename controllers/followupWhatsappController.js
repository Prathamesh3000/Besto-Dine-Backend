'use strict';

/**
 * Customer Follow-up: the restaurant's own WhatsApp Business connection and template registration.
 *   GET /whatsapp            any follow-up user: status, never a secret (token last 4 only)
 *   PUT /whatsapp            owner: save ids / token / app secret after verifying with Meta
 *   POST /whatsapp/verify    owner: re-check
 *   DELETE /whatsapp         owner: wipe the credentials, back to wa.me links
 *   POST /templates/:key/submit, POST /templates/sync
 * Logic lives in services/followupWhatsapp. Secrets are write-only: no response, audit entry or log carries one.
 */
const { tenantId } = require('../utils/tenantScope');
const { FollowupError } = require('../utils/followupPhone');
const crypt = require('../utils/followupCrypto');
const W = require('../services/followupWhatsapp');
const S = require('../services/followupSettings');
const { handler } = require('./followupSendController');
const { recordTenantAudit } = require('../services/tenantAuditService');

const shape = async (req) => W.connectionJson(await W.loadForJson(tenantId(req)), req);
const audit = (req, entityId, summary, extra = {}) => recordTenantAudit(req, {
    action: 'followup.whatsapp_changed', entityType: 'followup_whatsapp', entityId, summary, ...extra,
});

// @route GET /api/v1/followup/whatsapp
exports.getWhatsapp = handler(async (req, res) => {
    if (!crypt.isConfigured()) return res.status(200).json({ success: true, configured: false, connection: null, webhook: null });
    res.status(200).json(await shape(req));
}, 'Failed to fetch the WhatsApp connection');

// @route PUT /api/v1/followup/whatsapp   (owner)
exports.putWhatsapp = handler(async (req, res) => {
    const { before, after, change } = await W.saveConnection(tenantId(req), req.body, req.user._id);
    const what = change && change.numberChanged ? 'Changed the WhatsApp number' : before ? 'Updated the WhatsApp connection' : 'Connected WhatsApp';
    await audit(req, 'connection', what, { before, after });
    res.status(200).json({ ...(await shape(req)), change: change || null });
}, 'Failed to save the WhatsApp connection');

// @route POST /api/v1/followup/whatsapp/verify   (owner)
exports.verifyWhatsapp = handler(async (req, res) => {
    const status = await W.verifyConnection(tenantId(req));
    await audit(req, 'connection', `Re-checked the WhatsApp connection: ${status}`);
    res.status(200).json(await shape(req));
}, 'Failed to verify the WhatsApp connection');

// @route DELETE /api/v1/followup/whatsapp   (owner)
exports.deleteWhatsapp = handler(async (req, res) => {
    if (!crypt.isConfigured()) throw new FollowupError('FOLLOWUP_NOT_CONFIGURED', 'WhatsApp connections are not configured on this server', 503);
    const r = await W.removeConnection(tenantId(req), req.user._id);
    await audit(req, 'connection', 'Disconnected WhatsApp', { after: { modeReset: r.modeReset } });
    res.status(200).json(await shape(req));
}, 'Failed to disconnect WhatsApp');

const templateOut = async (req, key) => (await S.listTemplates(tenantId(req))).find((t) => t.key === key);

// @route POST /api/v1/followup/templates/:key/submit
exports.submitTemplate = handler(async (req, res) => {
    const key = req.params.key;
    if (typeof key !== 'string' || !S.TEMPLATE_KEYS.includes(key)) throw new FollowupError('NOT_FOUND', 'Template not found', 404);
    await W.submitTemplate(tenantId(req), key);
    await audit(req, key, `Submitted the "${key}" message to WhatsApp for approval`);
    res.status(200).json({ success: true, template: await templateOut(req, key) });
}, 'Failed to submit the template');

// @route POST /api/v1/followup/templates/sync
exports.syncTemplates = handler(async (req, res) => {
    await W.syncTemplates(tenantId(req));
    res.status(200).json({ success: true, templates: await S.listTemplates(tenantId(req)) });
}, 'Failed to refresh the template statuses');
