/**
 * Customer Follow-up slice 1c, RE-QUEUE: POST /followup/outbox/:id/requeue puts a CANCELLED row back to 'ready'
 * (same row, voucher, code and dedupeKey). Consent / offer / voucher gates are re-checked; the open gates still apply.
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');
const kit = require('./helpers/followupSendKit');

const { req_ } = kit;
const Restaurant = req_('models/restaurant');
const FollowupOffer = req_('models/followupOffer');
const FollowupVoucher = req_('models/followupVoucher');
const MessageOutbox = req_('models/messageOutbox');
const Suppression = req_('models/suppression');
const PlatformSuppression = req_('models/platformSuppression');
const TenantAudit = req_('models/tenantAudit');
const consent = req_('services/followupConsent');
const { formatCode } = req_('utils/followupVoucherCode');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
let A; let B; let mgr; let mgrNoPerm;
const admin = () => A.users.admin;
const body = (b) => ({ channel: 'whatsapp_link', ...b });
const post = (id, op, u = admin()) => api(u).post(`/followup/outbox/${id}/${op}`);
const requeue = (id, u) => post(id, 'requeue', u);
const row = (id) => MessageOutbox.findById(id).lean();
const counts = async () => [await MessageOutbox.countDocuments({}), await FollowupVoucher.countDocuments({})];
/** A cancelled send row for a fresh customer. */
async function cancelled(offer, t = A) {
    const c = await kit.grantCustomer(t);
    const res = await api(t.users.admin).post(`/followup/offers/${offer._id}/send`).send(body({ contactKeys: [c.key] }));
    const id = res.body.items[0].outboxId;
    expect((await post(id, 'cancel', t.users.admin)).status).toBe(200);
    return { ...c, id };
}

beforeAll(async () => {
    A = await seedTenant({ label: 'frA' });
    B = await seedTenant({ label: 'frB' });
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

describe('requeue restores a cancelled message', () => {
    test('a cancelled send goes back to ready: same row, voucher, code, dedupeKey; nothing created; opens with the original code', async () => {
        const offer = await kit.makeOffer(A);
        const c = await cancelled(offer);
        const before = await row(c.id);
        const v0 = await FollowupVoucher.findById(before.voucher).lean();
        const n0 = await counts();
        const res = await requeue(c.id);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, item: { id: c.id, status: 'ready', kind: 'send' } });
        expect(res.body.item.phone).toMatch(/\*/);
        expect(JSON.stringify(res.body)).not.toContain(c.phone);
        const after = await row(c.id);
        expect(after.status).toBe('ready');
        expect(after.dedupeKey).toBe(before.dedupeKey);
        expect(String(after.voucher)).toBe(String(before.voucher));
        expect(await FollowupVoucher.findById(before.voucher).lean()).toMatchObject({ code: v0.code, status: 'issued', reminderCount: v0.reminderCount });
        expect(await counts()).toEqual(n0);
        const o = await post(c.id, 'open');
        expect(o.status).toBe(200);
        expect(decodeURIComponent(o.body.url.split('?text=')[1])).toContain(formatCode(v0.code));
    });

    test('a cancelled reminder is restored too; the reminder counter is unchanged', async () => {
        await kit.setConfig(A, { perContactPerDay: 3, perContactPerMonth: 10 });
        const offer = await kit.makeOffer(A);
        const c = await kit.grantCustomer(A);
        const s = await api(admin()).post(`/followup/offers/${offer._id}/send`).send(body({ contactKeys: [c.key] }));
        expect((await post(s.body.items[0].outboxId, 'open')).status).toBe(200);
        const r = await api(admin()).post(`/followup/offers/${offer._id}/remind`).send(body({ contactKeys: [c.key] }));
        expect(r.body.queued).toBe(1);
        const id = r.body.items[0].outboxId;
        await post(id, 'cancel');
        const before = await row(id);
        const rc = (await FollowupVoucher.findById(before.voucher).lean()).reminderCount;
        const n0 = await counts();
        const res = await requeue(id);
        expect(res.status).toBe(200);
        expect(res.body.item).toMatchObject({ status: 'ready', kind: 'reminder', reminderNumber: 1 });
        expect((await row(id)).dedupeKey).toBe(before.dedupeKey);
        expect((await FollowupVoucher.findById(before.voucher).lean()).reminderCount).toBe(rc);
        expect(await counts()).toEqual(n0);
        expect((await post(id, 'open')).status).toBe(200);
    });

    test('a fresh send of the same offer to that customer is still already_sent', async () => {
        const offer = await kit.makeOffer(A);
        const c = await cancelled(offer);
        await requeue(c.id);
        const again = await api(admin()).post(`/followup/offers/${offer._id}/send`).send(body({ contactKeys: [c.key] }));
        expect(again.body).toMatchObject({ queued: 0, counts: { already_sent: 1 } });
    });

    test('open gates still apply after a requeue (quiet hours)', async () => {
        const offer = await kit.makeOffer(A);
        const c = await cancelled(offer);
        expect((await requeue(c.id)).status).toBe(200);
        kit.setClock(kit.at('23:30'));
        const o = await post(c.id, 'open');
        expect(o.status).toBe(409);
        expect(o.body.code).toBe('OUTSIDE_QUIET_HOURS');
    });

    test('a requeue does not consume the daily cap', async () => {
        const offer = await kit.makeOffer(A);
        const c = await cancelled(offer);
        await requeue(c.id);
        const MessageUsage = req_('models/messageUsage');
        const u = await MessageUsage.findOne({ restaurant: A.restaurant._id }).lean();
        expect((u && u.waLinkOpened) || 0).toBe(0);
    });
});

