/**
 * Redis response cache for customer lists (GET /menu, /combos, /categories)
 * and the public restaurant pages (/public/restaurants, /:slug, /branches,
 * /landing), through the REAL Express stack and in-memory MongoDB; Redis is
 * the in-memory fake.
 *
 * Must hold:
 *   1. Used: repeats come from Redis (no collection read).
 *   2. Never stale after an edit made through the app / Mongoose.
 *   3. Staff dashboards are NEVER served from it, and never leak into it.
 *   4. Keys separate tenants, branches and logged-in vs anonymous callers.
 *   5. Unbounded / crafted requests bypass it (search, ids, unknown params,
 *      unknown slugs) so Redis cannot be filled by a caller.
 *   6. Cached == uncached (body and headers). Redis trouble never breaks a page.
 */
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createCustomer } = require('./helpers/seed');
const { settle } = require('./helpers/http');
const { FakeRedis } = require('./helpers/fakeRedis');

const BACKEND = path.join(__dirname, '..', '..');
const m = (rel) => require(path.join(BACKEND, rel));
const MenuItem = m('models/menuItem');
const Category = m('models/category');
const Combo = m('models/combo');
const Branch = m('models/branch');
const Settings = m('models/settings');
const Restaurant = m('models/restaurant');
const redisCache = m('utils/redisCache');
const responseCache = m('utils/responseCache');

const ctx = useIntegrationApp();
let A;
let B;
let second;       // second branch of A
let customer;
let fake;

const listKeys = () => fake.keys().filter((k) => k.startsWith('bd:cache:menu:~'));
const keysOf = (name) => listKeys().filter((k) => k.startsWith(`bd:cache:menu:~${name}:`));
const itemNames = (res) => res.body.data.map((x) => x.name);
const mk = (fields) => MenuItem.create({
    restaurant: A.restaurant._id, category: A.category._id, description: 'x',
    prepStation: 'kitchen', vegType: 'veg', basePrice: 100, ...fields,
});

function spyFind(Model) {
    const spy = jest.spyOn(Model.collection, 'find');
    return { count: () => spy.mock.calls.length, reset: () => spy.mockClear(), restore: () => spy.mockRestore() };
}

