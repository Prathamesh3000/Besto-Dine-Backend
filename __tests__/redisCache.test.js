/**
 * utils/redisCache.js — the shared Redis read-through cache.
 * Uses an in-memory fake client (no Redis needed); the real-Redis check
 * lives in __tests__/integration/redisCacheReal.test.js.
 */
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const mongoose = require('mongoose');
const redisCache = require('../utils/redisCache');
const { FakeRedis } = require('./integration/helpers/fakeRedis');

const { ObjectId } = mongoose.Types;
const ENV_KEYS = ['REDIS_URL', 'REDIS_CACHE_DISABLED', 'REDIS_CACHE_PREFIX', 'REDIS_CACHE_TIMEOUT_MS'];
let saved;
let fake;

beforeEach(() => {
    saved = {};
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    redisCache._resetForTests();
    fake = new FakeRedis();
    redisCache._setClientForTests(fake);
});
afterEach(() => {
    redisCache._setClientForTests(null);
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const counter = () => { const f = jest.fn(async () => ({ n: f.mock.calls.length })); return f; };

describe('switch', () => {
    test('disabled without REDIS_URL: loader runs every time, no client is touched', async () => {
        redisCache._setClientForTests(null);
        expect(redisCache.enabled()).toBe(false);
        const load = counter();
        await redisCache.remember('k', 10, load);
        await redisCache.remember('k', 10, load);
        expect(load).toHaveBeenCalledTimes(2);
        expect(fake.calls).toHaveLength(0);
        expect(await redisCache.invalidate('k')).toBe(false);
        expect(await redisCache.invalidatePrefix('k')).toBe(false);
    });

    test('REDIS_URL alone enables it; REDIS_CACHE_DISABLED switches it off again', () => {
        redisCache._setClientForTests(null);
        process.env.REDIS_URL = 'redis://127.0.0.1:1';
        expect(redisCache.enabled()).toBe(true);
        process.env.REDIS_CACHE_DISABLED = 'true';
        expect(redisCache.enabled()).toBe(false);
        process.env.REDIS_CACHE_DISABLED = '0';
        expect(redisCache.enabled()).toBe(true);
    });
});

describe('read-through', () => {
    test('miss loads and stores; hit does not load; value is stored under the prefix with a TTL', async () => {
        const load = counter();
        const a = await redisCache.remember('user:1', 20, load);
        const b = await redisCache.remember('user:1', 20, load);
        expect(a).toEqual({ n: 1 });
        expect(b).toEqual({ n: 1 });
        expect(load).toHaveBeenCalledTimes(1);
        expect(fake.keys()).toEqual(['bd:cache:user:1']);
        expect(fake.ttlLeftMs('bd:cache:user:1')).toBeGreaterThan(19000);
        expect(redisCache.stats()).toMatchObject({ hits: 1, misses: 1, sets: 1 });
    });

    test('entry expires with its TTL and is reloaded', async () => {
        const load = counter();
        await redisCache.remember('k', 5, load);
        fake.advance(4000);
        await redisCache.remember('k', 5, load);
        expect(load).toHaveBeenCalledTimes(1);
        fake.advance(2000);
        const v = await redisCache.remember('k', 5, load);
        expect(load).toHaveBeenCalledTimes(2);
        expect(v).toEqual({ n: 2 });
    });

    test('REDIS_CACHE_PREFIX changes the key prefix', async () => {
        process.env.REDIS_CACHE_PREFIX = 'stg:';
        await redisCache.remember('k', 5, counter());
        expect(fake.keys()).toEqual(['stg:k']);
    });

    test('null / undefined results are never cached', async () => {
        const load = jest.fn(async () => null);
        expect(await redisCache.remember('gone', 20, load)).toBeNull();
        expect(await redisCache.remember('gone', 20, load)).toBeNull();
        expect(load).toHaveBeenCalledTimes(2);
        expect(fake.keys()).toEqual([]);
        const undef = jest.fn(async () => undefined);
        await redisCache.remember('u', 20, undef);
        expect(fake.keys()).toEqual([]);
    });

    test('ObjectId, Date, nested objects and arrays survive the round trip; each caller gets its own copy', async () => {
        const id = new ObjectId();
        const when = new Date('2026-12-01T10:20:30.000Z');
        const src = { _id: id, when, nested: { list: [1, 'a', { x: true }], oid: new ObjectId() }, n: 3.5, empty: [] };
        const first = await redisCache.remember('rt', 20, async () => src);      // miss path
        const second = await redisCache.remember('rt', 20, async () => { throw new Error('should not load'); }); // hit path
        for (const v of [first, second]) {
            expect(v._id).toBeInstanceOf(ObjectId);
            expect(String(v._id)).toBe(String(id));
            expect(v.when).toBeInstanceOf(Date);
            expect(v.when.getTime()).toBe(when.getTime());
            expect(v.nested.oid).toBeInstanceOf(ObjectId);
            expect(v.nested.list).toEqual([1, 'a', { x: true }]);
            expect(v.n).toBe(3.5);
        }
        expect(first).not.toBe(second);
        first.nested.list.push('mutated');
        expect(second.nested.list).toHaveLength(3);
        expect(src.nested.list).toHaveLength(3);          // the loader's own object is untouched too
    });

    test('revive is applied on hit and on miss', async () => {
        const revive = (raw) => ({ wrapped: raw.v });
        const load = async () => ({ v: 7 });
        expect(await redisCache.remember('rv', 20, load, { revive })).toEqual({ wrapped: 7 });
        expect(await redisCache.remember('rv', 20, load, { revive })).toEqual({ wrapped: 7 });
    });

    test('a corrupt stored value is treated as a miss, repaired, and counted', async () => {
        fake.store.set('bd:cache:bad', { value: '{not json', expiresAt: null });
        const load = counter();
        const v = await redisCache.remember('bad', 20, load);
        expect(v).toEqual({ n: 1 });
        expect(redisCache.stats().corrupt).toBe(1);
        expect(JSON.parse(fake.raw('bd:cache:bad'))).toEqual({ n: 1 });
    });

    test('a throwing revive on a hit falls back to a fresh load', async () => {
        await redisCache.remember('rvthrow', 20, counter());
        let first = true;
        const v = await redisCache.remember('rvthrow', 20, counter(), { revive: (raw) => { if (first) { first = false; throw new Error('bad shape'); } return raw; } });
        expect(v).toBeTruthy();
    });

    test('a loader that throws propagates the error and caches nothing', async () => {
        await expect(redisCache.remember('boom', 20, async () => { throw new Error('mongo down'); })).rejects.toThrow('mongo down');
        expect(fake.keys()).toEqual([]);
        // and the next call tries again
        const v = await redisCache.remember('boom', 20, async () => ({ ok: 1 }));
        expect(v).toEqual({ ok: 1 });
    });
});

describe('invalidation', () => {
    test('invalidate drops the entry so the next read reloads', async () => {
        const load = counter();
        await redisCache.remember('k', 20, load);
        await redisCache.invalidate('k');
        expect(fake.keys()).toEqual([]);
        const v = await redisCache.remember('k', 20, load);
        expect(v).toEqual({ n: 2 });
    });

    test('invalidatePrefix drops only keys under the prefix', async () => {
        await redisCache.remember('user:1', 20, counter());
        await redisCache.remember('user:2', 20, counter());
        await redisCache.remember('restaurant:1', 20, counter());
        await redisCache.invalidatePrefix('user:');
        expect(fake.keys().sort()).toEqual(['bd:cache:restaurant:1']);
    });

    test('a load that is overtaken by an invalidate does NOT store its (stale) value', async () => {
        let release;
        const gate = new Promise((r) => { release = r; });
        const slow = jest.fn(async () => { await gate; return { v: 'old' }; });
        const reading = redisCache.remember('k', 20, slow);
        await new Promise((r) => setImmediate(r));          // loader is now running
        await redisCache.invalidate('k');                   // a write lands meanwhile
        release();
        await reading;
        expect(fake.keys()).toEqual([]);                    // old value was not written back
        expect(redisCache.stats().staleSetsSkipped).toBe(1);
        const fresh = await redisCache.remember('k', 20, async () => ({ v: 'new' }));
        expect(fresh).toEqual({ v: 'new' });
    });

    test('the same guard covers a prefix flush during a load', async () => {
        let release;
        const gate = new Promise((r) => { release = r; });
        const reading = redisCache.remember('user:9', 20, async () => { await gate; return { v: 'old' }; });
        await new Promise((r) => setImmediate(r));
        await redisCache.invalidatePrefix('user:');
        release();
        await reading;
        expect(fake.keys()).toEqual([]);
    });

    test('an invalidation that happened BEFORE a load started does not block caching', async () => {
        await redisCache.invalidate('k');
        await redisCache.remember('k', 20, counter());
        expect(fake.keys()).toEqual(['bd:cache:k']);
    });

    test('invalidate is awaited work: the key is gone when it resolves', async () => {
        await redisCache.remember('k', 20, counter());
        const p = redisCache.invalidate('k');
        await p;
        expect(fake.raw('bd:cache:k')).toBeNull();
    });
});

describe('single flight', () => {
    test('concurrent misses share one load and get independent copies', async () => {
        let release;
        const gate = new Promise((r) => { release = r; });
        const load = jest.fn(async () => { await gate; return { list: [1] }; });
        const reads = [1, 2, 3, 4, 5].map(() => redisCache.remember('hot', 20, load));
        await new Promise((r) => setImmediate(r));
        release();
        const out = await Promise.all(reads);
        expect(load).toHaveBeenCalledTimes(1);
        expect(redisCache.stats().coalesced).toBe(4);
        out[0].list.push(2);
        expect(out[1].list).toEqual([1]);
    });

    test('a read that starts after an invalidate does not join the stale in-flight load', async () => {
        let release;
        const gate = new Promise((r) => { release = r; });
        const stale = redisCache.remember('k', 20, async () => { await gate; return { v: 'old' }; });
        await new Promise((r) => setImmediate(r));
        await redisCache.invalidate('k');
        const fresh = await redisCache.remember('k', 20, async () => ({ v: 'new' }));
        release();
        await stale;
        expect(fresh).toEqual({ v: 'new' });
    });

    test('a failed load is not remembered by the in-flight table', async () => {
        await expect(redisCache.remember('k', 20, async () => { throw new Error('x'); })).rejects.toThrow('x');
        const v = await redisCache.remember('k', 20, async () => ({ ok: 1 }));
        expect(v).toEqual({ ok: 1 });
    });
});

describe('Redis trouble never breaks the caller', () => {
    test('commands that reject → loader result is returned', async () => {
        fake.fail = true;
        const v = await redisCache.remember('k', 20, async () => ({ ok: 1 }));
        expect(v).toEqual({ ok: 1 });
        expect(redisCache.stats().errors).toBeGreaterThan(0);
    });

    test('commands that hang → bypassed after the timeout', async () => {
        process.env.REDIS_CACHE_TIMEOUT_MS = '40';
        fake.hang = true;
        const t0 = Date.now();
        const v = await redisCache.remember('k', 20, async () => ({ ok: 1 }));
        expect(v).toEqual({ ok: 1 });
        expect(Date.now() - t0).toBeLessThan(500);
        expect(redisCache.stats().timeouts).toBeGreaterThan(0);
    });

    test('client not ready (reconnecting) → straight to the loader, no commands sent', async () => {
        fake.ready = false;
        const load = counter();
        await redisCache.remember('k', 20, load);
        await redisCache.remember('k', 20, load);
        expect(load).toHaveBeenCalledTimes(2);
        expect(fake.calls).toHaveLength(0);
        expect(redisCache.stats().bypassed).toBeGreaterThan(0);
    });

    test('circuit breaker: 3 failures open it, then Redis is skipped; it closes again after the window', async () => {
        fake.fail = true;
        for (let i = 0; i < 3; i += 1) await redisCache.remember(`k${i}`, 20, counter());
        expect(redisCache.stats().breakerOpen).toBe(true);
        fake.fail = false;
        fake.resetCalls();
        const load = counter();
        await redisCache.remember('after', 20, load);
        await redisCache.remember('after', 20, load);
        expect(load).toHaveBeenCalledTimes(2);          // Redis skipped, so nothing cached
        expect(fake.calls).toHaveLength(0);

        const realNow = Date.now;
        Date.now = () => realNow() + 6000;               // past the 5 s window
        try {
            expect(redisCache.stats().breakerOpen).toBe(false);
            await redisCache.remember('after2', 20, counter());
            expect(fake.keys()).toContain('bd:cache:after2');
        } finally {
            Date.now = realNow;
        }
    });

    test('a success resets the failure streak (2 failures, 1 success, 2 failures ≠ open)', async () => {
        fake.fail = true;
        await redisCache.remember('a', 20, counter());   // get fails (1), set not attempted? loader ran → set fails (2)
        fake.fail = false;
        await redisCache.remember('b', 20, counter());   // successes
        fake.fail = true;
        await redisCache.remember('c', 20, counter());   // 2 more failures
        expect(redisCache.stats().breakerOpen).toBe(false);
    });

    test('a failing set / del does not throw', async () => {
        await redisCache.remember('k', 20, counter());
        fake.fail = true;
        await expect(redisCache.invalidate('k')).resolves.toBe(false);
        await expect(redisCache.invalidatePrefix('k')).resolves.toBe(false);
        await expect(redisCache.setJson('x', { a: 1 }, 5)).resolves.toBe(false);
        await expect(redisCache.getJson('x')).resolves.toEqual({ found: false });
    });

    test('an invalidation that could not reach Redis still blocks storing an overtaken load', async () => {
        let release;
        const gate = new Promise((r) => { release = r; });
        const reading = redisCache.remember('k', 20, async () => { await gate; return { v: 'old' }; });
        await new Promise((r) => setImmediate(r));
        fake.fail = true;
        await redisCache.invalidate('k');
        fake.fail = false;
        release();
        await reading;
        expect(fake.keys()).toEqual([]);
    });
});

describe('stats', () => {
    test('counts hits, misses, sets, invalidations and flushes', async () => {
        await redisCache.remember('k', 20, counter());
        await redisCache.remember('k', 20, counter());
        await redisCache.invalidate('k');
        await redisCache.invalidatePrefix('k');
        expect(redisCache.stats()).toMatchObject({ enabled: true, hits: 1, misses: 1, sets: 1, invalidations: 1, flushes: 1 });
    });
});

describe('incrWithExpiry (atomic counters)', () => {
    test('counts 1, 2, 3 under the counter prefix (not the cache prefix) and sets an expiry', async () => {
        expect(await redisCache.incrWithExpiry('otp-send:x', 100)).toBe(1);
        expect(await redisCache.incrWithExpiry('otp-send:x', 100)).toBe(2);
        expect(await redisCache.incrWithExpiry('otp-send:x', 100)).toBe(3);
        expect(fake.keys()).toEqual(['bd:ctr:otp-send:x']);
        expect(fake.keys().some((k) => k.startsWith(redisCache.prefix()))).toBe(false);
        expect(fake.ttlLeftMs('bd:ctr:otp-send:x')).toBeLessThanOrEqual(100000);
        expect(fake.ttlLeftMs('bd:ctr:otp-send:x')).toBeGreaterThan(98000);
    });

    test('flushing the cache prefix does not touch counters', async () => {
        await redisCache.incrWithExpiry('c1', 100);
        await redisCache.setJson('a', { v: 1 }, 100);
        await redisCache.invalidatePrefix('');
        expect(fake.keys()).toEqual(['bd:ctr:c1']);
    });

    test('expires: the count restarts from 1 after the TTL', async () => {
        await redisCache.incrWithExpiry('c2', 10);
        await redisCache.incrWithExpiry('c2', 10);
        fake.advance(11000);
        expect(await redisCache.incrWithExpiry('c2', 10)).toBe(1);
    });

    test('returns null (never 0) when Redis cannot be used: off, failing, not ready, hanging', async () => {
        fake.fail = true;
        expect(await redisCache.incrWithExpiry('c3', 10)).toBeNull();
        fake.fail = false;
        redisCache._resetForTests();
        fake.ready = false;
        expect(await redisCache.incrWithExpiry('c3', 10)).toBeNull();
        fake.ready = true;
        redisCache._resetForTests();
        process.env.REDIS_CACHE_TIMEOUT_MS = '30';
        fake.hang = true;
        expect(await redisCache.incrWithExpiry('c3', 10)).toBeNull();
        fake.hang = false;
        redisCache._setClientForTests(null);
        expect(await redisCache.incrWithExpiry('c3', 10)).toBeNull();
    });

    test('concurrent increments never lose or repeat a value', async () => {
        const out = await Promise.all(Array.from({ length: 25 }, () => redisCache.incrWithExpiry('c4', 10)));
        expect([...out].sort((a, b) => a - b)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    });
});
