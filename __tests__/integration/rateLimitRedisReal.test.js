/**
 * Rate-limit counters in a REAL Redis shared by two "servers" (two separate
 * limiter instances, as two backend processes would be). Skipped unless you
 * point it at one:
 *
 *   TEST_REAL_REDIS_URL=redis://127.0.0.1:6379 npx jest --config jest.integration.config.js --runInBand __tests__/integration/rateLimitRedisReal.test.js
 *
 * Safe on a shared Redis: every limiter name carries a random per-run id, so
 * only `rl:<that id>:*` keys are written and removed.
 */
process.env.TEST_REAL_RATE_LIMIT = '1';   // the integration setup otherwise swaps the limiter store for a pass-through

const crypto = require('crypto');
const path = require('path');
const express = require('express');
const request = require('supertest');

const REAL = (process.env.TEST_REAL_REDIS_URL || '').trim();
const d = REAL ? describe : describe.skip;
const RUN = crypto.randomBytes(5).toString('hex');
const BACKEND = path.join(__dirname, '..', '..');

d('rate limit counters in real Redis', () => {
    let store;
    let app1; let app2;
    const build = () => {
        const a = express();
        a.set('trust proxy', 'loopback');
        a.get('/x', store.makeLimiter({ name: `t-${RUN}`, windowMs: 60 * 1000, limit: 3, standardHeaders: true, legacyHeaders: false, message: { ok: false } }), (req, res) => res.json({ ok: true }));
        return a;
    };

    beforeAll(async () => {
        process.env.REDIS_URL = REAL;
        jest.resetModules();
        store = require(path.join(BACKEND, 'utils/rateLimitStore'));
        app1 = build();
        app2 = build();            // a second limiter instance = a second server
        await new Promise((r) => setTimeout(r, 1500));   // connect + load Lua scripts
    });

    afterAll(async () => {
        const { createClient } = require('redis');
        const c = createClient({ url: REAL });
        await c.connect();
        const keys = await c.keys(`rl:t-${RUN}:*`);
        if (keys.length) await c.del(keys);
        await c.quit();
        await store.close();
        delete process.env.REDIS_URL;
    });

    test('one budget across two servers: 2 hits on A + 1 on B = limit, the next on either is 429', async () => {
        const ip = '203.0.113.90';
        expect((await request(app1).get('/x').set('X-Forwarded-For', ip)).status).toBe(200);
        expect((await request(app1).get('/x').set('X-Forwarded-For', ip)).status).toBe(200);
        expect((await request(app2).get('/x').set('X-Forwarded-For', ip)).status).toBe(200);
        expect((await request(app1).get('/x').set('X-Forwarded-For', ip)).status).toBe(429);
        expect((await request(app2).get('/x').set('X-Forwarded-For', ip)).status).toBe(429);
        expect((await request(app2).get('/x').set('X-Forwarded-For', '203.0.113.91')).status).toBe(200);
    });

    test('the counter really lives in Redis with an expiry', async () => {
        const { createClient } = require('redis');
        const c = createClient({ url: REAL });
        await c.connect();
        const keys = await c.keys(`rl:t-${RUN}:*`);
        expect(keys.length).toBeGreaterThan(0);
        const ttl = await c.pTTL(keys[0]);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(60000);
        await c.quit();
    });
});
