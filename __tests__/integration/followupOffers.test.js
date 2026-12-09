/**
 * Customer Follow-up slice 1b (offers side): offers CRUD + lifecycle, message templates, config and usage.
 * Dates are read in Restaurant.timezone; templates need {code} and STOP; the send window can only be narrowed;
 * tenants never mix; the admin chain (feature gate + followup permission) guards every route; audit rows hold no phone.
 */
const path = require('path');
const crypto = require('crypto');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');

const BACKEND = path.join(__dirname, '..', '..');
const Restaurant = require(path.join(BACKEND, 'models/restaurant'));
const TenantAudit = require(path.join(BACKEND, 'models/tenantAudit'));
const FollowupOffer = require(path.join(BACKEND, 'models/followupOffer'));
const FollowupVoucher = require(path.join(BACKEND, 'models/followupVoucher'));
const FollowupContact = require(path.join(BACKEND, 'models/followupContact'));
const MessageOutbox = require(path.join(BACKEND, 'models/messageOutbox'));
const MessageUsage = require(path.join(BACKEND, 'models/messageUsage'));
const MessageTemplate = require(path.join(BACKEND, 'models/messageTemplate'));
const FollowupConfig = require(path.join(BACKEND, 'models/followupConfig'));
const { businessDateOf, addDays } = require(path.join(BACKEND, 'utils/businessDate'));
const { sendWindowStatus } = require(path.join(BACKEND, 'utils/followupWindow'));
const { DEFAULT_TEMPLATES, ALLOWED_PLACEHOLDERS, formatYmd } = require(path.join(BACKEND, 'utils/followupTemplates'));

const ctx = useIntegrationApp();
const rand = (n = 4) => crypto.randomBytes(n).toString('hex');
const TZ_AHEAD = 'Pacific/Kiritimati';   // UTC+14
const TZ_BEHIND = 'Pacific/Pago_Pago';   // UTC-11: always 25h behind, so its date is always earlier
const today = (tz = 'Asia/Kolkata') => businessDateOf(new Date(), tz);
const enable = (t, on = true) => Restaurant.updateOne({ _id: t.restaurant._id }, { $set: { 'subscription.features.customerFollowup': on } });
const api = (u) => ctx.api.as(u);

let A; let B; let D; let TA; let TB; let manager; let managerNoPerm;
const offerBody = (over = {}) => ({ title: 'Free dessert for two', description: 'Sweet dish for couples', occasion: 'anniversary', validFrom: today(), validTo: addDays(today(), 30), terms: { minGuests: 2, daysOfWeek: [5, 6], note: 'Dine-in only' }, ...over });
const mk = async (u, over) => (await api(u).post('/followup/offers').send(offerBody(over))).body.offer;
const auditRows = (t, action) => TenantAudit.find({ restaurant: t.restaurant._id, action }).lean();

beforeAll(async () => {
    A = await seedTenant({ label: 'foA' });
    B = await seedTenant({ label: 'foB' });
    D = await seedTenant({ label: 'foD' });
    TA = await seedTenant({ label: 'foTa' });
    TB = await seedTenant({ label: 'foTb' });
    for (const t of [A, B, TA, TB]) await enable(t);
    await enable(D, false);
    await Restaurant.updateOne({ _id: TA.restaurant._id }, { $set: { timezone: TZ_AHEAD } });
    await Restaurant.updateOne({ _id: TB.restaurant._id }, { $set: { timezone: TZ_BEHIND } });
    const staff = (role, permissions) => createUser({ name: `${role} ${rand(2)}`, email: `${role}.${rand(4)}@staff.test`, role, restaurant: A.restaurant._id, branch: null, permissions });
    manager = await staff('manager', { followup: true });
    managerNoPerm = await staff('manager', { crm: true });
});

