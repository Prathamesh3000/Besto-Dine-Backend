/**
 * Shared read-through cache on Redis.
 *
 *   const redisCache = require('../utils/redisCache');
 *   const value = await redisCache.remember('user:123', 20, () => loadFromMongo());
 *   await redisCache.invalidate('user:123');       // after a write
 *   await redisCache.invalidatePrefix('user:');    // after a bulk write
 *
 * WHY: some reads happen on EVERY request (who is this user? which
 * restaurant is this?). With Redis they cost one ~1 ms lookup shared by
 * all backend instances instead of one MongoDB round trip each.
 *
 * SAFETY RULES (read before using this for anything new)
 *   1. MongoDB stays the source of truth. A miss, a Redis error, a Redis
 *      outage, a timeout or a corrupt entry ALL fall back to the loader, so
 *      callers get exactly what they would get without Redis.
 *   2. Never cache money, order state or anything that must be exact. Cache
 *      data that is read far more often than it changes AND that tolerates
 *      being up to `ttlS` seconds stale if an invalidation is ever missed.
 *   3. Every write path must invalidate (see utils/modelCache.js, which does
 *      this from Mongoose hooks). The TTL is only the backstop.
 *   4. `null` / `undefined` loader results are never cached, so "not found"
 *      cannot outlive the creation of the thing.
 *
 * OFF unless REDIS_URL is set (same switch as rate limiting and the socket
 * adapter). Kill switch without touching REDIS_URL: REDIS_CACHE_DISABLED=true.
 *
 * Failure behaviour: commands fail fast (no offline queue, per-call timeout
 * REDIS_CACHE_TIMEOUT_MS, default 150 ms). After 3 consecutive failures a
 * circuit breaker bypasses Redis for 5 s so a dead Redis costs nothing.
 *
 * Race guard: if this process invalidates a key while a loader for that key
 * is running, the (possibly stale) loaded value is NOT stored. Invalidations
 * done by OTHER processes during a load cannot be seen here; that window is
 * bounded by the TTL, which is why TTLs are short.
 *
 * Keys are `<prefix><namespace>:<id>`; the prefix defaults to `bd:cache:`
 * (REDIS_CACHE_PREFIX) so the cache can share a Redis with other things.
 */
'use strict';

const logger = require('./logger');

const DEFAULT_PREFIX = 'bd:cache:';
const DEFAULT_TIMEOUT_MS = 150;
const BREAKER_FAILURES = 3;
const BREAKER_OPEN_MS = 5000;
const RECENT_KEEP_MS = 30 * 1000;
const RECENT_MAX = 2000;

let client = null;            // node-redis client (lazy) or an injected fake
let clientUrl = null;
let injected = false;

let seq = 0;                  // monotonic counter for the stale-set guard
const recentInvalidations = new Map();   // key → { seq, at }
const recentFlushes = [];                // [{ prefix, seq, at }]
const inflight = new Map();              // key → Promise<raw> (single-flight)

let failures = 0;
let breakerUntil = 0;

const counters = {
    hits: 0, misses: 0, sets: 0, invalidations: 0, flushes: 0,
    errors: 0, timeouts: 0, bypassed: 0, staleSetsSkipped: 0, coalesced: 0, corrupt: 0,
};

// ── config (read at call time so tests / ops can change env) ────────────
function truthy(v) { return /^(1|true|yes|on)$/i.test(String(v || '').trim()); }
function redisUrl() { return (process.env.REDIS_URL || '').trim(); }
function prefix() { return (process.env.REDIS_CACHE_PREFIX || '').trim() || DEFAULT_PREFIX; }
function timeoutMs() {
    const n = parseInt(process.env.REDIS_CACHE_TIMEOUT_MS, 10);
    return Number.isFinite(n) && n >= 10 ? n : DEFAULT_TIMEOUT_MS;
}

/** True when the cache is active (Redis configured and not switched off). */
function enabled() {
    if (injected) return true;
    if (truthy(process.env.REDIS_CACHE_DISABLED)) return false;
    return !!redisUrl();
}

function throttledLog() {
    let last = 0;
    return (msg) => {
        const now = Date.now();
        if (now - last < 30 * 1000) return;
        last = now;
        logger.error(`redis-cache: ${msg}`);
    };
}
const logOpError = throttledLog();

