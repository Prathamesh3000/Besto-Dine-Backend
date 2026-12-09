'use strict';

/**
 * The restaurant's OWN WhatsApp Business Cloud API (Meta). The worker hands over the restaurant in
 * `meta.restaurant`; the credentials are read and decrypted here, never taken from a request. A template message
 * is sent: name = the template's metaName, language en, body parameters in the order the placeholders first appear
 * in the template text. `send` never throws and never logs the token, the phone number or the message text.
 *
 * Statuses after the send (delivered, read, failed) arrive later on Meta's webhook (routes/followupWhatsappWebhookRoute).
 */
const MessageTemplate = require('../../models/messageTemplate');
const WhatsappConnection = require('../../models/whatsappConnection');
const logger = require('../logger');
const graph = require('../whatsappGraph');
const { placeholderOrder } = require('../followupTemplates');
const { maskPhone, toPhoneKey } = require('../followupPhone');
const W = require('../../services/followupWhatsapp');

const fail = (errorCode, retryable) => ({ ok: false, status: 'failed', providerMessageId: '', retryable, errorCode, costUnits: 0 });

/** Meta rejects empty parameters and line breaks / tabs / runs of spaces inside one. */
const cleanParam = (v) => {
    const s = String(v === undefined || v === null ? '' : v).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
    return (s || '-').slice(0, 1000);
};

async function send(args) {
    try {
        const { to, template, variables = {}, meta } = args || {};
        const rid = meta && meta.restaurant;
        const log = (outcome, extra = {}) => logger.info('followup.whatsapp.send', {
            provider: 'whatsapp', to: maskPhone(toPhoneKey(to)) || '+91 ******', outcome, outboxId: meta && meta.outboxId ? String(meta.outboxId) : undefined, ...extra,
        });
        if (!rid) return fail('WHATSAPP_NOT_READY', false);
        const creds = await W.credentialsFor(rid);
        if (!creds) { log('not_ready'); return fail('WHATSAPP_NOT_READY', false); }
        const key = template && template.key;
        const row = await MessageTemplate.findOne({ restaurant: rid, key, channel: 'whatsapp', language: 'en' }).lean();
        if (!row || row.metaStatus !== 'approved' || !row.metaName) { log('template_not_approved'); return fail('TEMPLATE_NOT_APPROVED', false); }
        const params = placeholderOrder(row.body).map((p) => cleanParam(variables[p]));
        const r = await graph.sendTemplate({
            phoneNumberId: creds.phoneNumberId, accessToken: creds.accessToken, to, name: row.metaName, language: row.language || 'en', params,
        });
        if (r.ok) {
            log('sent', { providerMessageId: r.providerMessageId });
            return { ok: true, status: 'sent', providerMessageId: r.providerMessageId, retryable: false, errorCode: '', costUnits: 0 };
        }
        log(r.retryable ? 'retryable_failure' : 'permanent_failure', { errorCode: r.code });
        if (r.code === 'WHATSAPP_AUTH_FAILED') {
            // the token no longer works: say so on the connection so the owner sees it and sending pauses
            await WhatsappConnection.updateOne({ restaurant: rid, key: 'main' }, { $set: { status: 'error', statusMessage: r.message, lastCheckedAt: new Date() } }).catch(() => {});
        }
        return fail(r.code, !!r.retryable);
    } catch (_e) {
        return fail('WHATSAPP_INTERNAL', true);
    }
}

module.exports = {
    name: 'whatsapp',
    channels: ['whatsapp'],
    capabilities: { needsTemplateApproval: true, maxPerSecond: 20 },
    send,
    async submitTemplate() { return { ok: false, providerTemplateId: '', status: 'USE_API' }; },
    async getTemplateStatus() { return { status: 'USE_API' }; },
    verifyInbound() { return { ok: false }; },
};
