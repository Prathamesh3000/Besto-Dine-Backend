'use strict';

/**
 * Which Razorpay account collects SUBSCRIPTION payments.
 *
 * The super admin's saved keys win; without them (or when this server cannot decrypt them) the env keys
 * RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are used, so nothing changes until keys are saved.
 *
 * Billing code reads synchronously (`credentials()`), so the database copy is cached and refreshed at most
 * every CACHE_MS by `refreshMiddleware` (and immediately after a save on the instance that saved).
 */
// Everything is required inside refresh(): billing helpers load this module, and pulling in the config here
// would load .env as a side effect of merely requiring them.
const CACHE_MS = 30 * 1000;
let saved = null;      // { keyId, keySecret, webhookSecret } from the database
let loadedAt = 0;

async function refresh() {
    const mongoose = require('mongoose');
    if (mongoose.connection.readyState !== 1) return;
    const PlatformRazorpay = require('../models/platformRazorpay');
    const crypt = require('../utils/followupCrypto');
    try {
        // AUDIT-EXEMPT: platform-global singleton (the platform's own Razorpay account), holds no tenant data
        const doc = await PlatformRazorpay.findOne({ key: 'main' }).select('+keySecretEnc +webhookSecretEnc').lean();
        saved = doc
            ? { keyId: doc.keyId, keySecret: crypt.decrypt(doc.keySecretEnc), webhookSecret: doc.webhookSecretEnc ? crypt.decrypt(doc.webhookSecretEnc) : '' }
            : null;
    } catch (e) {
        saved = null;
        require('../utils/logger').warn('Saved platform Razorpay keys cannot be used; falling back to env keys', { error: e.message });
    }
    loadedAt = Date.now();
}

const refreshMiddleware = (_req, _res, next) => {
    if (Date.now() - loadedAt < CACHE_MS) return next();
    return refresh().then(() => next(), () => next());
};

/** { keyId, keySecret, source: 'saved' | 'env' }. keyId / keySecret may be empty when nothing is configured. */
function credentials() {
    if (saved) return { keyId: saved.keyId, keySecret: saved.keySecret, source: 'saved' };
    return { keyId: process.env.RAZORPAY_KEY_ID || '', keySecret: process.env.RAZORPAY_KEY_SECRET || '', source: 'env' };
}

/** Every webhook signing secret that may legitimately sign an event (the saved one and the env one). */
const webhookSecrets = () => [...new Set([saved && saved.webhookSecret, process.env.RAZORPAY_WEBHOOK_SECRET].filter(Boolean))];

const __resetForTest = () => { saved = null; loadedAt = 0; };

module.exports = { refresh, refreshMiddleware, credentials, webhookSecrets, __resetForTest };