describe('offers: create and read', () => {
    test('creates a draft by default with the full OfferJson shape and audits without PII', async () => {
        const res = await api(A.users.admin).post('/followup/offers').send(offerBody());
        expect(res.status).toBe(201);
        expect(res.body.success).toBe(true);
        expect(res.body.offer).toMatchObject({
            title: 'Free dessert for two', description: 'Sweet dish for couples', occasion: 'anniversary',
            validFrom: today(), validTo: addDays(today(), 30), terms: { minGuests: 2, daysOfWeek: [5, 6], note: 'Dine-in only' },
            status: 'draft', state: 'draft', counts: { queued: 0, opened: 0, markedSent: 0, sent: 0, redeemed: 0 },
        });
        expect(res.body.offer.id).toMatch(/^[a-f\d]{24}$/);
        const stored = await FollowupOffer.findById(res.body.offer.id).lean();
        expect(String(stored.restaurant)).toBe(String(A.restaurant._id));
        expect(String(stored.createdBy)).toBe(String(A.users.admin._id));
        const rows = await auditRows(A, 'followup.offer_created');
        const row = rows.find((r) => r.entityId === res.body.offer.id);
        expect(row).toBeTruthy();
        expect(row.entityType).toBe('followup_offer');
        expect(row.summary).toContain('Free dessert for two');
        expect(JSON.stringify(row)).not.toMatch(/\+?91\d{10}|\b\d{10}\b/);
    });

    test('status active creates a live offer; manager with followup permission may create', async () => {
        const res = await api(manager).post('/followup/offers').send(offerBody({ status: 'active', title: 'Live one' }));
        expect(res.status).toBe(201);
        expect(res.body.offer).toMatchObject({ status: 'active', state: 'live' });
    });

    test('a future validFrom reads as upcoming; defaults fill description/occasion/terms', async () => {
        const res = await api(A.users.admin).post('/followup/offers').send({ title: 'Later', validFrom: addDays(today(), 5), validTo: addDays(today(), 9), status: 'active' });
        expect(res.status).toBe(201);
        expect(res.body.offer).toMatchObject({ state: 'upcoming', occasion: 'general', description: '', terms: { minGuests: 0, daysOfWeek: [], note: '' } });
    });

    test('body cannot set tenant or creator; unknown keys ignored; archived is not a creatable status', async () => {
        const res = await api(A.users.admin).post('/followup/offers').send(offerBody({ restaurant: String(B.restaurant._id), createdBy: String(B.users.admin._id), evil: 1 }));
        expect(res.status).toBe(201);
        const stored = await FollowupOffer.findById(res.body.offer.id).lean();
        expect(String(stored.restaurant)).toBe(String(A.restaurant._id));
        expect(String(stored.createdBy)).toBe(String(A.users.admin._id));
        expect(stored.evil).toBeUndefined();
        const arch = await api(A.users.admin).post('/followup/offers').send(offerBody({ status: 'archived' }));
        expect(arch.status).toBe(400);
        expect(arch.body.code).toBe('OFFER_INVALID');
    });

    test('GET /offers/:id returns offer + stats', async () => {
        const o = await mk(A.users.admin);
        const res = await api(A.users.admin).get(`/followup/offers/${o.id}`);
        expect(res.status).toBe(200);
        expect(res.body.offer.id).toBe(o.id);
        expect(res.body.stats).toEqual({ vouchersIssued: 0, queued: 0, opened: 0, markedSent: 0, reminders: 0, redeemed: 0, skipped: 0, cancelled: 0, sent: 0, failed: 0, pending: 0 });
    });
});

describe('offers: validation', () => {
    const post = (over) => api(A.users.admin).post('/followup/offers').send(offerBody(over));
    test.each([
        ['title missing', { title: undefined }],
        ['title blank', { title: '   ' }],
        ['title too long', { title: 'x'.repeat(121) }],
        ['validTo in the past', { validFrom: addDays(today(), -10), validTo: addDays(today(), -1) }],
        ['dates reversed', { validFrom: addDays(today(), 10), validTo: addDays(today(), 5) }],
        ['31 Feb', { validFrom: '2027-02-31', validTo: '2027-03-05' }],
        ['bad date format', { validFrom: '12/01/2027' }],
        ['validFrom missing', { validFrom: undefined }],
        ['duplicate days', { terms: { daysOfWeek: [1, 1] } }],
        ['day out of range', { terms: { daysOfWeek: [7] } }],
        ['minGuests > 500', { terms: { minGuests: 501 } }],
        ['minGuests negative', { terms: { minGuests: -1 } }],
        ['minGuests fractional', { terms: { minGuests: 1.5 } }],
        ['unknown occasion', { occasion: 'party' }],
        ['unknown status', { status: 'paused' }],
    ])('400 for %s', async (_n, over) => {
        const res = await post(over);
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ success: false, code: 'OFFER_INVALID' });
        expect(typeof res.body.message).toBe('string');
    });

    test('operator objects in fields are rejected, never stored', async () => {
        const before = await FollowupOffer.countDocuments({ restaurant: A.restaurant._id });
        for (const over of [{ title: { $ne: null } }, { validFrom: { $gt: '' } }, { terms: { minGuests: { $gt: 0 } } }, { terms: { daysOfWeek: [{ $ne: 1 }] } }, { description: { $ne: null } }]) {
            expect((await post(over)).status).toBe(400);
        }
        expect(await FollowupOffer.countDocuments({ restaurant: A.restaurant._id })).toBe(before);
    });
});

