/**
 * Real rate limiters through the whole Express app (the other integration
 * suites mock them away). In-memory store; every test uses its own fake
 * client IP via X-Forwarded-For (loopback is a trusted proxy in tests), so
 * counters never collide.
 *
 * Must hold:
 *   1. A successful send-otp counts toward a per-IP ceiling (SMS spam).
 *   2. The global per-IP ceiling answers 429 with RateLimit headers, per IP.
 *   3. Logged-in users have their OWN budget: two staff on one IP (one
 *      venue) do not spend each other's; the 429 is JSON with a code.
 *   4. A guest with a valid table scan has a per-session budget; a forged
 *      scan token / bad Authorization header grants no identity (and no
 *      way around the IP ceiling).
 *   5. Normal traffic under the defaults is never limited.
 */
process.env.TEST_REAL_RATE_LIMIT = '1';

const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createCustomer } = require('./helpers/seed');
const { scanTable } = require('./helpers/http');

const ctx = useIntegrationApp();
let A;
let ipSeq = 0;
const nextIp = () => { ipSeq += 1; return `198.51.100.${ipSeq}`; };
const env = (o) => Object.entries(o).forEach(([k, v]) => { process.env[k] = String(v); });
const unset = (...ks) => ks.forEach((k) => { delete process.env[k]; });

let mobileSeq = 0;
const mobile = () => { mobileSeq += 1; return `7${String(Date.now() % 1e5).padStart(5, '0')}${String(mobileSeq).padStart(4, '0')}`; };

beforeAll(async () => {
    A = await seedTenant({ label: 'rlr' });
});

afterEach(() => {
    unset('OTP_SEND_IP_LIMIT', 'API_IP_RATE_LIMIT', 'API_USER_RATE_LIMIT', 'API_GUEST_RATE_LIMIT');
});

describe('send-otp per-IP ceiling counts successful sends', () => {
    test('limit+1th send from one IP is 429 even though every send succeeds; another IP is unaffected', async () => {
        env({ OTP_SEND_IP_LIMIT: 3 });
        const ip = nextIp();
        const send = (m, forIp = ip) => ctx.api.anon().post('/auth/send-otp').set('X-Forwarded-For', forIp).send({ mobile: m });
        for (let i = 0; i < 3; i += 1) expect((await send(mobile())).status).toBe(200);
        const blocked = await send(mobile());
        expect(blocked.status).toBe(429);
        expect(blocked.body.success).toBe(false);
        expect(blocked.headers['ratelimit-policy'] || blocked.headers['ratelimit']).toBeDefined();
        expect((await send(mobile(), nextIp())).status).toBe(200);
    });

    test('default limit (60 / 15 min) leaves normal use alone', async () => {
        const ip = nextIp();
        for (let i = 0; i < 5; i += 1) {
            const r = await ctx.api.anon().post('/auth/send-otp').set('X-Forwarded-For', ip).send({ mobile: mobile() });
            expect(r.status).toBe(200);
        }
    });
});

describe('global per-IP ceiling', () => {
    test('429 after the ceiling, with standard headers, per IP; the default is 600/min', async () => {
        env({ API_IP_RATE_LIMIT: 4 });
        const ip = nextIp();
        const get = (forIp = ip) => ctx.api.anon().get('/public/restaurants').set('X-Forwarded-For', forIp);
        const first = await get();
        expect(first.status).toBe(200);
        expect(first.headers['ratelimit-limit'] || first.headers.ratelimit).toBeDefined();
        for (let i = 0; i < 3; i += 1) expect((await get()).status).toBe(200);
        const blocked = await get();
        expect(blocked.status).toBe(429);
        expect(blocked.body).toEqual({ success: false, message: 'Too many requests. Please slow down.' });
        expect((await get(nextIp())).status).toBe(200);
        unset('API_IP_RATE_LIMIT');
        const ip2 = nextIp();
        const r = await ctx.api.anon().get('/public/restaurants').set('X-Forwarded-For', ip2);
        expect(String(r.headers['ratelimit-limit'])).toBe('600');
    });
});