describe('gates are re-checked at requeue time', () => {
    const expect409 = async (c, code) => {
        const codes = Array.isArray(code) ? code : [code];
        const res = await requeue(c.id);
        expect(res.status).toBe(409);
        expect(res.body.success).toBe(false);
        expect(codes).toContain(res.body.code);
        expect((await row(c.id)).status).toBe('cancelled');
    };

    test('consent withdrawn after cancel -> NO_CONSENT', async () => {
        const c = await cancelled(await kit.makeOffer(A));
        await consent.recordConsent({ restaurant: A.restaurant._id, phone: c.phone, action: 'withdrawn', source: 'profile' });
        await expect409(c, ['NO_CONSENT', 'SUPPRESSED']);
    });

    test('never-asked (consent record gone) -> NO_CONSENT', async () => {
        const c = await cancelled(await kit.makeOffer(A));
        await req_('models/consentState').deleteMany({ restaurant: A.restaurant._id, phoneHash: c.key });
        await expect409(c, 'NO_CONSENT');
    });

    test('restaurant STOP and platform STOP -> SUPPRESSED', async () => {
        const offer = await kit.makeOffer(A);
        const s = await cancelled(offer);
        const p = await cancelled(offer);
        await Suppression.updateOne({ restaurant: A.restaurant._id, phoneHash: s.key }, { $setOnInsert: { reason: 'stop' } }, { upsert: true });
        await PlatformSuppression.updateOne({ phoneHash: p.key }, { $setOnInsert: { reason: 'stop' } }, { upsert: true });
        await expect409(s, 'SUPPRESSED');
        await expect409(p, 'SUPPRESSED');
    });

    test('paused / archived / draft / expired offer -> OFFER_INACTIVE; live again -> 200', async () => {
        const offer = await kit.makeOffer(A);
        const c = await cancelled(offer);
        for (const [status, over] of [['paused', {}], ['archived', {}], ['draft', {}], ['active', { validTo: kit.ymd(-1), validFrom: kit.ymd(-5) }]]) {
            await FollowupOffer.updateOne({ _id: offer._id }, { $set: { status, ...over } });
            await expect409(c, 'OFFER_INACTIVE');
        }
        await FollowupOffer.updateOne({ _id: offer._id }, { $set: { status: 'active', validFrom: kit.ymd(-1), validTo: kit.ymd(5) } });
        expect((await requeue(c.id)).status).toBe(200);
    });

    test('redeemed voucher -> VOUCHER_CLOSED', async () => {
        const offer = await kit.makeOffer(A);
        const c = await cancelled(offer);
        await FollowupVoucher.updateOne({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.key }, { $set: { status: 'redeemed' } });
        await expect409(c, 'VOUCHER_CLOSED');
    });

    test('rows that are not cancelled (ready, opened, sent) -> NOT_CANCELLED and unchanged', async () => {
        const offer = await kit.makeOffer(A);
        const mk = async () => {
            const c = await kit.grantCustomer(A);
            return (await api(admin()).post(`/followup/offers/${offer._id}/send`).send(body({ contactKeys: [c.key] }))).body.items[0].outboxId;
        };
        const ready = await mk();
        const opened = await mk(); await post(opened, 'open');
        const sent = await mk(); await post(sent, 'open'); await post(sent, 'mark-sent');
        for (const [id, st] of [[ready, 'ready'], [opened, 'opened'], [sent, 'sent']]) {
            const res = await requeue(id);
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('NOT_CANCELLED');
            expect((await row(id)).status).toBe(st);
        }
        const skipped = await mk();
        await MessageOutbox.updateOne({ _id: skipped }, { $set: { status: 'skipped' } });
        expect((await requeue(skipped)).body.code).toBe('NOT_CANCELLED');
    });

    test('two parallel requeues: exactly one 200 and one 409', async () => {
        const c = await cancelled(await kit.makeOffer(A));
        const n0 = await counts();
        const rs = await Promise.all([requeue(c.id), requeue(c.id)]);
        expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(rs.find((r) => r.status === 409).body.code).toBe('NOT_CANCELLED');
        expect((await row(c.id)).status).toBe('ready');
        expect(await counts()).toEqual(n0);
        expect(await TenantAudit.countDocuments({ restaurant: A.restaurant._id, action: 'followup.requeue', entityId: c.id })).toBe(1);
    });
});