describe('offers: update and lifecycle', () => {
    test('PUT edits fields, keeps untouched ones, ignores status/restaurant, and audits', async () => {
        const o = await mk(A.users.admin, { title: 'Before' });
        const res = await api(A.users.admin).put(`/followup/offers/${o.id}`).send({ title: 'After', terms: { minGuests: 4 }, status: 'archived', restaurant: String(B.restaurant._id) });
        expect(res.status).toBe(200);
        expect(res.body.offer).toMatchObject({ title: 'After', status: 'draft', occasion: 'anniversary', terms: { minGuests: 4, daysOfWeek: [5, 6], note: 'Dine-in only' } });
        expect(String((await FollowupOffer.findById(o.id).lean()).restaurant)).toBe(String(A.restaurant._id));
        const rows = await auditRows(A, 'followup.offer_updated');
        expect(rows.some((r) => r.entityId === o.id && r.summary.includes('After'))).toBe(true);
    });

    test('PUT validations: reversed range, validTo moved to the past, bad terms', async () => {
        const o = await mk(A.users.admin);
        const put = (b) => api(A.users.admin).put(`/followup/offers/${o.id}`).send(b);
        expect((await put({ validTo: addDays(today(), -1) })).status).toBe(400);
        expect((await put({ validFrom: addDays(today(), 60) })).status).toBe(400);
        expect((await put({ terms: { daysOfWeek: [9] } })).status).toBe(400);
        expect((await put({ title: '' })).status).toBe(400);
        expect((await put({ validTo: { $ne: null } })).status).toBe(400);
        expect((await put({ validTo: addDays(today(), 3) })).body.offer.validTo).toBe(addDays(today(), 3));
    });

    test('an offer that already has vouchers can still be edited (vouchers read it live)', async () => {
        const o = await mk(A.users.admin, { status: 'active' });
        const c = await FollowupContact.create({ restaurant: A.restaurant._id, phoneKey: '+919111111111', phoneHash: rand(16), name: 'V', source: 'staff' });
        await FollowupVoucher.create({ restaurant: A.restaurant._id, offer: o.id, contact: c._id, phoneHash: c.phoneHash, code: 'ABCD2345' });
        const res = await api(A.users.admin).put(`/followup/offers/${o.id}`).send({ title: 'Renamed', validTo: addDays(today(), 60) });
        expect(res.status).toBe(200);
        expect(res.body.offer.title).toBe('Renamed');
    });

    test('lifecycle: draft -> activate -> pause -> activate -> archive; archived is frozen', async () => {
        const o = await mk(A.users.admin);
        const act = () => api(A.users.admin).post(`/followup/offers/${o.id}/activate`);
        const pause = () => api(A.users.admin).post(`/followup/offers/${o.id}/pause`);
        const arch = () => api(A.users.admin).post(`/followup/offers/${o.id}/archive`);
        let r = await pause();                                          // draft cannot be paused
        expect(r.status).toBe(409);
        expect(r.body.code).toBe('INVALID_TRANSITION');
        r = await act();
        expect(r.status).toBe(200);
        expect(r.body.offer).toMatchObject({ status: 'active', state: 'live' });
        expect((await act()).body.code).toBe('INVALID_TRANSITION');     // already active
        r = await pause();
        expect(r.body.offer).toMatchObject({ status: 'paused', state: 'paused' });
        expect((await pause()).status).toBe(409);
        expect((await act()).body.offer.status).toBe('active');
        r = await arch();
        expect(r.status).toBe(200);
        expect(r.body.offer).toMatchObject({ status: 'archived', state: 'archived' });
        expect((await arch()).body.code).toBe('INVALID_TRANSITION');
        expect((await act()).body.code).toBe('INVALID_TRANSITION');
        expect((await pause()).body.code).toBe('INVALID_TRANSITION');
        const put = await api(A.users.admin).put(`/followup/offers/${o.id}`).send({ title: 'Nope' });
        expect(put.status).toBe(409);
        expect(put.body.code).toBe('OFFER_ARCHIVED');
        expect((await FollowupOffer.findById(o.id).lean()).title).not.toBe('Nope');
        const sums = (await auditRows(A, 'followup.offer_updated')).filter((x) => x.entityId === o.id).map((x) => x.summary);
        expect(sums.some((s) => s.startsWith('Activated'))).toBe(true);
        expect(sums.some((s) => s.startsWith('Archived'))).toBe(true);
    });

    test('archiving keeps issued vouchers issued', async () => {
        const o = await mk(A.users.admin, { status: 'active' });
        const c = await FollowupContact.create({ restaurant: A.restaurant._id, phoneKey: '+919222222222', phoneHash: rand(16), name: 'W', source: 'staff' });
        const v = await FollowupVoucher.create({ restaurant: A.restaurant._id, offer: o.id, contact: c._id, phoneHash: c.phoneHash, code: 'EFGH2345' });
        expect((await api(A.users.admin).post(`/followup/offers/${o.id}/archive`)).status).toBe(200);
        expect((await FollowupVoucher.findById(v._id).lean()).status).toBe('issued');
    });

    test('activating an offer whose validTo is past is 409 OFFER_EXPIRED', async () => {
        const o = await FollowupOffer.create({ restaurant: A.restaurant._id, title: 'Old', validFrom: addDays(today(), -20), validTo: addDays(today(), -2), status: 'draft' });
        const res = await api(A.users.admin).post(`/followup/offers/${o._id}/activate`);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('OFFER_EXPIRED');
        expect((await FollowupOffer.findById(o._id).lean()).status).toBe('draft');
    });
});

