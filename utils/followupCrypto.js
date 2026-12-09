'use strict';

/**
 * Encryption at rest for a restaurant's WhatsApp credentials (access token, app secret).
 * AES-256-GCM, a random 12-byte IV per value, versioned payload: `v1.<iv>.<tag>.<ciphertext>` (base64url).
 *
 * The key is config.followup.credentialsKey (env FOLLOWUP_CREDENTIALS_KEY): 64 hex characters, or any other
 * string (hashed with SHA-256). Outside production, when it is empty, a key derived from JWT_SECRET is used so
 * dev and tests work. Production without a key: encrypt/decrypt throw FOLLOWUP_NOT_CONFIGURED (503), so
 * nothing is stored. Changing the key makes stored values unreadable (decrypt throws CREDENTIALS_UNREADABLE).
 */
const crypto = require('crypto');
const config = require('../config');
const { FollowupError } = require('./followupPhone');

const VERSION = 'v1';
const b64 = (buf) => Buffer.from(buf).toString('base64url');

const isProd = () => process.env.NODE_ENV === 'production';

/** 32-byte key, or null when the server has none (production without FOLLOWUP_CREDENTIALS_KEY). */
function getKey() {
    const raw = String((config.followup && config.followup.credentialsKey) || '').trim();
    if (raw) return /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : crypto.createHash('sha256').update(raw).digest();
    if (isProd()) return null;
    const seed = process.env.JWT_SECRET || (config.jwt && config.jwt.secret) || 'dev-followup-secret';
    return crypto.createHash('sha256').update(`followup-credentials:${seed}`).digest();
}

const isConfigured = () => getKey() !== null;

function needKey() {
    const key = getKey();
    if (!key) throw new FollowupError('FOLLOWUP_NOT_CONFIGURED', 'WhatsApp connections are not configured on this server', 503);
    return key;
}

function encrypt(plain) {
    const key = needKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
    return [VERSION, b64(iv), b64(cipher.getAuthTag()), b64(ct)].join('.');
}

function decrypt(payload) {
    const key = needKey();
    const parts = String(payload || '').split('.');
    const bad = () => new FollowupError('CREDENTIALS_UNREADABLE', 'The saved WhatsApp credentials cannot be read; reconnect WhatsApp', 500);
    if (parts.length !== 4 || parts[0] !== VERSION) throw bad();
    try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1], 'base64url'));
        decipher.setAuthTag(Buffer.from(parts[2], 'base64url'));
        return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64url')), decipher.final()]).toString('utf8');
    } catch (_e) {
        throw bad();
    }
}

module.exports = { isConfigured, encrypt, decrypt };