beforeAll(async () => {
    A = await seedTenant({ label: 'rra' });
    B = await seedTenant({ label: 'rrb' });
    second = await Branch.create({ restaurant: A.restaurant._id, name: 'Second RR', slug: 'second-rr', isActive: true });
    customer = await createCustomer('rrcust');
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

describe('customer lists are used', () => {
    test.each([
        ['menu-list', '/menu?limit=100', MenuItem],
        ['combo-list', '/combos?limit=50', Combo],
        ['category-list', '/categories?status=active', Category],
    ])('%s: first call fills one entry, repeats do not read Mongo, body and headers identical', async (name, url, Model) => {
        const spy = spyFind(Model);
        try {
            const first = await ctx.api.guest(A).get(url);
            expect(first.status).toBe(200);
            expect(keysOf(name)).toHaveLength(1);
            expect(fake.ttlLeftMs(keysOf(name)[0])).toBeLessThanOrEqual(30000);
            spy.reset();
            for (let i = 0; i < 4; i += 1) {
                const r = await ctx.api.guest(A).get(url);
                expect(r.status).toBe(200);
                expect(r.body).toEqual(first.body);
                expect(r.headers['cache-control']).toBe(first.headers['cache-control']);
                expect(r.headers.vary || '').toBe(first.headers.vary || '');
            }
            expect(spy.count()).toBe(0);
        } finally { spy.restore(); }
    });

    test('cached answer equals the uncached answer (kill switch)', async () => {
        const urls = ['/menu?limit=100', '/combos?limit=50', '/categories?status=active'];
        const cold = []; const warm = [];
        for (const u of urls) cold.push(await ctx.api.guest(A).get(u));
        for (const u of urls) warm.push(await ctx.api.guest(A).get(u));
        process.env.REDIS_CACHE_DISABLED = 'true';
        redisCache._setClientForTests(null);
        const off = [];
        for (const u of urls) off.push(await ctx.api.guest(A).get(u));
        delete process.env.REDIS_CACHE_DISABLED;
        redisCache._setClientForTests(fake);
        urls.forEach((u, i) => {
            expect(warm[i].body).toEqual(cold[i].body);
            expect(off[i].body).toEqual(cold[i].body);
            expect(off[i].headers['cache-control']).toBe(cold[i].headers['cache-control']);
        });
    });
});

describe('staff are never served from it, and never leak into it', () => {
    test('admin reads bypass the cache and still see drafts', async () => {
        const draft = await mk({ name: 'Draft RR', status: 'draft' });
        const admin = ctx.api.as(A.users.admin, A);
        const r = await admin.get('/menu?status=All%20Status&limit=100');
        expect(r.status).toBe(200);
        expect(itemNames(r)).toContain('Draft RR');
        expect(listKeys()).toEqual([]);
        for (const u of ['/combos', '/categories?withCount=true']) expect((await admin.get(u)).status).toBe(200);
        expect(listKeys()).toEqual([]);
        // a customer warm-up does not change what admin sees afterwards
        const cust = await ctx.api.guest(A).get('/menu?limit=100');
        expect(itemNames(cust)).not.toContain('Draft RR');
        expect(itemNames(await admin.get('/menu?status=All%20Status&limit=100'))).toContain('Draft RR');
        await draft.deleteOne();
    });
});

describe('never stale after an edit', () => {
    test('price edit via PUT /menu/:id, delete via DELETE /menu/:id', async () => {
        const warm = await ctx.api.guest(A).get('/menu?limit=100');
        const paneer = warm.body.data.find((x) => x.name === 'Paneer Tikka');
        expect(paneer).toBeDefined();
        const edit = await ctx.api.as(A.users.admin, A).put(`/menu/${A.items.paneer._id}`).send({
            name: 'Paneer Tikka', description: 'integration test item', category: String(A.category._id),
            basePrice: 345, prepStation: 'kitchen', vegType: 'veg',
        });
        expect(edit.status).toBe(200);
        const after = await ctx.api.guest(A).get('/menu?limit=100');
        expect(after.body.data.find((x) => x.name === 'Paneer Tikka').basePrice).toBe(345);

        const extra = await mk({ name: 'Short Lived RR' });
        expect(itemNames(await ctx.api.guest(A).get('/menu?limit=100'))).toContain('Short Lived RR');
        const del = await ctx.api.as(A.users.admin, A).delete(`/menu/${extra._id}`);
        expect(del.status).toBe(200);
        expect(itemNames(await ctx.api.guest(A).get('/menu?limit=100'))).not.toContain('Short Lived RR');
    });

    test('out of stock / archive / bulk operations', async () => {
        const it = await mk({ name: 'Toggle RR' });
        expect(itemNames(await ctx.api.guest(A).get('/menu?limit=100'))).toContain('Toggle RR');
        await MenuItem.findOneAndUpdate({ _id: it._id }, { $set: { inStock: false } });
        expect((await ctx.api.guest(A).get('/menu?limit=100')).body.data.find((x) => x.name === 'Toggle RR').inStock).toBe(false);
        await MenuItem.updateMany({ _id: it._id }, { $set: { status: 'archived' } });
        expect(itemNames(await ctx.api.guest(A).get('/menu?limit=100'))).not.toContain('Toggle RR');
        await MenuItem.deleteMany({ _id: it._id });
    });

    test('combos and categories', async () => {
        await ctx.api.guest(A).get('/combos?limit=50');
        await ctx.api.guest(A).get('/categories?status=active');
        const combo = await Combo.create({ restaurant: A.restaurant._id, name: 'Combo RR', description: 'c', price: 99, categories: [{ name: 'Mains', items: [{ name: 'Naan', price: 40 }] }] });
        expect(itemNames(await ctx.api.guest(A).get('/combos?limit=50'))).toContain('Combo RR');
        await Combo.findOneAndUpdate({ _id: combo._id }, { $set: { status: 'archived' } });
        expect(itemNames(await ctx.api.guest(A).get('/combos?limit=50'))).not.toContain('Combo RR');

        const cat = await Category.create({ restaurant: A.restaurant._id, branch: null, name: 'Cat RR' });
        expect(itemNames(await ctx.api.guest(A).get('/categories?status=active'))).toContain('Cat RR');
        const rename = await ctx.api.as(A.users.admin, A).put(`/categories/${cat._id}`).send({ name: 'Cat RR 2' });
        expect([200, 400]).toContain(rename.status);
        if (rename.status !== 200) await Category.findOneAndUpdate({ _id: cat._id }, { name: 'Cat RR 2' });
        expect(itemNames(await ctx.api.guest(A).get('/categories?status=active'))).toContain('Cat RR 2');
        await Category.findOneAndDelete({ _id: cat._id });
        expect(itemNames(await ctx.api.guest(A).get('/categories?status=active'))).not.toContain('Cat RR 2');
    });

    test('orderCount bumps do not empty the list cache', async () => {
        await ctx.api.guest(A).get('/menu?limit=100');
        const before = listKeys();
        await m('services/orderHelpers').bumpMenuItemOrderCounts([{ menuItem: A.items.naan._id, quantity: 2 }], A.restaurant._id);
        expect(listKeys()).toEqual(before);
    });
});

describe('keys separate tenants, branches and caller kinds', () => {
    test('tenants never mix', async () => {
        const a = await ctx.api.guest(A).get('/menu?limit=100');
        const b = await ctx.api.guest(B).get('/menu?limit=100');
        expect(keysOf('menu-list')).toHaveLength(2);
        expect(a.body.data.every((x) => String(x.restaurant ?? A.restaurant._id) === String(A.restaurant._id))).toBe(true);
        expect(itemNames(a).sort()).not.toEqual([]);
        // same names exist in both seeds; ids must be each tenant's own
        const idsA = new Set(a.body.data.map((x) => String(x._id)));
        expect(b.body.data.some((x) => idsA.has(String(x._id)))).toBe(false);
        // repeat from cache: still separate
        const a2 = await ctx.api.guest(A).get('/menu?limit=100');
        expect(a2.body).toEqual(a.body);
    });

    test('branch-specific price is applied per branch and survives caching', async () => {
        const priced = await mk({ name: 'Branch Priced RR', basePrice: 300, branchPrices: [{ branch: second._id, basePrice: 350 }] });
        const price = (res) => res.body.data.find((x) => x.name === 'Branch Priced RR').basePrice;
        const main1 = await ctx.api.guest(A).get('/menu?limit=100').set('X-Branch-Id', String(A.branch._id));
        const sec1 = await ctx.api.guest(A).get('/menu?limit=100').set('X-Branch-Id', String(second._id));
        expect(price(main1)).toBe(300);
        expect(price(sec1)).toBe(350);
        expect(keysOf('menu-list')).toHaveLength(2);
        const main2 = await ctx.api.guest(A).get('/menu?limit=100').set('X-Branch-Id', String(A.branch._id));
        const sec2 = await ctx.api.guest(A).get('/menu?limit=100').set('X-Branch-Id', String(second._id));
        expect(price(main2)).toBe(300);
        expect(price(sec2)).toBe(350);
        await priced.deleteOne();
    });

    test('logged-in customer and anonymous caller get separate entries (Cache-Control differs)', async () => {
        const anon = await ctx.api.guest(A).get('/menu?limit=100');
        const logged = await ctx.api.as(customer, A).get('/menu?limit=100');
        expect(keysOf('menu-list')).toHaveLength(2);
        expect(anon.headers['cache-control']).not.toBe('no-store');
        expect(logged.headers['cache-control']).toBe('no-store');
        expect(logged.body).toEqual(anon.body);
        const logged2 = await ctx.api.as(customer, A).get('/menu?limit=100');
        expect(logged2.headers['cache-control']).toBe('no-store');
        expect(logged2.body).toEqual(anon.body);
    });
});

describe('crafted requests bypass the cache', () => {
    test('search, ids, unknown or oversized parameters', async () => {
        const g = (u) => ctx.api.guest(A).get(u);
        expect((await g('/menu?search=pan')).status).toBe(200);
        expect((await g(`/menu?ids=${A.items.naan._id}`)).status).toBe(200);
        expect((await g('/menu?whatever=1')).status).toBe(200);
        expect((await g(`/menu?category=${'x'.repeat(200)}`)).status).toBe(200);
        expect((await g('/menu?sort=%3Cscript%3E')).status).toBe(200);
        expect((await g('/combos?search=a')).status).toBe(200);
        expect(listKeys()).toEqual([]);
    });

    test('normalizeQuery rules', () => {
        const { normalizeQuery, rules } = responseCache;
        const r = { page: rules.isInt, sort: rules.isWord };
        expect(normalizeQuery({ sort: 'Newest First', page: '2' }, r)).toBe('page=2&sort=Newest First');
        expect(normalizeQuery({ page: 'x' }, r)).toBeNull();
        expect(normalizeQuery({ other: '1' }, r)).toBeNull();
        expect(normalizeQuery({ page: ['1', '2'] }, r)).toBeNull();
        expect(normalizeQuery({ page: '1'.repeat(65) }, r)).toBeNull();
        expect(normalizeQuery({}, r)).toBe('');
    });
});

describe('public restaurant pages', () => {
    const pub = (u) => ctx.api.anon().get(`/public${u}`);

    test('directory, profile, branches and landing are cached and identical on repeat', async () => {
        const urls = ['/restaurants', '/restaurants?limit=5', `/restaurants/${A.slug}`, `/restaurants/${A.slug}/branches`, `/restaurants/${A.slug}/landing`, `/restaurants/${A.slug}/landing?branch=main`];
        const first = [];
        for (const u of urls) { const r = await pub(u); expect(r.status).toBe(200); first.push(r); }
        expect(listKeys()).toHaveLength(urls.length);
        const spyR = spyFind(Restaurant);
        const spyB = spyFind(Branch);
        try {
            for (let i = 0; i < urls.length; i += 1) {
                const r = await pub(urls[i]);
                expect(r.body).toEqual(first[i].body);
                expect(r.headers['cache-control']).toBe(first[i].headers['cache-control']);
            }
            expect(spyR.count()).toBe(0);
            expect(spyB.count()).toBe(0);
        } finally { spyR.restore(); spyB.restore(); }
    });

    test('edits show at once: rename, new branch, landing-page setting, suspension', async () => {
        const slug = A.slug;
        const dir = async () => (await pub('/restaurants')).body.data.map((x) => x.name);
        const branches = async () => (await pub(`/restaurants/${slug}/branches`)).body.data.map((x) => x.name);
        await dir(); await branches(); await pub(`/restaurants/${slug}/landing`); await pub(`/restaurants/${slug}`);

        const r = await Restaurant.findById(A.restaurant._id);
        r.name = 'Renamed RR';
        await r.save();
        expect(await dir()).toContain('Renamed RR');
        expect((await pub(`/restaurants/${slug}`)).body.data.name).toBe('Renamed RR');

        await Branch.create({ restaurant: A.restaurant._id, name: 'Third RR', slug: 'third-rr', isActive: true });
        expect(await branches()).toContain('Third RR');

        await Settings.updateOne({ restaurant: A.restaurant._id, branch: null }, { $set: { 'landingPage.enabled': false } });
        expect((await pub('/restaurants?q=')).body.data.map((x) => x.slug)).not.toContain(slug);
        await Settings.updateOne({ restaurant: A.restaurant._id, branch: null }, { $set: { 'landingPage.enabled': true } });
        expect((await pub('/restaurants?q=')).body.data.map((x) => x.slug)).toContain(slug);

        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { status: 'suspended' } });
        expect((await pub(`/restaurants/${slug}`)).status).toBe(404);
        expect((await pub(`/restaurants/${slug}/landing`)).status).toBe(404);
        expect((await pub(`/restaurants/${slug}/branches`)).body.data).toEqual([]);
        expect(await dir()).not.toContain('Renamed RR');
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { status: 'active' } });
        expect((await pub(`/restaurants/${slug}`)).status).toBe(200);
    });

    test('never cached: search text, unknown slug, unknown branch, odd parameters', async () => {
        expect((await pub('/restaurants?q=rra')).status).toBe(200);
        expect((await pub('/restaurants?q=rra&limit=5')).status).toBe(200);
        expect((await pub('/restaurants/does-not-exist')).status).toBe(404);
        expect((await pub('/restaurants/does-not-exist/landing')).status).toBe(404);
        const nb = await pub('/restaurants/does-not-exist/branches');
        expect(nb.status).toBe(200);
        expect(nb.body.data).toEqual([]);
        expect((await pub(`/restaurants/${A.slug}/landing?branch=nope-branch`)).status).toBe(404);
        expect((await pub(`/restaurants/${A.slug}/landing?x=1`)).status).toBe(200);
        expect(listKeys()).toEqual([]);
    });
});