describe('per-user budget (one venue, one IP)', () => {
    test('a user is limited on their own; a colleague on the same IP is not', async () => {
        env({ API_USER_RATE_LIMIT: 3 });
        const ip = nextIp();
        const waiter = () => ctx.api.as(A.users.waiter, A).get('/areas').set('X-Forwarded-For', ip);
        const chef = () => ctx.api.as(A.users.chef, A).get('/areas').set('X-Forwarded-For', ip);
        for (let i = 0; i < 3; i += 1) expect((await waiter()).status).toBe(200);
        const blocked = await waiter();
        expect(blocked.status).toBe(429);
        expect(blocked.body).toMatchObject({ success: false, code: 'RATE_LIMITED' });
        // same IP, different person: own budget
        expect((await chef()).status).toBe(200);
        expect((await chef()).status).toBe(200);
        expect((await chef()).status).toBe(200);
        expect((await chef()).status).toBe(429);
    });

    test('customers get their own budget too, and a different IP does not reset it', async () => {
        env({ API_USER_RATE_LIMIT: 2 });
        const cust = await createCustomer('rlrc');
        const call = (ip) => ctx.api.as(cust, A).get('/menu?limit=5').set('X-Forwarded-For', ip);
        expect((await call(nextIp())).status).toBe(200);
        expect((await call(nextIp())).status).toBe(200);
        expect((await call(nextIp())).status).toBe(429);   // budget follows the user, not the IP
    });

    test('an invalid Authorization header gives no identity: not counted per user', async () => {
        env({ API_USER_RATE_LIMIT: 1 });
        const ip = nextIp();
        for (let i = 0; i < 3; i += 1) {
            const r = await ctx.api.anon().get('/public/restaurants').set('Authorization', 'Bearer not.a.token').set('X-Forwarded-For', ip);
            expect(r.status).toBe(200);
        }
    });

    test('defaults (300/min) never limit a normal dashboard', async () => {
        const ip = nextIp();
        for (let i = 0; i < 15; i += 1) expect((await ctx.api.as(A.users.admin, A).get('/areas').set('X-Forwarded-For', ip)).status).toBe(200);
    });
});

describe('table guests', () => {
    test('a verified scan session has a per-session budget; a forged token has none', async () => {
        env({ API_GUEST_RATE_LIMIT: 2 });
        const { res, scanToken } = await scanTable(ctx.api, A.tables.main, { 'X-Restaurant-Slug': A.slug, 'X-Forwarded-For': nextIp() });
        expect(res.status).toBe(200);
        expect(scanToken).toBeTruthy();
        const ip = nextIp();
        const guest = () => ctx.api.guest(A, scanToken).get('/menu?limit=5').set('X-Forwarded-For', ip);
        expect((await guest()).status).toBe(200);
        expect((await guest()).status).toBe(200);
        const blocked = await guest();
        expect(blocked.status).toBe(429);
        expect(blocked.body.code).toBe('RATE_LIMITED');

        // forged / expired token: no identity, so the guest budget does not apply
        const ip2 = nextIp();
        for (let i = 0; i < 4; i += 1) {
            const r = await ctx.api.guest(A, 'forged.scan.token').get('/menu?limit=5').set('X-Forwarded-For', ip2);
            expect(r.status).not.toBe(429);
        }
    });
});

describe('a forged identity cannot dodge the IP ceiling', () => {
    test('rotating fake tokens from one IP still hits the per-IP ceiling', async () => {
        env({ API_IP_RATE_LIMIT: 4 });
        const ip = nextIp();
        const codes = [];
        for (let i = 0; i < 6; i += 1) {
            const r = await ctx.api.anon().get('/public/restaurants')
                .set('X-Forwarded-For', ip).set('X-Scan-Token', `fake-${i}`).set('Authorization', `Bearer fake-${i}`);
            codes.push(r.status);
        }
        expect(codes.slice(4)).toEqual([429, 429]);
    });
});
