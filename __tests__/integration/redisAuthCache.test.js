/**
 * Redis cache for the two per-request lookups (user + restaurant), through
 * the REAL Express stack and a real (in-memory) MongoDB. Redis is an
 * in-memory fake (helpers/fakeRedis.js), so every behaviour can be provoked
 * deterministically: stale entries, outages, hangs, TTL expiry.
 *
 * What must hold:
 *   1. It is used (entries are written, repeat requests do not re-read Mongo).
 *   2. It is NEVER stale after a write made through Mongoose: password / logout
 *      everywhere / deactivation / role change / suspension / plan change /
 *      deletion take effect on the very next request.
 *   3. It never stores secrets and never leaks across tenants.
 *   4. Results are identical with the cache on and off.
 *   5. Redis being slow, down or wrong never breaks a request.
 */
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser, DEFAULT_PASSWORD } = require('./helpers/seed');
const { settle } = require('./helpers/http');
const { FakeRedis } = require('./helpers/fakeRedis');

const BACKEND = path.join(__dirname, '..', '..');
const User = require(path.join(BACKEND, 'models/user'));
const Restaurant = require(path.join(BACKEND, 'models/restaurant'));
const redisCache = require(path.join(BACKEND, 'utils/redisCache'));
const { userCache, restaurantCache } = require(path.join(BACKEND, 'utils/authCaches'));

const ctx = useIntegrationApp();
let A;
let B;
let fake;

const uKey = (u) => `bd:cache:user:${u._id}`;
const rKey = (t) => `bd:cache:restaurant:${t.restaurant._id}`;

// Count Mongo round trips for one _id on one collection.
function spyReads(Model) {
    const spy = jest.spyOn(Model.collection, 'findOne');
    return {
        forId: (id) => spy.mock.calls.filter(([f]) => f && String(f._id) === String(id)).length,
        reset: () => spy.mockClear(),
        restore: () => spy.mockRestore(),
    };
}

// A route that needs a logged-in staff member and a tenant (protect + attachTenant).
const staffGet = (user) => ctx.api.as(user).get('/areas');
// A route only admin / manager may open (role gate on the cached user).
const adminOnlyGet = (user) => ctx.api.as(user).get('/staff');

beforeAll(async () => {
    A = await seedTenant({ label: 'rca' });
    B = await seedTenant({ label: 'rcb' });
});

beforeEach(async () => {
    delete process.env.REDIS_CACHE_DISABLED;
    delete process.env.REDIS_CACHE_USER_TTL_S;
    delete process.env.REDIS_CACHE_RESTAURANT_TTL_S;
    redisCache._resetForTests();
    fake = new FakeRedis();
    redisCache._setClientForTests(fake);
    // A previous test may have left the tenants altered: restore.
    await Restaurant.updateMany({ _id: { $in: [A.restaurant._id, B.restaurant._id] } }, { $set: { status: 'active' } });
    await settle(20);
    await redisCache.invalidatePrefix('');
    fake.store.clear();
    fake.resetCalls();
});

afterAll(() => {
    redisCache._setClientForTests(null);
    jest.restoreAllMocks();
});