function getClient() {
    if (injected) return client;
    const url = redisUrl();
    if (!url) return null;
    if (client && clientUrl === url) return client;
    const { createClient } = require('redis');
    const c = createClient({
        url,
        disableOfflineQueue: true,
        socket: { reconnectStrategy: (retries) => Math.min(retries * 200, 5000) },
    });
    const logConn = throttledLog();
    c.on('error', (err) => logConn(err?.message || String(err)));
    c.connect()
        .then(() => { if (c.isReady) logger.info('redis-cache: connected'); })
        .catch((err) => logger.error(`redis-cache: connect failed: ${err.message} — reading MongoDB directly until Redis is reachable`));
    client = c;
    clientUrl = url;
    return client;
}

function breakerOpen() { return Date.now() < breakerUntil; }

function noteSuccess() { failures = 0; }
function noteFailure(err, timedOut) {
    counters.errors += 1;
    if (timedOut) counters.timeouts += 1;
    failures += 1;
    if (failures >= BREAKER_FAILURES) {
        breakerUntil = Date.now() + BREAKER_OPEN_MS;
        failures = 0;
    }
    logOpError(`${timedOut ? 'timeout' : 'error'}: ${err?.message || err}`);
}

/**
 * Run one Redis command with a deadline. Resolves `{ ok:true, value }` or
 * `{ ok:false }` — NEVER throws, so a caller can always fall back.
 */
async function run(fn) {
    if (!enabled()) return { ok: false };
    const c = getClient();
    if (!c || c.isReady === false) { counters.bypassed += 1; return { ok: false }; }
    if (breakerOpen()) { counters.bypassed += 1; return { ok: false }; }
    let timer;
    try {
        const value = await Promise.race([
            Promise.resolve().then(() => fn(c)),
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    const e = new Error(`timed out after ${timeoutMs()}ms`);
                    e.timedOut = true;
                    reject(e);
                }, timeoutMs());
                if (timer.unref) timer.unref();
            }),
        ]);
        noteSuccess();
        return { ok: true, value };
    } catch (err) {
        noteFailure(err, !!err.timedOut);
        return { ok: false };
    } finally {
        clearTimeout(timer);
    }
}

// ── value encoding (EJSON keeps ObjectId / Date / Buffer types) ─────────
function ejson() { return require('mongoose').mongo.BSON.EJSON; }
function encode(value) { return ejson().stringify(value, { relaxed: true }); }
function decode(text) { return ejson().parse(text, { relaxed: true }); }

function fullKey(key) { return prefix() + key; }

// ── basic operations ─────────────────────────────────────────────────────
/** @returns {{found:boolean, value?:any}} */
async function getJson(key) {
    const r = await run((c) => c.get(fullKey(key)));
    if (!r.ok || r.value == null) { counters.misses += 1; return { found: false }; }
    try {
        const value = decode(r.value);
        counters.hits += 1;
        return { found: true, value };
    } catch {
        counters.corrupt += 1;
        counters.misses += 1;
        await run((c) => c.del(fullKey(key)));   // drop the bad entry
        return { found: false };
    }
}

async function setJson(key, value, ttlS) {
    const ttl = Math.max(1, Math.floor(Number(ttlS) || 0));
    const r = await run((c) => c.set(fullKey(key), encode(value), { EX: ttl }));
    if (r.ok) counters.sets += 1;
    return r.ok;
}

// ── atomic counters ──────────────────────────────────────────────────────
// Counters are NOT cache entries: they live under their own prefix
// (REDIS_COUNTER_PREFIX, default 'bd:ctr:') so flushing the cache never resets one.
function counterPrefix() { return (process.env.REDIS_COUNTER_PREFIX || '').trim() || 'bd:ctr:'; }

/**
 * Atomically add 1 to a counter and (re)set its expiry; resolves to the new
 * value, or `null` when Redis cannot be used right now (not configured,
 * disabled, not ready, breaker open, error, timeout). Callers MUST fall back
 * to their durable store on null — never treat null as "zero".
 * The expiry is re-applied on every call (idempotent), so a key can never be
 * left without a TTL by a crash between the two commands.
 */
async function incrWithExpiry(key, ttlS) {
    const full = counterPrefix() + key;
    const ttl = Math.max(1, Math.floor(Number(ttlS) || 0));
    const r = await run(async (c) => {
        const n = await c.incr(full);
        await c.expire(full, ttl);
        return Number(n);
    });
    return r.ok && Number.isFinite(r.value) ? r.value : null;
}

function pruneRecent(now) {
    if (recentInvalidations.size > RECENT_MAX || recentFlushes.length > 200) {
        for (const [k, v] of recentInvalidations) if (now - v.at > RECENT_KEEP_MS) recentInvalidations.delete(k);
        while (recentFlushes.length && now - recentFlushes[0].at > RECENT_KEEP_MS) recentFlushes.shift();
    }
}

