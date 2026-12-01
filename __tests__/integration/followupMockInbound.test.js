/**
 * Customer Follow-up slice 2: POST /followup/outbox/run-now (process the caller's due rows) and
 * POST /followup/mock/inbound (simulated STOP). Both are mock mode only; the inbound one is never available
 * in production and cancels the customer's queued rows in the caller's restaurant only.
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');
const kit = require('./helpers/followupWorkerKit');

const { req_, mockMode, setLimit, queue, row, run, MessageOutbox, MessageUsage, Restaurant } = kit;
const FollowupVoucher = req_('models/followupVoucher');
const Suppression = req_('models/suppression');
const PlatformSuppression = req_('models/platformSuppression');
const ConsentEvent = req_('models/consentEvent');
const TenantAudit = req_('models/tenantAudit');
const consent = req_('services/followupConsent');
const logger = req_('utils/logger');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
let A; let B; let D; let mgr; let mgrNoPerm;
const inbound = (u, body) => api(u).post('/followup/mock/inbound').send(body);
const runNow = (u) => api(u).post('/followup/outbox/run-now');
const clean = async () => {
    await MessageOutbox.deleteMany({}); await MessageUsage.deleteMany({}); await FollowupVoucher.deleteMany({});
    await Suppression.deleteMany({}); await PlatformSuppression.deleteMany({});
};

beforeAll(async () => {
    A = await seedTenant({ label: 'fiA' });
    B = await seedTenant({ label: 'fiB' });
    D = await seedTenant({ label: 'fiD' });
    for (const t of [A, B]) { await kit.enable(t); await setLimit(t, 1000); }
    await kit.enable(D, false);
    const staff = (role, permissions) => createUser({ name: `${role} fi`, email: `${role}.${Math.random().toString(36).slice(2, 8)}@staff.test`, role, restaurant: A.restaurant._id, branch: null, permissions });
    mgr = await staff('manager', { followup: true });
    mgrNoPerm = await staff('manager', { crm: true });
});
beforeEach(async () => {
    kit.setClock(kit.at('12:00'));
    await clean();
    await mockMode(A);
    await mockMode(B);
    await TenantAudit.deleteMany({ action: 'followup.inbound_simulated' });
    delete process.env.FOLLOWUP_STOP_REPLY_SCOPE;
});
afterEach(() => { kit.restoreClock(); jest.restoreAllMocks(); delete process.env.FOLLOWUP_STOP_REPLY_SCOPE; });

describe('POST /followup/outbox/run-now', () => {
    test('sends this restaurant\'s due rows and returns the counts', async () => {
        const offer = await kit.makeOffer(A);
        const good = await kit.grantCustomer(A);
        const bad = await kit.grantCustomer(A, { phone: kit.phoneEnding('0001') });
        const retry = await kit.grantCustomer(A, { phone: kit.phoneEnding('0000') });
        await queue(api, A, offer, [good, bad, retry]);
        const res = await runNow(A.users.admin);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, processed: 3, sent: 1, retrying: 1, failed: 1, skipped: 0, rescheduled: 0 });
        expect((await runNow(A.users.admin)).body).toMatchObject({ processed: 0, sent: 0 });
    });

    test('a manager with the followup permission may run it; waiter, manager without it, anonymous and a tenant without the plan feature may not', async () => {
        const offer = await kit.makeOffer(A);
        await queue(api, A, offer, [await kit.grantCustomer(A)]);
        expect((await runNow(A.users.waiter)).status).toBe(403);
        expect((await runNow(mgrNoPerm)).status).toBe(403);
        expect([400, 401]).toContain((await ctx.api.anon().post('/followup/outbox/run-now')).status);
        expect((await runNow(D.users.admin)).status).toBe(403);
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, status: 'pending' })).toBe(1);
        const ok = await runNow(mgr);
        expect(ok.status).toBe(200);
        expect(ok.body).toMatchObject({ processed: 1, sent: 1 });
    });

    test('refuses with 409 NOT_MOCK_MODE unless the mode is mock, and touches nothing', async () => {
        const offer = await kit.makeOffer(A);
        const [id] = await queue(api, A, offer, [await kit.grantCustomer(A)]);
        await kit.setConfig(A, null);
        const res = await runNow(A.users.admin);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ success: false, code: 'NOT_MOCK_MODE' });
        expect((await row(id)).status).toBe('pending');
    });

    test('processes only the calling restaurant: another restaurant\'s due rows stay pending', async () => {
        const a = await queue(api, A, await kit.makeOffer(A), [await kit.grantCustomer(A)]);
        const b = await queue(api, B, await kit.makeOffer(B), [await kit.grantCustomer(B)]);
        const res = await runNow(A.users.admin);
        expect(res.body).toMatchObject({ processed: 1, sent: 1 });
        expect((await row(a[0])).status).toBe('sent');
        expect((await row(b[0])).status).toBe('pending');
        expect((await runNow(B.users.admin)).body).toMatchObject({ processed: 1, sent: 1 });
    });

    test('rows that are not due yet (quiet hours, back-off) are not forced', async () => {
        const offer = await kit.makeOffer(A);
        kit.setClock(kit.at('22:00'));
        const [id] = await queue(api, A, offer, [await kit.grantCustomer(A)]);
        expect((await runNow(A.users.admin)).body.processed).toBe(0);
        expect((await row(id)).status).toBe('pending');
    });
});

describe('POST /followup/mock/inbound', () => {
    const queued = async (t = A, offer = null) => {
        const o = offer || await kit.makeOffer(t);
        const c = await kit.grantCustomer(t);
        const [id] = await queue(api, t, o, [c]);
        return { ...c, id };
    };

    test.each(['STOP', 'stop', '  Stop  ', 'STOPALL', 'unsubscribe', 'CANCEL', 'end', 'Quit', 'S T O P'])('"%s" suppresses the customer and cancels their queued rows', async (text) => {
        await clean();
        const c = await queued();
        const other = await queued();
        const res = await inbound(A.users.admin, { phone: c.phone, text });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, handled: true, scope: 'platform', cancelled: 1 });
        expect(await PlatformSuppression.countDocuments({ phoneHash: c.key })).toBe(1);
        expect(await row(c.id)).toMatchObject({ status: 'cancelled', skipReason: 'STOP_RECEIVED' });
        expect((await row(other.id)).status).toBe('pending');
        // the worker no longer sends anything for them, and the other customer is still sent
        expect(await run(A)).toMatchObject({ processed: 1, sent: 1 });
    });

    test('a restaurant-scoped STOP writes the withdrawal event and a local suppression', async () => {
        process.env.FOLLOWUP_STOP_REPLY_SCOPE = 'restaurant';
        const c = await queued();
        const res = await inbound(A.users.admin, { phone: `+91 ${c.phone}`, text: 'STOP' });
        expect(res.body).toMatchObject({ handled: true, scope: 'restaurant', cancelled: 1 });
        expect(await Suppression.countDocuments({ restaurant: A.restaurant._id, phoneHash: c.key })).toBe(1);
        expect(await PlatformSuppression.countDocuments({ phoneHash: c.key })).toBe(0);
        expect(await ConsentEvent.countDocuments({ restaurant: A.restaurant._id, phoneHash: c.key, action: 'withdrawn', source: 'stop_reply' })).toBeGreaterThan(0);
    });

    test('other text is ignored: nothing changes', async () => {
        const c = await queued();
        for (const text of ['hello', 'STOP please', 'start', '', 'stopp']) {
            const res = await inbound(A.users.admin, { phone: c.phone, text });
            expect([text, res.status, res.body]).toEqual([text, 200, { success: true, handled: false }]);
        }
        expect((await row(c.id)).status).toBe('pending');
        expect(await PlatformSuppression.countDocuments({})).toBe(0);
        expect(await TenantAudit.countDocuments({ restaurant: A.restaurant._id, action: 'followup.inbound_simulated' })).toBe(0);
    });

    test('bad input is a 400 and changes nothing', async () => {
        for (const b of [{}, { phone: '123', text: 'STOP' }, { phone: 9876543210, text: 'STOP' }, { phone: '9876543210' }, { text: 'STOP' }, { phone: '9876543210', text: 5 }]) {
            const res = await inbound(A.users.admin, b);
            expect([JSON.stringify(b), res.status, res.body.code]).toEqual([JSON.stringify(b), 400, 'INVALID_INBOUND']);
        }
        expect(await PlatformSuppression.countDocuments({})).toBe(0);
    });

    test('refused in production (403) even in mock mode, and nothing is suppressed', async () => {
        const c = await queued();
        const prev = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        let res;
        try { res = await inbound(A.users.admin, { phone: c.phone, text: 'STOP' }); } finally { process.env.NODE_ENV = prev; }
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ success: false, code: 'MOCK_INBOUND_DISABLED' });
        expect(await PlatformSuppression.countDocuments({})).toBe(0);
        expect((await row(c.id)).status).toBe('pending');
    });

    test('refused (403) unless the restaurant is in mock mode', async () => {
        const c = await queued();
        await kit.setConfig(A, null);
        const res = await inbound(A.users.admin, { phone: c.phone, text: 'STOP' });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('NOT_MOCK_MODE');
        expect(await PlatformSuppression.countDocuments({})).toBe(0);
    });

    test('permissions: manager with followup yes; waiter, manager without it, anonymous and a tenant without the plan feature no', async () => {
        const c = await queued();
        const body = { phone: c.phone, text: 'STOP' };
        expect((await inbound(A.users.waiter, body)).status).toBe(403);
        expect((await inbound(mgrNoPerm, body)).status).toBe(403);
        expect([400, 401]).toContain((await ctx.api.anon().post('/followup/mock/inbound').send(body)).status);
        expect((await inbound(D.users.admin, body)).status).toBe(403);
        expect(await PlatformSuppression.countDocuments({})).toBe(0);
        expect((await inbound(mgr, body)).status).toBe(200);
    });

    test('tenant isolation: only the caller\'s rows are cancelled; with a restaurant-scoped STOP another restaurant is untouched', async () => {
        process.env.FOLLOWUP_STOP_REPLY_SCOPE = 'restaurant';
        const phone = kit.safePhone();
        const a = await kit.grantCustomer(A, { phone });
        const b = await kit.grantCustomer(B, { phone });
        const [ida] = await queue(api, A, await kit.makeOffer(A), [a]);
        const [idb] = await queue(api, B, await kit.makeOffer(B), [b]);
        const res = await inbound(A.users.admin, { phone, text: 'STOP' });
        expect(res.body).toMatchObject({ handled: true, scope: 'restaurant', cancelled: 1 });
        expect((await row(ida)).status).toBe('cancelled');
        expect((await row(idb)).status).toBe('pending');
        expect(await Suppression.countDocuments({ restaurant: B.restaurant._id })).toBe(0);
        expect(await run(B)).toMatchObject({ sent: 1 });
    });

    test('platform STOP: another restaurant keeps its rows queued but the worker skips them at send time', async () => {
        const phone = kit.safePhone();
        const a = await kit.grantCustomer(A, { phone });
        const b = await kit.grantCustomer(B, { phone });
        const [ida] = await queue(api, A, await kit.makeOffer(A), [a]);
        const [idb] = await queue(api, B, await kit.makeOffer(B), [b]);
        const res = await inbound(A.users.admin, { phone, text: 'STOP' });
        expect(res.body).toMatchObject({ scope: 'platform', cancelled: 1 });
        expect((await row(ida)).status).toBe('cancelled');
        expect((await row(idb)).status).toBe('pending');
        expect(await run(B)).toMatchObject({ processed: 1, skipped: 1, sent: 0 });
        expect(await row(idb)).toMatchObject({ status: 'skipped', skipReason: 'SUPPRESSED' });
    });

    test('a customer who opts in again can be sent to again (customer-originated grant lifts the STOP)', async () => {
        const c = await queued();
        await inbound(A.users.admin, { phone: c.phone, text: 'STOP' });
        await consent.recordConsent({ restaurant: A.restaurant._id, phone: c.phone, action: 'granted', source: 'profile' });
        const [again] = await queue(api, A, await kit.makeOffer(A, { title: 'After STOP' }), [c]);
        expect(await row(again)).toMatchObject({ status: 'pending', channel: 'mock' });
    });

    test('audit has the masked number only; no log or audit row holds the raw number', async () => {
        const c = await queued();
        logger.__records.length = 0;
        await inbound(A.users.admin, { phone: c.phone, text: 'STOP' });
        const rows = await TenantAudit.find({ restaurant: A.restaurant._id, action: 'followup.inbound_simulated' }).lean();
        expect(rows).toHaveLength(1);
        expect(rows[0].summary).toContain('******');
        for (const s of [JSON.stringify(rows), JSON.stringify(logger.__records)]) {
            expect(s).not.toContain(c.phone);
            expect(s).not.toContain(c.key);
        }
    });

    test('a customer with nothing queued is still suppressed and the response says 0 cancelled', async () => {
        const phone = kit.safePhone();
        const res = await inbound(A.users.admin, { phone, text: 'STOP' });
        expect(res.body).toMatchObject({ handled: true, cancelled: 0 });
        expect(await PlatformSuppression.countDocuments({ phoneHash: kit.hashOf(phone) })).toBe(1);
        expect(await Restaurant.countDocuments({ _id: A.restaurant._id })).toBe(1);
    });
});
