/**
 * Customer Follow-up slice 2: the monthly provider-send quota (limits.messagesPerMonth) and the daily cap
 * reservation, plus GET /followup/usage. wa.me opens never use the monthly quota (decision D5).
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant } = require('./helpers/seed');
const kit = require('./helpers/followupWorkerKit');

const { req_, mockMode, setLimit, queue, monthSent, run, MessageOutbox, MessageUsage, Restaurant } = kit;
const FollowupVoucher = req_('models/followupVoucher');
const quota = req_('services/followupQuota');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
let A; let B;
const period = () => kit.ymd(0).slice(0, 7);
const cust = async (n, t = A) => { const out = []; for (let i = 0; i < n; i++) out.push(await kit.grantCustomer(t)); return out; };
const clean = async () => { await MessageOutbox.deleteMany({}); await MessageUsage.deleteMany({}); await FollowupVoucher.deleteMany({}); };

beforeAll(async () => {
    A = await seedTenant({ label: 'fqA' });
    B = await seedTenant({ label: 'fqB' });
    for (const t of [A, B]) await kit.enable(t);
});
beforeEach(async () => {
    kit.setClock(kit.at('12:00'));
    await clean();
    await mockMode(A);
    await mockMode(B);
    await setLimit(A, 1000);
    await setLimit(B, 1000);
    await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { timezone: 'Asia/Kolkata' } });
});
afterEach(() => { kit.restoreClock(); jest.restoreAllMocks(); });

describe('the quota service', () => {
    test('reserve is guarded by the plan limit: exactly `limit` reservations win, even in parallel', async () => {
        const results = await Promise.all(Array.from({ length: 12 }, () => quota.reserve(A.restaurant._id, { at: new Date(), tz: 'Asia/Kolkata', limit: 5 })));
        expect(results.filter((r) => r.ok)).toHaveLength(5);
        expect(results.filter((r) => !r.ok).every((r) => r.reason === 'QUOTA_EXHAUSTED')).toBe(true);
        expect(await monthSent(A, period())).toBe(5);
        expect(await quota.getUsage(A.restaurant._id, { at: new Date(), tz: 'Asia/Kolkata', limit: 5 })).toEqual({ period: period(), used: 5, limit: 5, remaining: 0 });
    });

    test('a plan with 0 provider sends is QUOTA_NOT_INCLUDED, and nothing is written', async () => {
        const r = await quota.reserve(A.restaurant._id, { at: new Date(), tz: 'Asia/Kolkata', limit: 0 });
        expect(r).toMatchObject({ ok: false, reason: 'QUOTA_NOT_INCLUDED' });
        await setLimit(A, 0);
        expect(await quota.reserve(A.restaurant._id, { at: new Date(), tz: 'Asia/Kolkata' })).toMatchObject({ ok: false, reason: 'QUOTA_NOT_INCLUDED' });
        expect(await MessageUsage.countDocuments({ restaurant: A.restaurant._id, day: period() })).toBe(0);
    });

    test('with no explicit limit the plan limit of the restaurant is read', async () => {
        await setLimit(A, 2);
        expect((await quota.reserve(A.restaurant._id, { at: new Date(), tz: 'Asia/Kolkata' })).ok).toBe(true);
        expect((await quota.reserve(A.restaurant._id, { at: new Date(), tz: 'Asia/Kolkata' })).ok).toBe(true);
        expect((await quota.reserve(A.restaurant._id, { at: new Date(), tz: 'Asia/Kolkata' })).reason).toBe('QUOTA_EXHAUSTED');
        expect((await quota.getUsage(A.restaurant._id, { at: new Date(), tz: 'Asia/Kolkata' }))).toMatchObject({ used: 2, limit: 2, remaining: 0 });
    });

    test('release gives a unit back and never goes below zero; counters are per restaurant', async () => {
        await quota.reserve(A.restaurant._id, { at: new Date(), tz: 'Asia/Kolkata', limit: 3 });
        await quota.reserve(B.restaurant._id, { at: new Date(), tz: 'Asia/Kolkata', limit: 3 });
        await quota.release(A.restaurant._id, { at: new Date(), tz: 'Asia/Kolkata' });
        await quota.release(A.restaurant._id, { at: new Date(), tz: 'Asia/Kolkata' });
        expect(await monthSent(A, period())).toBe(0);
        expect(await monthSent(B, period())).toBe(1);
    });

    test('the month is the restaurant\'s month: the same instant is January in India and still December in New York', () => {
        const at = new Date('2026-12-31T19:00:00Z');
        expect(quota.periodOf(at, 'Asia/Kolkata')).toBe('2027-01');
        expect(quota.periodOf(at, 'America/New_York')).toBe('2026-12');
        expect(quota.periodOf(at, 'Not/AZone')).toMatch(/^\d{4}-\d{2}$/);
    });

    test('the daily reservation is guarded by the cap, shared with wa.me opens, and released on demand', async () => {
        await MessageUsage.create({ restaurant: A.restaurant._id, day: '2026-12-01', waLinkOpened: 1 });
        const results = await Promise.all(Array.from({ length: 5 }, () => quota.reserveDay(A.restaurant._id, '2026-12-01', 3)));
        expect(results.filter(Boolean)).toHaveLength(2);
        await quota.releaseDay(A.restaurant._id, '2026-12-01');
        expect((await MessageUsage.findOne({ restaurant: A.restaurant._id, day: '2026-12-01' }).lean())).toMatchObject({ waLinkOpened: 1, providerSent: 1 });
        expect(await quota.reserveDay(A.restaurant._id, '2026-12-01', 3)).toBe(true);
        expect(await quota.reserveDay(A.restaurant._id, '2026-12-01', 3)).toBe(false);
    });
});

describe('quota at send time', () => {
    test('exhausted: the rows beyond the limit are skipped QUOTA_EXHAUSTED and give their daily unit back', async () => {
        await setLimit(A, 2);
        const offer = await kit.makeOffer(A);
        await queue(api, A, offer, await cust(3));
        expect(await run(A)).toMatchObject({ processed: 3, sent: 2, skipped: 1 });
        const skipped = await MessageOutbox.findOne({ restaurant: A.restaurant._id, status: 'skipped' }).lean();
        expect(skipped.skipReason).toBe('QUOTA_EXHAUSTED');
        expect(await monthSent(A, period())).toBe(2);
        expect((await MessageUsage.findOne({ restaurant: A.restaurant._id, day: kit.ymd(0) }).lean()).providerSent).toBe(2);
    });

    test('a plan with no provider sends skips every row QUOTA_NOT_INCLUDED and sends nothing', async () => {
        await setLimit(A, 0);
        const spy = jest.spyOn(req_('utils/messaging/mock'), 'send');
        const offer = await kit.makeOffer(A);
        await queue(api, A, offer, await cust(2));
        expect(await run(A)).toMatchObject({ processed: 2, skipped: 2, sent: 0 });
        expect((await MessageOutbox.find({ restaurant: A.restaurant._id }).lean()).map((r) => r.skipReason)).toEqual(['QUOTA_NOT_INCLUDED', 'QUOTA_NOT_INCLUDED']);
        expect(spy).not.toHaveBeenCalled();
        expect((await MessageUsage.findOne({ restaurant: A.restaurant._id, day: kit.ymd(0) }).lean()).providerSent).toBe(0);
    });

    test('a new month starts a fresh count (restaurant timezone), the old month stays', async () => {
        await setLimit(A, 1);
        const offer = await kit.makeOffer(A, { validTo: kit.ymd(120) });
        const [c1, c2, c3] = await cust(3);
        await queue(api, A, offer, [c1, c2]);
        expect(await run(A)).toMatchObject({ sent: 1, skipped: 1 });
        const m1 = period();
        // one more customer, queued the same month and still refused
        await queue(api, A, offer, [c3]);
        expect(await run(A)).toMatchObject({ skipped: 1, sent: 0 });
        // next month: a brand new customer is sent
        kit.setClock(kit.at('12:00', { plusDays: 40 }));
        const next = kit.ymd(0).slice(0, 7);
        expect(next).not.toBe(m1);
        const [c4] = await cust(1);
        await queue(api, A, offer, [c4]);
        expect(await run(A)).toMatchObject({ sent: 1 });
        expect(await monthSent(A, m1)).toBe(1);
        expect(await monthSent(A, next)).toBe(1);
    });

    test('quota of one restaurant never limits another', async () => {
        await setLimit(A, 0);
        await setLimit(B, 5);
        const oa = await kit.makeOffer(A);
        const ob = await kit.makeOffer(B);
        await queue(api, A, oa, await cust(1));
        await queue(api, B, ob, await cust(1, B));
        const r = await require('../../services/followupWorker').processDue({ now: new Date(Date.now()) });
        expect(r).toMatchObject({ processed: 2, sent: 1, skipped: 1 });
        expect(await monthSent(B, period())).toBe(1);
        expect(await monthSent(A, period())).toBe(0);
    });

    test('wa.me opens count toward the daily cap only, never the monthly quota', async () => {
        await kit.setConfig(A, null);                       // wa.me mode
        await setLimit(A, 5);
        const offer = await kit.makeOffer(A);
        const [c] = await cust(1);
        const send = await api(A.users.admin).post(`/followup/offers/${offer._id}/send`).send({ channel: 'whatsapp_link', contactKeys: [c.key] });
        const id = send.body.items[0].outboxId;
        const open = await api(A.users.admin).post(`/followup/outbox/${id}/open`);
        expect(open.status).toBe(200);
        const day = await MessageUsage.findOne({ restaurant: A.restaurant._id, day: kit.ymd(0) }).lean();
        expect(day.waLinkOpened).toBe(1);
        expect(await monthSent(A, period())).toBe(0);
        const u = (await api(A.users.admin).get('/followup/usage')).body.usage;
        expect(u).toMatchObject({ waLinkOpened: 1, mode: 'whatsapp_link', month: { used: 0, limit: 5, remaining: 5, providerChannel: false } });
    });
});

describe('GET /followup/usage', () => {
    test('keeps every existing key and adds mode, today and month', async () => {
        await setLimit(A, 3);
        const offer = await kit.makeOffer(A);
        await queue(api, A, offer, await cust(2));
        await run(A);
        const res = await api(A.users.admin).get('/followup/usage');
        expect(res.status).toBe(200);
        const u = res.body.usage;
        for (const k of ['day', 'waLinkOpened', 'dailyCap', 'remaining', 'windowOpen', 'nextOpenAt']) expect(u).toHaveProperty(k);
        expect(u).toMatchObject({ day: kit.ymd(0), waLinkOpened: 0, providerSent: 2, dailyCap: 200, remaining: 198, windowOpen: true, mode: 'mock' });
        expect(u.today).toEqual({ day: kit.ymd(0), waLinkOpened: 0, providerSent: 2, used: 2, cap: 200, remaining: 198 });
        expect(u.month).toEqual({ period: period(), used: 2, limit: 3, remaining: 1, providerChannel: true });
    });

    test('is per restaurant and shows a 0 limit for a plan without provider sends', async () => {
        await setLimit(B, 0);
        const offer = await kit.makeOffer(A);
        await queue(api, A, offer, await cust(1));
        await run(A);
        const b = (await api(B.users.admin).get('/followup/usage')).body.usage;
        expect(b.month).toEqual({ period: period(), used: 0, limit: 0, remaining: 0, providerChannel: true });
        expect(b.today.providerSent).toBe(0);
        expect((await api(A.users.admin).get('/followup/usage')).body.usage.month.used).toBe(1);
    });

    test('the month follows the restaurant timezone', async () => {
        const tz = 'Pacific/Kiritimati';       // UTC+14
        await Restaurant.updateOne({ _id: B.restaurant._id }, { $set: { timezone: tz } });
        const u = (await api(B.users.admin).get('/followup/usage')).body.usage;
        expect(u.month.period).toBe(quota.periodOf(new Date(), tz));
        expect(u.day.slice(0, 7)).toBe(u.month.period);
        await Restaurant.updateOne({ _id: B.restaurant._id }, { $set: { timezone: 'Asia/Kolkata' } });
    });
});