describe('Redis trouble never breaks a page', () => {
    test.each([
        ['connection refused', (f) => { f.fail = true; }],
        ['hanging', (f) => { f.hang = true; }],
        ['not ready', (f) => { f.ready = false; }],
    ])('%s', async (_n, sicken) => {
        sicken(fake);
        expect((await ctx.api.guest(A).get('/menu?limit=100')).status).toBe(200);
        expect((await ctx.api.guest(A).get('/combos')).status).toBe(200);
        expect((await ctx.api.guest(A).get('/categories?status=active')).status).toBe(200);
        expect((await ctx.api.anon().get(`/public/restaurants/${A.slug}/landing`)).status).toBe(200);
    });

    test('a corrupt entry is dropped and rebuilt', async () => {
        await ctx.api.guest(A).get('/menu?limit=100');
        fake.store.get(listKeys()[0]).value = '{not json';
        const r = await ctx.api.guest(A).get('/menu?limit=100');
        expect(r.status).toBe(200);
        expect(r.body.data.length).toBeGreaterThan(0);
    });

    test('concurrent first calls share one build and agree', async () => {
        const spy = spyFind(MenuItem);
        try {
            const rs = await Promise.all(Array.from({ length: 6 }, () => ctx.api.guest(A).get('/menu?limit=100')));
            rs.forEach((r) => { expect(r.status).toBe(200); expect(r.body).toEqual(rs[0].body); });
            expect(spy.count()).toBeLessThanOrEqual(2);
        } finally { spy.restore(); }
    });
});
