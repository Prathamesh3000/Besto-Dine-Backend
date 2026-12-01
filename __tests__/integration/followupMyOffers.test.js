/**
 * Customer Follow-up slice 3: GET /followup/my-offers. A logged-in customer sees only their OWN unredeemed codes
 * in THIS restaurant, for active offers inside their dates. Never a phone, never another customer / restaurant.
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createCustomer } = require('./helpers/seed');
const kit = require('./helpers/followupSendKit');

const { req_ } = kit;
const FollowupContact = req_('models/followupContact');
const FollowupVoucher = req_('models/followupVoucher');
const Suppression = req_('models/suppression');
const ConsentState = req_('models/consentState');
const consent = req_('services/followupConsent');
const { generateCode, formatCode } = req_('utils/followupVoucherCode');

const ctx = useIntegrationApp();
const mine = (u, t) => ctx.api.as(u, t).get('/followup/my-offers');

let A; let B; let D; let seq = 0;
const mobile = () => `91${String(20000000 + (++seq)).padStart(8, '0')}`;

async function mkCustomer(t, { name = 'Cust', grant = true } = {}) {
    const m = mobile();
    const user = await createCustomer(`mo${seq}`, { mobile: m, name });
    if (grant) await consent.recordConsent({ restaurant: t.restaurant._id, phone: m, action: 'granted', source: 'signup', restaurantName: 'Cafe', name, user: user._id });
    return { user, mobile: m, key: kit.hashOf(m) };
}
async function mkVoucher(t, c, offer, over = {}) {
    const contact = await FollowupContact.findOne({ restaurant: t.restaurant._id, phoneHash: c.key });
    const code = generateCode();
    const v = await FollowupVoucher.create({ restaurant: t.restaurant._id, offer: offer._id, contact: contact._id, phoneHash: c.key, code, ...over });
    return { v, code };
}

beforeAll(async () => {
    A = await seedTenant({ label: 'moA' });
    B = await seedTenant({ label: 'moB' });
    D = await seedTenant({ label: 'moD' });
    await kit.enable(A); await kit.enable(B); await kit.enable(D, false);
});

describe('GET /followup/my-offers', () => {
    test('returns the customer\'s own issued code with offer details, formatted code, no phone', async () => {
        const c = await mkCustomer(A, { name: 'Maya Mine' });
        const offer = await kit.makeOffer(A, { title: 'Free dessert', description: 'Pick any sweet', validFrom: kit.ymd(-2), validTo: kit.ymd(10), terms: { minGuests: 2, daysOfWeek: [5, 6], note: 'Dine in only' } });
        const { v, code } = await mkVoucher(A, c, offer);
        const res = await mine(c.user, A);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, offers: [{
            voucherId: String(v._id), code: formatCode(code), title: 'Free dessert', description: 'Pick any sweet',
            validFrom: kit.ymd(-2), validTo: kit.ymd(10), terms: { minGuests: 2, daysOfWeek: [5, 6], note: 'Dine in only' },
            restaurantName: A.restaurant.name,
        }] });
        expect(res.body.offers[0].code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
        expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`${c.mobile}|\\+91|${c.key}`));
    });

    test('multiple offers are all listed; offer valid today on its last / first day is included', async () => {
        const c = await mkCustomer(A);
        const o1 = await kit.makeOffer(A, { title: 'Ends today', validFrom: kit.ymd(-5), validTo: kit.ymd(0) });
        const o2 = await kit.makeOffer(A, { title: 'Starts today', validFrom: kit.ymd(0), validTo: kit.ymd(9) });
        await mkVoucher(A, c, o1); await mkVoucher(A, c, o2);
        expect((await mine(c.user, A)).body.offers.map((o) => o.title).sort()).toEqual(['Ends today', 'Starts today']);
    });

    test('hidden: redeemed, void and expired vouchers; paused, archived and draft offers; expired and not-yet-started dates', async () => {
        const c = await mkCustomer(A);
        const shown = await kit.makeOffer(A, { title: 'Shown' });
        await mkVoucher(A, c, shown);
        const hide = [
            [{ title: 'Paused', status: 'paused' }, {}], [{ title: 'Archived', status: 'archived' }, {}], [{ title: 'Draft', status: 'draft' }, {}],
            [{ title: 'Past', validFrom: kit.ymd(-20), validTo: kit.ymd(-1) }, {}], [{ title: 'Future', validFrom: kit.ymd(1), validTo: kit.ymd(9) }, {}],
            [{ title: 'Redeemed' }, { status: 'redeemed' }], [{ title: 'Voided' }, { status: 'void' }], [{ title: 'Expired voucher' }, { status: 'expired' }],
        ];
        for (const [offerOver, voucherOver] of hide) await mkVoucher(A, c, await kit.makeOffer(A, offerOver), voucherOver);
        expect((await mine(c.user, A)).body.offers.map((o) => o.title)).toEqual(['Shown']);
    });

    test('never another customer\'s vouchers, even in the same restaurant', async () => {
        const me = await mkCustomer(A, { name: 'Me' }); const other = await mkCustomer(A, { name: 'Other' });
        const offer = await kit.makeOffer(A);
        const mineV = await mkVoucher(A, me, offer); const theirs = await mkVoucher(A, other, await kit.makeOffer(A, { title: 'Theirs' }));
        const res = await mine(me.user, A);
        expect(res.body.offers.map((o) => o.code)).toEqual([formatCode(mineV.code)]);
        expect(JSON.stringify(res.body)).not.toContain(theirs.code);
    });

    test('never another restaurant\'s vouchers: the same phone in A and B sees only the restaurant in the slug header', async () => {
        const c = await mkCustomer(A, { name: 'Both' });
        await consent.recordConsent({ restaurant: B.restaurant._id, phone: c.mobile, action: 'granted', source: 'signup', restaurantName: 'Cafe', name: 'Both' });
        const va = await mkVoucher(A, c, await kit.makeOffer(A, { title: 'A offer' }));
        const vb = await mkVoucher(B, c, await kit.makeOffer(B, { title: 'B offer' }));
        const ra = await mine(c.user, A); const rb = await mine(c.user, B);
        expect(ra.body.offers.map((o) => o.title)).toEqual(['A offer']);
        expect(ra.body.offers[0].restaurantName).toBe(A.restaurant.name);
        expect(rb.body.offers.map((o) => o.title)).toEqual(['B offer']);
        expect(JSON.stringify(ra.body)).not.toContain(vb.code);
        expect(JSON.stringify(rb.body)).not.toContain(va.code);
    });

    test('a customer with a different mobile cannot see the code even if they know it', async () => {
        const owner = await mkCustomer(A); const snoop = await mkCustomer(A);
        const { code } = await mkVoucher(A, owner, await kit.makeOffer(A));
        const res = await mine(snoop.user, A);
        expect(res.body.offers).toEqual([]);
        expect(JSON.stringify(res.body)).not.toContain(code);
    });

    test('withdrawn, suppressed and erased customers get an empty list', async () => {
        const w = await mkCustomer(A); const s = await mkCustomer(A); const e = await mkCustomer(A);
        const offer = await kit.makeOffer(A);
        for (const c of [w, s, e]) await mkVoucher(A, c, offer);
        expect((await mine(w.user, A)).body.offers).toHaveLength(1);
        await ConsentState.updateMany({ restaurant: A.restaurant._id, phoneHash: w.key }, { $set: { status: 'withdrawn' } });
        await Suppression.create({ restaurant: A.restaurant._id, phoneHash: s.key, reason: 'stop', source: 'test' });
        await FollowupContact.deleteOne({ restaurant: A.restaurant._id, phoneHash: e.key });
        for (const c of [w, s, e]) {
            const r = await mine(c.user, A);
            expect(r.status).toBe(200);
            expect(r.body).toEqual({ success: true, offers: [] });
        }
    });

    test('a customer with no mobile, or no vouchers, gets an empty list', async () => {
        const noMobile = await createCustomer('momx', { name: 'No Mobile' });
        expect((await mine(noMobile, A)).body).toEqual({ success: true, offers: [] });
        const c = await mkCustomer(A);
        expect((await mine(c.user, A)).body).toEqual({ success: true, offers: [] });
    });

    test('refused: anonymous, staff, a plan without the module, and no restaurant header', async () => {
        const c = await mkCustomer(A);
        expect([400, 401]).toContain((await ctx.api.anon().get('/followup/my-offers')).status);
        expect((await ctx.api.guest(A).get('/followup/my-offers')).status).toBe(401);
        expect((await ctx.api.as(A.users.admin, A).get('/followup/my-offers')).status).toBe(403);
        expect((await ctx.api.as(A.users.waiter, A).get('/followup/my-offers')).status).toBe(403);
        const d = await createCustomer('modd', { mobile: mobile(), name: 'D cust' });
        expect([403, 404]).toContain((await mine(d, D)).status);
        expect(await mine(c.user)).toMatchObject({ status: expect.any(Number) });
        expect((await mine(c.user)).body.offers).toBeUndefined();
    });

    test('503 FOLLOWUP_NOT_CONFIGURED in production without the hash secret', async () => {
        const c = await mkCustomer(A);
        const env = { n: process.env.NODE_ENV, s: process.env.FOLLOWUP_PHONE_HASH_SECRET };
        const config = req_('config');
        const saved = config.followup.phoneHashSecret;
        try {
            process.env.NODE_ENV = 'production'; delete process.env.FOLLOWUP_PHONE_HASH_SECRET; config.followup.phoneHashSecret = '';
            const res = await mine(c.user, A);
            expect(res.status).toBe(503);
            expect(res.body.code).toBe('FOLLOWUP_NOT_CONFIGURED');
        } finally {
            process.env.NODE_ENV = env.n; if (env.s !== undefined) process.env.FOLLOWUP_PHONE_HASH_SECRET = env.s; config.followup.phoneHashSecret = saved;
        }
    });
});