describe('offers: state in the restaurant timezone', () => {
    // Pago_Pago is always at least one calendar day behind Kiritimati.
    test('an offer ending on the behind-zone date is live there and expired in the ahead zone', async () => {
        const behindToday = today(TZ_BEHIND);
        expect(today(TZ_AHEAD) > behindToday).toBe(true);
        const mkIn = (t) => FollowupOffer.create({ restaurant: t.restaurant._id, title: 'Edge', status: 'active', validFrom: addDays(behindToday, -5), validTo: behindToday });
        const a = await mkIn(TA); const b = await mkIn(TB);
        const la = await api(TA.users.admin).get('/followup/offers?limit=100');
        const lb = await api(TB.users.admin).get('/followup/offers?limit=100');
        expect(la.body.offers.find((o) => o.id === String(a._id)).state).toBe('expired');
        expect(lb.body.offers.find((o) => o.id === String(b._id)).state).toBe('live');
    });

    test('ending yesterday is expired, starting tomorrow is upcoming, ending today is live (Kolkata)', async () => {
        const mkO = (over) => FollowupOffer.create({ restaurant: A.restaurant._id, title: 'S', status: 'active', ...over });
        const yest = await mkO({ validFrom: addDays(today(), -9), validTo: addDays(today(), -1) });
        const tom = await mkO({ validFrom: addDays(today(), 1), validTo: addDays(today(), 8) });
        const edge = await mkO({ validFrom: addDays(today(), -3), validTo: today() });
        const stateOf = async (o) => (await api(A.users.admin).get(`/followup/offers/${o._id}`)).body.offer.state;
        expect(await stateOf(yest)).toBe('expired');
        expect(await stateOf(tom)).toBe('upcoming');
        expect(await stateOf(edge)).toBe('live');
    });

    test('"today" for the validTo-not-in-the-past rule is the restaurant\'s own date', async () => {
        const behindToday = today(TZ_BEHIND);
        const body = { title: 'Edge', validFrom: behindToday, validTo: behindToday };
        expect((await api(TA.users.admin).post('/followup/offers').send(body)).status).toBe(400);
        expect((await api(TB.users.admin).post('/followup/offers').send(body)).status).toBe(201);
    });
});

describe('offers: list, counts, stats', () => {
    test('newest first, paged, status filter, total', async () => {
        const T = await seedTenant({ label: 'foList' });
        await enable(T);
        for (let i = 0; i < 3; i++) { await mk(T.users.admin, { title: `O${i}`, status: i === 1 ? 'active' : 'draft' }); await new Promise((r) => setTimeout(r, 15)); }
        const all = await api(T.users.admin).get('/followup/offers');
        expect(all.body).toMatchObject({ success: true, total: 3, page: 1, limit: 25 });
        expect(all.body.offers.map((o) => o.title)).toEqual(['O2', 'O1', 'O0']);
        const p2 = await api(T.users.admin).get('/followup/offers?limit=2&page=2');
        expect(p2.body.offers.map((o) => o.title)).toEqual(['O0']);
        expect(p2.body.total).toBe(3);
        const act = await api(T.users.admin).get('/followup/offers?status=active');
        expect(act.body.offers.map((o) => o.title)).toEqual(['O1']);
        expect(act.body.total).toBe(1);
        expect((await api(T.users.admin).get('/followup/offers?status=nonsense')).status).toBe(400);
        expect([200, 400]).toContain((await api(T.users.admin).get('/followup/offers?status[$ne]=x')).status);
    });

    test('counts and stats come from the outbox and vouchers', async () => {
        const T = await seedTenant({ label: 'foCnt' });
        await enable(T);
        const o = await mk(T.users.admin, { status: 'active' });
        const mkVoucher = async (n, vStatus = 'issued') => {
            const c = await FollowupContact.create({ restaurant: T.restaurant._id, phoneKey: `+9190000000${n}`, phoneHash: rand(16), name: `C${n}`, source: 'staff' });
            const v = await FollowupVoucher.create({ restaurant: T.restaurant._id, offer: o.id, contact: c._id, phoneHash: c.phoneHash, code: `ABCDEFG${'23456789'[n - 10]}`, status: vStatus });
            return { c, v };
        };
        const ob = (x, kind, status, rn = 0) => MessageOutbox.create({ restaurant: T.restaurant._id, offer: o.id, voucher: x.v._id, contact: x.c._id, phoneHash: x.c.phoneHash, phoneMasked: '+91 *****43210', kind, reminderNumber: rn, status, dedupeKey: `offer:${o.id}:${x.c.phoneHash}:${rn}:${kind}` });
        const x1 = await mkVoucher(10); const x2 = await mkVoucher(11); const x3 = await mkVoucher(12, 'redeemed'); const x4 = await mkVoucher(13); const x5 = await mkVoucher(14);
        await ob(x1, 'send', 'ready'); await ob(x2, 'send', 'opened'); await ob(x3, 'send', 'sent'); await ob(x4, 'send', 'cancelled'); await ob(x5, 'send', 'skipped');
        await ob(x2, 'reminder', 'ready', 1);
        const res = await api(T.users.admin).get(`/followup/offers/${o.id}/stats`);
        expect(res.body.stats).toEqual({ vouchersIssued: 5, queued: 3, opened: 2, markedSent: 1, reminders: 1, redeemed: 1, skipped: 1, cancelled: 1, sent: 0, failed: 0, pending: 0 });
        const list = await api(T.users.admin).get('/followup/offers');
        expect(list.body.offers[0].counts).toEqual({ queued: 3, opened: 2, markedSent: 1, sent: 0, redeemed: 1 });
        const one = await api(T.users.admin).get(`/followup/offers/${o.id}`);
        expect(one.body.offer.counts).toEqual({ queued: 3, opened: 2, markedSent: 1, sent: 0, redeemed: 1 });
    });
});

