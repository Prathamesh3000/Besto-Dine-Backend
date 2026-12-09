'use strict';

// Super admin: the platform's Razorpay account for subscription payments. Secrets are write-only.
const Razorpay = require('razorpay');
const PlatformRazorpay = require('../../models/platformRazorpay');
const SubscriptionPlan = require('../../models/subscriptionPlan');
const platformRazorpay = require('../../services/platformRazorpay');
const crypt = require('../../utils/followupCrypto');
const logger = require('../../utils/logger');
const { recordAudit } = require('../../utils/audit');

const KEY_ID_RE = /^rzp_(test|live)_[A-Za-z0-9]{8,40}$/;
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const modeOf = (keyId) => (keyId.startsWith('rzp_live_') ? 'live' : keyId.startsWith('rzp_test_') ? 'test' : '');

async function view() {
    await platformRazorpay.refresh();
    const doc = await PlatformRazorpay.findOne({ key: 'main' }).select('+webhookSecretEnc').lean();
    const active = platformRazorpay.credentials();
    return {
        success: true,
        canStore: crypt.isConfigured(),
        saved: doc ? { keyId: doc.keyId, secretLast4: doc.secretLast4, webhookSecretSet: !!doc.webhookSecretEnc, updatedAt: doc.updatedAt } : null,
        // What subscription billing is using right now. A saved key this server cannot decrypt shows as 'env'.
        active: { source: active.source, keyId: active.keyId, mode: modeOf(active.keyId), configured: !!(active.keyId && active.keySecret) },
    };
}

/** Ask Razorpay whether the pair is accepted. Read only: creates nothing. */
async function checkKeys(keyId, keySecret) {
    try {
        await new Razorpay({ key_id: keyId, key_secret: keySecret }).orders.all({ count: 1 });
        return { ok: true };
    } catch (e) {
        const status = e && e.statusCode;
        return { ok: false, auth: status === 401, message: status === 401 ? 'Razorpay rejected this key ID and secret.' : 'Could not reach Razorpay to check the keys. Try again.' };
    }
}

const getRazorpaySettings = async (_req, res) => {
    try {
        return res.status(200).json(await view());
    } catch (e) {
        logger.error('getRazorpaySettings failed', { error: e.message });
        return res.status(500).json({ success: false, message: 'Failed to load Razorpay settings' });
    }
};

const saveRazorpaySettings = async (req, res) => {
    try {
        if (!crypt.isConfigured()) {
            return res.status(503).json({ success: false, code: 'ENCRYPTION_NOT_CONFIGURED', message: 'Set FOLLOWUP_CREDENTIALS_KEY on this server before saving keys.' });
        }
        const keyId = str(req.body?.keyId);
        const keySecret = str(req.body?.keySecret);
        const webhookSecret = str(req.body?.webhookSecret);
        if (!KEY_ID_RE.test(keyId)) return res.status(400).json({ success: false, message: 'Key ID must look like rzp_live_xxxx or rzp_test_xxxx.' });
        const existing = await PlatformRazorpay.findOne({ key: 'main' }).select('+keySecretEnc +webhookSecretEnc');
        if (!keySecret && (!existing || existing.keyId !== keyId)) {
            return res.status(400).json({ success: false, message: 'Enter the key secret.' });
        }
        let secret = keySecret;
        if (!secret) {
            try { secret = crypt.decrypt(existing.keySecretEnc); } catch { return res.status(400).json({ success: false, message: 'The saved secret cannot be read on this server. Enter it again.' }); }
        }
        const checked = await checkKeys(keyId, secret);
        if (!checked.ok) return res.status(checked.auth ? 422 : 502).json({ success: false, code: checked.auth ? 'RAZORPAY_AUTH_FAILED' : 'RAZORPAY_UNREACHABLE', message: checked.message });

        const previousKeyId = existing ? existing.keyId : (process.env.RAZORPAY_KEY_ID || '');
        const set = { keyId, updatedBy: req.user?._id || null };
        if (keySecret) { set.keySecretEnc = crypt.encrypt(keySecret); set.secretLast4 = keySecret.slice(-4); }
        if (webhookSecret) set.webhookSecretEnc = crypt.encrypt(webhookSecret);
        await PlatformRazorpay.updateOne({ key: 'main' }, { $set: set }, { upsert: true });

        // Razorpay plan ids belong to one account: forget them so they are re-created on the new one.
        const keyChanged = previousKeyId !== keyId;
        if (keyChanged) {
            await SubscriptionPlan.updateMany({}, { $set: { razorpayPlanId: '' }, $unset: { razorpayPlanIds: 1, razorpayPlanAmounts: 1 } });
        }
        await platformRazorpay.refresh();
        await recordAudit(req, { action: 'platform.razorpay_updated', targetType: 'platform', targetName: 'Razorpay', details: { keyId, mode: modeOf(keyId), keyChanged, webhookChanged: !!webhookSecret } });
        return res.status(200).json({ ...(await view()), keyChanged });
    } catch (e) {
        logger.error('saveRazorpaySettings failed', { error: e.message });
        return res.status(500).json({ success: false, message: 'Failed to save Razorpay settings' });
    }
};

const removeRazorpaySettings = async (req, res) => {
    try {
        const r = await PlatformRazorpay.deleteOne({ key: 'main' });
        await platformRazorpay.refresh();
        if (r.deletedCount) {
            await SubscriptionPlan.updateMany({}, { $set: { razorpayPlanId: '' }, $unset: { razorpayPlanIds: 1, razorpayPlanAmounts: 1 } });
            await recordAudit(req, { action: 'platform.razorpay_removed', targetType: 'platform', targetName: 'Razorpay', details: {} });
        }
        return res.status(200).json(await view());
    } catch (e) {
        logger.error('removeRazorpaySettings failed', { error: e.message });
        return res.status(500).json({ success: false, message: 'Failed to remove Razorpay settings' });
    }
};

module.exports = { getRazorpaySettings, saveRazorpaySettings, removeRazorpaySettings };
