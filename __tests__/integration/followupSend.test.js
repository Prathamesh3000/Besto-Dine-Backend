/**
 * Customer Follow-up slice 1b, send engine, QUEUE side: POST /followup/offers/:id/send and /remind,
 * GET /followup/outbox. Consent / suppression always win, one send per (offer, customer) under
 * parallel requests, offers must be live, tenants never mix, nothing sends and no number is stored.
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser, createCustomer } = require('./helpers/seed');
const kit = require('./helpers/followupSendKit');

const { req_ } = kit;
const Restaurant = req_('models/restaurant');
const FollowupVoucher = req_('models/followupVoucher');
const FollowupContact = req_('models/followupContact');
const MessageOutbox = req_('models/messageOutbox');
const Suppression = req_('models/suppression');
const PlatformSuppression = req_('models/platformSuppression');
const TenantAudit = req_('models/tenantAudit');
const logger = req_('utils/logger');
const consent = req_('services/followupConsent');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
let A; let B; let mgr; let mgrNoPerm;
const send = (t, offer, body, qs = '') => api(t.users.admin).post(`/followup/offers/${offer._id}/send${qs}`).send({ channel: 'whatsapp_link', ...body });
const remind = (t, offer, body, qs = '') => api(t.users.admin).post(`/followup/offers/${offer._id}/remind${qs}`).send({ channel: 'whatsapp_link', ...body });
const keysOf = (...cs) => ({ contactKeys: cs.map((c) => c.key) });

beforeAll(async () => {
    A = await seedTenant({ label: 'fsA' });
    B = await seedTenant({ label: 'fsB' });
    await kit.enable(A); await kit.enable(B);
    mgr = await createUser({ name: 'Mgr', email: `mgr.${A.slug}@staff.test`, role: 'manager', restaurant: A.restaurant._id, branch: null, permissions: { followup: true } });
    mgrNoPerm = await createUser({ name: 'Mgr2', email: `mgr2.${A.slug}@staff.test`, role: 'manager', restaurant: A.restaurant._id, branch: null, permissions: { crm: true } });
});
beforeEach(async () => {
    kit.setClock(kit.at('12:00'));
    await kit.setConfig(A, null);
    await kit.resetUsage();
});
afterEach(() => kit.restoreClock());

describe('who can be queued', () => {
    test('opted-out, never-asked and suppressed customers are never queued, even when their key is posted', async () => {
        const offer = await kit.makeOffer(A);
        const ok = await kit.grantCustomer(A);
        const withdrawn = await kit.grantCustomer(A);
        await consent.recordConsent({ restaurant: A.restaurant._id, phone: withdrawn.phone, action: 'withdrawn', source: 'profile' });
        const neverAsked = { phone: kit.phone() };
        neverAsked.key = kit.hashOf(neverAsked.phone);
        await FollowupContact.create({ restaurant: A.restaurant._id, phoneKey: kit.toPhoneKey(neverAsked.phone), phoneHash: neverAsked.key, name: 'No Ask' });
        const stopLocal = await kit.grantCustomer(A);
        await Suppression.create({ restaurant: A.restaurant._id, phoneHash: stopLocal.key, reason: 'stop' });
        const stopPlatform = await kit.grantCustomer(A);
        await PlatformSuppression.create({ phoneHash: stopPlatform.key, reason: 'stop' });
        const body = { contactKeys: [ok, withdrawn, neverAsked, stopLocal, stopPlatform].map((c) => c.key).concat(['f'.repeat(64)]) };

        const prev = await send(A, offer, body, '?preview=true');
        expect(prev.status).toBe(200);
        expect(prev.body).toMatchObject({ success: true, preview: true, counts: { selected: 6, eligible: 1, not_found: 1, no_consent: 1, suppressed: 3, already_sent: 0, capped: 0, offer_inactive: 0 } });
        expect(await FollowupVoucher.countDocuments({ restaurant: A.restaurant._id })).toBe(0);
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id })).toBe(0);

        const real = await send(A, offer, body);
        expect(real.body).toMatchObject({ preview: false, queued: 1, counts: { selected: 6, eligible: 1, no_consent: 1, suppressed: 3, not_found: 1 } });
        expect(real.body.items).toEqual([{ outboxId: expect.any(String), key: ok.key, status: 'ready' }]);
        expect((await FollowupVoucher.find({ restaurant: A.restaurant._id, offer: offer._id }).lean()).map((v) => v.phoneHash)).toEqual([ok.key]);
    });

    test('a customer who was never queued by a stale key of another tenant is not_found', async () => {
        const offer = await kit.makeOffer(A);
        const other = await kit.grantCustomer(B);
        const res = await send(A, offer, keysOf(other), '?preview=true');
        expect(res.body.counts).toMatchObject({ selected: 1, not_found: 1, eligible: 0 });
    });

    test('counts always sum to selected', async () => {
        const offer = await kit.makeOffer(A);
        const cs = [await kit.grantCustomer(A), await kit.grantCustomer(A)];
        await send(A, offer, keysOf(cs[0]));
        const res = await send(A, offer, { contactKeys: [...cs.map((c) => c.key), 'zz', cs[0].key] }, '?preview=true');
        const { selected, ...rest } = res.body.counts;
        expect(Object.values(rest).reduce((a, b) => a + b, 0)).toBe(selected);
        expect(res.body.counts).toMatchObject({ selected: 3, eligible: 1, already_sent: 1, not_found: 1 });
    });
});

describe('one send per (offer, customer)', () => {
    test('5 identical parallel sends create exactly one voucher and one row per customer; the next send is already_sent', async () => {
        const offer = await kit.makeOffer(A);
        const cs = [await kit.grantCustomer(A), await kit.grantCustomer(A), await kit.grantCustomer(A)];
        const results = await Promise.all(Array.from({ length: 5 }, () => send(A, offer, keysOf(...cs))));
        results.forEach((r) => expect(r.status).toBe(200));
        expect(results.reduce((a, r) => a + r.body.queued, 0)).toBe(3);
        expect(await FollowupVoucher.countDocuments({ restaurant: A.restaurant._id, offer: offer._id })).toBe(3);
        const rows = await MessageOutbox.find({ restaurant: A.restaurant._id, offer: offer._id }).lean();
        expect(rows).toHaveLength(3);
        expect(new Set(rows.map((r) => r.dedupeKey)).size).toBe(3);
        rows.forEach((r) => expect(r).toMatchObject({ kind: 'send', reminderNumber: 0, templateKey: 'offer', channel: 'whatsapp_link', status: 'ready' }));
        results.forEach((r) => expect(r.body.counts.eligible + r.body.counts.already_sent).toBe(3));

        const again = await send(A, offer, keysOf(...cs));
        expect(again.body).toMatchObject({ queued: 0, counts: { already_sent: 3, eligible: 0 } });
        const prev = await send(A, offer, keysOf(...cs), '?preview=true');
        expect(prev.body.counts.already_sent).toBe(3);
    });

    test('a voucher whose send row is missing (crash between the two writes) is repaired, keeping the same code', async () => {
        const offer = await kit.makeOffer(A);
        const c = await kit.grantCustomer(A);
        await send(A, offer, keysOf(c));
        const v = await FollowupVoucher.findOne({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.key }).lean();
        await MessageOutbox.deleteOne({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.key });
        const prev = await send(A, offer, keysOf(c), '?preview=true');
        expect(prev.body.counts).toMatchObject({ eligible: 1, already_sent: 0 });
        const res = await send(A, offer, keysOf(c));
        expect(res.body.queued).toBe(1);
        const vs = await FollowupVoucher.find({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.key }).lean();
        expect(vs).toHaveLength(1);
        expect(vs[0].code).toBe(v.code);
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.key })).toBe(1);
    });

    test('the database itself refuses a second voucher / row for the same (offer, customer)', async () => {
        const offer = await kit.makeOffer(A);
        const c = await kit.grantCustomer(A);
        await send(A, offer, keysOf(c));
        const v = await FollowupVoucher.findOne({ restaurant: A.restaurant._id, offer: offer._id }).lean();
        await expect(FollowupVoucher.create({ restaurant: A.restaurant._id, offer: offer._id, contact: v.contact, phoneHash: c.key, code: 'ABCDEFGH' })).rejects.toMatchObject({ code: 11000 });
        const r = await MessageOutbox.findOne({ restaurant: A.restaurant._id, offer: offer._id }).lean();
        await expect(MessageOutbox.create({ ...r, _id: undefined, status: 'ready' })).rejects.toMatchObject({ code: 11000 });
    });
});

describe('offers must be live', () => {
    test.each([
        ['draft', { status: 'draft' }],
        ['paused', { status: 'paused' }],
        ['archived', { status: 'archived' }],
        ['expired', { validFrom: kit.ymd(-10), validTo: kit.ymd(-1) }],
        ['not yet started', { validFrom: kit.ymd(2), validTo: kit.ymd(9) }],
    ])('a %s offer queues nothing: every key is offer_inactive', async (_n, over) => {
        const offer = await kit.makeOffer(A, over);
        const cs = [await kit.grantCustomer(A), await kit.grantCustomer(A)];
        for (const qs of ['?preview=true', '']) {
            const res = await send(A, offer, { contactKeys: [...cs.map((c) => c.key), 'a'.repeat(64)] }, qs);
            expect(res.status).toBe(200);
            expect(res.body.counts).toMatchObject({ selected: 3, offer_inactive: 3, eligible: 0 });
        }
        const rem = await remind(A, offer, keysOf(cs[0]), '?preview=true');
        expect(rem.body.counts).toMatchObject({ offer_inactive: 1 });
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, offer: offer._id })).toBe(0);
    });

    test('validTo is valid through the whole of that day in the restaurant timezone', async () => {
        const offer = await kit.makeOffer(A, { validFrom: kit.ymd(-2), validTo: kit.ymd(0) });
        kit.setClock(kit.at('20:59'));
        const c = await kit.grantCustomer(A);
        const first = await send(A, offer, keysOf(c), '?preview=true');
        expect(first.body.counts.eligible).toBe(1);
        kit.setClock(kit.at('00:30', { plusDays: 1 }));
        expect((await send(A, offer, keysOf(c), '?preview=true')).body.counts.offer_inactive).toBe(1);
    });
});

describe('tenants', () => {
    test("another tenant's offer id, outbox id and keys are never reachable", async () => {
        const offerB = await kit.makeOffer(B);
        const cB = await kit.grantCustomer(B);
        const sB = await send(B, offerB, keysOf(cB));
        expect(sB.body.queued).toBe(1);
        const rowB = sB.body.items[0].outboxId;

        expect((await send(A, offerB, keysOf(cB))).status).toBe(404);
        expect((await remind(A, offerB, keysOf(cB))).status).toBe(404);
        for (const op of ['open', 'mark-sent', 'cancel']) {
            expect((await api(A.users.admin).post(`/followup/outbox/${rowB}/${op}`)).status).toBe(404);
        }
        expect((await MessageOutbox.findById(rowB).lean()).status).toBe('ready');
        const list = await api(A.users.admin).get('/followup/outbox?limit=100');
        expect(list.body.items.map((i) => i.id)).not.toContain(rowB);
        expect((await api(A.users.admin).get(`/followup/outbox?offer=${offerB._id}`)).body.total).toBe(0);
        // an A offer with B's customer key
        const offerA = await kit.makeOffer(A);
        expect((await send(A, offerA, keysOf(cB), '?preview=true')).body.counts.not_found).toBe(1);
        // malformed ids
        expect((await send(A, { _id: 'nope' }, keysOf(cB))).status).toBe(400);
        expect((await api(A.users.admin).post('/followup/outbox/nope/open')).status).toBe(400);
    });

    test('suspended, trial-locked, read-only and feature-off tenants cannot queue', async () => {
        const T = await seedTenant({ label: 'fsT' });
        await kit.enable(T);
        const offer = await kit.makeOffer(T);
        const c = await kit.grantCustomer(T);
        const queued = (await send(T, offer, keysOf(c))).body.items[0].outboxId;
        const c2 = await kit.grantCustomer(T);
        const attempt = async () => {
            const s = await send(T, offer, keysOf(c2));
            const r = await remind(T, offer, keysOf(c));
            const o = await api(T.users.admin).post(`/followup/outbox/${queued}/open`);
            return [s.status, r.status, o.status];
        };
        const DAY = 86400000;
        const set = (o) => Restaurant.updateOne({ _id: T.restaurant._id }, { $set: o });

        await set({ status: 'suspended' });
        expect(await attempt()).toEqual([403, 403, 403]);
        await set({ status: 'trial', 'subscription.status': 'trial', 'subscription.trialEndDate': new Date(Date.now() - 20 * DAY) });
        expect(await attempt()).toEqual([403, 403, 403]);                                    // locked
        await set({ 'subscription.trialEndDate': new Date(Date.now() - 1 * DAY) });
        expect(await attempt()).toEqual([403, 403, 403]);                                    // read-only window: writes refused
        await set({ status: 'active', 'subscription.status': 'active', 'subscription.trialEndDate': null });
        await kit.enable(T, false);
        expect(await attempt()).toEqual([403, 403, 403]);                                    // feature off
        expect(await MessageOutbox.countDocuments({ restaurant: T.restaurant._id })).toBe(1);
        expect((await MessageOutbox.findById(queued).lean()).status).toBe('ready');
        await kit.enable(T);
        expect((await send(T, offer, keysOf(c2))).body.queued).toBe(1);
    });
});

describe('request validation', () => {
    test('only whatsapp_link and mock are accepted body channels (the queued channel follows the mode; whatsapp is chosen via config, not here)', async () => {
        const offer = await kit.makeOffer(A);
        const c = await kit.grantCustomer(A);
        for (const channel of ['whatsapp', 'sms', '', undefined, 5]) {
            const res = await api(A.users.admin).post(`/followup/offers/${offer._id}/send`).send({ channel, contactKeys: [c.key] });
            expect(res.status).toBe(400);
            expect(res.body).toMatchObject({ success: false, code: 'CHANNEL_NOT_AVAILABLE' });
        }
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, offer: offer._id })).toBe(0);
    });

    test('selection rules and body injection are rejected', async () => {
        const offer = await kit.makeOffer(A);
        const c = await kit.grantCustomer(A);
        const bad = async (body, code) => {
            const res = await send(A, offer, body);
            expect(res.status).toBe(400);
            if (code) expect(res.body.code).toBe(code);
            expect(res.body.success).toBe(false);
        };
        await bad({}, 'INVALID_SELECTION');
        await bad({ contactKeys: [] }, 'INVALID_SELECTION');
        await bad({ contactKeys: [c.key], allMatching: true }, 'INVALID_SELECTION');
        await bad({ allMatching: false }, 'INVALID_SELECTION');
        await bad({ contactKeys: 'abc' }, 'INVALID_SELECTION');
        await bad({ contactKeys: [{ $ne: null }] }, 'INVALID_SELECTION');
        await bad({ contactKeys: [c.key, 7] }, 'INVALID_SELECTION');
        await bad({ contactKeys: Array.from({ length: 2001 }, (_, i) => `k${i}`) }, 'TOO_MANY');
        await bad({ contactKeys: [c.key], restaurant: B.restaurant._id }, 'INVALID_BODY');
        await bad({ contactKeys: [c.key], status: 'sent' }, 'INVALID_BODY');
        await bad({ allMatching: true, filter: { filter: 'everyone' } }, 'INVALID_FILTER');
        await bad({ allMatching: true, filter: { lapsedDays: 0 } }, 'INVALID_FILTER');
        await bad({ allMatching: true, filter: { search: { $ne: 1 } } }, 'INVALID_FILTER');
        await bad({ allMatching: true, filter: { restaurant: 'x' } }, 'INVALID_FILTER');
        await bad({ contactKeys: [c.key], filter: { filter: 'all' } }, 'INVALID_SELECTION');
        const res = await api(A.users.admin).post(`/followup/offers/${offer._id}/send`).send('not json');
        expect(res.status).toBe(400);
        expect((await api(A.users.admin).get('/followup/outbox?offer=abc')).status).toBe(400);
        expect((await api(A.users.admin).get('/followup/outbox?status=weird')).status).toBe(400);
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, offer: offer._id })).toBe(0);
    });

    test('allMatching with a filter picks the same customers as GET /followup/customers', async () => {
        const offer = await kit.makeOffer(A);
        await kit.grantCustomer(A, { name: 'Zed Match' });
        await kit.grantCustomer(A, { name: 'Zed Match Two' });
        const u = await createCustomer('fsm', { mobile: kit.phone(), name: 'Plain Customer' });
        expect(u).toBeTruthy();
        for (const f of [{}, { filter: 'optedIn' }, { search: 'zed' }, { filter: 'optedIn', search: 'zed match two' }, { filter: 'lapsed', lapsedDays: 5 }]) {
            const qs = new URLSearchParams({ limit: '100', ...Object.fromEntries(Object.entries(f).map(([k, v]) => [k, String(v)])) }).toString();
            const list = await api(A.users.admin).get(`/followup/customers?${qs}`);
            const prev = await send(A, offer, { allMatching: true, filter: f }, '?preview=true');
            expect(prev.status).toBe(200);
            expect(prev.body.counts.selected).toBe(list.body.total);
            const sendable = list.body.customers.filter((c) => c.canSend).length;
            expect(prev.body.counts.eligible).toBe(sendable);
        }
        const real = await send(A, offer, { allMatching: true, filter: { search: 'zed' } });
        expect(real.body.queued).toBe(2);
        const noFilter = await send(A, offer, { allMatching: true });
        expect(noFilter.status).toBe(200);
        expect(noFilter.body.counts.already_sent).toBeGreaterThanOrEqual(2);
    });
});

describe('permissions', () => {
    test('staff without followup (and non-admin roles) are refused; a manager with it is allowed', async () => {
        const offer = await kit.makeOffer(A);
        const c = await kit.grantCustomer(A);
        const body = { channel: 'whatsapp_link', contactKeys: [c.key] };
        for (const u of [A.users.waiter, mgrNoPerm, A.users.chef]) {
            expect((await api(u).post(`/followup/offers/${offer._id}/send`).send(body)).status).toBe(403);
            expect((await api(u).get('/followup/outbox')).status).toBe(403);
        }
        const anon = await ctx.api.anon().post(`/followup/offers/${offer._id}/send`).send(body);
        expect([400, 401]).toContain(anon.status);   // no tenant / no login
        const ok = await api(mgr).post(`/followup/offers/${offer._id}/send`).send(body);
        expect(ok.status).toBe(200);
        const id = ok.body.items[0].outboxId;
        for (const u of [A.users.waiter, mgrNoPerm]) {
            for (const op of ['open', 'mark-sent', 'cancel']) expect((await api(u).post(`/followup/outbox/${id}/${op}`)).status).toBe(403);
        }
        expect((await MessageOutbox.findById(id).lean()).status).toBe('ready');
    });
});

describe('outbox log, audit and privacy', () => {
    test('list shape, filters, paging, masked phone only', async () => {
        const T = await seedTenant({ label: 'fsL' });
        await kit.enable(T);
        const o1 = await kit.makeOffer(T, { title: 'First' });
        const o2 = await kit.makeOffer(T, { title: 'Second' });
        const cs = [];
        for (let i = 0; i < 3; i++) cs.push(await kit.grantCustomer(T, { name: `Guest ${i}` }));
        await send(T, o1, keysOf(...cs));
        await send(T, o2, keysOf(cs[0]));
        const list = await api(T.users.admin).get('/followup/outbox');
        expect(list.status).toBe(200);
        expect(list.body).toMatchObject({ success: true, total: 4, page: 1, limit: 25 });
        expect(Object.keys(list.body.items[0]).sort()).toEqual(['attempts', 'automationType', 'channel', 'costUnits', 'createdAt', 'id', 'key', 'kind', 'lastError', 'name', 'nextAttemptAt', 'offerId', 'offerTitle', 'openedAt', 'phone', 'providerStatusAt', 'reminderNumber', 'sentAt', 'skipReason', 'status'].sort());
        expect(list.body.items[0]).toMatchObject({ offerTitle: 'Second', status: 'ready', kind: 'send', reminderNumber: 0, channel: 'whatsapp_link', openedAt: null, sentAt: null });
        expect(list.body.items[0].phone).toMatch(/^\+91 \*{6}\d{4}$/);
        const dates = list.body.items.map((i) => new Date(i.createdAt).getTime());
        expect([...dates].sort((a, b) => b - a)).toEqual(dates);
        const s = JSON.stringify(list.body);
        for (const c of cs) { expect(s).not.toContain(c.phone); }
        expect(s).not.toMatch(/code|body|text/i);
        expect((await api(T.users.admin).get(`/followup/outbox?offer=${o1._id}`)).body.total).toBe(3);
        expect((await api(T.users.admin).get('/followup/outbox?status=opened')).body.total).toBe(0);
        expect((await api(T.users.admin).get('/followup/outbox?kind=reminder')).body.total).toBe(0);
        const p2 = await api(T.users.admin).get('/followup/outbox?limit=3&page=2');
        expect(p2.body).toMatchObject({ total: 4, page: 2, limit: 3 });
        expect(p2.body.items).toHaveLength(1);
        expect((await api(T.users.admin).get('/followup/outbox?limit=5000')).body.limit).toBe(100);
        const to = await api(T.users.admin).get(`/followup/outbox?from=${kit.ymd(1)}`);
        expect(to.body.total).toBe(0);
        expect((await api(T.users.admin).get('/followup/outbox?from=garbage')).status).toBe(400);
    });

    test('one send_batch audit row per real batch (counts only), none for a preview; no number in logs or stored rows', async () => {
        const T = await seedTenant({ label: 'fsP' });
        await kit.enable(T);
        const offer = await kit.makeOffer(T);
        const c = await kit.grantCustomer(T, { name: 'Private Pia' });
        logger.__records.length = 0;
        await send(T, offer, keysOf(c), '?preview=true');
        expect(await TenantAudit.countDocuments({ restaurant: T.restaurant._id, action: 'followup.send_batch' })).toBe(0);
        const real = await send(T, offer, keysOf(c));
        const audits = await TenantAudit.find({ restaurant: T.restaurant._id, action: 'followup.send_batch' }).lean();
        expect(audits).toHaveLength(1);
        const auditText = JSON.stringify(audits);
        expect(auditText).not.toContain(c.phone);
        expect(auditText).not.toContain(c.key);
        expect(auditText).toContain('eligible');
        const stored = JSON.stringify(await MessageOutbox.collection.find({ restaurant: T.restaurant._id }).toArray());
        expect(stored).not.toContain(c.phone);
        expect(stored).not.toContain(kit.toPhoneKey(c.phone));
        expect(stored).not.toMatch(/Show code|STOP|wa\.me/);
        expect(stored).not.toContain('phoneKey');
        const logs = JSON.stringify(logger.__records);
        expect(logs).not.toContain(c.phone);
        expect(logs).not.toContain(c.key);
        expect(logs).not.toContain('wa.me');
        expect(JSON.stringify(real.body)).not.toContain(c.phone);
    });
});
