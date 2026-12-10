/**
 * In-memory stand-in for the node-redis client, exposing only what
 * utils/redisCache.js uses: get / set(EX) / del / scan, isReady, isOpen.
 *
 * Fault injection for the "Redis is sick" tests:
 *   fake.fail = true        → every command rejects
 *   fake.hang = true        → every command never settles (timeout path)
 *   fake.latencyMs = n      → every command takes n ms
 *   fake.ready = false      → isReady false (still connecting / reconnecting)
 * Time: `fake.advance(ms)` moves the fake clock so TTLs can be tested
 * without sleeping.
 *
 * `fake.calls` records every command (name + key) for assertions.
 */
'use strict';

class FakeRedis {
    constructor() {
        this.store = new Map();      // key → { value, expiresAt|null }
        this.calls = [];
        this.fail = false;
        this.hang = false;
        this.latencyMs = 0;
        this.ready = true;
        this.offset = 0;
        this.isOpen = true;
    }

    get isReady() { return this.ready; }
    now() { return Date.now() + this.offset; }
    advance(ms) { this.offset += ms; }

    async _enter(name, arg) {
        this.calls.push({ name, arg });
        if (this.hang) await new Promise(() => {});
        if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));
        if (this.fail) throw new Error('fake redis: connection refused');
    }

    _live(key) {
        const e = this.store.get(key);
        if (!e) return undefined;
        if (e.expiresAt != null && e.expiresAt <= this.now()) { this.store.delete(key); return undefined; }
        return e;
    }

    async get(key) {
        await this._enter('get', key);
        const e = this._live(key);
        return e ? e.value : null;
    }

    async set(key, value, opts = {}) {
        await this._enter('set', key);
        this.store.set(key, { value, expiresAt: opts.EX ? this.now() + opts.EX * 1000 : null });
        return 'OK';
    }

    async incr(key) {
        await this._enter('incr', key);
        const e = this._live(key);
        const n = (e ? Number(e.value) : 0) + 1;
        this.store.set(key, { value: String(n), expiresAt: e ? e.expiresAt : null });
        return n;
    }

    async expire(key, seconds) {
        await this._enter('expire', key);
        const e = this._live(key);
        if (!e) return 0;
        e.expiresAt = this.now() + seconds * 1000;
        return 1;
    }

    async del(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        await this._enter('del', list.join(','));
        let n = 0;
        for (const k of list) if (this.store.delete(k)) n += 1;
        return n;
    }

    async scan(cursor, { MATCH = '*' } = {}) {
        await this._enter('scan', MATCH);
        const re = new RegExp(`^${MATCH.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
        const keys = [];
        for (const k of [...this.store.keys()]) if (this._live(k) && re.test(k)) keys.push(k);
        return { cursor: '0', keys };
    }

    async quit() { this.isOpen = false; }

    // ── test helpers ────────────────────────────────────────────────────
    keys(prefix = '') { return [...this.store.keys()].filter((k) => k.startsWith(prefix) && this._live(k)); }
    raw(key) { const e = this._live(key); return e ? e.value : null; }
    count(name) { return this.calls.filter((c) => c.name === name).length; }
    resetCalls() { this.calls = []; }
    ttlLeftMs(key) { const e = this._live(key); return e && e.expiresAt != null ? e.expiresAt - this.now() : null; }
}

module.exports = { FakeRedis };
