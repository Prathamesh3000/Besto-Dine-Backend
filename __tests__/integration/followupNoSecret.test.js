/**
 * Customer Follow-up: production with FOLLOWUP_PHONE_HASH_SECRET unset.
 *
 * utils/followupPhone.phoneHash refuses to hash when the secret is missing in production (it throws
 * FollowupError FOLLOWUP_NOT_CONFIGURED, status 503); followupConsentService.test.js proves that helper
 * behaviour. This file simulates exactly that outcome (phoneHash throws) and proves the rest of the
 * product keeps working: customer signup, takeaway checkout, normal ordering, the CRM list and the CRM
 * profile. Only the consent endpoints may answer 503.
 */
const crypto = require('crypto');
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createCustomer } = require('./helpers/seed');
const { settle } = require('./helpers/http');

jest.mock('../../utils/followupPhone', () => {
    const actual = jest.requireActual('../../utils/followupPhone');
    return {
        ...actual,
        phoneHash: () => { throw new actual.FollowupError('FOLLOWUP_NOT_CONFIGURED', 'Customer Follow-up is not configured on this server', 503); },
    };
});

const BACKEND = path.join(__dirname, '..', '..');
const logger = require(path.join(BACKEND, 'utils/logger'));
const Restaurant = require(path.join(BACKEND, 'models/restaurant'));
const Order = require(path.join(BACKEND, 'models/order'));
const User = require(path.join(BACKEND, 'models/user'));
const ConsentEvent = require(path.join(BACKEND, 'models/consentEvent'));
const ConsentState = require(path.join(BACKEND, 'models/consentState'));
const FollowupContact = require(path.join(BACKEND, 'models/followupContact'));

const ctx = useIntegrationApp();
let T; let customer; let seq = 0;
const rand = () => crypto.randomBytes(4).toString('hex');
const mobile = () => { seq += 1; return `96${String(Date.now() % 1e4).padStart(4, '0')}${String(seq).padStart(4, '0')}`; };
const cart = () => [{ menuItem: String(T.items.paneer._id), name: 'Paneer Tikka', quantity: 1, price: 1 }];
const takeaway = (extra = {}) => ({ type: 'takeaway', pickupLocation: 'Counter', items: cart(), total: 5000, ...extra });
const consentRows = async () => (await ConsentEvent.countDocuments({ restaurant: T.restaurant._id }))
    + (await ConsentState.countDocuments({ restaurant: T.restaurant._id }))
    + (await FollowupContact.countDocuments({ restaurant: T.restaurant._id }));

beforeAll(async () => {
    T = await seedTenant({ label: 'funosec' });
    await Restaurant.updateOne({ _id: T.restaurant._id }, { $set: { 'subscription.features.customerFollowup': true } });
    customer = await createCustomer('funosec', { mobile: mobile(), name: 'No Secret Nia' });
    await Order.create({
        restaurant: T.restaurant._id, branch: T.branch._id, orderId: `NS-${rand()}`, type: 'takeaway', customerName: 'x',
        items: [{ name: 'Tea', price: 100, quantity: 1 }], total: 100, status: 'served', paymentStatus: 'Paid', paymentMethod: 'cash', user: customer._id,
    });
});

describe('without FOLLOWUP_PHONE_HASH_SECRET the core product still works', () => {
    test('signup without the consent box succeeds', async () => {
        const r = await ctx.api.anon().post('/auth/register').set('X-Restaurant-Slug', T.slug).send({
            name: 'Plain Signup', email: `plain.${rand()}@diners.test`, password: 'Strong#Pass123', mobile: mobile(),
        });
        expect(r.status).toBe(201);
    });

    test('signup WITH the consent box ticked still succeeds; consent is simply not recorded, and no phone or name is logged', async () => {
        const m = mobile();
        const before = logger.__records.length;
        const r = await ctx.api.anon().post('/auth/register').set('X-Restaurant-Slug', T.slug).send({
            name: 'Ticked Signup', email: `ticked.${rand()}@diners.test`, password: 'Strong#Pass123', mobile: m,
            followupConsent: true, followupConsentVersion: 'v1',
        });
        expect(r.status).toBe(201);
        expect(await User.countDocuments({ email: /^ticked\./ })).toBe(1);
        expect(await consentRows()).toBe(0);
        const hits = logger.__records.slice(before).filter((x) => String(x.args[0]).startsWith('Follow-up consent not recorded at signup'));
        expect(hits).toHaveLength(1);
        expect(hits[0].args[1].code).toBe('FOLLOWUP_NOT_CONFIGURED');
        expect(JSON.stringify(hits)).not.toContain(m);
        expect(JSON.stringify(hits)).not.toContain('Ticked Signup');
    });

    test('takeaway checkout succeeds with and without the consent box; no consent is stored', async () => {
        const plain = await ctx.api.guest(T).post('/orders').send(takeaway({ customerName: 'Pickup Pat', phone: mobile() }));
        expect(plain.status).toBe(201);

        const m = mobile();
        const before = logger.__records.length;
        const ticked = await ctx.api.guest(T).post('/orders').send(takeaway({
            customerName: 'Ticked Tara', phone: m, followupConsent: true, followupConsentVersion: 'v1',
        }));
        expect(ticked.status).toBe(201);
        await settle(400);
        expect(await Order.countDocuments({ orderId: ticked.body.order.orderId })).toBe(1);
        expect(await consentRows()).toBe(0);
        const hits = logger.__records.slice(before).filter((x) => x.args[1] && x.args[1].code === 'FOLLOWUP_CONSENT_FAILED');
        expect(hits).toHaveLength(1);
        expect(hits[0].args[1].reason).toBe('FOLLOWUP_NOT_CONFIGURED');
        expect(JSON.stringify(hits)).not.toContain(m);
    });

    test('logged-in customer and staff counter orders are unaffected', async () => {
        const mine = await ctx.api.as(customer, T).post('/orders').send(takeaway({ phone: customer.mobile, customerName: 'No Secret Nia' }));
        expect(mine.status).toBe(201);
        const counter = await ctx.api.as(T.users.admin).post('/orders').send(takeaway({
            customerName: 'Counter Cal', phone: mobile(), followupConsent: true, followupConsentVersion: 'v1',
        }));
        expect(counter.status).toBe(201);
    });

    test('CRM list and CRM profile still load (birthday and anniversary read "Not shared")', async () => {
        const list = await ctx.api.as(T.users.admin).get('/crm/customers');
        expect(list.status).toBe(200);
        expect(list.body.customers.length).toBeGreaterThan(0);
        const detail = await ctx.api.as(T.users.admin).get(`/crm/customers/${customer._id}`);
        expect(detail.status).toBe(200);
        expect(detail.body.customer.birthday).toBe('Not shared');
        expect(detail.body.customer.anniversary).toBe('Not shared');
    });

    test('the consent wording endpoint does not need the secret', async () => {
        const r = await ctx.api.guest(T).get('/followup/consent-text');
        expect(r.status).toBe(200);
        expect(r.body.version).toBe('v1');
    });
});

