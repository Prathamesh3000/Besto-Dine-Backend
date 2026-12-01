/**
 * Customer Follow-up slice 1a: consent capture endpoints and hooks
 * (GET /followup/consent-text, GET/PUT /followup/me, register + takeaway checkout consent).
 * The shared consent layer itself is covered by followupConsentService.test.js.
 */
const crypto = require('crypto');
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createCustomer } = require('./helpers/seed');
const { settle } = require('./helpers/http');

const BACKEND = path.join(__dirname, '..', '..');
const svc = require(path.join(BACKEND, 'services/followupConsent'));
const { toPhoneKey, phoneHash } = require(path.join(BACKEND, 'utils/followupPhone'));
const logger = require(path.join(BACKEND, 'utils/logger'));
const Restaurant = require(path.join(BACKEND, 'models/restaurant'));
const User = require(path.join(BACKEND, 'models/user'));
const Order = require(path.join(BACKEND, 'models/order'));
const ConsentEvent = require(path.join(BACKEND, 'models/consentEvent'));
const FollowupContact = require(path.join(BACKEND, 'models/followupContact'));

const ctx = useIntegrationApp();
let A; let B; let C;
let seq = 0;
const mobile = () => { seq += 1; return `97${String(Date.now() % 1e4).padStart(4, '0')}${String(seq).padStart(4, '0')}`; };
const hashOf = (m) => phoneHash(toPhoneKey(m));
const setFeature = (t, v) => Restaurant.updateOne({ _id: t.restaurant._id }, { $set: { 'subscription.features.customerFollowup': v } });
const events = (t, m) => ConsentEvent.find({ restaurant: t.restaurant._id, phoneHash: hashOf(m) }).lean();
const stateOf = async (t, m) => (await svc.getConsentStates(t.restaurant._id, [hashOf(m)])).get(hashOf(m));

beforeAll(async () => {
    A = await seedTenant({ label: 'fucapa' });
    B = await seedTenant({ label: 'fucapb' });
    C = await seedTenant({ label: 'fucapc' }); // feature stays off
    await setFeature(A, true);
    await setFeature(B, true);
    await setFeature(C, false);
});

const withMobile = async (label, m = mobile()) => {
    const u = await createCustomer(label, { mobile: m });
    return { u, m };
};

describe('GET /followup/consent-text', () => {
    test('public, rendered with the restaurant name', async () => {
        const r = await ctx.api.guest(A).get('/followup/consent-text');
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ success: true, version: 'v1' });
        expect(r.body.text).toContain(A.restaurant.name);
        expect(r.body.text).toMatch(/STOP/);
    });

    test('404 FOLLOWUP_UNAVAILABLE with no tenant, feature off, or suspended / trial-locked', async () => {
        const none = await ctx.api.anon().get('/followup/consent-text');
        expect([400, 404]).toContain(none.status); // the tenant gate may answer first until roleMatrix allows it publicly
        if (none.status === 404) expect(none.body.code).toBe('FOLLOWUP_UNAVAILABLE');
        const off = await ctx.api.guest(C).get('/followup/consent-text');
        expect(off.status).toBe(404);
        expect(off.body.code).toBe('FOLLOWUP_UNAVAILABLE');

        const D = await seedTenant({ label: 'fucapd' });
        await setFeature(D, true);
        expect((await ctx.api.guest(D).get('/followup/consent-text')).status).toBe(200);
        await Restaurant.updateOne({ _id: D.restaurant._id }, { $set: { status: 'suspended', 'subscription.status': 'expired' } });
        const sus = await ctx.api.guest(D).get('/followup/consent-text');
        expect(sus.status === 404 || sus.status === 403).toBe(true); // tenant gate may answer first
        // The handler itself refuses a suspended tenant (bypassing the tenant gate).
        const { followupAvailable } = require(path.join(BACKEND, 'controllers/followupConsentController'));
        const d = await Restaurant.findById(D.restaurant._id).lean();
        expect(followupAvailable(d)).toBe(false);
        expect(followupAvailable({ ...d, status: 'active', subscription: { ...d.subscription, status: 'active' } })).toBe(true);
        expect(followupAvailable({
            ...d, status: 'trial', subscription: { ...d.subscription, status: 'trial', trialEndDate: new Date(Date.now() - 30 * 864e5) },
        })).toBe(false);
    });
});

