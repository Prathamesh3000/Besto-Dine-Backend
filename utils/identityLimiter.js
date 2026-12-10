/**
 * Per-identity API rate limit, applied AFTER authentication.
 *
 * The global limiter in app.js runs before the app knows who is calling, so
 * it can only count per IP, and a venue's staff, tablets and guest Wi-Fi all
 * share one IP. This limiter counts per VERIFIED identity instead:
 *
 *   logged-in user (staff or customer)  → user:<id>      API_USER_RATE_LIMIT   (default 300 / min)
 *   guest holding a valid table scan    → scan:<session> API_GUEST_RATE_LIMIT  (default 120 / min)
 *   anyone else (anonymous)             → not counted here; the per-IP ceiling applies
 *
 * Identities come from req.user (set by optionalAuth after the token was
 * verified) or from a scan token whose signature is verified here. Nothing a
 * caller can invent is used as a key, so rotating fake ids cannot dodge it.
 *
 * Mount once, after optionalAuth + attachTenant:   v1.use(createIdentityLimiter());
 * Counters live in Redis when REDIS_URL is set (utils/rateLimitStore).
 */
'use strict';

const { makeLimiter } = require('./rateLimitStore');
const { verifyTypedToken, TOKEN_TYPES } = require('../middlewares/authMiddleware');

function envInt(name, def) {
    const n = Number(process.env[name]);
    return Number.isInteger(n) && n > 0 ? n : def;
}

/** `{ key, limit }` for a request, or null when it has no verified identity. */
function identityOf(req) {
    if (req.user && req.user._id) {
        return { key: `user:${String(req.user._id)}`, limit: envInt('API_USER_RATE_LIMIT', 300) };
    }
    const raw = req.headers && req.headers['x-scan-token'];
    if (raw) {
        try {
            const d = verifyTypedToken(raw, TOKEN_TYPES.SCAN);
            const id = d && (d.sessionId || d.tableId);
            if (id) return { key: `scan:${String(id)}`, limit: envInt('API_GUEST_RATE_LIMIT', 120) };
        } catch { /* expired / forged: no identity, the IP ceiling still applies */ }
    }
    return null;
}

function createIdentityLimiter() {
    return makeLimiter({
        name: 'api-identity',
        windowMs: 60 * 1000,
        limit: (req) => (identityOf(req) || { limit: 0 }).limit,
        keyGenerator: (req) => (identityOf(req) || { key: 'none' }).key,
        skip: (req) => !identityOf(req),
        message: { success: false, code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' },
        standardHeaders: true,
        legacyHeaders: false,
    });
}

module.exports = { createIdentityLimiter, identityOf };