describe('tenant isolation and access', () => {
    test('another tenant\'s offer id is 404 on every offer route; lists never mix', async () => {
        const mine = await mk(A.users.admin, { title: 'A secret' });
        const bOffer = await mk(B.users.admin, { title: 'B secret' });
        const bAdmin = B.users.admin;
        for (const [m, p, body] of [['get', `/followup/offers/${mine.id}`], ['get', `/followup/offers/${mine.id}/stats`], ['put', `/followup/offers/${mine.id}`, { title: 'hijack' }],
            ['post', `/followup/offers/${mine.id}/activate`], ['post', `/followup/offers/${mine.id}/pause`], ['post', `/followup/offers/${mine.id}/archive`]]) {
            const res = await (body ? api(bAdmin)[m](p).send(body) : api(bAdmin)[m](p));
            expect([m, p, res.status]).toEqual([m, p, 404]);
        }
        expect((await FollowupOffer.findById(mine.id).lean()).title).toBe('A secret');
        const listB = await api(bAdmin).get('/followup/offers?limit=100');
        expect(listB.body.offers.map((o) => o.id)).toContain(bOffer.id);
        expect(listB.body.offers.map((o) => o.id)).not.toContain(mine.id);
        const pv = await api(bAdmin).post('/followup/templates/preview').send({ key: 'offer', offerId: mine.id });
        expect(pv.status).toBe(404);
    });

    test('malformed and operator ids are rejected', async () => {
        for (const id of ['nope', '123', '%7B%22%24ne%22%3Anull%7D']) {
            expect((await api(A.users.admin).get(`/followup/offers/${id}`)).status).toBe(400);
            expect((await api(A.users.admin).post(`/followup/offers/${id}/archive`)).status).toBe(400);
        }
        expect((await api(A.users.admin).get('/followup/offers/000000000000000000000000')).status).toBe(404);
        const pv = await api(A.users.admin).post('/followup/templates/preview').send({ key: 'offer', offerId: { $ne: null } });
        expect(pv.status).toBe(400);
    });

    test('waiter, manager without followup, and a tenant without the feature are 403; anonymous 401', async () => {
        const o = await mk(A.users.admin);
        const dOffer = await FollowupOffer.create({ restaurant: D.restaurant._id, title: 'D', validFrom: today(), validTo: addDays(today(), 3) });
        const calls = (id) => [['get', '/followup/offers'], ['post', '/followup/offers', offerBody()], ['get', `/followup/offers/${id}`], ['put', `/followup/offers/${id}`, { title: 'x' }],
            ['post', `/followup/offers/${id}/activate`], ['post', `/followup/offers/${id}/pause`], ['post', `/followup/offers/${id}/archive`], ['get', `/followup/offers/${id}/stats`],
            ['get', '/followup/templates'], ['put', '/followup/templates/offer', { body: DEFAULT_TEMPLATES.offer }], ['delete', '/followup/templates/offer'],
            ['post', '/followup/templates/preview', { key: 'offer' }], ['get', '/followup/config'], ['put', '/followup/config', { dailyCap: 10 }], ['get', '/followup/usage']];
        const run = (client, [m, p, b]) => (b ? client[m](p).send(b) : client[m](p));
        const mine = calls(o.id);
        const dCalls = calls(String(dOffer._id));
        for (let i = 0; i < mine.length; i++) {
            const label = `${mine[i][0]} ${mine[i][1]}`;
            expect([label, (await run(api(A.users.waiter), mine[i])).status]).toEqual([label, 403]);
            expect([label, (await run(api(managerNoPerm), mine[i])).status]).toEqual([label, 403]);
            expect([label, (await run(api(D.users.admin), dCalls[i])).status]).toEqual([label, 403]);
            expect([400, 401]).toContain((await run(ctx.api.anon(), mine[i])).status);
        }
        expect((await FollowupOffer.findById(o.id).lean()).status).toBe('draft');
        expect(await MessageTemplate.countDocuments({ restaurant: A.restaurant._id })).toBe(0);
        expect(await FollowupConfig.countDocuments({ restaurant: A.restaurant._id })).toBe(0);
    });
});