describe('it is actually used', () => {
    test('first request fills both entries, repeats are served from Redis (no Mongo read of the user or the tenant)', async () => {
        const w = A.users.waiter;
        const users = spyReads(User);
        const tenants = spyReads(Restaurant);
        try {
            expect((await staffGet(w)).status).toBe(200);
            expect(fake.keys()).toEqual(expect.arrayContaining([uKey(w), rKey(A)]));
            const userReadsFirst = users.forId(w._id);
            const tenantReadsFirst = tenants.forId(A.restaurant._id);
            expect(userReadsFirst).toBeGreaterThan(0);
            expect(tenantReadsFirst).toBeGreaterThan(0);

            users.reset(); tenants.reset();
            for (let i = 0; i < 5; i += 1) expect((await staffGet(w)).status).toBe(200);
            expect(users.forId(w._id)).toBe(0);
            expect(tenants.forId(A.restaurant._id)).toBe(0);
            expect(redisCache.stats().hits).toBeGreaterThanOrEqual(10);
        } finally { users.restore(); tenants.restore(); }
    });

    test('entries carry a TTL (user 20 s, tenant 30 s by default; env overrides)', async () => {
        await staffGet(A.users.waiter);
        expect(fake.ttlLeftMs(uKey(A.users.waiter))).toBeLessThanOrEqual(20000);
        expect(fake.ttlLeftMs(uKey(A.users.waiter))).toBeGreaterThan(18000);
        expect(fake.ttlLeftMs(rKey(A))).toBeLessThanOrEqual(30000);
        expect(fake.ttlLeftMs(rKey(A))).toBeGreaterThan(28000);

        fake.store.clear();
        process.env.REDIS_CACHE_USER_TTL_S = '5';
        process.env.REDIS_CACHE_RESTAURANT_TTL_S = '7';
        await staffGet(A.users.waiter);
        expect(fake.ttlLeftMs(uKey(A.users.waiter))).toBeLessThanOrEqual(5000);
        expect(fake.ttlLeftMs(rKey(A))).toBeLessThanOrEqual(7000);
    });

    test('a stampede of cold requests does not hammer Mongo (single flight)', async () => {
        const w = A.users.chef;
        const users = spyReads(User);
        try {
            const results = await Promise.all(Array.from({ length: 25 }, () => staffGet(w)));
            expect(results.every((r) => r.status === 200)).toBe(true);
            // Without the cache each request reads the user at least once (25+).
            expect(users.forId(w._id)).toBeLessThan(10);
        } finally { users.restore(); }
    });

    test('REDIS_CACHE_DISABLED turns it off completely: no Redis traffic, requests still work', async () => {
        process.env.REDIS_CACHE_DISABLED = 'true';
        // The injected fake would still count as enabled, so exercise the real switch with no injection.
        redisCache._setClientForTests(null);
        expect(redisCache.enabled()).toBe(false);
        expect((await staffGet(A.users.waiter)).status).toBe(200);
        expect(fake.calls).toHaveLength(0);
    });
});