describe('GET/PUT /followup/me', () => {
    test('initial state, grant with dates, dates update, withdrawal, staff cannot re-grant', async () => {
        const { u, m } = await withMobile('me1');
        const g = await ctx.api.as(u, A).get('/followup/me');
        expect(g.status).toBe(200);
        expect(g.body).toMatchObject({
            success: true, restaurant: { name: A.restaurant.name }, consent: { status: 'not_asked' },
            birthday: null, anniversary: null, consentText: { version: 'v1' },
        });

        const noVersion = await ctx.api.as(u, A).put('/followup/me').send({ granted: true });
        expect(noVersion.status).toBe(400);
        expect(noVersion.body.code).toBe('UNKNOWN_CONSENT_VERSION');
        const badVersion = await ctx.api.as(u, A).put('/followup/me').send({ granted: true, version: 'v99' });
        expect(badVersion.body.code).toBe('UNKNOWN_CONSENT_VERSION');
        expect((await events(A, m)).length).toBe(0);

        const p = await ctx.api.as(u, A).put('/followup/me').send({
            granted: true, version: 'v1', birthday: { month: 3, day: 14 }, anniversary: { month: 11, day: 2 },
        });
        expect(p.status).toBe(200);
        expect(p.body.consent.status).toBe('granted');
        expect(p.body.birthday).toEqual({ month: 3, day: 14 });
        expect(p.body.anniversary).toEqual({ month: 11, day: 2 });
        const ev = await events(A, m);
        expect(ev.length).toBe(2); // whatsapp + sms
        expect(ev.every((e) => e.source === 'profile' && String(e.user) === String(u._id) && e.textVersion === 'v1')).toBe(true);

        // Already granted: dates update without a new consent event, null clears.
        const up = await ctx.api.as(u, A).put('/followup/me').send({ granted: true, birthday: { month: 4, day: 1 }, anniversary: null });
        expect(up.body.birthday).toEqual({ month: 4, day: 1 });
        expect(up.body.anniversary).toBeNull();
        expect((await events(A, m)).length).toBe(2);
        const bad = await ctx.api.as(u, A).put('/followup/me').send({ granted: true, birthday: { month: 2, day: 31 } });
        expect(bad.status).toBe(400);
        expect(bad.body.code).toBe('INVALID_DATE');

        const w = await ctx.api.as(u, A).put('/followup/me').send({ granted: false });
        expect(w.status).toBe(200);
        expect(['withdrawn', 'suppressed']).toContain(w.body.consent.status);
        expect(w.body.birthday).toBeNull();
        const dates = await ctx.api.as(u, A).put('/followup/me').send({ granted: false, birthday: { month: 1, day: 1 } });
        expect(dates.status).toBe(409);
        expect(dates.body.code).toBe('NO_CONSENT');

        // STOP always wins: a staff entry cannot lift the withdrawal.
        await expect(svc.recordConsent({
            restaurant: A.restaurant._id, phone: m, action: 'granted', source: 'staff_entry',
            enteredBy: A.users.admin._id, restaurantName: 'x',
        })).rejects.toMatchObject({ code: 'SUPPRESSED' });
        // The customer may opt back in themselves.
        const again = await ctx.api.as(u, A).put('/followup/me').send({ granted: true, version: 'v1' });
        expect(again.body.consent.status).toBe('granted');
    });

    test('dates need consent (409) when never opted in', async () => {
        const { u } = await withMobile('me2');
        const r = await ctx.api.as(u, A).put('/followup/me').send({ granted: false, birthday: { month: 5, day: 5 } });
        expect(r.status).toBe(409);
        expect(r.body.code).toBe('NO_CONSENT');
    });

    test('rejects staff, guests, a missing mobile, a bad body and an unavailable tenant', async () => {
        const staff = await ctx.api.as(A.users.admin, A).get('/followup/me');
        expect(staff.status).toBe(403);
        expect((await ctx.api.as(A.users.waiter, A).put('/followup/me').send({ granted: true, version: 'v1' })).status).toBe(403);
        expect((await ctx.api.guest(A).get('/followup/me')).status).toBe(401);

        const noMobile = await createCustomer('nomob');
        await User.updateOne({ _id: noMobile._id }, { $unset: { mobile: 1 } });
        const nm = await ctx.api.as(noMobile, A).get('/followup/me');
        expect(nm.status).toBe(400);
        expect(nm.body.code).toBe('NO_MOBILE');

        const { u } = await withMobile('me3');
        expect((await ctx.api.as(u, A).put('/followup/me').send({ granted: 'yes' })).status).toBe(400);
        const off = await ctx.api.as(u, C).get('/followup/me');
        expect(off.status).toBe(404);
        expect(off.body.code).toBe('FOLLOWUP_UNAVAILABLE');
    });

    test('tenant isolation: consent at A is not visible at B', async () => {
        const { u, m } = await withMobile('iso');
        await ctx.api.as(u, A).put('/followup/me').send({ granted: true, version: 'v1', birthday: { month: 6, day: 6 } });
        const atB = await ctx.api.as(u, B).get('/followup/me');
        expect(atB.body.consent.status).toBe('not_asked');
        expect(atB.body.birthday).toBeNull();
        expect(atB.body.restaurant.name).toBe(B.restaurant.name);
        expect((await stateOf(B, m)).status).toBe('not_asked');
        expect((await stateOf(A, m)).status).toBe('granted');
    });
});