describe('templates', () => {
    const good = 'Hi {name}, enjoy {offer} at {restaurant}! Code {code}, till {valid_till}. Reply STOP to opt out.';
    test('GET lists the offer and reminder keys first, then the five automation keys, with defaults and the allowed placeholders', async () => {
        const T = await seedTenant({ label: 'foT1' }); await enable(T);
        const res = await api(T.users.admin).get('/followup/templates');
        expect(res.status).toBe(200);
        expect(res.body.templates.map((t) => t.key)).toEqual(['offer', 'reminder', 'automation_birthday', 'automation_anniversary', 'automation_inactive', 'automation_code_expiry', 'automation_first_visit']);
        expect(res.body.templates.slice(0, 2)).toEqual([
            { key: 'offer', channel: 'whatsapp', body: DEFAULT_TEMPLATES.offer, isDefault: true, placeholders: ALLOWED_PLACEHOLDERS, meta: { metaName: 'bd_offer_v1', language: 'en', metaStatus: 'none', metaReason: '' } },
            { key: 'reminder', channel: 'whatsapp', body: DEFAULT_TEMPLATES.reminder, isDefault: true, placeholders: ALLOWED_PLACEHOLDERS, meta: { metaName: 'bd_reminder_v1', language: 'en', metaStatus: 'none', metaReason: '' } },
        ]);
        expect(res.body.templates.slice(2).every((t) => t.isDefault && t.body === DEFAULT_TEMPLATES[t.key])).toBe(true);
    });

    test('PUT saves (upsert twice = one row), GET shows it, DELETE resets, audit has the key only', async () => {
        const T = await seedTenant({ label: 'foT2' }); await enable(T);
        const put = (body, key = 'offer') => api(T.users.admin).put(`/followup/templates/${key}`).send({ body });
        let res = await put(good);
        expect(res.status).toBe(200);
        expect(res.body.template).toMatchObject({ key: 'offer', channel: 'whatsapp', body: good, isDefault: false });
        res = await put(`${good} Thanks!`);
        expect(res.body.template.body).toBe(`${good} Thanks!`);
        expect(await MessageTemplate.countDocuments({ restaurant: T.restaurant._id })).toBe(1);
        expect(String((await MessageTemplate.findOne({ restaurant: T.restaurant._id }).lean()).updatedBy)).toBe(String(T.users.admin._id));
        const list = await api(T.users.admin).get('/followup/templates');
        expect(list.body.templates[0]).toMatchObject({ key: 'offer', isDefault: false, body: `${good} Thanks!` });
        expect(list.body.templates[1]).toMatchObject({ key: 'reminder', isDefault: true });
        const del = await api(T.users.admin).delete('/followup/templates/offer');
        expect(del.status).toBe(200);
        expect(del.body.template).toMatchObject({ key: 'offer', body: DEFAULT_TEMPLATES.offer, isDefault: true });
        expect(await MessageTemplate.countDocuments({ restaurant: T.restaurant._id })).toBe(0);
        const rows = await auditRows(T, 'followup.template_changed');
        expect(rows).toHaveLength(3);
        expect(rows.every((r) => r.entityId === 'offer' && !r.summary.includes('Thanks'))).toBe(true);
    });

    test('templates are per tenant', async () => {
        const T = await seedTenant({ label: 'foT3' }); await enable(T);
        await api(T.users.admin).put('/followup/templates/reminder').send({ body: good });
        const other = await api(B.users.admin).get('/followup/templates');
        expect(other.body.templates[1].isDefault).toBe(true);
    });

    test.each([
        ['unknown placeholder', 'Hi {nam}, code {code}. Reply STOP to opt out.', /Unknown placeholder \{nam\}/],
        ['missing {code}', 'Hi {name}, come in. Reply STOP to opt out.', /\{code\}/],
        ['missing STOP', 'Hi {name}, code {code}.', /STOP/],
        ['empty', '   ', /empty/],
        ['too long', `{code} STOP ${'x'.repeat(1000)}`, /too long/],
        ['stray brace', 'Hi {name} code {code} STOP {', /Stray/],
    ])('400 TEMPLATE_INVALID: %s', async (_n, body, re) => {
        const res = await api(A.users.admin).put('/followup/templates/offer').send({ body });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('TEMPLATE_INVALID');
        expect(res.body.message).toMatch(re);
    });

    test('bad body types, unknown keys and operator keys', async () => {
        for (const body of [undefined, 5, { $ne: null }, ['a']]) {
            expect((await api(A.users.admin).put('/followup/templates/offer').send({ body })).status).toBe(400);
        }
        expect((await api(A.users.admin).put('/followup/templates/other').send({ body: good })).status).toBe(404);
        expect((await api(A.users.admin).delete('/followup/templates/other')).status).toBe(404);
        expect((await api(A.users.admin).put('/followup/templates/%7B%22%24ne%22%3Anull%7D').send({ body: good })).status).toBe(404);
        expect(await MessageTemplate.countDocuments({ restaurant: A.restaurant._id })).toBe(0);
    });

    test('preview renders sample values for the given body, the saved copy, or the default', async () => {
        const T = await seedTenant({ label: 'foT4' }); await enable(T);
        const pv = (b) => api(T.users.admin).post('/followup/templates/preview').send(b);
        let res = await pv({ key: 'offer', body: good });
        expect(res.status).toBe(200);
        expect(res.body.text).toBe(`Hi Asha, enjoy Free dessert for two at ${T.restaurant.name}! Code ABCD-2345, till ${formatYmd(addDays(today(), 14))}. Reply STOP to opt out.`);
        res = await pv({ key: 'reminder' });
        expect(res.body.text).toContain('Asha');
        expect(res.body.text).not.toMatch(/[{}]/);
        await api(T.users.admin).put('/followup/templates/offer').send({ body: 'Saved: {code} {name}. STOP' });
        expect((await pv({ key: 'offer' })).body.text).toBe('Saved: ABCD-2345 Asha. STOP');
        const o = await mk(T.users.admin, { title: 'Birthday cake', validTo: addDays(today(), 3) });
        res = await pv({ key: 'offer', body: good, offerId: o.id });
        expect(res.body.text).toContain('Birthday cake');
        expect(res.body.text).toContain(formatYmd(addDays(today(), 3)));
        expect((await pv({ key: 'offer', body: 'no code, no opt out' })).body.code).toBe('TEMPLATE_INVALID');
        expect((await pv({ key: 'nope' })).status).toBe(400);
        expect((await pv({})).status).toBe(400);
        expect((await pv({ key: { $ne: null } })).status).toBe(400);
    });
});

