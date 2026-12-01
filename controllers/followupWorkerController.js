'use strict';

/**
 * Customer Follow-up, slice 2 (mock provider): run the outbox worker on demand and simulate an inbound STOP.
 * Both only work when the restaurant's mode is 'mock'. Nothing here logs or returns a phone number.
 */
const MessageOutbox = require('../models/messageOutbox');
const { tenantId } = require('../utils/tenantScope');
const { FollowupError, toPhoneKey, maskPhone, phoneHash } = require('../utils/followupPhone');
const mock = require('../utils/messaging/mock');
const consent = require('../services/followupConsent');
const worker = require('../services/followupWorker');
const send = require('../services/followupSend');
const { handler } = require('./followupSendController');
const { recordTenantAudit } = require('../services/tenantAuditService');

const STOP_WORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
const isStop = (text) => STOP_WORDS.has(String(text || '').replace(/\s+/g, '').toUpperCase());

async function requireMock(req) {
    const cfg = await send.loadConfig(tenantId(req));
    if (cfg.mode !== 'mock') return false;
    return true;
}

// @route POST /api/v1/followup/outbox/run-now
// Processes THIS restaurant's due rows only, using the same worker as the 30-second timer.
exports.runNow = handler(async (req, res) => {
    if (!(await requireMock(req))) throw new FollowupError('NOT_MOCK_MODE', 'Switch the follow-up mode to mock to run the outbox worker', 409);
    const r = await worker.processDue({ now: send.now(), restaurantId: tenantId(req) });
    res.status(200).json({ success: true, ...r });
}, 'Failed to run the outbox');

// @route POST /api/v1/followup/mock/inbound   { phone, text }
// A STOP-type text from the customer: platform-wide or restaurant STOP per FOLLOWUP_STOP_REPLY_SCOPE, and this
// restaurant's queued rows for the customer are cancelled. Never available in production: an owner could
// otherwise suppress any phone number for every restaurant.
exports.mockInbound = handler(async (req, res) => {
    if (process.env.NODE_ENV === 'production') throw new FollowupError('MOCK_INBOUND_DISABLED', 'Simulated inbound messages are not available in production', 403);
    if (!(await requireMock(req))) throw new FollowupError('NOT_MOCK_MODE', 'Simulated inbound messages need the mock mode', 403);
    const inbound = mock.verifyInbound({ body: req.body });
    if (!inbound.ok) throw new FollowupError('INVALID_INBOUND', 'Send { phone, text } with a valid 10-digit mobile number', 400);
    if (!isStop(inbound.text)) return res.status(200).json({ success: true, handled: false });

    const restaurant = tenantId(req);
    const { scope } = await consent.handleStop({ phone: inbound.from, restaurant });
    const hash = phoneHash(toPhoneKey(inbound.from));
    const cancelled = await MessageOutbox.updateMany(
        { restaurant: restaurant, phoneHash: hash, status: { $in: ['pending', 'claimed', 'ready'] } },
        { $set: { status: 'cancelled', skipReason: 'STOP_RECEIVED', claimedUntil: null } },
    );
    await recordTenantAudit(req, {
        action: 'followup.inbound_simulated', entityType: 'followup_contact', entityId: hash.slice(0, 12),
        summary: `Simulated STOP from ${maskPhone(inbound.from)}`, after: { scope, cancelled: cancelled.modifiedCount || 0 },
    });
    res.status(200).json({ success: true, handled: true, scope, cancelled: cancelled.modifiedCount || 0 });
}, 'Failed to handle the simulated message');