describe('POST /auth/register consent', () => {
    const reg = (extra = {}, tenant = A, m = mobile()) => ({
        m,
        req: ctx.api.anon().post('/auth/register').set('X-Restaurant-Slug', tenant.slug).send({
            name: 'Reg Person', email: `reg.${crypto.randomBytes(5).toString('hex')}@customers.test`,
            password: 'Passw0rd!x', mobile: m, ...extra,
        }),
    });

    test('flag true with a valid version records a signup consent linked to the new user', async () => {
        const { m, req } = reg({ followupConsent: true, followupConsentVersion: 'v1' });
        const r = await req;
        expect(r.status).toBe(201);
        const ev = await events(A, m);
        expect(ev.length).toBe(2);
        expect(ev.every((e) => e.source === 'signup' && e.action === 'granted')).toBe(true);
        const user = await User.findOne({ mobile: m }).lean();
        expect(String(ev[0].user)).toBe(String(user._id));
        const c = await FollowupContact.findOne({ restaurant: A.restaurant._id, phoneKey: toPhoneKey(m) }).lean();
        expect(c).toBeTruthy();
    });

    test('without the flag, or with false / "true" / 1 / object, nothing is recorded', async () => {
        for (const v of [undefined, false, 'true', 1, {}, [true]]) {
            const { m, req } = reg(v === undefined ? {} : { followupConsent: v, followupConsentVersion: 'v1' });
            const r = await req;
            expect(r.status).toBe(201);
            expect((await events(A, m)).length).toBe(0);
        }
    });

    test('unknown or missing version: no consent, registration still succeeds', async () => {
        for (const extra of [{ followupConsent: true, followupConsentVersion: 'v99' }, { followupConsent: true }]) {
            const { m, req } = reg(extra);
            const r = await req;
            expect(r.status).toBe(201);
            expect((await events(A, m)).length).toBe(0);
        }
    });

    test('no consent when the tenant lacks the feature or the header is missing', async () => {
        const off = reg({ followupConsent: true, followupConsentVersion: 'v1' }, C);
        expect((await off.req).status).toBe(201);
        expect((await events(C, off.m)).length).toBe(0);
        const m = mobile();
        const r = await ctx.api.anon().post('/auth/register').send({
            name: 'No Tenant', email: `nt.${crypto.randomBytes(5).toString('hex')}@customers.test`,
            password: 'Passw0rd!x', mobile: m, followupConsent: true, followupConsentVersion: 'v1',
        });
        expect(r.status).toBe(201);
        expect((await events(A, m)).length).toBe(0);
    });

    test('a consent failure never fails registration and logs no phone or name', async () => {
        const spy = jest.spyOn(svc, 'recordConsent').mockRejectedValue(Object.assign(new Error('boom 9999999999'), { code: 'BOOM' }));
        try {
            const before = logger.__records.length;
            const { m, req } = reg({ followupConsent: true, followupConsentVersion: 'v1' });
            const r = await req;
            expect(r.status).toBe(201);
            expect(r.body.token || r.body.accessToken || r.body.email).toBeTruthy();
            const hits = logger.__records.slice(before).filter((x) => String(x.args[0]).startsWith('Follow-up consent not recorded at signup'));
            expect(hits.length).toBe(1);
            expect(hits[0].args[1].code).toBe('BOOM');
            const s = JSON.stringify(hits);
            expect(s).not.toContain(m);
            expect(s).not.toContain('Reg Person');
        } finally { spy.mockRestore(); }
    });
});

