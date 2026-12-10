/**
 * Redis cache for the customer menu bundle (GET /public/menu-bootstrap),
 * through the REAL Express stack and an in-memory MongoDB; Redis is the
 * in-memory fake (helpers/fakeRedis.js).
 *
 * Must hold:
 *   1. It is used: repeats are served from Redis, no Mongo read of the menu.
 *   2. NEVER stale after an admin edit made through the app: price, stock,
 *      new / deleted item, category, combo, coupon, promotion, settings,
 *      branch, restaurant plan. The very next customer load shows it.
 *   3. Writes that cannot change the bundle (an order bumping orderCount,
 *      a coupon redemption, a printer heartbeat) do NOT empty the cache.
 *   4. Cached == uncached (same body), per branch / kiosk, per tenant.
 *   5. Errors / 404 / 403 / made-up branches are never cached.
 *   6. Redis down or slow never breaks the page.
 */
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant } = require('./helpers/seed');
const { settle } = require('./helpers/http');
const { FakeRedis } = require('./helpers/fakeRedis');

const BACKEND = path.join(__dirname, '..', '..');
const m = (rel) => require(path.join(BACKEND, rel));
const MenuItem = m('models/menuItem');
const Category = m('models/category');
const Combo = m('models/combo');
const Coupon = m('models/coupon');
const Promotion = m('models/promotion');
const Settings = m('models/settings');
const Branch = m('models/branch');
const Restaurant = m('models/restaurant');
const redisCache = m('utils/redisCache');
const menuBundleCache = m('utils/menuBundleCache');

const ctx = useIntegrationApp();
const DAY = 24 * 3600 * 1000;
let A;
let B;
let fake;

const boot = (q) => ctx.api.anon().get(`/public/menu-bootstrap${q}`);
const menuKeys = () => fake.keys().filter((k) => k.startsWith('bd:cache:menu:'));
const names = (res) => res.body.data.menu.map((x) => x.name);
const findItem = (res, name) => res.body.data.menu.find((x) => x.name === name);

function spyMenuReads() {
    const spy = jest.spyOn(MenuItem.collection, 'find');
    return { count: () => spy.mock.calls.length, reset: () => spy.mockClear(), restore: () => spy.mockRestore() };
}

beforeAll(async () => {
    A = await seedTenant({ label: 'mca' });
    B = await seedTenant({ label: 'mcb' });
});

beforeEach(async () => {
    delete process.env.REDIS_CACHE_DISABLED;
    delete process.env.REDIS_CACHE_MENU_TTL_S;
    redisCache._resetForTests();
    fake = new FakeRedis();
    redisCache._setClientForTests(fake);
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
    test('first load fills one entry; repeats do not read the menu collection again', async () => {
        const spy = spyMenuReads();
        try {
            const first = await boot(`?slug=${A.slug}`);
            expect(first.status).toBe(200);
            expect(menuKeys()).toEqual([`bd:cache:menu:${A.slug}::0:500`]);
            expect(spy.count()).toBeGreaterThan(0);
            spy.reset();
            for (let i = 0; i < 5; i += 1) {
                const r = await boot(`?slug=${A.slug}`);
                expect(r.status).toBe(200);
                expect(r.body).toEqual(first.body);
            }
            expect(spy.count()).toBe(0);
            expect(first.headers['cache-control']).toBe('public, max-age=60, stale-while-revalidate=300');
            const hit = await boot(`?slug=${A.slug}`);
            expect(hit.headers['cache-control']).toBe('public, max-age=60, stale-while-revalidate=300');
        } finally { spy.restore(); }
    });

    test('entry has a TTL: 30 s by default, REDIS_CACHE_MENU_TTL_S overrides, and it expires', async () => {
        await boot(`?slug=${A.slug}`);
        const key = menuKeys()[0];
        expect(fake.ttlLeftMs(key)).toBeLessThanOrEqual(30000);
        expect(fake.ttlLeftMs(key)).toBeGreaterThan(28000);
        fake.advance(31000);
        expect(menuKeys()).toEqual([]);

        process.env.REDIS_CACHE_MENU_TTL_S = '5';
        await boot(`?slug=${A.slug}`);
        expect(fake.ttlLeftMs(menuKeys()[0])).toBeLessThanOrEqual(5000);
    });

    test('slug is case-insensitive and shares one entry', async () => {
        await boot(`?slug=${A.slug.toUpperCase()}`);
        await boot(`?slug=${A.slug}`);
        expect(menuKeys()).toHaveLength(1);
    });
});