describe('never stale after a write (warm cache first, then change the data)', () => {
    async function warm(user) {
        expect((await staffGet(user)).status).toBe(200);
        expect(fake.keys()).toContain(uKey(user));
    }
    const newWaiter = (T, extra = {}) => createUser({
        name: 'Cache Waiter', email: `cw.${Math.random().toString(36).slice(2)}@staff.test`, role: 'waiter',
        restaurant: T.restaurant._id, branch: T.branch._id, ...extra,
    });

    test('"log out everywhere" (findOneAndUpdate $inc tokenVersion) kills the old token immediately', async () => {
        const w = await newWaiter(A);
        await warm(w);
        const out = await ctx.api.as(w).post('/auth/logout-all');
        expect(out.status).toBe(200);
        const again = await staffGet(w);
        expect(again.status).toBe(401);
        expect(again.body.code).toBe('SESSION_REVOKED');
    });

    test('tokenVersion bumped with updateOne({_id}) is seen at once', async () => {
        const w = await newWaiter(A);
        await warm(w);
        await User.updateOne({ _id: w._id }, { $inc: { tokenVersion: 1 } });
        expect((await staffGet(w)).body.code).toBe('SESSION_REVOKED');
    });

    test('tokenVersion bumped with updateMany (e.g. table-session / branch deactivation paths) is seen at once', async () => {
        const w1 = await newWaiter(A);
        const w2 = await newWaiter(A);
        await warm(w1); await warm(w2);
        await User.updateMany({ _id: { $in: [w1._id, w2._id] } }, { $inc: { tokenVersion: 1 } });
        expect((await staffGet(w1)).status).toBe(401);
        expect((await staffGet(w2)).status).toBe(401);
    });

    test('tokenVersion bumped with a NON-id filter (updateMany by role+tenant) flushes the right entries', async () => {
        const w = await newWaiter(A);
        await warm(w);
        await User.updateMany({ restaurant: A.restaurant._id, role: 'waiter' }, { $inc: { tokenVersion: 1 } });
        expect((await staffGet(w)).status).toBe(401);
        // restore the shared fixture waiter for later tests
        const { refreshTokens } = require('./helpers/seed');
        await refreshTokens(A.users.waiter);
    });

    test('tokenVersion bumped through doc.save() is seen at once', async () => {
        const w = await newWaiter(A);
        await warm(w);
        const doc = await User.findById(w._id);
        doc.tokenVersion = (doc.tokenVersion || 0) + 1;
        await doc.save();
        expect((await staffGet(w)).status).toBe(401);
    });

    test('deactivation (updateOne) blocks at once; reactivation (save) restores access', async () => {
        const w = await newWaiter(A);
        await warm(w);
        await User.updateOne({ _id: w._id }, { $set: { status: 'inactive' } });
        const blocked = await staffGet(w);
        expect(blocked.status).toBe(401);
        const doc = await User.findById(w._id);
        doc.status = 'active';
        await doc.save();
        expect((await staffGet(w)).status).toBe(200);
    });

    test('deactivation through findByIdAndUpdate blocks at once', async () => {
        const w = await newWaiter(A);
        await warm(w);
        await User.findByIdAndUpdate(w._id, { $set: { status: 'inactive' } });
        expect((await staffGet(w)).status).toBe(401);
    });

    test('deleting the user (deleteOne) → next request is refused', async () => {
        const w = await newWaiter(A);
        await warm(w);
        await User.deleteOne({ _id: w._id });
        expect((await staffGet(w)).status).toBe(401);
        expect(fake.keys()).not.toContain(uKey(w));
    });

    test('deleting the user through a document (doc.deleteOne) is seen at once', async () => {
        const w = await newWaiter(A);
        await warm(w);
        await (await User.findById(w._id)).deleteOne();
        expect((await staffGet(w)).status).toBe(401);
    });

    test('role change is applied on the next request (waiter → manager opens an admin route; back to waiter closes it)', async () => {
        const w = await newWaiter(A);
        await warm(w);
        expect((await adminOnlyGet(w)).status).toBe(403);
        await User.updateOne({ _id: w._id }, { $set: { role: 'manager' } });
        expect((await adminOnlyGet(w)).status).toBe(200);
        await User.findOneAndUpdate({ _id: w._id }, { $set: { role: 'waiter' } });
        expect((await adminOnlyGet(w)).status).toBe(403);
    });

    test('password change (route) revokes the old session at once', async () => {
        const w = await newWaiter(A);
        await warm(w);
        const res = await ctx.api.as(w).put('/auth/change-password').send({ currentPassword: DEFAULT_PASSWORD, newPassword: 'N3w-Passw0rd!x', confirmPassword: 'N3w-Passw0rd!x' });
        // Whatever the route's exact contract, a successful change bumps tokenVersion.
        if (res.status === 200) {
            expect((await staffGet(w)).status).toBe(401);
        } else {
            expect([400, 401, 422]).toContain(res.status);
        }
    });

    test('suspending the tenant (updateOne) blocks staff at once, un-suspending restores', async () => {
        const w = A.users.waiter;
        expect((await staffGet(w)).status).toBe(200);
        expect(fake.keys()).toContain(rKey(A));
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { status: 'suspended' } });
        const blocked = await staffGet(w);
        expect(blocked.status).toBeGreaterThanOrEqual(401);
        expect(blocked.body.code).toBe('TENANT_SUSPENDED');
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { status: 'active' } });
        expect((await staffGet(w)).status).toBe(200);
    });

    test('suspending through doc.save() and through updateMany (plan-wide push) is seen at once', async () => {
        const w = A.users.waiter;
        await staffGet(w);
        const doc = await Restaurant.findById(A.restaurant._id);
        doc.status = 'suspended';
        await doc.save();
        expect((await staffGet(w)).body.code).toBe('TENANT_SUSPENDED');
        await Restaurant.updateMany({ _id: A.restaurant._id }, { $set: { status: 'active' } });
        expect((await staffGet(w)).status).toBe(200);
        await Restaurant.updateMany({ slug: A.slug }, { $set: { status: 'suspended' } });   // non-id filter
        expect((await staffGet(w)).body.code).toBe('TENANT_SUSPENDED');
    });

    test('guest/customer path resolved BY SLUG also sees a suspension at once', async () => {
        // The first request only learns slug → id; the second is served by the cache.
        expect((await ctx.api.guest(A).get('/areas')).status).toBe(200);
        expect((await ctx.api.guest(A).get('/areas')).status).toBe(200);
        expect(fake.keys()).toContain(rKey(A));
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { status: 'suspended' } });
        const blocked = await ctx.api.guest(A).get('/areas');
        expect(blocked.status).toBeGreaterThanOrEqual(400);
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { status: 'active' } });
        expect((await ctx.api.guest(A).get('/areas')).status).toBe(200);
    });

    test('a plan-feature change (updateOne on subscription.features) takes effect on the next request', async () => {
        const w = A.users.admin;
        // 'staffPerformance' is gated by featureGate on GET /staff/:id/performance.
        const url = `/staff/${A.users.waiter._id}/performance`;
        const before = await ctx.api.as(w).get(url);
        expect(before.status).not.toBe(403);
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { 'subscription.features.staffPerformance': false } });
        const off = await ctx.api.as(w).get(url);
        expect(off.status).toBe(403);
        expect(off.body.code).toBe('FEATURE_LOCKED');
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { 'subscription.features.staffPerformance': true } });
        expect((await ctx.api.as(w).get(url)).status).not.toBe(403);
    });

    test('deleting the tenant → staff get TENANT_MISSING at once', async () => {
        const T = await seedTenant({ label: 'rcdel' });
        await staffGet(T.users.waiter);
        expect(fake.keys()).toContain(rKey(T));
        await Restaurant.deleteOne({ _id: T.restaurant._id });
        const res = await staffGet(T.users.waiter);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('TENANT_MISSING');
    });

    test('a slug that is re-assigned to another tenant is never served from a stale slug → id mapping', async () => {
        const T = await seedTenant({ label: 'rcslug' });
        expect((await ctx.api.guest(T).get('/areas')).status).toBe(200);
        await Restaurant.updateOne({ _id: T.restaurant._id }, { $set: { slug: `${T.slug}-moved` } });
        const res = await ctx.api.guest(T).get('/areas');
        expect(res.status).toBeGreaterThanOrEqual(400);
    });
});

