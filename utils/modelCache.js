/**
 * Per-document Redis cache for hot `Model.findById` reads, with automatic
 * invalidation from Mongoose hooks.
 *
 *   const userCache = createModelCache({
 *       name: 'user',
 *       model: () => require('../models/user'),     // lazy: avoids require cycles
 *       select: '-password',                         // same projection as the query it replaces
 *       hydrateProjection: { password: 0 },
 *       ttlEnv: 'REDIS_CACHE_USER_TTL_S', defaultTtlS: 20,
 *   });
 *   const user = await userCache.getById(id);        // a real Mongoose document, or null
 *   schema.plugin(userCache.plugin);                 // BEFORE mongoose.model(...)
 *
 * `getById` returns a genuine Mongoose document in every mode (Model.hydrate
 * of the cached lean object), so callers keep using methods such as
 * `restaurant.getLimit()`. With the cache off it is exactly
 * `Model.findById(id).select(select)`.
 *
 * What the cache holds is the lean (plain) document under the SAME projection
 * as the query it replaces; `select: false` fields (2FA secrets, recovery
 * hashes, private CRM notes …) and the password hash are therefore never
 * written to Redis.
 *
 * INVALIDATION (the plugin). Any write made through Mongoose drops the entry
 * before the write's promise resolves, so the writer's next read is fresh:
 *   - doc.save(), doc.deleteOne()                         → that id
 *   - findOneAndUpdate/Delete/Replace, updateOne, deleteOne, replaceOne
 *       with an `_id` filter, or a returned document      → that id
 *       otherwise                                         → the whole namespace
 *   - updateMany, deleteMany, bulkWrite                   → the whole namespace
 * Writes that bypass Mongoose (`Model.collection.*`, the mongo shell, another
 * app) cannot be seen; the short TTL bounds that staleness. insertMany / create
 * need nothing (a new id was never cached; `null` is never cached).
 */
'use strict';

const redisCache = require('./redisCache');
const logger = require('./logger');

function plainIds(value) {
    // `_id: x` or `_id: { $in: [...] }` → array of string ids; anything else → null.
    const isId = (v) => typeof v === 'string' || (v && typeof v === 'object' && (v._bsontype === 'ObjectId' || v._bsontype === 'ObjectID' || typeof v.toHexString === 'function'));
    if (isId(value)) return [String(value)];
    if (value && typeof value === 'object' && Array.isArray(value.$in) && Object.keys(value).length === 1 && value.$in.every(isId)) {
        return value.$in.map(String);
    }
    return null;
}

function createModelCache({ name, model, select, hydrateProjection, ttlEnv, defaultTtlS = 20 }) {
    const keyFor = (id) => `${name}:${id}`;
    const nsPrefix = `${name}:`;

    function ttlS() {
        const n = parseInt(process.env[ttlEnv], 10);
        return Number.isFinite(n) && n >= 1 ? Math.min(n, 3600) : defaultTtlS;
    }

    // The projection a plain findById would use implicitly: every
    // `select: false` path is left out. Hydrating with the same projection
    // keeps those fields absent (instead of filling in schema defaults for
    // them), so a cached document matches a freshly queried one exactly.
    let projection = null;
    function hydrateWith() {
        if (projection) return projection;
        const p = {};
        model().schema.eachPath((path, type) => { if (type.options && type.options.select === false) p[path] = 0; });
        projection = { ...p, ...(hydrateProjection || {}) };
        return projection;
    }

    /** Plain `findById` (what the cache replaces). */
    function query(id) {
        const q = model().findById(id);
        return select ? q.select(select) : q;
    }

    async function getById(id) {
        if (!redisCache.enabled()) return query(id);
        const M = model();
        return redisCache.remember(
            keyFor(String(id)),
            ttlS(),
            () => query(id).lean(),
            { revive: (raw) => M.hydrate(raw, hydrateWith()) },
        );
    }

    async function invalidate(id) {
        if (id == null) return;
        try { await redisCache.invalidate(keyFor(String(id))); } catch (err) { logger.warn(`modelCache(${name}).invalidate failed: ${err.message}`); }
    }

    async function flush() {
        try { await redisCache.invalidatePrefix(nsPrefix); } catch (err) { logger.warn(`modelCache(${name}).flush failed: ${err.message}`); }
    }

    /** Mongoose plugin: wire every write path to invalidation. */
    function plugin(schema) {
        const afterDoc = async function () { if (redisCache.enabled()) await invalidate(this._id); };
        schema.post('save', afterDoc);
        schema.post('deleteOne', { document: true, query: false }, afterDoc);
        schema.post('updateOne', { document: true, query: false }, afterDoc);

        const afterQuery = async function (res) {
            if (!redisCache.enabled()) return;
            const filter = (typeof this.getFilter === 'function' ? this.getFilter() : null) || {};
            const ids = plainIds(filter._id);
            if (ids) { await Promise.all(ids.map(invalidate)); return; }
            // findOneAnd* hand back the affected document (or null: nothing
            // matched, so nothing changed). With includeResultMetadata the
            // document sits under `.value`.
            if (typeof this.op === 'string' && this.op.startsWith('findOneAnd')) {
                const doc = res && typeof res === 'object' && 'value' in res && 'lastErrorObject' in res ? res.value : res;
                if (doc && doc._id) await invalidate(doc._id);
                return;
            }
            await flush();
        };
        schema.post(['updateOne', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'replaceOne', 'deleteOne'],
            { document: false, query: true }, afterQuery);

        // Many documents (or unknown ones): drop the whole namespace.
        const afterMany = async function () { if (redisCache.enabled()) await flush(); };
        schema.post(['updateMany', 'deleteMany'], { document: false, query: true }, afterMany);
        schema.post('bulkWrite', afterMany);
    }

    return { name, getById, invalidate, flush, plugin, keyFor };
}

module.exports = { createModelCache, plainIds };
