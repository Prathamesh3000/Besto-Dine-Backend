/**
 * The same cache against a REAL Redis server (node-redis client, real SCAN /
 * EX / DEL, real reconnect behaviour). Skipped unless you point it at one:
 *
 *   TEST_REAL_REDIS_URL=redis://127.0.0.1:6379 node tools/run-suite.js <dir> __tests__/integration/redisCacheReal.test.js
 *
 * Safe on a shared Redis: every key is written under a random per-run prefix
 * (`bdtest:<random>:`) and only that prefix is ever read or deleted.
 */
const crypto = require('crypto');
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');
const { settle } = require('./helpers/http');

const REAL = (process.env.TEST_REAL_REDIS_URL || '').trim();
const BACKEND = path.join(__dirname, '..', '..');
const redisCache = require(path.join(BACKEND, 'utils/redisCache'));
const User = require(path.join(BACKEND, 'models/user'));
const Restaurant = require(path.join(BACKEND, 'models/restaurant'));

const d = REAL ? describe : describe.skip;
const PREFIX = `bdtest:${crypto.randomBytes(5).toString('hex')}:`;
const ctx = useIntegrationApp();
let T;
let probe;                       // a second, independent client used only to LOOK at Redis

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const myKeys = async () => {
    const out = [];
    for await (const batch of probe.scanIterator({ MATCH: `${PREFIX}*`, COUNT: 200 })) out.push(...(Array.isArray(batch) ? batch : [batch]));
    return out.sort();
};

d('real Redis', () => {
    beforeAll(async () => {
        process.env.REDIS_URL = REAL;
        process.env.REDIS_CACHE_PREFIX = PREFIX;
        delete process.env.REDIS_CACHE_DISABLED;
        redisCache._setClientForTests(null);
        redisCache._resetForTests();
        const { createClient } = require('redis');
        probe = createClient({ url: REAL });
        await probe.connect();
        T = await seedTenant({ label: 'real' });
        // wait for the cache's own client to be ready
        for (let i = 0; i < 50; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            await redisCache.getJson('warmup');
            if (redisCache.stats().misses > 0 && redisCache.stats().errors === 0) break;
            // eslint-disable-next-line no-await-in-loop
            await sleep(100);
        }
    });

    afterAll(async () => {
        try { await redisCache.invalidatePrefix(''); } catch { /* ignore */ }
        const left = await myKeys();
        if (left.length) await probe.del(left);
        await probe.quit();
        await redisCache.close();
        delete process.env.REDIS_URL;
        delete process.env.REDIS_CACHE_PREFIX;
    });

    test('server is reachable and the cache client connected', async () => {
        expect(redisCache.enabled()).toBe(true);
        expect(await probe.ping()).toBe('PONG');
        expect(await redisCache.setJson('ping', { ok: 1 }, 5)).toBe(true);
        expect(await redisCache.getJson('ping')).toEqual({ found: true, value: { ok: 1 } });
    });

    test('values keep ObjectId / Date types through real Redis', async () => {
        const { ObjectId } = require('mongoose').Types;
        const id = new ObjectId();
        const when = new Date('2026-12-09T10:00:00Z');
        const v = await redisCache.remember('types', 10, async () => ({ id, when, list: [1, 2] }));
        const again = await redisCache.remember('types', 10, async () => { throw new Error('should hit'); });
        for (const x of [v, again]) {
            expect(String(x.id)).toBe(String(id));
            expect(x.when.getTime()).toBe(when.getTime());
        }
    });

    test('TTL really expires in Redis', async () => {
        await redisCache.setJson('short', { a: 1 }, 1);
        expect((await redisCache.getJson('short')).found).toBe(true);
        const ttl = await probe.pTTL(`${PREFIX}short`);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(1000);
        await sleep(1300);
        expect((await redisCache.getJson('short')).found).toBe(false);
    });

    test('invalidatePrefix uses SCAN and removes exactly the matching keys (and nothing else)', async () => {
        for (let i = 0; i < 25; i += 1) await redisCache.setJson(`bulk:${i}`, { i }, 30);
        await redisCache.setJson('keep:1', { k: 1 }, 30);
        await probe.set('bdtest-foreign-key', 'x', { EX: 30 });        // not ours: must survive
        await redisCache.invalidatePrefix('bulk:');
        const keys = await myKeys();
        expect(keys.filter((k) => k.includes(':bulk:'))).toEqual([]);
        expect(keys).toContain(`${PREFIX}keep:1`);
        expect(await probe.get('bdtest-foreign-key')).toBe('x');
        await probe.del('bdtest-foreign-key');
    });

    test('end to end: requests fill Redis, a Mongoose write clears it, nothing stale', async () => {
        const w = await createUser({ name: 'Real W', email: `rw.${Date.now()}@staff.test`, role: 'waiter', restaurant: T.restaurant._id, branch: T.branch._id });
        const get = () => ctx.api.as(w).get('/areas');
        expect((await get()).status).toBe(200);
        expect((await get()).status).toBe(200);
        let keys = await myKeys();
        expect(keys).toContain(`${PREFIX}user:${w._id}`);
        expect(keys).toContain(`${PREFIX}restaurant:${T.restaurant._id}`);
        // the stored user JSON must hold no secrets
        const stored = await probe.get(`${PREFIX}user:${w._id}`);
        expect(stored).not.toMatch(/"password":/);

        await User.updateOne({ _id: w._id }, { $set: { status: 'inactive' } });
        keys = await myKeys();
        expect(keys).not.toContain(`${PREFIX}user:${w._id}`);
        expect((await get()).status).toBe(401);

        await Restaurant.updateOne({ _id: T.restaurant._id }, { $set: { status: 'suspended' } });
        keys = await myKeys();
        expect(keys).not.toContain(`${PREFIX}restaurant:${T.restaurant._id}`);
        const other = await ctx.api.as(T.users.waiter).get('/areas');
        expect(other.body.code).toBe('TENANT_SUSPENDED');
        await Restaurant.updateOne({ _id: T.restaurant._id }, { $set: { status: 'active' } });
        expect((await ctx.api.as(T.users.waiter).get('/areas')).status).toBe(200);
    });

    test('Redis unreachable (wrong port): requests still succeed and are not slowed past the budget', async () => {
        await redisCache.close();
        redisCache._resetForTests();
        process.env.REDIS_URL = 'redis://127.0.0.1:1';
        process.env.REDIS_CACHE_TIMEOUT_MS = '100';
        try {
            const t0 = Date.now();
            for (let i = 0; i < 4; i += 1) {
                // eslint-disable-next-line no-await-in-loop
                expect((await ctx.api.as(T.users.admin).get('/areas')).status).toBe(200);
            }
            expect(Date.now() - t0).toBeLessThan(8000);
        } finally {
            await redisCache.close();
            process.env.REDIS_URL = REAL;
            delete process.env.REDIS_CACHE_TIMEOUT_MS;
            redisCache._resetForTests();
        }
        await settle(50);
    });

    test('Redis comes back after an outage and caching resumes without a restart', async () => {
        for (let i = 0; i < 60; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            await ctx.api.as(T.users.chef).get('/areas');
            // eslint-disable-next-line no-await-in-loop
            if ((await myKeys()).includes(`${PREFIX}user:${T.users.chef._id}`)) return;
            // eslint-disable-next-line no-await-in-loop
            await sleep(150);
        }
        throw new Error('cache never resumed after the client was recreated');
    });
});

if (!REAL) {
    test.skip('real Redis tests are skipped (set TEST_REAL_REDIS_URL to run them)', () => {});
}
