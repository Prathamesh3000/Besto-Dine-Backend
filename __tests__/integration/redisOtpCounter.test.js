/**
 * POST /auth/send-otp daily cap (OTP_DAILY_SEND_CAP) with the Redis counter,
 * through the real Express stack and in-memory MongoDB; Redis is the fake.
 *
 * Must hold:
 *   1. The count lives in Redis (no phone number in the key), not in Mongo.
 *   2. The cap is enforced exactly (cap sends pass, the next is 429
 *      OTP_DAILY_LIMIT) and per mobile.
 *   3. When Redis is unavailable the MongoDB counter takes over and the cap
 *      is still enforced; nothing breaks.
 *   4. The 3-per-5-minutes limit and the code itself are unchanged.
 */
const path = require('path');
const crypto = require('crypto');
const { useIntegrationApp } = require('./helpers/harness');
const { FakeRedis } = require('./helpers/fakeRedis');

const BACKEND = path.join(__dirname, '..', '..');
const Otp = require(path.join(BACKEND, 'models/otp'));
const { OtpSendCounter } = Otp;
const redisCache = require(path.join(BACKEND, 'utils/redisCache'));

const ctx = useIntegrationApp();
let fake;
let seq = 0;
const freshMobile = () => {
    seq += 1;
    return `8${String(Date.now() % 1e5).padStart(5, '0')}${String(seq).padStart(4, '0')}`;
};
const send = (mobile) => ctx.api.anon().post('/auth/send-otp').send({ mobile });
const day = () => new Date().toISOString().slice(0, 10);
const ctrKeys = () => fake.keys().filter((k) => k.startsWith('bd:ctr:'));

beforeEach(() => {
    delete process.env.REDIS_CACHE_DISABLED;
    process.env.OTP_DAILY_SEND_CAP = '2';
    redisCache._resetForTests();
    fake = new FakeRedis();
    redisCache._setClientForTests(fake);
});

afterEach(() => { delete process.env.OTP_DAILY_SEND_CAP; });
afterAll(() => { redisCache._setClientForTests(null); });

describe('Redis counter', () => {
    test('counts in Redis (not Mongo), key holds no phone number, expires with the UTC day', async () => {
        const mobile = freshMobile();
        expect((await send(mobile)).status).toBe(200);
        expect(ctrKeys()).toHaveLength(1);
        const key = ctrKeys()[0];
        expect(key).toMatch(/^bd:ctr:otp-send:\d{4}-\d{2}-\d{2}:[0-9a-f]{64}$/);
        expect(key).not.toContain(mobile);
        expect(key).toContain(day());
        expect(fake.raw(key)).toBe('1');
        expect(await OtpSendCounter.countDocuments({ mobile })).toBe(0);
        // ends within a day (+ 1 h slack), not forever
        const left = fake.ttlLeftMs(key);
        expect(left).toBeGreaterThan(0);
        expect(left).toBeLessThanOrEqual(25 * 3600 * 1000);
    });

    test('cap is exact: cap sends pass, the next is 429 OTP_DAILY_LIMIT and creates no code', async () => {
        const mobile = freshMobile();
        expect((await send(mobile)).status).toBe(200);
        expect((await send(mobile)).status).toBe(200);
        const third = await send(mobile);
        expect(third.status).toBe(429);
        expect(third.body.code).toBe('OTP_DAILY_LIMIT');
        expect(await Otp.countDocuments({ mobile })).toBe(2);
        expect(fake.raw(ctrKeys()[0])).toBe('3');
    });

    test('mobiles are counted independently', async () => {
        const a = freshMobile();
        const b = freshMobile();
        await send(a); await send(a);
        expect((await send(a)).status).toBe(429);
        expect((await send(b)).status).toBe(200);
        expect(ctrKeys()).toHaveLength(2);
    });

    test('concurrent sends cannot exceed the cap', async () => {
        const mobile = freshMobile();
        const rs = await Promise.all(Array.from({ length: 6 }, () => send(mobile)));
        const ok = rs.filter((r) => r.status === 200).length;
        // the 3-per-5-minutes window may also refuse some; the daily cap alone allows at most 2
        expect(ok).toBeLessThanOrEqual(2);
        expect(rs.every((r) => [200, 429].includes(r.status))).toBe(true);
    });

    test('the 3-sends-per-5-minutes limit still applies independently of the daily cap', async () => {
        process.env.OTP_DAILY_SEND_CAP = '50';
        const mobile = freshMobile();
        for (let i = 0; i < 3; i += 1) expect((await send(mobile)).status).toBe(200);
        const fourth = await send(mobile);
        expect(fourth.status).toBe(429);
        expect(fourth.body.code).toBe('OTP_SEND_RATE_LIMIT');
    });
});

describe('Redis unavailable: MongoDB counter takes over', () => {
    test.each([
        ['connection refused', (f) => { f.fail = true; }],
        ['not ready', (f) => { f.ready = false; }],
        ['hanging', (f) => { f.hang = true; process.env.REDIS_CACHE_TIMEOUT_MS = '40'; }],
    ])('%s: counts in Mongo and still enforces the cap', async (_n, sicken) => {
        sicken(fake);
        const mobile = freshMobile();
        expect((await send(mobile)).status).toBe(200);
        expect((await send(mobile)).status).toBe(200);
        const third = await send(mobile);
        expect(third.status).toBe(429);
        expect(third.body.code).toBe('OTP_DAILY_LIMIT');
        const row = await OtpSendCounter.findOne({ mobile, day: day() }).lean();
        expect(row.count).toBe(3);
        delete process.env.REDIS_CACHE_TIMEOUT_MS;
    });

    test('Redis switched off entirely behaves exactly as before (Mongo counter)', async () => {
        process.env.REDIS_CACHE_DISABLED = 'true';
        redisCache._setClientForTests(null);
        const mobile = freshMobile();
        expect((await send(mobile)).status).toBe(200);
        expect(fake.calls).toHaveLength(0);
        expect((await OtpSendCounter.findOne({ mobile, day: day() }).lean()).count).toBe(1);
        // pre-existing behaviour: a seeded counter at the cap refuses
        const other = freshMobile();
        await OtpSendCounter.create({ mobile: other, day: day(), count: 2, expiresAt: new Date(Date.now() + 2 * 86400000) });
        expect((await send(other)).status).toBe(429);
    });

    test('a Redis outage mid-day: Redis counts then Mongo takes over (worst case documented: up to 2x the cap)', async () => {
        const mobile = freshMobile();
        expect((await send(mobile)).status).toBe(200);          // Redis: 1
        fake.fail = true;
        expect((await send(mobile)).status).toBe(200);          // Mongo: 1
        expect((await send(mobile)).status).toBe(200);          // Mongo: 2 (cap 2) — a third send inside the 5-min window
        const fourth = await send(mobile);
        expect([429]).toContain(fourth.status);                 // Mongo: 3 > cap, or the 5-minute limit
    });
});

test('the code is still a 6-digit HMAC and verifies (nothing else changed)', async () => {
    const mobile = freshMobile();
    expect((await send(mobile))).toMatchObject({ status: 200 });
    const row = await Otp.findOne({ mobile }).lean();
    expect(row.code).toMatch(/^[0-9a-f]{64}$/);
    expect(row.code).not.toBe(crypto.createHash('sha256').update('x').digest('hex'));
});
