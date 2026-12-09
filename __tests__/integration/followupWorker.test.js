/**
 * Customer Follow-up slice 2: mock mode queueing and the outbox worker (services/followupWorker.js).
 * Every gate is checked again at SEND time, retries follow the backoff table, workers never double send,
 * and nothing stores or logs a phone number or a message body.
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant } = require('./helpers/seed');
const kit = require('./helpers/followupWorkerKit');

const { req_, phoneEnding, mockMode, setLimit, queue, row, monthSent, run, worker, MessageOutbox, MessageUsage, Restaurant } = kit;
const FollowupOffer = req_('models/followupOffer');
const FollowupVoucher = req_('models/followupVoucher');
const ConsentState = req_('models/consentState');
const Suppression = req_('models/suppression');
const PlatformSuppression = req_('models/platformSuppression');
const consent = req_('services/followupConsent');
const mock = req_('utils/messaging/mock');
const logger = req_('utils/logger');
const { formatCode } = req_('utils/followupVoucherCode');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
const MIN = 60 * 1000;
let A; let B;
const q = (offer, cs, t = A) => queue(api, t, offer, cs);
const one = async (offer, over, t = A) => { const c = await kit.grantCustomer(t, over); const [id] = await q(offer, [c], t); return { ...c, id }; };
const period = () => kit.ymd(0).slice(0, 7);
const clean = async () => {
    await MessageOutbox.deleteMany({});
    await MessageUsage.deleteMany({});
    await FollowupVoucher.deleteMany({});
    await Suppression.deleteMany({});
    await PlatformSuppression.deleteMany({});
};

beforeAll(async () => {
    A = await seedTenant({ label: 'fwA' });
    B = await seedTenant({ label: 'fwB' });
    for (const t of [A, B]) { await kit.enable(t); await setLimit(t, 1000); }
});
beforeEach(async () => {
    kit.setClock(kit.at('12:00'));
    await clean();
    await mockMode(A);
    await mockMode(B);
    await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { timezone: 'Asia/Kolkata', status: 'active' } });
    mock._reset();
});
afterEach(() => { kit.restoreClock(); jest.restoreAllMocks(); });

describe('mode switch and queueing', () => {
    test('PUT /config accepts mock, rejects unknown modes, and the choice is stored', async () => {
        await kit.setConfig(A, null);
        let res = await api(A.users.admin).put('/followup/config').send({ mode: 'mock' });
        expect(res.status).toBe(200);
        expect(res.body.config.mode).toBe('mock');
        expect((await api(A.users.admin).get('/followup/config')).body.config.mode).toBe('mock');
        for (const mode of ['sms', 'whatsappx', '', 5, null]) {
            res = await api(A.users.admin).put('/followup/config').send({ mode });
            expect([mode, res.status, res.body.code]).toEqual([mode, 400, 'CONFIG_INVALID']);
        }
        // 'whatsapp' (real sending) is a valid mode since slice 4, but needs a connected account and approved templates
        res = await api(A.users.admin).put('/followup/config').send({ mode: 'whatsapp' });
        expect([res.status, res.body.code]).toEqual([409, 'WHATSAPP_NOT_READY']);
        res = await api(A.users.admin).put('/followup/config').send({ mode: 'whatsapp_link' });
        expect(res.body.config.mode).toBe('whatsapp_link');
        // a partial update keeps the chosen mode
        await api(A.users.admin).put('/followup/config').send({ mode: 'mock' });
        expect((await api(A.users.admin).put('/followup/config').send({ dailyCap: 20 })).body.config).toMatchObject({ mode: 'mock', dailyCap: 20 });
    });

    test('in mock mode send queues pending rows on channel mock, due now, with a voucher; no phone or body is stored', async () => {
        const offer = await kit.makeOffer(A);
        const c = await kit.grantCustomer(A);
        const res = await api(A.users.admin).post(`/followup/offers/${offer._id}/send`).send({ channel: 'whatsapp_link', contactKeys: [c.key] });
        expect(res.status).toBe(200);
        expect(res.body.items[0]).toMatchObject({ key: c.key, status: 'pending' });
        const r = await row(res.body.items[0].outboxId);
        expect(r).toMatchObject({ channel: 'mock', status: 'pending', attempts: 0, kind: 'send' });
        expect(new Date(r.nextAttemptAt).getTime()).toBeLessThanOrEqual(Date.now());
        expect(await FollowupVoucher.countDocuments({ restaurant: A.restaurant._id, offer: offer._id })).toBe(1);
        const raw = JSON.stringify(await MessageOutbox.collection.findOne({ _id: r._id }));
        expect(raw).not.toContain(c.phone);
        expect(Object.keys(r).filter((k) => /^(phone|phoneKey|body|text|message)$/i.test(k))).toEqual([]);
        // the same one-per-customer rule: a second send is already_sent
        const again = await api(A.users.admin).post(`/followup/offers/${offer._id}/send`).send({ channel: 'mock', contactKeys: [c.key] });
        expect(again.body.counts.already_sent).toBe(1);
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id })).toBe(1);
    });

    test('mock mode keeps the consent gates at queue time and wa.me mode still queues ready rows', async () => {
        const offer = await kit.makeOffer(A);
        const stranger = { key: kit.hashOf(kit.phone()) };
        const res = await api(A.users.admin).post(`/followup/offers/${offer._id}/send`).send({ channel: 'mock', contactKeys: [stranger.key] });
        expect(res.body.queued).toBe(0);
        await kit.setConfig(A, null);
        const c = await kit.grantCustomer(A);
        const [id] = await q(offer, [c]);
        expect(await row(id)).toMatchObject({ channel: 'whatsapp_link', status: 'ready' });
    });

    test('outside the quiet hours the row is queued for the next opening, not failed; reminders queue as mock too', async () => {
        await mockMode(A, { perContactPerDay: 3 });
        kit.setClock(kit.at('22:00'));
        const offer = await kit.makeOffer(A);
        const { id } = await one(offer);
        const r = await row(id);
        expect(r.status).toBe('pending');
        expect(new Date(r.nextAttemptAt).toISOString()).toBe(kit.at('09:00', { plusDays: 1 }).toISOString());
        expect(await run(A)).toMatchObject({ processed: 0 });          // not due yet
        kit.setClock(kit.at('09:00', { plusDays: 1 }));
        expect(await run(A)).toMatchObject({ processed: 1, sent: 1 });
        // reminder: only after the first message went out, and it is queued on the mock channel
        const rem = await api(A.users.admin).post(`/followup/offers/${offer._id}/remind`).send({ channel: 'mock', allMatching: true });
        expect(rem.status).toBe(200);
        expect(rem.body.queued).toBe(1);
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, kind: 'reminder', channel: 'mock', status: 'pending' })).toBe(1);
    });
});

describe('the worker: happy path', () => {
    test('queue -> worker -> sent, with mock id and cost, a quota unit and a daily unit used; no raw phone or body anywhere', async () => {
        const offer = await kit.makeOffer(A, { title: 'Free kulfi' });
        const c = await kit.grantCustomer(A, { name: 'Asha Rao' });
        const [id] = await q(offer, [c]);
        logger.__records.length = 0;
        const sendSpy = jest.spyOn(mock, 'send');
        const r = await run(A);
        expect(r).toEqual({ processed: 1, sent: 1, retrying: 0, failed: 0, skipped: 0, rescheduled: 0 });
        const done = await row(id);
        expect(done).toMatchObject({ status: 'sent', attempts: 0, costUnits: 1, errorCode: '', claimedUntil: null });
        expect(done.providerMessageId).toMatch(/^mock_/);
        expect(new Date(done.sentAt).getTime()).toBeLessThanOrEqual(Date.now());
        expect(await monthSent(A, period())).toBe(1);
        expect((await MessageUsage.findOne({ restaurant: A.restaurant._id, day: kit.ymd(0) }).lean()).providerSent).toBe(1);
        // the provider got the real number and the rendered text (so the body is built at send time) ...
        const arg = sendSpy.mock.calls[0][0];
        expect(arg.to).toBe(`+91${c.phone}`);
        expect(arg.text).toContain('Free kulfi');
        expect(arg.text).toContain('Asha');
        expect(arg.text).toContain(formatCode((await FollowupVoucher.findOne({ restaurant: A.restaurant._id }).lean()).code));
        // ... but neither the outbox nor the log keeps them
        const stored = JSON.stringify(await MessageOutbox.collection.find({}).toArray());
        const logs = JSON.stringify(logger.__records);
        for (const secret of [c.phone, 'Free kulfi', 'Reply STOP']) { expect(stored).not.toContain(secret); expect(logs).not.toContain(secret); }
        expect(logs).toContain('followup.mock.send');
        expect(logs).toContain('******');
        // a second run has nothing to do
        expect((await run(A)).processed).toBe(0);
    });

    test('a row that is not yet due is left alone, and wa.me rows are never touched by the worker', async () => {
        const offer = await kit.makeOffer(A);
        const { id } = await one(offer);
        await MessageOutbox.updateOne({ _id: id }, { $set: { nextAttemptAt: new Date(Date.now() + 5 * MIN) } });
        expect((await run(A)).processed).toBe(0);
        await kit.setConfig(A, null);
        const c = await kit.grantCustomer(A);
        const [wid] = await q(await kit.makeOffer(A, { title: 'Other' }), [c]);
        expect((await worker.processDue({ now: new Date(Date.now() + 600 * MIN), restaurantId: A.restaurant._id })).processed).toBe(1); // only the mock row, now due, is MODE_CHANGED
        expect((await row(wid)).status).toBe('ready');
    });
});

describe('every gate is re-checked at send time', () => {
    const expectSkipped = async (id, reason) => {
        const r = await row(id);
        expect([r.status, r.skipReason]).toEqual(['skipped', reason]);
        expect(r.claimedUntil).toBeNull();
        expect(r.providerMessageId || '').toBe('');
    };
    const sendSpy = () => jest.spyOn(mock, 'send');

    test('consent withdrawn after queueing', async () => {
        const offer = await kit.makeOffer(A);
        const c = await one(offer);
        await ConsentState.updateMany({ restaurant: A.restaurant._id, phoneHash: c.key }, { $set: { status: 'withdrawn' } });
        const spy = sendSpy();
        expect(await run(A)).toMatchObject({ processed: 1, skipped: 1, sent: 0 });
        await expectSkipped(c.id, 'NO_CONSENT');
        expect(spy).not.toHaveBeenCalled();
        expect(await monthSent(A, period())).toBe(0);
    });

    test('a restaurant STOP, a withdrawal in the profile and a platform STOP after queueing', async () => {
        const offer = await kit.makeOffer(A);
        const local = await one(offer);
        const withdrawn = await one(offer);
        const platform = await one(offer);
        await Suppression.create({ restaurant: A.restaurant._id, phoneHash: local.key, reason: 'stop', source: 'stop_reply' });
        await consent.recordConsent({ restaurant: A.restaurant._id, phone: withdrawn.phone, action: 'withdrawn', source: 'profile' });
        await PlatformSuppression.create({ phoneHash: platform.key, reason: 'stop', source: 'stop_reply' });
        const spy = sendSpy();
        expect(await run(A)).toMatchObject({ processed: 3, skipped: 3 });
        for (const c of [local, withdrawn, platform]) await expectSkipped(c.id, 'SUPPRESSED');
        expect(spy).not.toHaveBeenCalled();
    });

    test.each([
        ['suspended restaurant', () => ({ status: 'suspended' }), 'RESTAURANT_INACTIVE'],
        ['cancelled restaurant', () => ({ status: 'cancelled' }), 'RESTAURANT_INACTIVE'],
        ['trial locked', () => ({ status: 'trial', 'subscription.trialEndDate': new Date(Date.now() - 30 * 86400000), 'subscription.status': 'trial', 'subscription.lastChargedAt': null }), 'TRIAL_LOCKED'],
        ['trial read-only', () => ({ status: 'trial', 'subscription.trialEndDate': new Date(Date.now() - 1 * 86400000), 'subscription.status': 'trial', 'subscription.lastChargedAt': null }), 'TRIAL_READ_ONLY'],
        ['plan without the feature', () => ({ 'subscription.features.customerFollowup': false }), 'FEATURE_OFF'],
    ])('%s', async (_label, patch, reason) => {
        const offer = await kit.makeOffer(A);
        const c = await one(offer);
        const before = await Restaurant.findById(A.restaurant._id).lean();
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: patch() });
        const spy = sendSpy();
        try {
            expect(await run(A)).toMatchObject({ processed: 1, skipped: 1, sent: 0 });
        } finally {
            await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: {
                status: before.status, 'subscription.features.customerFollowup': true, 'subscription.status': before.subscription.status,
                'subscription.trialEndDate': before.subscription.trialEndDate || null, 'subscription.lastChargedAt': before.subscription.lastChargedAt || null,
            } });
        }
        await expectSkipped(c.id, reason);
        expect(spy).not.toHaveBeenCalled();
    });

    test('offer paused or expired, voucher redeemed, mode switched back to wa.me', async () => {
        const o1 = await kit.makeOffer(A, { title: 'P' });
        const o2 = await kit.makeOffer(A, { title: 'E' });
        const o3 = await kit.makeOffer(A, { title: 'R' });
        const o4 = await kit.makeOffer(A, { title: 'M' });
        const paused = await one(o1);
        const expired = await one(o2);
        const redeemed = await one(o3);
        const modeSwitched = await one(o4);
        await FollowupOffer.updateOne({ _id: o1._id }, { $set: { status: 'paused' } });
        await FollowupOffer.updateOne({ _id: o2._id }, { $set: { validTo: kit.ymd(-1), validFrom: kit.ymd(-5) } });
        await FollowupVoucher.updateOne({ restaurant: A.restaurant._id, offer: o3._id }, { $set: { status: 'redeemed' } });
        const others = [paused.id, expired.id, redeemed.id];
        await MessageOutbox.updateMany({ _id: { $in: others } }, { $set: { nextAttemptAt: new Date(Date.now() + 99 * MIN) } });
        await kit.setConfig(A, null);
        const spy = sendSpy();
        expect(await run(A)).toMatchObject({ processed: 1, skipped: 1 });
        await expectSkipped(modeSwitched.id, 'MODE_CHANGED');
        await mockMode(A);
        await MessageOutbox.updateMany({ _id: { $in: others } }, { $set: { nextAttemptAt: new Date(Date.now() - MIN) } });
        expect(await run(A)).toMatchObject({ processed: 3, skipped: 3 });
        await expectSkipped(paused.id, 'OFFER_INACTIVE');
        await expectSkipped(expired.id, 'OFFER_INACTIVE');
        await expectSkipped(redeemed.id, 'VOUCHER_CLOSED');
        expect(spy).not.toHaveBeenCalled();
    });

    test('quiet hours: a due row is rescheduled to the next opening (not failed, attempts untouched) and then sent', async () => {
        const offer = await kit.makeOffer(A);
        const c = await one(offer);
        kit.setClock(kit.at('21:30'));
        expect(await run(A)).toMatchObject({ processed: 1, rescheduled: 1, sent: 0, failed: 0, skipped: 0 });
        const r = await row(c.id);
        expect(r).toMatchObject({ status: 'pending', attempts: 0, claimedUntil: null });
        expect(new Date(r.nextAttemptAt).toISOString()).toBe(kit.at('09:00', { plusDays: 1 }).toISOString());
        kit.setClock(kit.at('09:00', { plusDays: 1 }));
        expect(await run(A)).toMatchObject({ processed: 1, sent: 1 });
    });

    test('a narrowed window is honoured at send time', async () => {
        await mockMode(A, { quietStart: '10:00', quietEnd: '18:00' });
        const offer = await kit.makeOffer(A);
        const c = await one(offer);
        kit.setClock(kit.at('19:00'));
        expect(await run(A)).toMatchObject({ rescheduled: 1, sent: 0 });
        expect(new Date((await row(c.id)).nextAttemptAt).toISOString()).toBe(kit.at('10:00', { plusDays: 1 }).toISOString());
    });

    test('quiet hours use the restaurant timezone', async () => {
        const tz = 'America/New_York';
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { timezone: tz } });
        const offer = await kit.makeOffer(A, { validFrom: kit.ymd(-3, tz), validTo: kit.ymd(30, tz) });
        kit.setClock(kit.at('12:00', { tz }));
        const c = await one(offer);
        kit.setClock(kit.at('06:00', { tz, plusDays: 1 }));
        expect(await run(A)).toMatchObject({ rescheduled: 1, sent: 0 });
        kit.setClock(kit.at('10:00', { tz, plusDays: 1 }));
        expect(await run(A)).toMatchObject({ sent: 1 });
        expect((await row(c.id)).status).toBe('sent');
    });

    test('per-contact caps (day and month) count earlier provider sends and skip the row', async () => {
        const o1 = await kit.makeOffer(A, { title: 'One' });
        const o2 = await kit.makeOffer(A, { title: 'Two' });
        const c = await kit.grantCustomer(A);
        const [a] = await q(o1, [c]);
        const [b] = await q(o2, [c]);
        expect(await run(A)).toMatchObject({ processed: 2, sent: 1, skipped: 1 });
        const rows = [await row(a), await row(b)];
        expect(rows.map((r) => r.status).sort()).toEqual(['sent', 'skipped']);
        expect(rows.find((r) => r.status === 'skipped').skipReason).toBe('CONTACT_CAP_DAY');
        // month cap with a roomy day cap
        await clean();
        await mockMode(A, { perContactPerDay: 3, perContactPerMonth: 2 });
        const offers = [];
        for (const t of ['M1', 'M2', 'M3']) offers.push(await kit.makeOffer(A, { title: t }));
        const cc = await kit.grantCustomer(A);
        for (const o of offers) await q(o, [cc]);
        expect(await run(A)).toMatchObject({ processed: 3, sent: 2, skipped: 1 });
        expect((await MessageOutbox.findOne({ status: 'skipped' }).lean()).skipReason).toBe('CONTACT_CAP_MONTH');
    });

    test('the restaurant daily cap is shared by wa.me opens and provider sends', async () => {
        await mockMode(A, { dailyCap: 2 });
        const offer = await kit.makeOffer(A);
        const cs = [await kit.grantCustomer(A), await kit.grantCustomer(A), await kit.grantCustomer(A)];
        await q(offer, cs);
        expect(await run(A)).toMatchObject({ processed: 3, sent: 2, skipped: 1 });
        expect((await MessageOutbox.findOne({ status: 'skipped' }).lean()).skipReason).toBe('DAILY_CAP');
        expect((await MessageUsage.findOne({ restaurant: A.restaurant._id, day: kit.ymd(0) }).lean()).providerSent).toBe(2);
        // a wa.me open already used a unit of the same day
        await clean();
        await MessageUsage.create({ restaurant: A.restaurant._id, day: kit.ymd(0), waLinkOpened: 1 });
        const o2 = await kit.makeOffer(A, { title: 'Again' });
        await q(o2, [await kit.grantCustomer(A), await kit.grantCustomer(A)]);
        expect(await run(A)).toMatchObject({ sent: 1, skipped: 1 });
    });
});

describe('retries, failures and quota release', () => {
    test('a retryable failure backs off 1m, 5m, 30m, 2h and the fifth failure is final; the quota is never kept', async () => {
        const offer = await kit.makeOffer(A);
        const c = await one(offer, { phone: phoneEnding('0000') });
        const t0 = Date.now();
        const steps = [[0, 1 * MIN], [1 * MIN, 5 * MIN], [6 * MIN, 30 * MIN], [36 * MIN, 120 * MIN]];
        for (let i = 0; i < steps.length; i++) {
            const [at, wait] = steps[i];
            const r = await run(A, new Date(t0 + at));
            expect(r).toMatchObject({ processed: 1, retrying: 1, sent: 0, failed: 0 });
            const d = await row(c.id);
            expect(d).toMatchObject({ status: 'pending', attempts: i + 1, errorCode: 'MOCK_TEMPORARY_FAILURE', claimedUntil: null });
            expect(new Date(d.nextAttemptAt).getTime()).toBe(t0 + at + wait);
            // not due one second early
            expect((await run(A, new Date(t0 + at + wait - 1000))).processed).toBe(0);
            expect(await monthSent(A, period())).toBe(0);
        }
        const last = await run(A, new Date(t0 + 156 * MIN));
        expect(last).toMatchObject({ processed: 1, failed: 1, retrying: 0 });
        expect(await row(c.id)).toMatchObject({ status: 'failed', attempts: 5, errorCode: 'MOCK_TEMPORARY_FAILURE', costUnits: 0 });
        expect(await monthSent(A, period())).toBe(0);
        expect((await MessageUsage.findOne({ restaurant: A.restaurant._id, day: kit.ymd(0) }).lean()).providerSent).toBe(0);
        expect((await run(A, new Date(t0 + 99999 * MIN))).processed).toBe(0);
    });

    test('a transient failure that recovers is sent on the retry, counted once', async () => {
        const offer = await kit.makeOffer(A);
        const c = await one(offer);
        const spy = jest.spyOn(mock, 'send').mockImplementationOnce(async () => ({ ok: false, retryable: true, errorCode: 'MOCK_TEMPORARY_FAILURE', costUnits: 0 }));
        expect(await run(A)).toMatchObject({ retrying: 1 });
        expect(await monthSent(A, period())).toBe(0);
        expect(await run(A, new Date(Date.now() + 2 * MIN))).toMatchObject({ sent: 1 });
        expect(await row(c.id)).toMatchObject({ status: 'sent', attempts: 1 });
        expect(await monthSent(A, period())).toBe(1);
        expect(spy).toHaveBeenCalledTimes(2);
    });

    test('a permanent failure is final at once and releases the quota unit', async () => {
        const offer = await kit.makeOffer(A);
        const bad = await one(offer, { phone: phoneEnding('0001') });
        const good = await one(offer);
        expect(await run(A)).toMatchObject({ processed: 2, failed: 1, sent: 1 });
        expect(await row(bad.id)).toMatchObject({ status: 'failed', attempts: 1, errorCode: 'MOCK_INVALID_NUMBER' });
        expect((await row(good.id)).status).toBe('sent');
        expect(await monthSent(A, period())).toBe(1);   // only the good one holds a unit
        expect((await run(A, new Date(Date.now() + 999 * MIN))).processed).toBe(0);
    });

    test('a provider that throws is treated as a retryable failure', async () => {
        const offer = await kit.makeOffer(A);
        const c = await one(offer);
        jest.spyOn(mock, 'send').mockRejectedValueOnce(new Error('boom'));
        expect(await run(A)).toMatchObject({ retrying: 1 });
        expect(await row(c.id)).toMatchObject({ status: 'pending', errorCode: 'PROVIDER_EXCEPTION' });
        expect(await monthSent(A, period())).toBe(0);
    });
});

describe('claims: races and stale leases', () => {
    test('two workers racing the same rows send each exactly once', async () => {
        await mockMode(A, { perContactPerDay: 3 });
        const offer = await kit.makeOffer(A);
        const cs = [];
        for (let i = 0; i < 6; i++) cs.push(await kit.grantCustomer(A));
        await q(offer, cs);
        const spy = jest.spyOn(mock, 'send');
        const results = await Promise.all([run(A), run(A), worker.processDue({ now: new Date(Date.now()) })]);
        expect(results.reduce((n, r) => n + r.sent, 0)).toBe(6);
        expect(results.reduce((n, r) => n + r.processed, 0)).toBe(6);
        expect(spy).toHaveBeenCalledTimes(6);
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, status: 'sent' })).toBe(6);
        expect(await monthSent(A, period())).toBe(6);
    });

    test('a stale claim (lease over) is picked up again; a live lease is not', async () => {
        const offer = await kit.makeOffer(A);
        const live = await one(offer);
        const stale = await one(offer);
        await MessageOutbox.updateOne({ _id: live.id }, { $set: { status: 'claimed', claimedUntil: new Date(Date.now() + 90 * 1000) } });
        await MessageOutbox.updateOne({ _id: stale.id }, { $set: { status: 'claimed', claimedUntil: new Date(Date.now() - 1000) } });
        expect(await run(A)).toMatchObject({ processed: 1, sent: 1 });
        expect((await row(stale.id)).status).toBe('sent');
        expect((await row(live.id)).status).toBe('claimed');
        // once its lease ends it is re-claimable too
        expect(await run(A, new Date(Date.now() + 3 * MIN))).toMatchObject({ processed: 1, sent: 1 });
        expect((await row(live.id)).status).toBe('sent');
    });

    test('a claim holds a 2-minute lease while the row is being sent', async () => {
        const offer = await kit.makeOffer(A);
        const c = await one(offer);
        let seen = null;
        jest.spyOn(mock, 'send').mockImplementationOnce(async () => {
            seen = await row(c.id);
            return { ok: true, status: 'sent', providerMessageId: 'mock_x', retryable: false, errorCode: '', costUnits: 1 };
        });
        const now = new Date(Date.now());
        await worker.processDue({ now, restaurantId: A.restaurant._id });
        expect(seen.status).toBe('claimed');
        expect(new Date(seen.claimedUntil).getTime()).toBe(now.getTime() + 2 * MIN);
    });

    test('after a crash the same idempotency key goes to the provider again, so it cannot double send', async () => {
        const offer = await kit.makeOffer(A);
        const c = await one(offer);
        const spy = jest.spyOn(mock, 'send');
        await run(A);
        const first = (await row(c.id)).providerMessageId;
        // simulate "sent, but the database write was lost": back to a stale claim
        await MessageOutbox.updateOne({ _id: c.id }, { $set: { status: 'claimed', claimedUntil: new Date(Date.now() - 1000), providerMessageId: '', sentAt: null } });
        await run(A);
        expect((await row(c.id)).providerMessageId).toBe(first);
        expect(spy.mock.calls[0][0].idempotencyKey).toBe(spy.mock.calls[1][0].idempotencyKey);
    });
});

describe('the timer path and tenant isolation', () => {
    test('processDue() with no restaurant scans every tenant and sends each in its own tenant scope', async () => {
        const a = await one(await kit.makeOffer(A));
        const b = await one(await kit.makeOffer(B), {}, B);
        const r = await worker.processDue({ now: new Date(Date.now()) });
        expect(r).toMatchObject({ processed: 2, sent: 2 });
        expect((await row(a.id)).status).toBe('sent');
        expect((await row(b.id)).status).toBe('sent');
        expect(await monthSent(A, period())).toBe(1);
        expect(await monthSent(B, period())).toBe(1);
    });

    test('a restaurant-scoped run never touches another restaurant\'s rows', async () => {
        const a = await one(await kit.makeOffer(A));
        const b = await one(await kit.makeOffer(B), {}, B);
        expect(await run(A)).toMatchObject({ processed: 1, sent: 1 });
        expect((await row(a.id)).status).toBe('sent');
        expect((await row(b.id)).status).toBe('pending');
        expect(await monthSent(B, period())).toBe(0);
    });

    test('the job is registered every 30 seconds unless FOLLOWUP_OUTBOX_DISABLED is true', () => {
        const registered = (env) => {
            const calls = [];
            jest.isolateModules(() => {
                const prev = process.env.FOLLOWUP_OUTBOX_DISABLED;
                if (env === undefined) delete process.env.FOLLOWUP_OUTBOX_DISABLED; else process.env.FOLLOWUP_OUTBOX_DISABLED = env;
                try {
                    const sched = require('../../utils/scheduler');
                    jest.spyOn(sched, 'scheduleJob').mockImplementation((...a) => { calls.push(a); });
                    require('../../services/followupWorker').startFollowupOutboxJob();
                } finally {
                    if (prev === undefined) delete process.env.FOLLOWUP_OUTBOX_DISABLED; else process.env.FOLLOWUP_OUTBOX_DISABLED = prev;
                }
            });
            return calls;
        };
        const on = registered(undefined);
        expect(on).toHaveLength(1);
        expect(on[0][0]).toBe('followup-outbox');
        expect(on[0][1]).toBe(30000);
        expect(registered('true')).toHaveLength(0);
    });
});

describe('owner actions and stats on provider rows', () => {
    test('a pending mock row can be cancelled and put back (pending, due now, attempts reset); it can never be opened as a wa.me link', async () => {
        const offer = await kit.makeOffer(A);
        const c = await one(offer);
        const open = await api(A.users.admin).post(`/followup/outbox/${c.id}/open`);
        expect(open.status).toBe(409);
        expect(open.body.code).toBe('NOT_OPENABLE');
        const cancel = await api(A.users.admin).post(`/followup/outbox/${c.id}/cancel`);
        expect(cancel.status).toBe(200);
        expect(cancel.body.item.status).toBe('cancelled');
        expect((await run(A)).processed).toBe(0);
        const back = await api(A.users.admin).post(`/followup/outbox/${c.id}/requeue`);
        expect(back.status).toBe(200);
        expect(back.body.item).toMatchObject({ status: 'pending', channel: 'mock', attempts: 0 });
        expect(await run(A)).toMatchObject({ sent: 1 });
    });

    test('offer counts and stats separate provider sends from the wa.me opened / marked-sent numbers; the log shows channel and status', async () => {
        const offer = await kit.makeOffer(A);
        const ok = await one(offer);
        const bad = await one(offer, { phone: phoneEnding('0001') });
        const waiting = await one(offer);
        await MessageOutbox.updateOne({ _id: waiting.id }, { $set: { nextAttemptAt: new Date(Date.now() + 99 * MIN) } });
        await run(A);
        const one_ = await api(A.users.admin).get(`/followup/offers/${offer._id}`);
        expect(one_.body.offer.counts).toEqual({ queued: 3, opened: 0, markedSent: 0, sent: 1, redeemed: 0 });
        expect(one_.body.stats).toMatchObject({ queued: 3, opened: 0, markedSent: 0, sent: 1, failed: 1, pending: 1, skipped: 0 });
        const log = await api(A.users.admin).get('/followup/outbox');
        const byId = Object.fromEntries(log.body.items.map((i) => [i.id, i]));
        expect(byId[ok.id]).toMatchObject({ channel: 'mock', status: 'sent', costUnits: 1, attempts: 0 });
        expect(byId[bad.id]).toMatchObject({ channel: 'mock', status: 'failed', lastError: 'MOCK_INVALID_NUMBER', attempts: 1 });
        expect(byId[waiting.id]).toMatchObject({ channel: 'mock', status: 'pending' });
        expect((await api(A.users.admin).get('/followup/outbox?status=pending')).body.total).toBe(1);
        expect((await api(A.users.admin).get('/followup/outbox?status=claimed')).status).toBe(200);
        expect(JSON.stringify(log.body)).not.toMatch(/mock_[0-9a-f]{16}/);   // the provider id is not exposed
    });
});
