/**
 * Redis read-through cache for whole GET responses of read-mostly endpoints
 * (customer menu / combos / categories lists, the public restaurant pages).
 *
 *   router.get('/', cacheResponse(getAllMenuItems, {
 *       name: 'menu-list',
 *       key: (req) => customerListKey(req, { page: int, limit: int, category: id, ... }),
 *   }));
 *
 * The wrapped handler is unchanged; on a miss it runs against a capture
 * object instead of the real response, and only a complete 200 whose body has
 * `success: true` (and passes the optional `when(body)`) is stored, together
 * with the headers it set (Cache-Control / Vary). A hit replays both.
 *
 * Entries live under the `menu:` namespace, so the very same Mongoose hooks
 * that clear the customer menu bundle (utils/menuBundleCache.js) clear these:
 * any write to a menu item, combo, category, promotion, coupon, settings,
 * branch or restaurant drops them before the writer's request returns.
 * REDIS_CACHE_MENU_TTL_S (default 30 s) bounds writes that bypass Mongoose and
 * time-driven answers (availability windows, "open now").
 *
 * `key(req)` returns the cache key or null to bypass the cache for this
 * request. It MUST include everything that changes the response, and it must
 * bypass on anything unbounded (free-text search, arbitrary ids) so Redis can
 * never be filled by crafted requests. Staff callers are always bypassed by
 * the list keys below: dashboards must show fresh, unfiltered data.
 */
'use strict';

const redisCache = require('./redisCache');
const menuBundleCache = require('./menuBundleCache');
const logger = require('./logger');

const NS = `${menuBundleCache.KEY_PREFIX}~`;       // 'menu:~' — a slug can never contain '~'
const SAFE = /^[A-Za-z0-9_.:\- ]{0,64}$/;

/** A capture object standing in for `res` while a handler runs on a miss. */
function captureResponse() {
    const cap = { code: 200, headers: {}, body: undefined, sent: false };
    const name = (k) => String(k).toLowerCase();
    cap.status = (c) => { cap.code = c; return cap; };
    cap.json = (b) => { cap.body = b; cap.sent = true; return cap; };
    cap.set = (k, v) => { cap.headers[name(k)] = v; return cap; };
    cap.header = cap.set;
    cap.setHeader = cap.set;
    cap.get = (k) => cap.headers[name(k)];
    cap.getHeader = cap.get;
    cap.vary = (field) => {
        const cur = cap.headers.vary ? String(cap.headers.vary).split(/\s*,\s*/) : [];
        if (!cur.map((x) => x.toLowerCase()).includes(String(field).toLowerCase())) cur.push(field);
        cap.headers.vary = cur.join(', ');
        return cap;
    };
    return cap;
}

function replay(res, cap) {
    for (const [k, v] of Object.entries(cap.headers)) res.set(k, v);
    return res.status(cap.code).json(cap.body);
}

/**
 * Normalise a query string against `rules`: { name: (value) => boolean }.
 * Returns the canonical `a=1&b=2` text, or null when the request carries any
 * parameter that is not listed, is not a plain short string, or fails its
 * rule (→ the caller bypasses the cache).
 */
function normalizeQuery(query, rules) {
    const parts = [];
    for (const k of Object.keys(query || {}).sort()) {
        const rule = rules[k];
        const v = query[k];
        if (!rule || typeof v !== 'string' || v.length > 64) return null;
        if (!SAFE.test(v) || !rule(v)) return null;
        parts.push(`${k}=${v}`);
    }
    return parts.join('&');
}

const isInt = (v) => /^\d{1,4}$/.test(v);
const isId = (v) => /^[a-f0-9]{24}$/i.test(v);
const isBranchWord = (v) => isId(v) || v === 'all' || v === 'tenant-only' || v === 'none';
const isBool = (v) => v === 'true' || v === 'false';
const isWord = (v) => /^[A-Za-z0-9 :\-]{1,40}$/.test(v);

/**
 * Key for a customer-facing list (menu / combos / categories). Bypassed for
 * staff and when there is no tenant. Depends on tenant, the customer's active
 * branch (X-Branch-Id → req.branch), whether an Authorization header was sent
 * (it flips Cache-Control) and the normalised query.
 */
function customerListKey(name, req, rules) {
    const { isStaffCaller } = require('./menuAvailability');
    if (isStaffCaller(req)) return null;
    const tenant = req.restaurant && req.restaurant._id;
    if (!tenant) return null;
    const qs = normalizeQuery(req.query, rules);
    if (qs === null) return null;
    const branch = (req.branch && req.branch._id) || '';
    return `${NS}${name}:${tenant}:${branch}:${req.headers && req.headers.authorization ? 1 : 0}:${qs}`;
}

/** Key for an anonymous public page identified by an optional slug. */
function publicKey(name, req, rules, slug = '') {
    if (slug && !/^[a-z0-9-]{1,60}$/.test(slug)) return null;
    const qs = normalizeQuery(req.query, rules);
    if (qs === null) return null;
    return `${NS}${name}:${slug}:${qs}`;
}

/**
 * Wrap an Express handler. `key(req)` → string | null; `when(body)` can veto
 * storing a particular 200 (e.g. "no such tenant" answered as an empty list).
 */
function cacheResponse(handler, { key, when } = {}) {
    return async function cachedHandler(req, res, next) {
        let k = null;
        try { k = redisCache.enabled() && req.method === 'GET' ? key(req) : null; } catch { k = null; }
        if (!k) return handler(req, res, next);

        let own = null;                   // set only when THIS request ran the handler
        let entry = null;
        try {
            entry = await redisCache.remember(k, menuBundleCache.ttlS(), async () => {
                own = captureResponse();
                await handler(req, own, next);
                const ok = own.sent && own.code === 200 && own.body && own.body.success === true
                    && (!when || when(own.body));
                // Plain JSON: exactly what the client receives (undefined dropped, ids/dates as strings).
                return ok ? JSON.parse(JSON.stringify({ headers: own.headers, body: own.body })) : null;
            });
        } catch (err) {
            logger.warn(`responseCache(${k}) failed: ${err.message}`);
            entry = null;
        }

        if (entry && entry.body) return replay(res, { code: 200, headers: entry.headers || {}, body: entry.body });
        if (!own || !own.sent) { own = captureResponse(); await handler(req, own, next); }
        return replay(res, own);
    };
}

module.exports = {
    cacheResponse, customerListKey, publicKey, normalizeQuery, captureResponse,
    rules: { isInt, isId, isBranchWord, isBool, isWord },
    NS,
};