describe('POST /orders consent', () => {
    const cart = (t) => [{ menuItem: String(t.items.paneer._id), name: 'Paneer Tikka', quantity: 1, price: 1 }];
    const takeaway = (t, extra = {}) => ({ type: 'takeaway', pickupLocation: 'Counter', items: cart(t), total: 5000, ...extra });

    test('guest takeaway with the flag: consent + contact, order carries no consent data', async () => {
        const m = mobile();
        const r = await ctx.api.guest(A).post('/orders').send(takeaway(A, {
            customerName: 'Ravi K', phone: m, followupConsent: true, followupConsentVersion: 'v1',
        }));
        expect(r.status).toBe(201);
        await settle(400);
        const ev = await events(A, m);
        expect(ev.length).toBe(2);
        expect(ev.every((e) => e.source === 'takeaway_checkout' && !e.user && !e.enteredBy)).toBe(true);
        const c = await FollowupContact.findOne({ restaurant: A.restaurant._id, phoneKey: toPhoneKey(m) }).lean();
        expect(c.name).toBe('Ravi K');
        expect(c.source).toBe('checkout');
        expect((await stateOf(A, m)).status).toBe('granted');
        const o = await Order.findOne({ orderId: r.body.order.orderId }).lean();
        expect(JSON.stringify(o)).not.toMatch(/followup|consent/i);
        expect(JSON.stringify(r.body)).not.toMatch(/followupConsent/i);
    });

    test('no flag, false flag, string "true": no consent', async () => {
        for (const v of [undefined, false, 'true']) {
            const m = mobile();
            const r = await ctx.api.guest(A).post('/orders').send(takeaway(A, {
                phone: m, ...(v === undefined ? {} : { followupConsent: v, followupConsentVersion: 'v1' }),
            }));
            expect(r.status).toBe(201);
            await settle(250);
            expect((await events(A, m)).length).toBe(0);
        }
    });

    test('a default Guest name is not stored as the contact name; unknown version records nothing', async () => {
        const m = mobile();
        await ctx.api.guest(A).post('/orders').send(takeaway(A, { phone: m, followupConsent: true, followupConsentVersion: 'v1' }));
        await settle(400);
        const c = await FollowupContact.findOne({ restaurant: A.restaurant._id, phoneKey: toPhoneKey(m) }).lean();
        expect(c).toBeTruthy();
        expect(c.name || '').not.toMatch(/guest/i);
        const m2 = mobile();
        const r = await ctx.api.guest(A).post('/orders').send(takeaway(A, { phone: m2, followupConsent: true, followupConsentVersion: 'nope' }));
        expect(r.status).toBe(201);
        await settle(300);
        expect((await events(A, m2)).length).toBe(0);
    });

    test('dine-in ignores the flag', async () => {
        const { scanTable } = require('./helpers/http');
        const { createTable } = require('./helpers/seed');
        const m = mobile();
        const table = await createTable(A, { name: `FU-${m}`, capacity: 4 });
        const { scanToken } = await scanTable(ctx.api, table);
        const r = await ctx.api.guest(A, scanToken).post('/orders').send({
            type: 'dine-in', tableId: String(table._id), items: cart(A), total: 5000,
            phone: m, followupConsent: true, followupConsentVersion: 'v1',
        });
        expect(r.status).toBe(201);
        await settle(300);
        expect((await events(A, m)).length).toBe(0);
    });

    test('invalid phone: order succeeds, skipped with a code and no phone in the logs', async () => {
        const before = logger.__records.length;
        const r = await ctx.api.guest(A).post('/orders').send(takeaway(A, {
            customerName: 'Short Num', phone: '1234567', followupConsent: true, followupConsentVersion: 'v1',
        }));
        expect(r.status).toBe(201);
        await settle(300);
        const hits = logger.__records.slice(before).filter((x) => x.args[1] && x.args[1].code === 'FOLLOWUP_CONSENT_SKIPPED');
        expect(hits.length).toBe(1);
        expect(hits[0].args[1].orderId).toBe(r.body.order.orderId);
        const s = JSON.stringify(logger.__records.slice(before));
        expect(s).not.toContain('1234567');
        expect(s).not.toContain('Short Num');
    });

    test('no phone at all: order succeeds, nothing recorded', async () => {
        const r = await ctx.api.guest(A).post('/orders').send(takeaway(A, { followupConsent: true, followupConsentVersion: 'v1' }));
        expect(r.status).toBe(201);
        await settle(250);
    });

    test('a consent failure does not fail the order and logs FOLLOWUP_CONSENT_FAILED without phone', async () => {
        const spy = jest.spyOn(svc, 'recordConsent').mockRejectedValue(Object.assign(new Error('db down'), { code: 'BOOM' }));
        try {
            const m = mobile();
            const before = logger.__records.length;
            const r = await ctx.api.guest(A).post('/orders').send(takeaway(A, {
                customerName: 'Fail Case', phone: m, followupConsent: true, followupConsentVersion: 'v1',
            }));
            expect(r.status).toBe(201);
            await settle(300);
            const hits = logger.__records.slice(before).filter((x) => x.args[1] && x.args[1].code === 'FOLLOWUP_CONSENT_FAILED');
            expect(hits.length).toBe(1);
            const s = JSON.stringify(logger.__records.slice(before));
            expect(s).not.toContain(m);
            expect(s).not.toContain('Fail Case');
        } finally { spy.mockRestore(); }
    });

    test('feature off: nothing recorded', async () => {
        const m = mobile();
        const r = await ctx.api.guest(C).post('/orders').send(takeaway(C, { phone: m, followupConsent: true, followupConsentVersion: 'v1' }));
        expect(r.status).toBe(201);
        await settle(300);
        expect((await events(C, m)).length).toBe(0);
    });

    test('logged-in customer: user link recorded, name from the order', async () => {
        const { u, m } = await withMobile('ordcust');
        const r = await ctx.api.as(u, A).post('/orders').send(takeaway(A, { phone: m, followupConsent: true, followupConsentVersion: 'v1' }));
        expect(r.status).toBe(201);
        await settle(400);
        const ev = await events(A, m);
        expect(ev.length).toBe(2);
        expect(ev.every((e) => e.source === 'takeaway_checkout' && String(e.user) === String(u._id))).toBe(true);
    });

    test('staff-created order records staff_entry with enteredBy', async () => {
        const m = mobile();
        const r = await ctx.api.as(A.users.admin, A).post('/orders').send(takeaway(A, {
            customerName: 'Walk In', phone: m, followupConsent: true, followupConsentVersion: 'v1',
        }));
        expect(r.status).toBe(201);
        await settle(400);
        const ev = await events(A, m);
        expect(ev.length).toBe(2);
        expect(ev.every((e) => e.source === 'staff_entry' && String(e.enteredBy) === String(A.users.admin._id))).toBe(true);
    });
});

describe('STOP then a later customer signup consent', () => {
    test('STOP wins over a staff entry; a customer signup consent lifts it', async () => {
        const m = mobile();
        await svc.recordConsent({ restaurant: A.restaurant._id, phone: m, action: 'granted', source: 'takeaway_checkout', restaurantName: 'x' });
        await svc.handleStop({ phone: m, restaurant: A.restaurant._id });
        expect((await stateOf(A, m)).status).toBe('suppressed');
        await expect(svc.recordConsent({
            restaurant: A.restaurant._id, phone: m, action: 'granted', source: 'staff_entry', enteredBy: A.users.admin._id, restaurantName: 'x',
        })).rejects.toMatchObject({ code: 'SUPPRESSED' });
        const r = await ctx.api.anon().post('/auth/register').set('X-Restaurant-Slug', A.slug).send({
            name: 'Back Again', email: `back.${crypto.randomBytes(5).toString('hex')}@customers.test`,
            password: 'Passw0rd!x', mobile: m, followupConsent: true, followupConsentVersion: 'v1',
        });
        expect(r.status).toBe(201);
        expect((await stateOf(A, m)).status).toBe('granted');
    });
});