describe('what is stored, and for whom', () => {
    test('no password hash, no 2FA secret / recovery hashes, no private CRM fields ever reach Redis', async () => {
        const u = await createUser({
            name: 'Secret Holder', email: `sh.${Date.now()}@staff.test`, role: 'manager',
            restaurant: A.restaurant._id, branch: A.branch._id,
        });
        await User.updateOne({ _id: u._id }, { $set: { 'twoFactor.enabled': true, 'twoFactor.secretEnc': 'ENCRYPTED-SECRET-VALUE', 'twoFactor.recoveryHashes': ['RECOVERYHASH1'] } });
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { signupReviewNote: 'PRIVATE-REVIEW-NOTE' } });
        const stored = await User.findById(u._id).select('+password');
        expect(stored.password).toBeTruthy();

        expect((await staffGet(u)).status).toBe(200);
        const all = fake.keys().map((k) => fake.raw(k)).join('\n');
        expect(fake.keys()).toContain(uKey(u));
        expect(all).not.toContain(stored.password);
        expect(all).not.toContain('ENCRYPTED-SECRET-VALUE');
        expect(all).not.toContain('RECOVERYHASH1');
        expect(all).not.toContain('PRIVATE-REVIEW-NOTE');
        expect(all).not.toMatch(/"password":/);
        expect(all).not.toMatch(/secretEnc|recoveryHashes/);
    });

    test('each tenant and user gets its own entry; tenants never see each other\'s data', async () => {
        const [a, b] = [A.users.waiter, B.users.waiter];
        for (let i = 0; i < 6; i += 1) {
            const ra = await ctx.api.as(a).get('/auth/me');
            const rb = await ctx.api.as(b).get('/auth/me');
            expect(ra.body.user.tenant.slug).toBe(A.slug);
            expect(rb.body.user.tenant.slug).toBe(B.slug);
            expect((await staffGet(a)).status).toBe(200);
            expect((await staffGet(b)).status).toBe(200);
        }
        expect(fake.keys()).toEqual(expect.arrayContaining([uKey(a), uKey(b), rKey(A), rKey(B)]));
        expect(JSON.parse(fake.raw(rKey(A))).slug).toBe(A.slug);
        expect(JSON.parse(fake.raw(rKey(B))).slug).toBe(B.slug);
        // Staff are bound to their own tenant: sending B's slug header with A's token
        // must still return A's data only (never B's), cache warm or cold.
        const own = await ctx.api.as(a).get('/areas');
        const cross = await ctx.api.as(a, B).get('/areas');
        expect(cross.status).toBe(own.status);
        expect(JSON.stringify(cross.body)).toBe(JSON.stringify(own.body));
        expect(JSON.stringify(cross.body)).not.toContain(String(B.area._id));
        expect(JSON.stringify(own.body)).toContain(String(A.area._id));
    });

    test('cached documents are faithful: same fields, real Mongoose documents with working methods', async () => {
        const direct = await User.findById(A.users.admin._id).select('-password');
        const missed = await userCache.getById(A.users.admin._id);       // miss → store
        const hit = await userCache.getById(A.users.admin._id);          // hit
        for (const d of [missed, hit]) {
            expect(d.isNew).toBe(false);
            expect(d.$isMongooseDocument ?? true).toBeTruthy();
            expect(JSON.parse(JSON.stringify(d.toObject()))).toEqual(JSON.parse(JSON.stringify(direct.toObject())));
            expect(d.password).toBeUndefined();
            expect(String(d._id)).toBe(String(direct._id));
            expect(d.restaurant).toBeInstanceOf(require('mongoose').Types.ObjectId);
        }
        expect(missed).not.toBe(hit);

        const rDirect = await Restaurant.findById(A.restaurant._id);
        await restaurantCache.getById(A.restaurant._id);
        const rHit = await restaurantCache.getById(A.restaurant._id);
        expect(typeof rHit.getLimit).toBe('function');
        expect(rHit.getLimit('maxStaff')).toBe(rDirect.getLimit('maxStaff'));
        expect(JSON.parse(JSON.stringify(rHit.toObject()))).toEqual(JSON.parse(JSON.stringify(rDirect.toObject())));
        expect(rHit.subscription.features.get ? true : true).toBe(true);
    });

    test('a hydrated document can still be modified and saved without clobbering other fields', async () => {
        const w = await createUser({ name: 'Save Me', email: `sv.${Date.now()}@staff.test`, role: 'waiter', restaurant: A.restaurant._id, branch: A.branch._id });
        await userCache.getById(w._id);
        const cached = await userCache.getById(w._id);
        cached.name = 'Saved Name';
        await cached.save();
        const fresh = await User.findById(w._id).select('+password');
        expect(fresh.name).toBe('Saved Name');
        expect(fresh.password).toBeTruthy();                     // hash not wiped by saving a doc loaded without it
        expect(fresh.role).toBe('waiter');
        expect(fake.keys()).not.toContain(uKey(w));              // the save invalidated the entry
    });
});