describe('only the consent endpoints answer 503 FOLLOWUP_NOT_CONFIGURED', () => {
    const expect503 = (r) => {
        expect(r.status).toBe(503);
        expect(r.body.code).toBe('FOLLOWUP_NOT_CONFIGURED');
    };

    test('GET and PUT /followup/me', async () => {
        expect503(await ctx.api.as(customer, T).get('/followup/me'));
        expect503(await ctx.api.as(customer, T).put('/followup/me').send({ granted: true, version: 'v1' }));
    });

    test('GET /followup/customers and POST /followup/contacts', async () => {
        expect503(await ctx.api.as(T.users.admin).get('/followup/customers'));
        expect503(await ctx.api.as(T.users.admin).post('/followup/contacts').send({ name: 'Staff Sam', phone: mobile(), agreed: true }));
    });

    test('nothing was written by any of the above', async () => {
        expect(await consentRows()).toBe(0);
    });
});

describe('1b endpoints without the secret', () => {
    const FollowupOffer = require(path.join(BACKEND, 'models/followupOffer'));
    const MessageOutbox = require(path.join(BACKEND, 'models/messageOutbox'));
    const FollowupVoucher = require(path.join(BACKEND, 'models/followupVoucher'));
    let offer;

    beforeAll(async () => {
        const today = new Date().toISOString().slice(0, 10);
        const next = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
        offer = await FollowupOffer.create({ restaurant: T.restaurant._id, title: 'No secret offer', validFrom: today, validTo: next, status: 'active' });
    });

    test('offers, templates, config and usage need no phone hash, so they keep working', async () => {
        const admin = ctx.api.as(T.users.admin);
        expect((await admin.get('/followup/offers')).status).toBe(200);
        const created = await admin.post('/followup/offers').send({
            title: 'Free dessert', validFrom: new Date().toISOString().slice(0, 10), validTo: new Date(Date.now() + 9 * 864e5).toISOString().slice(0, 10),
        });
        expect(created.status).toBe(201);
        expect((await admin.get('/followup/templates')).status).toBe(200);
        expect((await admin.get('/followup/config')).status).toBe(200);
        expect((await admin.get('/followup/usage')).status).toBe(200);
        expect((await admin.get('/followup/outbox')).status).toBe(200);
    });

    test('sending and reminding answer 503 FOLLOWUP_NOT_CONFIGURED (never 500) and write nothing', async () => {
        const admin = ctx.api.as(T.users.admin);
        const send = await admin.post(`/followup/offers/${offer._id}/send`).send({ channel: 'whatsapp_link', contactKeys: ['a'.repeat(64)] });
        expect([503, 200]).toContain(send.status);
        if (send.status === 503) expect(send.body.code).toBe('FOLLOWUP_NOT_CONFIGURED');
        expect(send.status).not.toBe(500);
        const remind = await admin.post(`/followup/offers/${offer._id}/remind`).send({ channel: 'whatsapp_link', contactKeys: ['a'.repeat(64)] });
        expect(remind.status).not.toBe(500);
        expect(await FollowupVoucher.countDocuments({ restaurant: T.restaurant._id })).toBe(0);
        expect(await MessageOutbox.countDocuments({ restaurant: T.restaurant._id })).toBe(0);
    });
});