describe('never stale after an admin edit through the app', () => {
    test('price edit via PUT /menu/:id shows on the very next load', async () => {
        const warm = await boot(`?slug=${A.slug}`);
        expect(findItem(warm, 'Paneer Tikka').finalPrice ?? findItem(warm, 'Paneer Tikka').basePrice).toBeDefined();
        const edit = await ctx.api.as(A.users.admin, A).put(`/menu/${A.items.paneer._id}`).send({
            name: 'Paneer Tikka', description: 'integration test item', category: String(A.category._id),
            basePrice: 321, prepStation: 'kitchen', vegType: 'veg',
        });
        expect(edit.status).toBe(200);
        const after = await boot(`?slug=${A.slug}`);
        expect(findItem(after, 'Paneer Tikka').basePrice).toBe(321);
    });

    test('delete via DELETE /menu/:id removes the item at once', async () => {
        const extra = await MenuItem.create({ restaurant: A.restaurant._id, category: A.category._id, name: 'Gone Soon', description: 'x', prepStation: 'kitchen', vegType: 'veg', basePrice: 50 });
        expect(names(await boot(`?slug=${A.slug}`))).toContain('Gone Soon');
        const del = await ctx.api.as(A.users.admin, A).delete(`/menu/${extra._id}`);
        expect(del.status).toBe(200);
        expect(names(await boot(`?slug=${A.slug}`))).not.toContain('Gone Soon');
    });

    test('create through the model (doc.save / create) appears at once', async () => {
        await boot(`?slug=${A.slug}`);
        await MenuItem.create({ restaurant: A.restaurant._id, category: A.category._id, name: 'Fresh Dish', description: 'x', prepStation: 'kitchen', vegType: 'veg', basePrice: 70 });
        expect(names(await boot(`?slug=${A.slug}`))).toContain('Fresh Dish');
    });

    test('out of stock / draft via findOneAndUpdate and updateOne', async () => {
        const it = await MenuItem.create({ restaurant: A.restaurant._id, category: A.category._id, name: 'Toggle Dish', description: 'x', prepStation: 'kitchen', vegType: 'veg', basePrice: 70 });
        expect(findItem(await boot(`?slug=${A.slug}`), 'Toggle Dish').inStock).not.toBe(false);
        await MenuItem.findOneAndUpdate({ _id: it._id }, { $set: { inStock: false } });
        expect(findItem(await boot(`?slug=${A.slug}`), 'Toggle Dish').inStock).toBe(false);
        await MenuItem.updateOne({ _id: it._id }, { $set: { status: 'draft' } });
        expect(names(await boot(`?slug=${A.slug}`))).not.toContain('Toggle Dish');
    });

    test('updateMany and deleteMany', async () => {
        await MenuItem.create({ restaurant: A.restaurant._id, category: A.category._id, name: 'Bulk One', description: 'x', prepStation: 'kitchen', vegType: 'veg', basePrice: 10 });
        await boot(`?slug=${A.slug}`);
        await MenuItem.updateMany({ restaurant: A.restaurant._id, name: 'Bulk One' }, { $set: { basePrice: 11 } });
        expect(findItem(await boot(`?slug=${A.slug}`), 'Bulk One').basePrice).toBe(11);
        await MenuItem.deleteMany({ restaurant: A.restaurant._id, name: 'Bulk One' });
        expect(names(await boot(`?slug=${A.slug}`))).not.toContain('Bulk One');
    });

    test('insertMany and bulkWrite', async () => {
        await boot(`?slug=${A.slug}`);
        await MenuItem.insertMany([{ restaurant: A.restaurant._id, category: A.category._id, name: 'Imported', description: 'x', prepStation: 'kitchen', vegType: 'veg', basePrice: 5 }]);
        expect(names(await boot(`?slug=${A.slug}`))).toContain('Imported');
        await MenuItem.bulkWrite([{ updateOne: { filter: { restaurant: A.restaurant._id, name: 'Imported' }, update: { $set: { basePrice: 6 } } } }]);
        expect(findItem(await boot(`?slug=${A.slug}`), 'Imported').basePrice).toBe(6);
    });

    test('category, combo, coupon, promotion', async () => {
        await boot(`?slug=${A.slug}`);
        const cat = await Category.create({ restaurant: A.restaurant._id, branch: null, name: 'Desserts X' });
        expect((await boot(`?slug=${A.slug}`)).body.data.categories.map((c) => c.name)).toContain('Desserts X');
        await Category.findOneAndUpdate({ _id: cat._id }, { name: 'Desserts Y' });
        expect((await boot(`?slug=${A.slug}`)).body.data.categories.map((c) => c.name)).toContain('Desserts Y');

        const combo = await Combo.create({ restaurant: A.restaurant._id, name: 'Combo X', description: 'c', price: 99, categories: [{ name: 'Mains', items: [{ name: 'Naan', price: 40 }] }] });
        expect((await boot(`?slug=${A.slug}`)).body.data.combos.map((c) => c.name)).toContain('Combo X');
        await Combo.findOneAndDelete({ _id: combo._id });
        expect((await boot(`?slug=${A.slug}`)).body.data.combos.map((c) => c.name)).not.toContain('Combo X');

        const coupon = await Coupon.create({ restaurant: A.restaurant._id, code: 'MCX10', title: 'c', discountType: 'fixed_amount', discountValue: 10, startDate: new Date(Date.now() - DAY), endDate: new Date(Date.now() + DAY) });
        expect((await boot(`?slug=${A.slug}`)).body.data.coupons.map((c) => c.code)).toContain('MCX10');
        await Coupon.updateOne({ _id: coupon._id }, { $set: { isActive: false } });
        expect((await boot(`?slug=${A.slug}`)).body.data.coupons.map((c) => c.code)).not.toContain('MCX10');

        const promo = await Promotion.create({ restaurant: A.restaurant._id, title: 'Promo MCX', image: '/p.png', startDate: new Date(Date.now() - DAY), endDate: new Date(Date.now() + DAY) });
        expect((await boot(`?slug=${A.slug}`)).body.data.promotions.map((p) => p.title)).toContain('Promo MCX');
        await promo.deleteOne();
        expect((await boot(`?slug=${A.slug}`)).body.data.promotions.map((p) => p.title)).not.toContain('Promo MCX');
    });

    test('settings (taxes / logo), restaurant (name, plan) and branch edits', async () => {
        await boot(`?slug=${A.slug}`);
        await Settings.findOneAndUpdate({ _id: A.settings._id }, { $set: { 'general.logoUrl': '/new-logo.png' } });
        expect((await boot(`?slug=${A.slug}`)).body.data.settings.general.logoUrl).toBe('/new-logo.png');
        await Settings.findOneAndUpdate({ _id: A.settings._id }, { $set: { 'taxes.gst.value': 12 } });
        expect((await boot(`?slug=${A.slug}`)).body.data.settings.taxes.gst.value).toBe(12);

        const r = await Restaurant.findById(A.restaurant._id);
        r.name = 'Renamed Place';
        await r.save();
        expect((await boot(`?slug=${A.slug}`)).body.data.restaurant.name).toBe('Renamed Place');

        const br = await Branch.create({ restaurant: A.restaurant._id, name: 'Zed', slug: 'zed', isActive: true });
        const withBranch = await boot(`?slug=${A.slug}&branch=${br._id}`);
        expect(withBranch.body.data.branch.name).toBe('Zed');
        await Branch.updateOne({ _id: br._id }, { $set: { name: 'Zed Two' } });
        expect((await boot(`?slug=${A.slug}&branch=${br._id}`)).body.data.branch.name).toBe('Zed Two');
        await Branch.updateOne({ _id: br._id }, { $set: { isActive: false } });
        expect((await boot(`?slug=${A.slug}&branch=${br._id}`)).body.data.branch).toBeNull();
    });

    test('suspending the tenant closes the menu at once (404)', async () => {
        expect((await boot(`?slug=${B.slug}`)).status).toBe(200);
        await Restaurant.updateOne({ _id: B.restaurant._id }, { $set: { status: 'suspended' } });
        expect((await boot(`?slug=${B.slug}`)).status).toBe(404);
        await Restaurant.updateOne({ _id: B.restaurant._id }, { $set: { status: 'active' } });
        expect((await boot(`?slug=${B.slug}`)).status).toBe(200);
    });
});

