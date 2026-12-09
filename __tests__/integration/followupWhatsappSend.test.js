/**
 * Customer Follow-up slice 4: real sending through the restaurant's own WhatsApp connection. The provider
 * (utils/messaging/whatsapp.js) and the worker run against the in-process fake Graph API: success, permanent
 * and retryable failures, every send-time gate still applying, statuses in counts, tenant isolation.
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant } = require('./helpers/seed');
const kit = require('./helpers/followupWaKit');

const { req_, fake, phoneEnding, queue, row, run, setLimit, MessageOutbox, MessageUsage, Restaurant } = kit;
const FollowupVoucher = req_('models/followupVoucher');
const MessageTemplate = req_('models/messageTemplate');
const WhatsappConnection = req_('models/whatsappConnection');
const Suppression = req_('models/suppression');
const PlatformSuppression = req_('models/platformSuppression');
const FollowupConfig = req_('models/followupConfig');
const consent = req_('services/followupConsent');
const logger = req_('utils/logger');
const { formatCode } = req_('utils/followupVoucherCode');
const { BACKOFF_MS, MAX_ATTEMPTS } = req_('services/followupWorker');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
let A; let B;
const B_CREDS = { phoneNumberId: '2000300040', wabaId: '6660002222', accessToken: 'good-token-BBBB0001', appSecret: 'b-secret' };
const q = (offer, cs, t = A) => queue(api, t, offer, cs);
const sentTo = () => fake.state.sent.map((s) => s.to);
const clean = async () => {
    await MessageOutbox.deleteMany({}); await MessageUsage.deleteMany({}); await FollowupVoucher.deleteMany({});
    await Suppression.deleteMany({}); await PlatformSuppression.deleteMany({});
};

beforeAll(async () => {
    await fake.start();
    A = await seedTenant({ label: 'wsA' });
    B = await seedTenant({ label: 'wsB' });
    for (const t of [A, B]) { await kit.enable(t); await setLimit(t, 1000); }
});
afterAll(() => fake.stop());
beforeEach(async () => {
    kit.setClock(kit.at('12:00'));
    fake.reset();
    await clean();
    await WhatsappConnection.deleteMany({});
    await MessageTemplate.deleteMany({});
    await FollowupConfig.deleteMany({});
    await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { timezone: 'Asia/Kolkata', status: 'active' } });
    await kit.goLive(ctx, A);
});
afterEach(() => { kit.restoreClock(); jest.restoreAllMocks(); });

describe('queueing in whatsapp mode', () => {
    test('send queues pending rows on channel whatsapp, due now; no phone or body is stored', async () => {
        const offer = await kit.makeOffer(A);
        const c = await kit.grantCustomer(A);
        const res = await api(A.users.admin).post(`/followup/offers/${offer._id}/send`).send({ channel: 'mock', contactKeys: [c.key] });
        expect(res.status).toBe(200);
        expect(res.body.items[0].status).toBe('pending');
        const r = await row(res.body.items[0].outboxId);
        expect(r).toMatchObject({ channel: 'whatsapp', status: 'pending', attempts: 0, kind: 'send' });
        const raw = JSON.stringify(await MessageOutbox.collection.findOne({ _id: r._id }));
        expect(raw).not.toContain(c.phone);
        expect(raw).not.toMatch(/Hi Asha|Reply STOP/);
        // GET /outbox shows channel and the new provider status field
        const list = await api(A.users.admin).get('/followup/outbox');
        expect(list.body.items[0]).toMatchObject({ channel: 'whatsapp', status: 'pending', providerStatusAt: null });
    });
});

describe('worker + real provider', () => {
    test('success: Graph gets the approved template name, language en, positional params and the restaurant\'s token; row becomes sent with the wamid', async () => {
        const offer = await kit.makeOffer(A, { title: 'Free dessert', validTo: kit.ymd(30) });
        const c = await kit.grantCustomer(A, { name: 'Asha Rao' });
        const [id] = await q(offer, [c]);
        const out = await run(A);
        expect(out).toMatchObject({ processed: 1, sent: 1, failed: 0 });
        expect(fake.state.sent).toHaveLength(1);
        const s = fake.state.sent[0];
        const voucher = await FollowupVoucher.findOne({ restaurant: A.restaurant._id, offer: offer._id }).lean();
        expect(s.token).toBe(kit.TOKEN);
        expect(s.phoneNumberId).toBe(kit.PHONE_ID);
        expect(s.to).toBe(`91${c.phone}`);
        expect(s.body).toMatchObject({ messaging_product: 'whatsapp', type: 'template', template: { name: 'bd_offer_v1', language: { code: 'en' } } });
        const params = s.body.template.components[0].parameters.map((p) => p.text);
        // order of first appearance in the default offer text: name, restaurant, offer, code, valid_till
        expect(params).toEqual(['Asha', A.restaurant.name, 'Free dessert', formatCode(voucher.code), expect.stringMatching(/^\d{1,2} [A-Z][a-z]{2} \d{4}$/)]);
        const r = await row(id);
        expect(r).toMatchObject({ status: 'sent', providerMessageId: 'wamid.FAKE1', errorCode: '', costUnits: 0 });
        expect(r.sentAt).toBeTruthy();
        // counted against the daily cap and the monthly quota like any provider send
        expect((await MessageUsage.findOne({ restaurant: A.restaurant._id, day: kit.ymd(0) }).lean()).providerSent).toBe(1);
    });

    test('a customised approved template sends its own text order', async () => {
        await api(A.users.admin).put('/followup/templates/offer').send({ body: 'Hello {name}, use {code} at {restaurant} for {offer}. Reply STOP to opt out.' });
        await kit.approve(ctx, A, ['offer']);
        const offer = await kit.makeOffer(A, { title: 'Two for one' });
        const c = await kit.grantCustomer(A, { name: 'Ravi' });
        await q(offer, [c]);
        await run(A);
        const s = fake.state.sent[0];
        expect(s.body.template.name).toBe('bd_offer_v2');
        const voucher = await FollowupVoucher.findOne({ restaurant: A.restaurant._id }).lean();
        expect(s.body.template.components[0].parameters.map((p) => p.text)).toEqual(['Ravi', formatCode(voucher.code), A.restaurant.name, 'Two for one']);
    });

    test('permanent failures: invalid number and template not approved fail at once with a mapped code, nothing reserved is kept', async () => {
        const offer = await kit.makeOffer(A);
        const bad = await kit.grantCustomer(A, { phone: phoneEnding('0001') });
        const tpl = await kit.grantCustomer(A, { phone: phoneEnding('0004') });
        const [i1, i2] = await q(offer, [bad, tpl]);
        const out = await run(A);
        expect(out).toMatchObject({ processed: 2, failed: 2, sent: 0, retrying: 0 });
        expect(await row(i1)).toMatchObject({ status: 'failed', errorCode: 'INVALID_RECIPIENT', attempts: 1 });
        expect(await row(i2)).toMatchObject({ status: 'failed', errorCode: 'TEMPLATE_NOT_APPROVED', attempts: 1 });
        expect((await MessageUsage.findOne({ restaurant: A.restaurant._id, day: kit.ymd(0) }).lean()).providerSent).toBe(0);
        // the connection is fine: other messages still go
        expect((await WhatsappConnection.findOne({ restaurant: A.restaurant._id }).lean()).status).toBe('connected');
    });

    test('retryable failures (rate limit, HTTP 500) go back to pending with the backoff, and fail after the last attempt', async () => {
        const offer = await kit.makeOffer(A);
        const lim = await kit.grantCustomer(A, { phone: phoneEnding('0002') });
        const boom = await kit.grantCustomer(A, { phone: phoneEnding('0003') });
        const [i1, i2] = await q(offer, [lim, boom]);
        const t0 = Date.now();
        expect(await run(A)).toMatchObject({ processed: 2, retrying: 2, sent: 0, failed: 0 });
        expect(await row(i1)).toMatchObject({ status: 'pending', attempts: 1, errorCode: 'WHATSAPP_RATE_LIMITED' });
        expect(await row(i2)).toMatchObject({ status: 'pending', attempts: 1, errorCode: 'WHATSAPP_UNAVAILABLE' });
        expect(new Date((await row(i1)).nextAttemptAt).getTime()).toBeGreaterThanOrEqual(t0 + BACKOFF_MS[0] - 1000);
        // not due yet
        expect((await run(A)).processed).toBe(0);
        for (let n = 1; n < MAX_ATTEMPTS; n += 1) {
            kit.setClock(new Date(kit.at('12:00').getTime() + 24 * 3600 * 1000 * n));
            await run(A);
        }
        expect(await row(i1)).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS, errorCode: 'WHATSAPP_RATE_LIMITED' });
    });

    test('token rejected at send time: the row fails, the connection turns to error, later rows are skipped WHATSAPP_NOT_READY', async () => {
        const offer = await kit.makeOffer(A);
        const expired = await kit.grantCustomer(A, { phone: phoneEnding('0005') });
        const [i1] = await q(offer, [expired]);
        expect(await run(A)).toMatchObject({ failed: 1 });
        expect(await row(i1)).toMatchObject({ status: 'failed', errorCode: 'WHATSAPP_AUTH_FAILED' });
        const conn = await WhatsappConnection.findOne({ restaurant: A.restaurant._id }).lean();
        expect(conn.status).toBe('error');
        const ok = await kit.grantCustomer(A);
        const [i2] = await q(offer, [ok]);
        fake.state.sent.length = 0;
        expect(await run(A)).toMatchObject({ skipped: 1, sent: 0 });
        expect(await row(i2)).toMatchObject({ status: 'skipped', skipReason: 'WHATSAPP_NOT_READY' });
        expect(fake.state.sent).toHaveLength(0);
    });

    test('connection removed or a template no longer approved after queueing: skipped WHATSAPP_NOT_READY, nothing is sent', async () => {
        const offer = await kit.makeOffer(A);
        const c1 = await kit.grantCustomer(A); const c2 = await kit.grantCustomer(A);
        const [i1] = await q(offer, [c1]);
        await MessageTemplate.updateOne({ restaurant: A.restaurant._id, key: 'offer' }, { $set: { metaStatus: 'paused' } });
        expect(await run(A)).toMatchObject({ skipped: 1 });
        expect(await row(i1)).toMatchObject({ status: 'skipped', skipReason: 'WHATSAPP_NOT_READY' });
        await MessageTemplate.updateOne({ restaurant: A.restaurant._id, key: 'offer' }, { $set: { metaStatus: 'approved' } });
        const [i2] = await q(offer, [c2]);
        await WhatsappConnection.deleteOne({ restaurant: A.restaurant._id });
        expect(await run(A)).toMatchObject({ skipped: 1 });
        expect(await row(i2)).toMatchObject({ status: 'skipped', skipReason: 'WHATSAPP_NOT_READY' });
        expect(fake.state.sent).toHaveLength(0);
    });

    test('mode switched away after queueing: skipped MODE_CHANGED', async () => {
        const offer = await kit.makeOffer(A);
        const [i1] = await q(offer, [await kit.grantCustomer(A)]);
        await FollowupConfig.updateOne({ restaurant: A.restaurant._id }, { $set: { mode: 'whatsapp_link' } });
        await run(A);
        expect(await row(i1)).toMatchObject({ status: 'skipped', skipReason: 'MODE_CHANGED' });
        expect(fake.state.sent).toHaveLength(0);
    });

    test('send-time gates still apply: STOP and withdrawn consent skip the row, only the consented customer is messaged', async () => {
        const offer = await kit.makeOffer(A);
        const stop = await kit.grantCustomer(A); const noC = await kit.grantCustomer(A); const live = await kit.grantCustomer(A);
        const [iStop, iNo, iLive] = await q(offer, [stop, noC, live]);
        await consent.recordConsent({ restaurant: A.restaurant._id, phone: noC.phone, action: 'withdrawn', source: 'staff_entry', enteredBy: A.users.admin._id, restaurantName: 'Cafe' });
        await consent.handleStop({ phone: stop.phone, restaurant: A.restaurant._id });
        const out = await run(A);
        expect(out).toMatchObject({ processed: 3, sent: 1, skipped: 2 });
        expect(await row(iStop)).toMatchObject({ status: 'skipped', skipReason: 'SUPPRESSED' });
        expect((await row(iNo)).status).toBe('skipped');
        expect((await row(iLive)).status).toBe('sent');
        expect(sentTo()).toEqual([`91${live.phone}`]);
    });

    test('quiet hours reschedule (never fail, nothing sent); the monthly plan quota skips the rest', async () => {
        const offer = await kit.makeOffer(A);
        const c = await kit.grantCustomer(A);
        const [id] = await q(offer, [c]);
        kit.setClock(kit.at('23:00'));
        expect(await run(A)).toMatchObject({ rescheduled: 1, sent: 0 });
        expect(await row(id)).toMatchObject({ status: 'pending' });
        expect(fake.state.sent).toHaveLength(0);
        kit.setClock(kit.at('12:00'));
        await setLimit(A, 1);
        const c2 = await kit.grantCustomer(A); const c3 = await kit.grantCustomer(A);
        const ids = await q(offer, [c2, c3]);
        const out = await run(A, new Date(Date.now() + 24 * 3600 * 1000));
        expect(out.sent).toBe(1);
        expect(out.skipped).toBe(2);
        expect(fake.state.sent).toHaveLength(1);
        await setLimit(A, 1000);
        expect(ids).toHaveLength(2);
    });

    test('no token, phone number or message text reaches any log record', async () => {
        const offer = await kit.makeOffer(A);
        const c = await kit.grantCustomer(A, { name: 'Zed Person' });
        const bad = await kit.grantCustomer(A, { phone: phoneEnding('0001') });
        await q(offer, [c, bad]);
        await run(A);
        const logs = JSON.stringify(logger.__records);
        expect(logs).not.toContain(kit.TOKEN);
        expect(logs).not.toContain(kit.APP_SECRET);
        expect(logs).not.toContain(c.phone);
        expect(logs).not.toContain(bad.phone);
        expect(logs).not.toMatch(/Zed|Reply STOP/);
        expect(logs).toContain('followup.whatsapp.send');
    });
});

describe('statuses in counts and the list', () => {
    test('delivered and read count as sent in offer counts and stats', async () => {
        const offer = await kit.makeOffer(A);
        const cs = [await kit.grantCustomer(A), await kit.grantCustomer(A), await kit.grantCustomer(A)];
        const ids = await q(offer, cs);
        await run(A);
        await MessageOutbox.updateOne({ _id: ids[1] }, { $set: { status: 'delivered' } });
        await MessageOutbox.updateOne({ _id: ids[2] }, { $set: { status: 'read', providerStatusAt: new Date() } });
        const stats = (await api(A.users.admin).get(`/followup/offers/${offer._id}/stats`)).body.stats;
        expect(stats.sent).toBe(3);
        const list = (await api(A.users.admin).get('/followup/offers')).body.offers.find((o) => o.id === String(offer._id));
        expect(list.counts.sent).toBe(3);
        const out = (await api(A.users.admin).get('/followup/outbox?status=read')).body.items;
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ status: 'read', providerStatusAt: expect.any(String) });
    });
});

describe('tenant isolation', () => {
    test('each restaurant sends with its OWN phone number id and token', async () => {
        await kit.goLive(ctx, B, B_CREDS);
        const offer = await kit.makeOffer(A);
        const offerB = await kit.makeOffer(B);
        const ca = await kit.grantCustomer(A); const cb = await kit.grantCustomer(B);
        await q(offer, [ca], A);
        await q(offerB, [cb], B);
        await kit.worker.processDue({ now: new Date(Date.now()) });
        const byTo = Object.fromEntries(fake.state.sent.map((s) => [s.to, s]));
        expect(byTo[`91${ca.phone}`]).toMatchObject({ token: kit.TOKEN, phoneNumberId: kit.PHONE_ID });
        expect(byTo[`91${cb.phone}`]).toMatchObject({ token: B_CREDS.accessToken, phoneNumberId: B_CREDS.phoneNumberId });
    });

    test('B has no connection: A\'s approved templates and token never send B\'s rows (B cannot even enter whatsapp mode)', async () => {
        const r = await api(B.users.admin).put('/followup/config').send({ mode: 'whatsapp' });
        expect(r.status).toBe(409);
        // force the mode and queue: the worker still refuses because B itself has no connection
        await FollowupConfig.updateOne({ restaurant: B.restaurant._id, key: 'main' }, { $set: { mode: 'whatsapp' } }, { upsert: true });
        const offerB = await kit.makeOffer(B);
        const cb = await kit.grantCustomer(B);
        const [id] = await q(offerB, [cb], B);
        await kit.worker.processDue({ now: new Date(Date.now()) });
        expect(await row(id)).toMatchObject({ status: 'skipped', skipReason: 'WHATSAPP_NOT_READY' });
        expect(fake.state.sent).toHaveLength(0);
        await FollowupConfig.deleteMany({ restaurant: B.restaurant._id });
    });
});
