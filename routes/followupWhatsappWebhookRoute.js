'use strict';

/**
 * Public webhook for a restaurant's own WhatsApp Business Cloud API: /api/v1/webhooks/whatsapp/:hookToken
 * (no login). The token identifies the restaurant (`<restaurantId>-<random hex>`); it is looked up INSIDE that
 * restaurant's tenant scope and compared in constant time, so no cross-tenant read is needed.
 *
 *   GET   Meta's endpoint verification (hub.mode / hub.verify_token / hub.challenge)
 *   POST  signed with X-Hub-Signature-256 = sha256 HMAC of the RAW body with the restaurant's app secret.
 *         Delivery / read / failed statuses update the matching outbox rows of THAT restaurant; a customer's
 *         inbound STOP word suppresses them and cancels their queued rows. Always answers 200 quickly.
 *
 * Unknown token 404. Bad, missing or unverifiable signature 401. Malformed body 200 (ignored).
 * Nothing here logs a phone number, a message text or a secret.
 */
const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const MessageOutbox = require('../models/messageOutbox');
const W = require('../services/followupWhatsapp');
const crypt = require('../utils/followupCrypto');
const consent = require('../services/followupConsent');
const logger = require('../utils/logger');
const { toPhoneKey, phoneHash } = require('../utils/followupPhone');
const { runAsTenant } = require('../utils/tenantSafe');

const STOP_WORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
const isStop = (text) => STOP_WORDS.has(String(text || '').replace(/\s+/g, '').toUpperCase());
const MAX_ITEMS = 200;

// status -> statuses it may advance FROM. Never backwards: sent -> delivered -> read.
const ADVANCE = { delivered: ['sent'], read: ['sent', 'delivered'], failed: ['sent'] };

const safeEqual = (a, b) => {
    const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function signatureOk(req, appSecret) {
    const header = String(req.get('x-hub-signature-256') || '');
    if (!appSecret || !header.startsWith('sha256=') || !Buffer.isBuffer(req.body)) return false;
    const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(req.body).digest('hex')}`;
    return safeEqual(header, expected);
}

async function applyStatus(rid, st, at) {
    const to = st && st.status;
    const from = ADVANCE[to];
    if (!from || typeof st.id !== 'string' || !st.id) return;
    const set = { status: to, providerStatusAt: at };
    if (to === 'failed') {
        const code = st.errors && st.errors[0] && st.errors[0].code;
        set.errorCode = `META_${String(code === undefined ? 'FAILED' : code).replace(/[^A-Za-z0-9_]/g, '').slice(0, 40)}`;
    }
    await MessageOutbox.updateOne({ restaurant: rid, channel: 'whatsapp', providerMessageId: st.id, status: { $in: from } }, { $set: set });
}

async function applyInbound(rid, msg) {
    if (!msg || msg.type !== 'text' || !msg.text || !isStop(msg.text.body)) return;
    const key = toPhoneKey(String(msg.from || ''));
    if (!key) return;
    try {
        await consent.handleStop({ phone: key, restaurant: rid, source: 'stop_reply' });
    } catch (_e) { return; }
    await MessageOutbox.updateMany(
        { restaurant: rid, phoneHash: phoneHash(key), status: { $in: ['pending', 'claimed', 'ready'] } },
        { $set: { status: 'cancelled', skipReason: 'STOP_RECEIVED', claimedUntil: null } },
    );
}

async function process_(rid, conn, payload) {
    const at = new Date();
    let items = 0;
    for (const entry of (Array.isArray(payload.entry) ? payload.entry : [])) {
        for (const change of (entry && Array.isArray(entry.changes) ? entry.changes : [])) {
            const v = change && change.value;
            if (!v || typeof v !== 'object') continue;
            // a payload for another phone number of the same app is not ours
            if (v.metadata && v.metadata.phone_number_id && String(v.metadata.phone_number_id) !== conn.phoneNumberId) continue;
            for (const st of (Array.isArray(v.statuses) ? v.statuses : [])) {
                if (items++ >= MAX_ITEMS) return;
                await applyStatus(rid, st, st && Number(st.timestamp) ? new Date(Number(st.timestamp) * 1000) : at);
            }
            for (const m of (Array.isArray(v.messages) ? v.messages : [])) {
                if (items++ >= MAX_ITEMS) return;
                await applyInbound(rid, m);
            }
        }
    }
}

// GET: Meta's endpoint verification
router.get('/:hookToken', async (req, res) => {
    try {
        const p = W.parseHook(req.params.hookToken);
        if (!p) return res.status(404).json({ success: false, code: 'NOT_FOUND' });
        const found = await runAsTenant(p.restaurantId, () => W.resolveHook(req.params.hookToken));
        if (!found) return res.status(404).json({ success: false, code: 'NOT_FOUND' });
        const q = req.query || {};
        if (q['hub.mode'] === 'subscribe' && typeof q['hub.verify_token'] === 'string' && safeEqual(q['hub.verify_token'], W.verifyTokenFor(found.hookToken))) {
            return res.status(200).type('text/plain').send(String(q['hub.challenge'] || ''));
        }
        return res.status(403).json({ success: false, code: 'VERIFY_FAILED' });
    } catch (_e) {
        return res.status(500).json({ success: false });
    }
});

// POST: signed notifications
router.post('/:hookToken', async (req, res) => {
    try {
        const p = W.parseHook(req.params.hookToken);
        if (!p) return res.status(404).json({ success: false, code: 'NOT_FOUND' });
        const out = await runAsTenant(p.restaurantId, async () => {
            const conn = await W.resolveHook(req.params.hookToken);
            if (!conn) return 404;
            let secret = '';
            try { secret = conn.appSecretEnc ? crypt.decrypt(conn.appSecretEnc) : ''; } catch (_e) { secret = ''; }
            if (!signatureOk(req, secret)) return 401;
            let payload = null;
            try { payload = JSON.parse(req.body.toString('utf8')); } catch (_e) { payload = null; }
            if (!payload || typeof payload !== 'object') return 200;
            await process_(p.restaurantId, conn, payload);
            return 200;
        });
        if (out === 404) return res.status(404).json({ success: false, code: 'NOT_FOUND' });
        if (out === 401) return res.status(401).json({ success: false, code: 'BAD_SIGNATURE' });
        return res.status(200).json({ success: true });
    } catch (e) {
        logger.warn('followup.whatsapp.webhook_error', { error: e && e.message });
        // Meta retries a non-2xx; our own failure is worth a retry
        return res.status(500).json({ success: false });
    }
});

module.exports = router;