describe('writes that cannot change the bundle keep the cache', () => {
    test('orderCount bump (bulkWrite inside skipInvalidation), coupon usageCount, printer heartbeat', async () => {
        await boot(`?slug=${A.slug}`);
        const key = menuKeys()[0];
        expect(key).toBeDefined();

        const { tenantBulkWrite } = m('utils/tenantSafe');
        await menuBundleCache.skipInvalidation(() => tenantBulkWrite(MenuItem, [{ updateOne: { filter: { _id: A.items.naan._id }, update: { $inc: { orderCount: 3 } } } }], A.restaurant._id, { ordered: false }));
        expect(menuKeys()).toEqual([key]);

        // the real order-counter helper
        await m('services/orderHelpers').bumpMenuItemOrderCounts?.([{ menuItem: A.items.naan._id, quantity: 2 }], A.restaurant._id);
        expect(menuKeys()).toEqual([key]);

        await MenuItem.updateOne({ _id: A.items.naan._id }, { $inc: { orderCount: 1 } });
        const coupon = await Coupon.create({ restaurant: A.restaurant._id, code: 'USE1', title: 'c', discountType: 'fixed_amount', discountValue: 1, startDate: new Date(Date.now() - DAY), endDate: new Date(Date.now() + DAY) });
        await boot(`?slug=${A.slug}`);             // re-fill: Coupon.create flushed
        expect(menuKeys()).toEqual([key]);
        await Coupon.findOneAndUpdate({ _id: coupon._id }, { $inc: { usageCount: 1 } });
        expect(menuKeys()).toEqual([key]);

        await Settings.updateOne({ _id: A.settings._id }, { $set: { 'printers.agent.lastSeenAt': new Date() } });
        expect(menuKeys()).toEqual([key]);
    });

    test('the same writes outside the allowance DO flush (other fields on the same models)', async () => {
        await boot(`?slug=${A.slug}`);
        await MenuItem.updateOne({ _id: A.items.naan._id }, { $set: { basePrice: 45 }, $inc: { orderCount: 1 } });
        expect(menuKeys()).toEqual([]);
    });

    test('affects()/touchedPaths() unit rules', () => {
        const aff = menuBundleCache._affects;
        const tp = menuBundleCache._touchedPaths;
        expect(aff(tp({ $inc: { orderCount: 1 } }), { ignore: ['orderCount'] })).toBe(false);
        expect(aff(tp({ $inc: { orderCount: 1 }, $set: { updatedAt: new Date() } }), { ignore: ['orderCount'] })).toBe(false);
        expect(aff(tp({ $set: { basePrice: 1 } }), { ignore: ['orderCount'] })).toBe(true);
        expect(aff(tp([{ $set: { a: 1 } }]), { ignore: ['orderCount'] })).toBe(true);   // pipeline: unknown → flush
        expect(aff(null, {})).toBe(true);
        expect(aff(['printers.agent'], { relevant: ['general', 'taxes'] })).toBe(false);
        expect(aff(['general.logoUrl'], { relevant: ['general'] })).toBe(true);
        expect(aff(['general'], { relevant: ['general.logoUrl'] })).toBe(true);
        expect(aff(['taxes.gst.value'], { relevant: ['general', 'taxes'] })).toBe(true);
    });
});