/** Delete one key everywhere. Always records the invalidation locally. */
async function invalidate(key) {
    if (!enabled()) return false;
    const now = Date.now();
    seq += 1;
    recentInvalidations.set(key, { seq, at: now });
    pruneRecent(now);
    inflight.delete(key);              // a load started before this write is stale
    counters.invalidations += 1;
    const r = await run((c) => c.del(fullKey(key)));
    return r.ok;
}

/** Delete every key that starts with `keyPrefix` (SCAN + DEL, never KEYS). */
async function invalidatePrefix(keyPrefix) {
    if (!enabled()) return false;
    const now = Date.now();
    seq += 1;
    recentFlushes.push({ prefix: keyPrefix, seq, at: now });
    pruneRecent(now);
    for (const k of [...inflight.keys()]) if (k.startsWith(keyPrefix)) inflight.delete(k);
    counters.flushes += 1;
    const match = `${fullKey(keyPrefix)}*`;
    let cursor = '0';
    let allOk = true;
    let guard = 0;
    do {
        const r = await run((c) => c.scan(cursor, { MATCH: match, COUNT: 200 }));
        if (!r.ok) { allOk = false; break; }
        cursor = String(r.value.cursor);
        const keys = r.value.keys || [];
        if (keys.length) {
            const d = await run((c) => c.del(keys));
            if (!d.ok) allOk = false;
        }
        guard += 1;
    } while (cursor !== '0' && guard < 10000);
    return allOk;
}

function invalidatedSince(key, startSeq) {
    const one = recentInvalidations.get(key);
    if (one && one.seq > startSeq) return true;
    for (const f of recentFlushes) if (f.seq > startSeq && key.startsWith(f.prefix)) return true;
    return false;
}

/**
 * Read-through. `load()` returns a JSON-able value (use `.lean()` for
 * Mongoose); `revive(raw)` turns the raw value into what the caller wants
 * and is applied on BOTH hit and miss, so callers always see the same shape.
 * Concurrent misses for one key share a single load; each caller gets its
 * own revived object.
 */
async function remember(key, ttlS, load, { revive = (x) => x } = {}) {
    if (!enabled()) return revive(await load());

    const startSeq = seq;
    const hit = await getJson(key);
    if (hit.found) {
        try { return revive(hit.value); } catch { counters.corrupt += 1; /* fall through to a fresh load */ }
    }

    let pending = inflight.get(key);
    if (pending) {
        counters.coalesced += 1;
    } else {
        pending = (async () => {
            const fresh = await load();
            if (fresh != null) {
                if (invalidatedSince(key, startSeq)) counters.staleSetsSkipped += 1;
                else await setJson(key, fresh, ttlS);
            }
            return fresh;
        })();
        inflight.set(key, pending);
        const clear = () => { if (inflight.get(key) === pending) inflight.delete(key); };
        pending.then(clear, clear);
    }
    const raw = await pending;
    if (raw == null) return raw;
    // Round-trip through the same encoding a hit goes through: every caller
    // gets its own private copy (no object shared between coalesced requests
    // or with what was just stored) and a miss has the exact shape of a hit.
    return revive(decode(encode(raw)));
}

function stats() {
    return { enabled: enabled(), breakerOpen: breakerOpen(), ...counters };
}

async function close() {
    const c = client;
    client = null;
    clientUrl = null;
    if (injected || !c || !c.isOpen) return;
    try {
        if (!c.isReady) {
            if (typeof c.destroy === 'function') c.destroy(); else await c.disconnect();
            return;
        }
        await (typeof c.close === 'function' ? c.close() : c.quit());
    } catch { /* ignore */ }
}

// ── test hooks ───────────────────────────────────────────────────────────
/** Use `fake` (get/set/del/scan, isReady) instead of node-redis; null removes it. */
function _setClientForTests(fake) {
    injected = !!fake;
    client = fake || null;
    clientUrl = null;
}
function _resetForTests() {
    for (const k of Object.keys(counters)) counters[k] = 0;
    recentInvalidations.clear();
    recentFlushes.length = 0;
    inflight.clear();
    failures = 0;
    breakerUntil = 0;
    seq = 0;
}

module.exports = {
    enabled, remember, getJson, setJson, invalidate, invalidatePrefix, incrWithExpiry,
    stats, close, prefix,
    _setClientForTests, _resetForTests,
};
