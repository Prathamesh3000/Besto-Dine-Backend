'use strict';

/**
 * In-process mock provider (no network, no real message). Rules:
 *   - one structured log line per send, the phone MASKED; never the raw number, the body or the variables
 *   - a number ending 0000 fails RETRYABLY, a number ending 0001 fails PERMANENTLY
 *   - honours the idempotency key: a repeated key returns the first success (same providerMessageId) and does
 *     not "send" again
 *   - templates are auto-approved; every successful send costs 1 unit
 */
const crypto = require('crypto');
const logger = require('../logger');
const { toPhoneKey, maskPhone } = require('../followupPhone');

const MAX_KEYS = 5000;
const seen = new Map(); // idempotencyKey -> result of the first successful send

const digitsOf = (to) => String(to || '').replace(/\D/g, '');

function remember(key, result) {
    if (!key) return;
    seen.set(key, result);
    if (seen.size > MAX_KEYS) seen.delete(seen.keys().next().value);
}

async function send(args) {
    try {
        const { to, channel = 'mock', template, idempotencyKey, meta } = args || {};
        const digits = digitsOf(to);
        const masked = maskPhone(digits) || '+91 ******';
        const log = (outcome, extra = {}) => logger.info('followup.mock.send', {
            provider: 'mock', channel, to: masked, templateKey: (template && template.key) || '', outcome,
            outboxId: meta && meta.outboxId ? String(meta.outboxId) : undefined, ...extra,
        });
        if (idempotencyKey && seen.has(idempotencyKey)) {
            const prior = seen.get(idempotencyKey);
            log('duplicate_ignored', { providerMessageId: prior.providerMessageId });
            return { ...prior };
        }
        if (digits.endsWith('0000')) {
            log('retryable_failure', { errorCode: 'MOCK_TEMPORARY_FAILURE' });
            return { ok: false, status: 'failed', providerMessageId: '', retryable: true, errorCode: 'MOCK_TEMPORARY_FAILURE', costUnits: 0 };
        }
        if (digits.endsWith('0001')) {
            log('permanent_failure', { errorCode: 'MOCK_INVALID_NUMBER' });
            return { ok: false, status: 'failed', providerMessageId: '', retryable: false, errorCode: 'MOCK_INVALID_NUMBER', costUnits: 0 };
        }
        const result = { ok: true, status: 'sent', providerMessageId: `mock_${crypto.randomBytes(8).toString('hex')}`, retryable: false, errorCode: '', costUnits: 1 };
        remember(idempotencyKey, result);
        log('sent', { providerMessageId: result.providerMessageId, costUnits: 1 });
        return { ...result };
    } catch (_e) {
        return { ok: false, status: 'failed', providerMessageId: '', retryable: true, errorCode: 'MOCK_INTERNAL', costUnits: 0 };
    }
}

/** Accepts { body: { phone, text } } (an express request) or { phone, text }. */
function verifyInbound(request) {
    const b = (request && request.body && typeof request.body === 'object') ? request.body : request;
    if (!b || typeof b.phone !== 'string' || typeof b.text !== 'string') return { ok: false };
    const from = toPhoneKey(b.phone);
    if (!from) return { ok: false };
    return { ok: true, from, text: b.text.slice(0, 500) };
}

module.exports = {
    name: 'mock',
    channels: ['mock'],
    capabilities: { needsTemplateApproval: false, maxPerSecond: 1000 },
    send,
    async submitTemplate(template) { return { ok: true, providerTemplateId: `mock_tpl_${(template && template.key) || 'x'}`, status: 'approved' }; },
    async getTemplateStatus() { return { status: 'approved' }; },
    verifyInbound,
    /** Test helper: forget remembered idempotency keys. */
    _reset() { seen.clear(); },
};
