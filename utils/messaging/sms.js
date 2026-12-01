'use strict';

/** Placeholder: real SMS (DLT) is not integrated (docs/customer-followup.md section 5). Never sends. */
const NOT_INTEGRATED = Object.freeze({
    ok: false, status: 'failed', providerMessageId: '', retryable: false, errorCode: 'NOT_INTEGRATED', costUnits: 0,
});

module.exports = {
    name: 'sms',
    channels: ['sms'],
    capabilities: { needsTemplateApproval: true, maxPerSecond: 0 },
    async send() { return { ...NOT_INTEGRATED }; },
    async submitTemplate() { return { ok: false, providerTemplateId: '', status: 'NOT_INTEGRATED' }; },
    async getTemplateStatus() { return { status: 'NOT_INTEGRATED' }; },
    verifyInbound() { return { ok: false }; },
};
