/**
 * Redis cache for the customer menu bundle (GET /api/v1/public/menu-bootstrap),
 * the page every QR scan loads.
 *
 * The bundle is built from eight collections (restaurant, branch, category,
 * menu item, combo, settings, promotion, coupon) and is identical for every
 * customer of one (restaurant, branch, kiosk) — the textbook read-through
 * cache. The controller stores the finished response body under
 *
 *     menu:<slug>:<branchId or ''>:<kiosk 0|1>:<limit>
 *
 * for REDIS_CACHE_MENU_TTL_S seconds (default 30). Only complete, error-free
 * 200 responses are stored; 404/403/partial bundles never are.
 *
 * INVALIDATION. `menuBundleCache.plugin(options)` is attached to every model
 * the bundle reads. Any write made through Mongoose drops EVERY menu entry
 * (`menu:*`, one SCAN+DEL) before the write's promise resolves, so an admin who
 * edits a price or marks an item out of stock sees it on the next customer
 * load. Flushing all tenants on one tenant's edit is deliberate: menu edits are
 * rare and the bundle is rebuilt in one round trip; it keeps the cache free of
 * a slug<->id index that could itself go stale.
 *
 * Writes that cannot change the bundle do NOT flush, or an ordinary order
 * would empty the cache every few seconds:
 *   - MenuItem `orderCount` bumps (every order)        → ignore: ['orderCount']
 *   - Coupon `usageCount` bumps (every redemption)     → ignore: ['usageCount']
 *   - Settings writes outside general/taxes/operatingHours/reservation
 *     (printer heartbeats, wallet, notifications…)     → relevant: [...]
 * Bulk writes carry no readable update, so the one hot caller (the order
 * counter) wraps its call in `skipInvalidation(fn)`.
 *
 * Writes that bypass Mongoose (`Model.collection.*`, the mongo shell) are not
 * seen; the short TTL bounds that. Time-driven changes (an item's weekday
 * schedule, a promotion's start/end) are also bounded by the TTL.
 */
'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const redisCache = require('./redisCache');
const logger = require('./logger');

const KEY_PREFIX = 'menu:';
const als = new AsyncLocalStorage();

// Paths that never change the bundle on any model.
const ALWAYS_IGNORED = ['updatedAt', '__v'];

function ttlS() {
    const n = parseInt(process.env.REDIS_CACHE_MENU_TTL_S, 10);
    return Number.isFinite(n) && n >= 1 ? Math.min(n, 3600) : 30;
}

/** `menu:<slug>:<branch>:<kiosk>:<limit>` — every part already normalised by the caller. */
function keyFor({ slug, branch = '', kiosk = false, limit }) {
    return `${KEY_PREFIX}${slug}:${branch}:${kiosk ? 1 : 0}:${limit}`;
}

/** Run `fn` so that Mongoose writes made inside it do not flush the menu cache. */
function skipInvalidation(fn) {
    return als.run(true, fn);
}

async function flush() {
    if (!redisCache.enabled()) return;
    try { await redisCache.invalidatePrefix(KEY_PREFIX); } catch (err) { logger.warn(`menuBundleCache.flush failed: ${err.message}`); }
}

const under = (path, root) => path === root || path.startsWith(`${root}.`);
const related = (path, root) => under(path, root) || root.startsWith(`${path}.`);

/** Top-level paths an update document touches; null when it cannot be read (pipeline, replacement). */
function touchedPaths(update) {
    if (!update || typeof update !== 'object' || Array.isArray(update)) return null;
    const out = [];
    let sawOperator = false;
    for (const [k, v] of Object.entries(update)) {
        if (k.startsWith('$')) {
            sawOperator = true;
            if (v && typeof v === 'object') out.push(...Object.keys(v));
        } else {
            out.push(k);
        }
    }
    // A bare document (no operators) is a replacement/$set shorthand: its keys are paths too.
    return sawOperator || out.length ? out : null;
}

/** Can a write that touches `paths` change the bundle? Unknown (null) → yes. */
function affects(paths, { ignore = [], relevant = null }) {
    if (!paths) return true;
    const live = paths.filter((p) => !ALWAYS_IGNORED.some((i) => under(p, i)) && !ignore.some((i) => under(p, i)));
    if (!live.length) return false;
    if (relevant) return live.some((p) => relevant.some((r) => related(p, r)));
    return true;
}

/**
 * Mongoose plugin.
 *   ignore   — paths whose changes never matter (counters)
 *   relevant — if given, ONLY changes touching these paths matter
 */
function plugin(schema, options = {}) {
    const opts = { ignore: options.ignore || [], relevant: options.relevant || null };

    // save(): decide before the write (modified paths are reset afterwards), flush after it.
    schema.pre('save', function () {
        this.$locals.menuBundleAffects = this.isNew || affects(this.modifiedPaths(), opts);
    });
    schema.post('save', async function () {
        if (this.$locals.menuBundleAffects !== false && !als.getStore()) await flush();
    });
    schema.post('deleteOne', { document: true, query: false }, async function () { if (!als.getStore()) await flush(); });

    const afterQuery = async function () {
        if (als.getStore()) return;
        const op = typeof this.op === 'string' ? this.op : '';
        const isUpdate = op === 'updateOne' || op === 'updateMany' || op === 'findOneAndUpdate';
        if (isUpdate && !affects(touchedPaths(typeof this.getUpdate === 'function' ? this.getUpdate() : null), opts)) return;
        await flush();
    };
    schema.post(['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'replaceOne', 'deleteOne', 'deleteMany'],
        { document: false, query: true }, afterQuery);

    const afterModel = async function () { if (!als.getStore()) await flush(); };
    schema.post('bulkWrite', afterModel);
    schema.post('insertMany', afterModel);
}

module.exports = { plugin, flush, keyFor, ttlS, skipInvalidation, KEY_PREFIX, _affects: affects, _touchedPaths: touchedPaths };