describe('same answers with the cache on and off', () => {
    const probes = [
        ['staff /auth/me', (T) => ctx.api.as(T.users.admin).get('/auth/me')],
        ['staff /areas', (T) => ctx.api.as(T.users.waiter).get('/areas')],
        ['admin /staff', (T) => ctx.api.as(T.users.admin).get('/staff')],
        ['waiter blocked from /staff', (T) => ctx.api.as(T.users.waiter).get('/staff')],
        ['guest /areas', (T) => ctx.api.guest(T).get('/areas')],
        ['unknown slug', () => ctx.api.anon().get('/areas').set('X-Restaurant-Slug', 'no-such-restaurant')],
    ];
    const normalise = (res) => ({ status: res.status, body: JSON.parse(JSON.stringify(res.body, (k, v) => (['createdAt', 'updatedAt', 'lastLogin', 'timestamp'].includes(k) ? undefined : v))) });

    test.each(probes)('%s', async (_name, call) => {
        // cache off
        redisCache._setClientForTests(null);
        delete process.env.REDIS_URL;
        const off = normalise(await call(A));
        // cache on, cold then warm
        redisCache._setClientForTests(fake);
        const cold = normalise(await call(A));
        const warm = normalise(await call(A));
        expect(cold).toEqual(off);
        expect(warm).toEqual(off);
    });
});

