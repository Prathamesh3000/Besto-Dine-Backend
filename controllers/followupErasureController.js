'use strict';

/** Customer Follow-up slice 3: DELETE /followup/contacts/:key (tenant owner only, reason required). */
const asyncHandler = require('../utils/asyncHandler');
const { tenantId } = require('../utils/tenantScope');
const { eraseContact } = require('../services/followupErasure');
const { recordTenantAudit } = require('../services/tenantAuditService');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });

// @route DELETE /api/v1/followup/contacts/:key
exports.eraseContact = asyncHandler(async (req, res) => {
    const restaurant = tenantId(req);
    if (!restaurant) return fail(res, 400, 'NO_RESTAURANT', 'No restaurant selected');
    const raw = isObj(req.body) ? req.body.reason : undefined;
    const reason = typeof raw === 'string' ? raw.trim() : '';
    if (reason.length < 3) return fail(res, 400, 'REASON_REQUIRED', 'Please give a reason (at least 3 characters)');
    if (reason.length > 200) return fail(res, 400, 'INVALID_REASON', 'The reason is too long (200 characters at most)');
    const key = String(req.params.key);
    if (!/^[0-9a-f]{64}$/.test(key)) return fail(res, 404, 'NOT_FOUND', 'Customer not found');

    const done = await eraseContact(restaurant, key);
    if (!done) return fail(res, 404, 'NOT_FOUND', 'Customer not found');

    // Ids and counts only: never the name, the phone or the free-text reason.
    await recordTenantAudit(req, {
        action: 'followup.contact_erased', entityType: 'followup_contact', entityId: done.contactId,
        summary: `Contact erased: ${done.outboxCancelled} queued message${done.outboxCancelled === 1 ? '' : 's'} cancelled, ${done.vouchersVoided} code${done.vouchersVoided === 1 ? '' : 's'} voided`,
        after: { outboxCancelled: done.outboxCancelled, vouchersVoided: done.vouchersVoided },
    });
    res.status(200).json({ success: true, erased: { contact: 1, outboxCancelled: done.outboxCancelled, vouchersVoided: done.vouchersVoided } });
}, 'Failed to erase the contact');