describe('same answer cached or not; keys by branch, kiosk, tenant', () => {
    test('cached body equals the uncached body', async () => {
        const cold = await boot(`?slug=${A.slug}`);
        const warm = await boot(`?slug=${A.slug}`);
        process.env.REDIS_CACHE_DISABLED = 'true';
        redisCache._setClientForTests(null);          // an injected fake would still count as enabled
        const off = await boot(`?slug=${A.slug}`);
        delete process.env.REDIS_CACHE_DISABLED;
        redisCache._setClientForTests(fake);
        expect(warm.body).toEqual(cold.body);
        expect(off.body).toEqual(cold.body);
    });

    test('branch and kiosk get separate entries; tenants never mix', async () => {
        const second = await Branch.create({ restaurant: A.restaurant._id, name: 'Second MC', slug: 'second-mc', isActive: true });
        const main = await boot(`?slug=${A.slug}`);
        const br = await boot(`?slug=${A.slug}&branch=${second._id}`);
        const kiosk = await boot(`?slug=${A.slug}&kiosk=true`);
        const other = await boot(`?slug=${B.slug}`);
        expect(menuKeys()).toHaveLength(4);
        expect(main.body.data.branch).toBeNull();
        expect(br.body.data.branch.name).toBe('Second MC');
        expect(kiosk.status).toBe(200);
        expect(other.body.data.restaurant.slug).toBe(B.slug);
        expect(names(other)).not.toContain('Paneer Tikka Renamed');
        // repeat: still the right ones
        expect((await boot(`?slug=${A.slug}&branch=${second._id}`)).body.data.branch.name).toBe('Second MC');
        expect((await boot(`?slug=${B.slug}`)).body.data.restaurant.slug).toBe(B.slug);
    });
});