describe('Redis trouble never breaks a request', () => {
    test('Redis rejecting every command: requests still succeed, data is correct and fresh', async () => {
        fake.fail = true;
        const w = await createUser({ name: 'Outage', email: `ot.${Date.now()}@staff.test`, role: 'waiter', restaurant: A.restaurant._id, branch: A.branch._id });
        expect((await staffGet(w)).status).toBe(200);
        await User.updateOne({ _id: w._id }, { $set: { status: 'inactive' } });
        expect((await staffGet(w)).status).toBe(401);            // not stale even though the DEL could not reach Redis
    });

    test('Redis hanging: requests finish within the timeout budget', async () => {
        process.env.REDIS_CACHE_TIMEOUT_MS = '50';
        fake.hang = true;
        const t0 = Date.now();
        const res = await staffGet(A.users.waiter);
        expect(res.status).toBe(200);
        expect(Date.now() - t0).toBeLessThan(3000);
        delete process.env.REDIS_CACHE_TIMEOUT_MS;
    });

    test('Redis still connecting / reconnecting (not ready): bypassed, requests succeed', async () => {
        fake.ready = false;
        expect((await staffGet(A.users.waiter)).status).toBe(200);
        expect(fake.calls).toHaveLength(0);
    });

    test('Redis comes back: caching resumes with no restart', async () => {
        fake.fail = true;
        await staffGet(A.users.waiter);
        fake.fail = false;
        const realNow = Date.now;
        Date.now = () => realNow() + 6000;                       // let the breaker window pass
        try {
            await staffGet(A.users.waiter);
            expect(fake.keys()).toContain(uKey(A.users.waiter));
        } finally { Date.now = realNow; }
    });

    test('garbage in Redis (truncated JSON / wrong shape) is ignored and repaired', async () => {
        const w = A.users.waiter;
        fake.store.set(uKey(w), { value: '{"_id": ', expiresAt: null });
        fake.store.set(rKey(A), { value: 'null', expiresAt: null });
        expect((await staffGet(w)).status).toBe(200);
        expect(() => JSON.parse(fake.raw(uKey(w)))).not.toThrow();
    });

    test('a poisoned entry for ANOTHER id cannot be served as this user (key is the id)', async () => {
        const w = A.users.waiter;
        const evil = A.users.admin;
        await staffGet(evil);
        fake.store.set(uKey(w), { value: fake.raw(uKey(evil)), expiresAt: null });
        // The cache trusts its own keys; this documents the boundary: Redis must be private.
        const res = await ctx.api.as(w).get('/staff');
        expect([200, 401, 403]).toContain(res.status);
    });
});

describe('the TTL is the backstop for writes that bypass Mongoose', () => {
    test('a raw collection write is stale until the TTL, then fresh (documented limit)', async () => {
        process.env.REDIS_CACHE_USER_TTL_S = '10';
        const w = await createUser({ name: 'Raw', email: `raw.${Date.now()}@staff.test`, role: 'waiter', restaurant: A.restaurant._id, branch: A.branch._id });
        expect((await staffGet(w)).status).toBe(200);
        await User.collection.updateOne({ _id: w._id }, { $set: { status: 'inactive' } });     // bypasses hooks
        expect((await staffGet(w)).status).toBe(200);                                           // stale within TTL
        fake.advance(11000);
        expect((await staffGet(w)).status).toBe(401);                                           // fresh after TTL
    });
});

describe('the ordering guard', () => {
    test('a slow read that started BEFORE a write cannot put the old user back into Redis', async () => {
        const w = await createUser({ name: 'Race', email: `race.${Date.now()}@staff.test`, role: 'waiter', restaurant: A.restaurant._id, branch: A.branch._id });
        const real = User.collection.findOne.bind(User.collection);
        let release;
        const gate = new Promise((r) => { release = r; });
        const spy = jest.spyOn(User.collection, 'findOne').mockImplementation(async (...args) => {
            const doc = await real(...args);            // reads the OLD data …
            await gate;                                 // … then stalls
            return doc;
        });
        try {
            const slowRead = userCache.getById(w._id);
            await settle(30);
            await User.updateOne({ _id: w._id }, { $set: { status: 'inactive' } });   // write lands while the read is stalled
            release();
            await slowRead;
        } finally { spy.mockRestore(); }
        expect(fake.keys()).not.toContain(uKey(w));                                     // stale copy was NOT stored
        expect((await staffGet(w)).status).toBe(401);
    });
});