describe('config and usage', () => {
    test('defaults when no row, with window and usage', async () => {
        const T = await seedTenant({ label: 'foC1' }); await enable(T);
        const res = await api(T.users.admin).get('/followup/config');
        expect(res.status).toBe(200);
        expect(res.body.config).toEqual({ mode: 'whatsapp_link', quietStart: '09:00', quietEnd: '21:00', dailyCap: 200, perContactPerDay: 1, perContactPerMonth: 4, maxReminders: 2 });
        const exp = sendWindowStatus(new Date(), 'Asia/Kolkata', '09:00', '21:00');
        expect(res.body.window).toMatchObject({ open: exp.open, timezone: 'Asia/Kolkata' });
        expect(res.body.window.nextOpenAt).toBe(exp.nextOpenAt ? exp.nextOpenAt.toISOString() : null);
        expect(res.body.window.opensAtLabel).toBe(exp.opensAtLabel);
        expect(res.body.usage).toEqual({ day: today(), waLinkOpened: 0, providerSent: 0, dailyCap: 200, remaining: 200 });
        expect(await FollowupConfig.countDocuments({ restaurant: T.restaurant._id })).toBe(0);
    });

    test('PUT narrows the window and caps, merges partial updates, audits', async () => {
        const T = await seedTenant({ label: 'foC2' }); await enable(T);
        let res = await api(T.users.admin).put('/followup/config').send({ quietStart: '10:30', quietEnd: '20:00', dailyCap: 50, junk: 1 });
        expect(res.status).toBe(200);
        expect(res.body.config).toEqual({ mode: 'whatsapp_link', quietStart: '10:30', quietEnd: '20:00', dailyCap: 50, perContactPerDay: 1, perContactPerMonth: 4, maxReminders: 2 });
        res = await api(T.users.admin).put('/followup/config').send({ maxReminders: 1, perContactPerDay: 2, perContactPerMonth: 6 });
        expect(res.body.config).toMatchObject({ quietStart: '10:30', quietEnd: '20:00', dailyCap: 50, maxReminders: 1, perContactPerDay: 2, perContactPerMonth: 6 });
        expect(await FollowupConfig.countDocuments({ restaurant: T.restaurant._id })).toBe(1);
        expect((await api(T.users.admin).get('/followup/config')).body.config).toEqual(res.body.config);
        const rows = await auditRows(T, 'followup.config_changed');
        expect(rows).toHaveLength(2);
        expect(rows.some((r) => r.summary.includes('quietStart'))).toBe(true);
    });

    test.each([
        ['start before 09:00', { quietStart: '08:59' }],
        ['end after 21:00', { quietEnd: '21:01' }],
        ['start >= end', { quietStart: '15:00', quietEnd: '15:00' }],
        ['bad time text', { quietStart: '9am' }],
        ['time as number', { quietStart: 900 }],
        ['dailyCap 0', { dailyCap: 0 }],
        ['dailyCap 5001', { dailyCap: 5001 }],
        ['dailyCap fractional', { dailyCap: 10.5 }],
        ['dailyCap string', { dailyCap: '10' }],
        ['perContactPerDay 4', { perContactPerDay: 4 }],
        ['perContactPerMonth 11', { perContactPerMonth: 11 }],
        ['maxReminders 3', { maxReminders: 3 }],
        ['operator object', { dailyCap: { $gt: 0 } }],
    ])('400 CONFIG_INVALID: %s', async (_n, body) => {
        const res = await api(A.users.admin).put('/followup/config').send(body);
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ success: false, code: 'CONFIG_INVALID' });
        expect(await FollowupConfig.countDocuments({ restaurant: A.restaurant._id })).toBe(0);
    });

    test('a lone end before the stored start is rejected; the hard window is the ceiling', async () => {
        const T = await seedTenant({ label: 'foC3' }); await enable(T);
        await api(T.users.admin).put('/followup/config').send({ quietStart: '12:00', quietEnd: '18:00' });
        expect((await api(T.users.admin).put('/followup/config').send({ quietEnd: '11:00' })).status).toBe(400);
        expect((await api(T.users.admin).put('/followup/config').send({ quietStart: '09:00', quietEnd: '21:00' })).status).toBe(200);
        expect((await api(T.users.admin).put('/followup/config').send({ quietStart: '08:00' })).status).toBe(400);
    });

    test('window status follows the restaurant timezone and the narrowed hours', async () => {
        for (const [T, tz] of [[TA, TZ_AHEAD], [TB, TZ_BEHIND]]) {
            await api(T.users.admin).put('/followup/config').send({ quietStart: '09:00', quietEnd: '09:01' });
            const before = sendWindowStatus(new Date(), tz, '09:00', '09:01');
            const res = await api(T.users.admin).get('/followup/config');
            const after = sendWindowStatus(new Date(), tz, '09:00', '09:01');
            expect(res.body.window.timezone).toBe(tz);
            if (before.open === after.open) expect(res.body.window.open).toBe(before.open);
            if (!res.body.window.open) {
                expect(new Date(res.body.window.nextOpenAt).getTime()).toBeGreaterThan(Date.now());
                expect(res.body.window.opensAtLabel).toBe(`09:00 (${tz})`);
            }
            expect(res.body.usage.day).toBe(today(tz));
        }
        // the two zones are 25h apart, so their business dates always differ
        const a = await api(TA.users.admin).get('/followup/usage');
        const b = await api(TB.users.admin).get('/followup/usage');
        expect(a.body.usage.day).not.toBe(b.body.usage.day);
    });

    test('usage reflects today\'s counter, never yesterday\'s, and never another tenant\'s', async () => {
        const T = await seedTenant({ label: 'foU1' }); await enable(T);
        await api(T.users.admin).put('/followup/config').send({ dailyCap: 10 });
        await MessageUsage.create({ restaurant: T.restaurant._id, day: today(), waLinkOpened: 4 });
        await MessageUsage.create({ restaurant: T.restaurant._id, day: addDays(today(), -1), waLinkOpened: 9 });
        await MessageUsage.create({ restaurant: B.restaurant._id, day: today(), waLinkOpened: 7 });
        const res = await api(T.users.admin).get('/followup/usage');
        expect(res.status).toBe(200);
        expect(res.body.usage).toMatchObject({ day: today(), waLinkOpened: 4, dailyCap: 10, remaining: 6 });
        expect(typeof res.body.usage.windowOpen).toBe('boolean');
        expect(res.body.usage.nextOpenAt === null || !Number.isNaN(Date.parse(res.body.usage.nextOpenAt))).toBe(true);
        expect((await api(T.users.admin).get('/followup/config')).body.usage).toMatchObject({ waLinkOpened: 4, remaining: 6 });
        await MessageUsage.updateOne({ restaurant: T.restaurant._id, day: today() }, { $set: { waLinkOpened: 25 } });
        expect((await api(T.users.admin).get('/followup/usage')).body.usage.remaining).toBe(0);
    });
});

describe('audit hygiene', () => {
    test('no audit row from these routes contains anything phone-like', async () => {
        const rows = await TenantAudit.find({ restaurant: { $in: [A.restaurant._id, TA.restaurant._id] }, action: /^followup\.(offer_|template_|config_)/ }).lean();
        expect(rows.length).toBeGreaterThan(0);
        expect(JSON.stringify(rows)).not.toMatch(/\+91|\b\d{10}\b/);
    });
});