describe('what is never cached', () => {
    test('unknown slug (404), missing slug (400), made-up branch id, invalid branch string', async () => {
        expect((await boot('?slug=does-not-exist')).status).toBe(404);
        expect((await boot('')).status).toBe(400);
        expect(menuKeys()).toEqual([]);

        const fakeBranch = '64b000000000000000000001';
        const r = await boot(`?slug=${A.slug}&branch=${fakeBranch}`);
        expect(r.status).toBe(200);
        expect(r.body.data.branch).toBeNull();
        expect(menuKeys()).toEqual([]);             // not stored under the made-up id

        const r2 = await boot(`?slug=${A.slug}&branch=not-an-id`);
        expect(r2.status).toBe(200);
        expect(menuKeys()).toEqual([`bd:cache:menu:${A.slug}::0:500`]);   // shares the plain entry
    });

    test('kiosk 403 for a tenant without the kiosk module is not cached and stays 403', async () => {
        const T = await seedTenant({ label: 'mck' });
        await Restaurant.updateOne({ _id: T.restaurant._id }, { $set: { 'subscription.features.kiosk': false } });
        const a = await boot(`?slug=${T.slug}&kiosk=true`);
        const b = await boot(`?slug=${T.slug}&kiosk=true`);
        expect(a.status).toBe(403);
        expect(b.status).toBe(403);
        expect(menuKeys().some((k) => k.includes(':1:'))).toBe(false);
    });

    test('nothing sensitive is stored (legal details, usage counters, branch prices)', async () => {
        await Settings.updateOne({ _id: A.settings._id }, { $set: { 'general.legal': { gstin: 'SECRETGSTIN123' } } });
        await boot(`?slug=${A.slug}`);
        const raw = fake.store.get(menuKeys()[0]).value;
        expect(raw).not.toMatch(/SECRETGSTIN123/);
        expect(raw).not.toMatch(/usageCount|branchPrices|"password"/);
    });
});

describe('Redis trouble never breaks the page', () => {
    test.each([
        ['connection refused', (f) => { f.fail = true; }],
        ['hanging', (f) => { f.hang = true; }],
        ['not ready', (f) => { f.ready = false; }],
    ])('%s: still 200 with the right data', async (_n, sicken) => {
        sicken(fake);
        const r = await boot(`?slug=${A.slug}`);
        expect(r.status).toBe(200);
        expect(r.body.data.restaurant.slug).toBe(A.slug);
        expect(r.body.data.menu.length).toBeGreaterThan(0);
    });

    test('a corrupt entry is dropped and rebuilt', async () => {
        await boot(`?slug=${A.slug}`);
        fake.store.get(menuKeys()[0]).value = '{not json';
        const r = await boot(`?slug=${A.slug}`);
        expect(r.status).toBe(200);
        expect(r.body.data.menu.length).toBeGreaterThan(0);
    });

    test('cache disabled (no REDIS_URL / kill switch) behaves exactly as before', async () => {
        process.env.REDIS_CACHE_DISABLED = 'true';
        redisCache._setClientForTests(null);
        expect(redisCache.enabled()).toBe(false);
        const r = await boot(`?slug=${A.slug}`);
        expect(r.status).toBe(200);
        expect(fake.calls).toHaveLength(0);
    });

    test('concurrent first loads share one build and agree', async () => {
        const spy = spyMenuReads();
        try {
            const rs = await Promise.all(Array.from({ length: 6 }, () => boot(`?slug=${A.slug}`)));
            rs.forEach((r) => { expect(r.status).toBe(200); expect(r.body).toEqual(rs[0].body); });
            expect(spy.count()).toBeLessThanOrEqual(2);
        } finally { spy.restore(); }
    });
});