describe('tenancy, access and audit', () => {
    test("another tenant's id is 404, unchanged; malformed id is 400 INVALID_ID", async () => {
        const offerB = await kit.makeOffer(B);
        const cB = await cancelled(offerB, B);
        const res = await requeue(cB.id);
        expect(res.status).toBe(404);
        expect((await row(cB.id)).status).toBe('cancelled');
        const bad = await requeue('nope');
        expect(bad.status).toBe(400);
        expect(bad.body.code).toBe('INVALID_ID');
        expect((await requeue('64b7f0f0f0f0f0f0f0f0f0f0')).status).toBe(404);
    });

    test('suspended, trial-locked, read-only and feature-off tenants are refused', async () => {
        const T = await seedTenant({ label: 'frT' });
        await kit.enable(T);
        const c = await cancelled(await kit.makeOffer(T), T);
        const DAY = 86400000;
        const set = (o) => Restaurant.updateOne({ _id: T.restaurant._id }, { $set: o });
        const attempt = async () => (await post(c.id, 'requeue', T.users.admin)).status;
        await set({ status: 'suspended' });
        expect(await attempt()).toBe(403);
        await set({ status: 'trial', 'subscription.status': 'trial', 'subscription.trialEndDate': new Date(Date.now() - 20 * DAY) });
        expect(await attempt()).toBe(403);
        await set({ 'subscription.trialEndDate': new Date(Date.now() - 1 * DAY) });
        expect(await attempt()).toBe(403);
        await set({ status: 'active', 'subscription.status': 'active', 'subscription.trialEndDate': null });
        await kit.enable(T, false);
        expect(await attempt()).toBe(403);
        expect((await row(c.id)).status).toBe('cancelled');
        await kit.enable(T);
        expect((await post(c.id, 'requeue', T.users.admin)).status).toBe(200);
    });

    test('waiter and a manager without followup are refused; a manager with it is allowed', async () => {
        const c = await cancelled(await kit.makeOffer(A));
        for (const u of [A.users.waiter, mgrNoPerm]) expect((await requeue(c.id, u)).status).toBe(403);
        expect((await row(c.id)).status).toBe('cancelled');
        expect((await ctx.api.anon().post(`/followup/outbox/${c.id}/requeue`)).status).toBeGreaterThanOrEqual(400);
        expect((await requeue(c.id, mgr)).status).toBe(200);
    });

    test('audit row: followup.requeue with the outbox id only (no phone, code, key or body); none on a refusal', async () => {
        const offer = await kit.makeOffer(A);
        const c = await cancelled(offer);
        const code = formatCode((await FollowupVoucher.findOne({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.key }).lean()).code);
        await Suppression.updateOne({ restaurant: A.restaurant._id, phoneHash: c.key }, { $setOnInsert: { reason: 'stop' } }, { upsert: true });
        expect((await requeue(c.id)).status).toBe(409);
        expect(await TenantAudit.countDocuments({ restaurant: A.restaurant._id, action: 'followup.requeue', entityId: c.id })).toBe(0);
        await Suppression.deleteOne({ restaurant: A.restaurant._id, phoneHash: c.key });
        expect((await requeue(c.id)).status).toBe(200);
        const audits = await TenantAudit.find({ restaurant: A.restaurant._id, action: 'followup.requeue', entityId: c.id }).lean();
        expect(audits).toHaveLength(1);
        const text = JSON.stringify(audits);
        for (const secret of [c.phone, c.key, code, code.replace(/-/g, '')]) expect(text).not.toContain(secret);
    });
});
