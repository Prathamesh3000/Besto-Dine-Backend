/**
 * Customer Follow-up: the lookup lockout is counted per staff user AND per caller IP AND restaurant-wide (higher
 * limits for the last two), all inside one restaurant. Before this change it was per (restaurant, user) only,
 * so a second account, or a script rotating accounts, got a fresh set of guesses.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');
const kit = require('./helpers/followupSendKit');

const { req_ } = kit;
const FollowupVoucher = req_('models/followupVoucher');
const FollowupContact = req_('models/followupContact');
const FollowupLookupGuard = req_('models/followupLookupGuard');
const { generateCode } = req_('utils/followupVoucherCode');
const R = req_('services/followupRedeem');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
const rand = (n = 4) => crypto.randomBytes(n).toString('hex');
let A; let B; let seq = 0;

const staff = (t, role = 'manager', permissions = { followup: true }) => createUser({ name: `${role} ${rand(2)}`, email: `${role}.${rand(4)}@staff.test`, role, restaurant: t.restaurant._id, branch: null, permissions });
const lookup = (u, code, ip) => { const r = api(u).post('/followup/vouchers/lookup'); if (ip) r.set('X-Forwarded-For', ip); return r.send({ code }); };
async function mkVoucher(t) {
    seq += 1;
    const offer = await kit.makeOffer(t);
    const c = await FollowupContact.create({ restaurant: t.restaurant._id, phoneKey: `+9171111${String(seq).padStart(5, '0')}`, phoneHash: rand(16), name: 'Asha', source: 'staff' });
    const code = generateCode();
    await FollowupVoucher.create({ restaurant: t.restaurant._id, offer: offer._id, contact: c._id, phoneHash: c.phoneHash, code });
    return code;
}
const oid = () => new mongoose.Types.ObjectId();

beforeAll(async () => {
    A = await seedTenant({ label: 'fsA' });
    B = await seedTenant({ label: 'fsB' });
    await kit.enable(A); await kit.enable(B);
});
beforeEach(async () => { R.__setLimitsForTest(); await FollowupLookupGuard.deleteMany({}); });
afterAll(() => R.__setLimitsForTest());

describe('which key the lockout uses', () => {
    test('the counters are keyed by restaurant + scope (user, ip, restaurant), and a raw IP is never stored', async () => {
        const u = await staff(A);
        await lookup(u, generateCode(), '203.0.113.7');
        const rows = await FollowupLookupGuard.find({ restaurant: A.restaurant._id }).lean();
        expect([...new Set(rows.map((r) => r.scope))].sort()).toEqual(['ip', 'restaurant', 'user']);
        expect(rows.find((r) => r.scope === 'user').subject).toBe(String(u._id));
        expect(rows.find((r) => r.scope === 'restaurant').subject).toBe('');
        expect(JSON.stringify(rows)).not.toContain('203.0.113.7');
        expect(rows.find((r) => r.scope === 'ip').subject).toMatch(/^[0-9a-f]{32}$/);
    });
});

describe('per IP: many accounts on one address cannot get fresh guesses', () => {
    test('5 accounts x 5 misses from one IP (none over its own limit of 8) lock the IP at 24', async () => {
        const code = await mkVoucher(A);
        const users = [];
        for (let i = 0; i < 5; i++) users.push(await staff(A));
        for (let i = 0; i < 24; i++) expect((await lookup(users[i % 5], generateCode(), '198.51.100.9')).status).toBe(404);
        const fresh = await staff(A);
        const blocked = await lookup(fresh, code, '198.51.100.9');
        expect(blocked.status).toBe(429);
        expect(blocked.body.code).toBe('LOOKUP_RATE_LIMITED');
        expect(blocked.body.retryAfterSeconds).toBeGreaterThan(14 * 60);
        // the same fresh account from another address is fine
        expect((await lookup(fresh, code, '198.51.100.10')).status).toBe(200);
    });

    test('one IP over its per-minute budget (60) is refused even for different accounts', async () => {
        const code = await mkVoucher(A);
        kit.setClock(kit.at('12:00'));
        try {
            const users = [await staff(A), await staff(A)];
            for (let i = 0; i < 60; i++) expect((await lookup(users[i % 2], code, '198.51.100.20')).status).toBe(200);
            expect((await lookup(users[0], code, '198.51.100.20')).status).toBe(429);
            expect((await lookup(await staff(A), code, '198.51.100.21')).status).toBe(200);
        } finally { kit.restoreClock(); }
    });

    test('the IP counter belongs to one restaurant: the same address at another restaurant is unaffected', async () => {
        const codeB = await mkVoucher(B);
        for (let i = 0; i < 24; i++) await R.recordMiss(A.restaurant._id, { user: oid(), ip: '198.51.100.30' });
        await expect(R.checkLookupAllowed(A.restaurant._id, { user: oid(), ip: '198.51.100.30' })).rejects.toMatchObject({ status: 429 });
        expect((await lookup(await staff(B), codeB, '198.51.100.30')).status).toBe(200);
    });
});

describe('restaurant-wide ceiling', () => {
    test('60 misses spread over many users and IPs (none near its own limit) lock the restaurant, not other restaurants', async () => {
        const code = await mkVoucher(A);
        const codeB = await mkVoucher(B);
        for (let i = 0; i < 60; i++) await R.recordMiss(A.restaurant._id, { user: oid(), ip: `192.0.2.${i % 5}` });
        await expect(R.checkLookupAllowed(A.restaurant._id, { user: oid(), ip: '192.0.2.99' })).rejects.toMatchObject({ status: 429, code: 'LOOKUP_RATE_LIMITED' });
        expect((await lookup(await staff(A), code, '192.0.2.77')).status).toBe(429);
        expect((await lookup(await staff(B), codeB, '192.0.2.77')).status).toBe(200);
    });

    test('59 misses do not lock; the 60th does', async () => {
        for (let i = 0; i < 59; i++) await R.recordMiss(A.restaurant._id, { user: oid(), ip: `192.0.2.${i % 5}` });
        await expect(R.checkLookupAllowed(A.restaurant._id, { user: oid(), ip: '192.0.2.50' })).resolves.toBeUndefined();
        await R.recordMiss(A.restaurant._id, { user: oid(), ip: '192.0.2.51' });
        await expect(R.checkLookupAllowed(A.restaurant._id, { user: oid(), ip: '192.0.2.52' })).rejects.toMatchObject({ status: 429 });
    });

    test('the restaurant-wide per-minute ceiling (120 by default; lowered here to keep the test quick)', async () => {
        expect(R.getLimits().restaurantLookupsPerMinute).toBe(120);
        R.__setLimitsForTest({ restaurantLookupsPerMinute: 12 });
        let now = kit.at('12:00').getTime();
        const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);   // fully frozen: a slow machine cannot roll the minute
        try {
            for (let i = 0; i < 12; i++) await R.checkLookupAllowed(A.restaurant._id, { user: oid(), ip: `192.0.2.${i}` });
            await expect(R.checkLookupAllowed(A.restaurant._id, { user: oid(), ip: '192.0.2.200' })).rejects.toMatchObject({ status: 429 });
            now += 61000;
            await expect(R.checkLookupAllowed(A.restaurant._id, { user: oid(), ip: '192.0.2.201' })).resolves.toBeUndefined();
        } finally { spy.mockRestore(); }
    });
});

describe('the per-user limit still holds and is independent of the others', () => {
    test('one user locked at 8 misses; another user on another IP is not', async () => {
        const code = await mkVoucher(A);
        const u = await staff(A); const other = await staff(A);
        for (let i = 0; i < 8; i++) await lookup(u, generateCode(), '203.0.113.50');
        expect((await lookup(u, code, '203.0.113.51')).status).toBe(429);          // user lock follows the user, not the IP
        expect((await lookup(other, code, '203.0.113.52')).status).toBe(200);
    });

    test('the limits are settable for tests and defaults are restored', () => {
        R.__setLimitsForTest({ ipMissesToLock: 3 });
        expect(R.getLimits().ipMissesToLock).toBe(3);
        R.__setLimitsForTest();
        expect(R.getLimits()).toMatchObject({ ipMissesToLock: 24, restaurantMissesToLock: 60, ipLookupsPerMinute: 60, restaurantLookupsPerMinute: 120 });
    });
});
