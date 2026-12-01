'use strict';

/**
 * Phone helpers for Customer Follow-up.
 *
 *   toPhoneKey('98765 43210' | '+91 98765-43210') -> '+919876543210' (null when not an Indian mobile)
 *   phoneHash(phoneKey)                            -> hex HMAC-SHA256 (stored in consent / suppression / log rows)
 *   maskPhone(phoneKey)                            -> '+91 ******3210'
 *
 * The hash secret is config.followup.phoneHashSecret. Outside production it falls back to JWT_SECRET
 * so dev and tests work. Production has no fallback: a missing secret throws FOLLOWUP_NOT_CONFIGURED
 * (503) the first time a hash is needed, instead of silently hashing with a weak key.
 * Changing the secret invalidates every stored hash.
 */
const crypto = require('crypto');
const config = require('../config');
const { normalizeMobile } = require('./mobile');

class FollowupError extends Error {
    constructor(code, message, status = 400) {
        super(message || code);
        this.name = 'FollowupError';
        this.code = code;
        this.status = status;
    }
}

function toPhoneKey(raw) {
    const m = normalizeMobile(raw);
    return m ? `+91${m}` : null;
}

function hashSecret() {
    const s = process.env.FOLLOWUP_PHONE_HASH_SECRET || config.followup.phoneHashSecret;
    if (s) return s;
    if (process.env.NODE_ENV !== 'production') return process.env.JWT_SECRET || config.jwt.secret || 'dev-followup-secret';
    throw new FollowupError('FOLLOWUP_NOT_CONFIGURED', 'Customer Follow-up is not configured on this server', 503);
}

function phoneHash(phoneKey) {
    if (typeof phoneKey !== 'string' || !/^\+91[6-9]\d{9}$/.test(phoneKey)) {
        throw new FollowupError('INVALID_PHONE', 'Please provide a valid 10-digit mobile number');
    }
    return crypto.createHmac('sha256', hashSecret()).update(phoneKey).digest('hex');
}

function maskPhone(phoneKey) {
    const digits = String(phoneKey || '').replace(/\D/g, '').slice(-10);
    if (digits.length !== 10) return '';
    return `+91 ******${digits.slice(-4)}`;
}

/** Display-only form of a stored phone: full number (+91 98765 43210) or masked. */
function displayPhone(phoneKey, { unmask = false } = {}) {
    if (!unmask) return maskPhone(phoneKey);
    const d = String(phoneKey || '').replace(/\D/g, '').slice(-10);
    return d.length === 10 ? `+91 ${d.slice(0, 5)} ${d.slice(5)}` : '';
}

module.exports = { FollowupError, toPhoneKey, phoneHash, maskPhone, displayPhone };
