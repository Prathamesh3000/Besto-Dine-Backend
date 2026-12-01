/**
 * Customer Follow-up slice 1b, send engine, OPEN side: POST /followup/outbox/:id/open (wa.me link), mark-sent,
 * cancel, reminders. Consent is re-checked at open time, quiet hours use the restaurant timezone, wa.me opens
 * count toward the DAILY cap (MessageUsage) and the per-contact caps, never beyond them under parallel opens.
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant } = require('./helpers/seed');
const kit = require('./helpers/followupSendKit');

const { req_ } = kit;
const Restaurant = req_('models/restaurant');
const FollowupVoucher = req_('models/followupVoucher');
const MessageOutbox = req_('models/messageOutbox');
const MessageUsage = req_('models/messageUsage');
const MessageTemplate = req_('models/messageTemplate');
const Suppression = req_('models/suppression');
const PlatformSuppression = req_('models/platformSuppression');
const TenantAudit = req_('models/tenantAudit');
const logger = req_('utils/logger');
const consent = req_('services/followupConsent');
const { formatCode } = req_('utils/followupVoucherCode');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
let A;
const admin = () => A.users.admin;
const body = (b) => ({ channel: 'whatsapp_link', ...b });
const queue = async (offer, c) => {
    const res = await api(admin()).post(`/followup/offers/${offer._id}/send`).send(body({ contactKeys: [c.key] }));
    expect(res.body.queued).toBe(1);
    return res.body.items[0].outboxId;
};
/** A new customer queued for `offer`. */
const queued = async (offer, name) => { const c = await kit.grantCustomer(A, { name }); return { ...c, id: await queue(offer, c) }; };
const open = (id) => api(admin()).post(`/followup/outbox/${id}/open`);
const row = (id) => MessageOutbox.findById(id).lean();
const usage = async () => (await MessageUsage.findOne({ restaurant: A.restaurant._id }).lean() || { waLinkOpened: 0 }).waLinkOpened;
const setTz = (tz) => Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { timezone: tz } });
const decoded = (url) => decodeURIComponent(url.split('?text=')[1]);

beforeAll(async () => {
    A = await seedTenant({ label: 'foA' });
    await kit.enable(A);
});
beforeEach(async () => {
    kit.setClock(kit.at('12:00'));
    await setTz('Asia/Kolkata');
    await kit.setConfig(A, null);
    await kit.resetUsage();
});
afterEach(() => kit.restoreClock());

describe('the wa.me link', () => {
    test('digits-only number, encoded text with the code, name, offer, date, restaurant and STOP; opened once', async () => {
        const offer = await kit.makeOffer(A, { title: 'Free dessert & coffee', validTo: '2026-12-31' });
        const c = await queued(offer, 'Asha Rao');
        const res = await open(c.id);
        expect(res.status).toBe(200);
        const v = await FollowupVoucher.findOne({ restaurant: A.restaurant._id, offer: offer._id }).lean();
        expect(res.body.url).toMatch(new RegExp(`^https://wa\\.me/91${c.phone}\\?text=[A-Za-z0-9%._~!*'()-]+$`));
        const text = decoded(res.body.url);
        expect(text).toContain('Hi Asha!');
        expect(text).toContain('Free dessert & coffee');
        expect(text).toContain(formatCode(v.code));
        expect(text).toContain('31 Dec 2026');
        expect(text).toContain('Integration FOA');
        expect(text).toMatch(/STOP/);
        expect(res.body.item).toMatchObject({ id: c.id, status: 'opened', key: c.key, phone: expect.stringMatching(/^\+91 \*{6}\d{4}$/) });
        expect(res.body.item.openedAt).toBeTruthy();
        expect(JSON.stringify(res.body.item)).not.toContain(c.phone);
        expect(await usage()).toBe(1);
    });

    test("a restaurant's own template is used and a nameless customer is 'there'", async () => {
        await MessageTemplate.create({ restaurant: A.restaurant._id, key: 'offer', channel: 'whatsapp', language: 'en', body: '{restaurant} says {name}: {offer} code {code} until {valid_till}. STOP to opt out.' });
        const offer = await kit.makeOffer(A, { title: 'Soup' });
        const c = await queued(offer, '');
        const text = decoded((await open(c.id)).body.url);
        expect(text).toMatch(/^Integration FOA says there: Soup code [A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4} until /);
        await MessageTemplate.deleteMany({ restaurant: A.restaurant._id });
    });

    test('re-opening an opened row returns the link again without a second count', async () => {
        const offer = await kit.makeOffer(A);
        const c = await queued(offer, 'Re Open');
        const first = await open(c.id);
        const again = await open(c.id);
        expect(again.status).toBe(200);
        expect(again.body.url).toBe(first.body.url);
        expect(again.body.item.openedAt).toBe(first.body.item.openedAt);
        expect(await usage()).toBe(1);
    });

    test('open writes a link_opened audit row with the id only', async () => {
        const T = await seedTenant({ label: 'foAu' });
        await kit.enable(T);
        const offer = await kit.makeOffer(T);
        const c = await kit.grantCustomer(T);
        const id = (await api(T.users.admin).post(`/followup/offers/${offer._id}/send`).send(body({ contactKeys: [c.key] }))).body.items[0].outboxId;
        logger.__records.length = 0;
        const res = await api(T.users.admin).post(`/followup/outbox/${id}/open`);
        const rows = await TenantAudit.find({ restaurant: T.restaurant._id, action: 'followup.link_opened' }).lean();
        expect(rows).toHaveLength(1);
        const s = JSON.stringify(rows);
        expect(s).toContain(id);
        for (const secret of [c.phone, c.key, 'wa.me', res.body.url]) expect(s).not.toContain(secret);
        const logs = JSON.stringify(logger.__records);
        for (const secret of [c.phone, c.key, 'wa.me', 'STOP']) expect(logs).not.toContain(secret);
    });
});

describe('consent is checked again at open time', () => {
    test('withdrawn, restaurant STOP and platform STOP after queueing block the open and leave the row unopened', async () => {
        const offer = await kit.makeOffer(A);
        const w = await queued(offer, 'Will Withdraw');
        const s = await queued(offer, 'Will Stop');
        const p = await queued(offer, 'Platform Stop');
        const ok = await queued(offer, 'Still Fine');

        await consent.recordConsent({ restaurant: A.restaurant._id, phone: w.phone, action: 'withdrawn', source: 'profile' });
        await Suppression.updateOne({ restaurant: A.restaurant._id, phoneHash: s.key }, { $setOnInsert: { reason: 'stop' } }, { upsert: true });
        await PlatformSuppression.updateOne({ phoneHash: p.key }, { $setOnInsert: { reason: 'stop' } }, { upsert: true });

        for (const c of [w, s, p]) {
            const res = await open(c.id);
            expect(res.status).toBe(409);
            expect(['SUPPRESSED', 'NO_CONSENT']).toContain(res.body.code);
            expect(res.body.success).toBe(false);
            expect(res.body.url).toBeUndefined();
            expect((await row(c.id)).status).toBe('ready');
        }
        expect((await open(s.id)).body.code).toBe('SUPPRESSED');
        expect((await open(p.id)).body.code).toBe('SUPPRESSED');
        expect((await open(ok.id)).status).toBe(200);
        expect(await usage()).toBe(1);
    });

    test('a customer whose consent record is gone is NO_CONSENT', async () => {
        const offer = await kit.makeOffer(A);
        const c = await queued(offer, 'Gone');
        await req_('models/consentState').deleteMany({ restaurant: A.restaurant._id, phoneHash: c.key });
        const res = await open(c.id);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('NO_CONSENT');
    });

    test('a paused / archived / draft / expired offer or a redeemed voucher blocks the open', async () => {
        const FollowupOffer = req_('models/followupOffer');
        const offer = await kit.makeOffer(A);
        const a = await queued(offer, 'Offer Off');
        const b = await queued(offer, 'Redeemed');
        await FollowupVoucher.updateOne({ restaurant: A.restaurant._id, phoneHash: b.key, offer: offer._id }, { $set: { status: 'redeemed' } });
        expect((await open(b.id)).body.code).toBe('VOUCHER_CLOSED');
        for (const [status, over] of [['paused', {}], ['archived', {}], ['draft', {}], ['active', { validTo: kit.ymd(-1), validFrom: kit.ymd(-5) }]]) {
            await FollowupOffer.updateOne({ _id: offer._id }, { $set: { status, ...over } });
            const res = await open(a.id);
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('OFFER_INACTIVE');
        }
        await FollowupOffer.updateOne({ _id: offer._id }, { $set: { status: 'active', validFrom: kit.ymd(-1), validTo: kit.ymd(5) } });
        expect((await open(a.id)).status).toBe(200);
        expect((await row(b.id)).status).toBe('ready');
    });
});

describe('quiet hours (restaurant timezone)', () => {
    const tryAt = async (offer, hhmm, tz) => {
        kit.setClock(kit.at(hhmm, { tz }));
        const c = await queued(offer, 'Quiet');
        return { c, res: await open(c.id) };
    };

    test('08:59 and 21:00 are refused with nextOpenAt; 09:00 and 20:59 are allowed (Asia/Kolkata)', async () => {
        const offer = await kit.makeOffer(A);
        const early = await tryAt(offer, '08:59');
        expect(early.res.status).toBe(409);
        expect(early.res.body).toMatchObject({ success: false, code: 'OUTSIDE_QUIET_HOURS', opensAtLabel: '09:00 (Asia/Kolkata)', message: 'Messages can go out from 09:00 (Asia/Kolkata)' });
        expect(early.res.body.nextOpenAt).toBe(kit.at('09:00').toISOString());
        expect((await row(early.c.id)).status).toBe('ready');
        expect(await usage()).toBe(0);

        const late = await tryAt(offer, '21:00');
        expect(late.res.status).toBe(409);
        expect(late.res.body.code).toBe('OUTSIDE_QUIET_HOURS');
        expect(late.res.body.nextOpenAt).toBe(kit.at('09:00', { plusDays: 1 }).toISOString());

        expect((await tryAt(offer, '09:00')).res.status).toBe(200);
        expect((await tryAt(offer, '20:59')).res.status).toBe(200);
        expect(await usage()).toBe(2);
    });

    test('the window follows Restaurant.timezone: the same instant is open in one zone and closed in another', async () => {
        const offer = await kit.makeOffer(A);
        const instant = kit.at('12:00');                       // 12:00 in Kolkata is early morning in New York
        kit.setClock(instant);
        const c1 = await queued(offer, 'Zone One');
        const c2 = await queued(offer, 'Zone Two');
        await setTz('America/New_York');
        const ny = await open(c1.id);
        expect(ny.status).toBe(409);
        expect(ny.body.code).toBe('OUTSIDE_QUIET_HOURS');
        expect(ny.body.opensAtLabel).toBe('09:00 (America/New_York)');
        expect(new Date(ny.body.nextOpenAt).getTime()).toBeGreaterThan(instant.getTime());
        expect(new Date(ny.body.nextOpenAt).getTime() - instant.getTime()).toBeLessThan(10 * 3600000);
        await setTz('Asia/Kolkata');
        expect((await open(c2.id)).status).toBe(200);
        // 14:00 New York is open there
        await setTz('America/New_York');
        kit.setClock(kit.at('14:00', { tz: 'America/New_York' }));
        expect((await open(c1.id)).status).toBe(200);
    });

    test('a narrowed config window is honoured', async () => {
        await kit.setConfig(A, { quietStart: '10:00', quietEnd: '20:00' });
        const offer = await kit.makeOffer(A);
        const r1 = await tryAt(offer, '09:30');
        expect(r1.res.status).toBe(409);
        expect(r1.res.body).toMatchObject({ code: 'OUTSIDE_QUIET_HOURS', opensAtLabel: '10:00 (Asia/Kolkata)', message: 'Messages can go out from 10:00 (Asia/Kolkata)' });
        expect((await tryAt(offer, '10:00')).res.status).toBe(200);
        expect((await tryAt(offer, '19:59')).res.status).toBe(200);
        expect((await tryAt(offer, '20:00')).res.status).toBe(409);
    });

    test('a ready row blocked at night opens the next morning, and a re-open is also blocked at night', async () => {
        const offer = await kit.makeOffer(A);
        const c = await queued(offer, 'Morning');
        kit.setClock(kit.at('23:00'));
        expect((await open(c.id)).status).toBe(409);
        kit.setClock(kit.at('09:00', { plusDays: 1 }));
        expect((await open(c.id)).status).toBe(200);
        kit.setClock(kit.at('22:00', { plusDays: 1 }));
        expect((await open(c.id)).body.code).toBe('OUTSIDE_QUIET_HOURS');
    });
});

describe('daily cap (D5): wa.me opens count here, never toward a monthly quota', () => {
    test('with dailyCap 2 the third open is DAILY_CAP and the row stays ready; the count is recorded', async () => {
        await kit.setConfig(A, { dailyCap: 2 });
        const offer = await kit.makeOffer(A);
        const cs = [await queued(offer, 'One'), await queued(offer, 'Two'), await queued(offer, 'Three')];
        expect((await open(cs[0].id)).status).toBe(200);
        expect((await open(cs[1].id)).status).toBe(200);
        const third = await open(cs[2].id);
        expect(third.status).toBe(409);
        expect(third.body.code).toBe('DAILY_CAP');
        expect((await row(cs[2].id)).status).toBe('ready');
        expect((await row(cs[2].id)).openedAt).toBeNull();
        expect(await usage()).toBe(2);
        const doc = await MessageUsage.findOne({ restaurant: A.restaurant._id }).lean();
        expect(doc.day).toBe(kit.ymd(0));
        // re-opening an already opened row is not counted and not blocked by the cap
        expect((await open(cs[0].id)).status).toBe(200);
        expect(await usage()).toBe(2);
        // next business day the counter starts again
        kit.setClock(kit.at('10:00', { plusDays: 1 }));
        expect((await open(cs[2].id)).status).toBe(200);
        expect(await MessageUsage.countDocuments({ restaurant: A.restaurant._id })).toBe(2);
        expect(Object.keys(doc).some((k) => /month|quota/i.test(k))).toBe(false);
    });

    test('10 parallel opens never exceed dailyCap 2', async () => {
        await kit.setConfig(A, { dailyCap: 2 });
        const offer = await kit.makeOffer(A);
        const cs = [];
        for (let i = 0; i < 10; i++) cs.push(await queued(offer, `Par ${i}`));
        const res = await Promise.all(cs.map((c) => open(c.id)));
        const codes = res.map((r) => (r.status === 200 ? 'ok' : r.body.code));
        expect(codes.filter((c) => c === 'ok')).toHaveLength(2);
        expect(codes.filter((c) => c === 'DAILY_CAP')).toHaveLength(8);
        expect(await usage()).toBe(2);
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, offer: offer._id, status: 'opened' })).toBe(2);
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, offer: offer._id, status: 'ready' })).toBe(8);
    });

    test('the same row opened by 5 parallel taps is counted once', async () => {
        const offer = await kit.makeOffer(A);
        const c = await queued(offer, 'Tap Tap');
        const res = await Promise.all(Array.from({ length: 5 }, () => open(c.id)));
        res.forEach((r) => expect(r.status).toBe(200));
        expect(await usage()).toBe(1);
    });
});

describe('per-contact caps', () => {
    test('perContactPerDay 1: a second message to the same customer today is CONTACT_CAP_DAY; tomorrow is fine; send says capped', async () => {
        const o1 = await kit.makeOffer(A, { title: 'One' });
        const o2 = await kit.makeOffer(A, { title: 'Two' });
        const c = await kit.grantCustomer(A, { name: 'Twice' });
        const id1 = await queue(o1, c);
        const id2 = await queue(o2, c);
        expect((await open(id1)).status).toBe(200);
        const blocked = await open(id2);
        expect(blocked.status).toBe(409);
        expect(blocked.body.code).toBe('CONTACT_CAP_DAY');
        expect((await row(id2)).status).toBe('ready');
        expect(await usage()).toBe(1);
        const o3 = await kit.makeOffer(A, { title: 'Three' });
        const prev = await api(admin()).post(`/followup/offers/${o3._id}/send?preview=true`).send(body({ contactKeys: [c.key] }));
        expect(prev.body.counts).toMatchObject({ capped: 1, eligible: 0 });
        const real = await api(admin()).post(`/followup/offers/${o3._id}/send`).send(body({ contactKeys: [c.key] }));
        expect(real.body).toMatchObject({ queued: 0, counts: { capped: 1 } });
        kit.setClock(kit.at('10:00', { plusDays: 1 }));
        expect((await open(id2)).status).toBe(200);
    });

    test('perContactPerMonth: the third message in a month is CONTACT_CAP_MONTH', async () => {
        await kit.setConfig(A, { perContactPerDay: 3, perContactPerMonth: 2 });
        const offers = [await kit.makeOffer(A), await kit.makeOffer(A), await kit.makeOffer(A)];
        const c = await kit.grantCustomer(A);
        const ids = [];
        for (const o of offers) ids.push(await queue(o, c));
        expect((await open(ids[0])).status).toBe(200);
        expect((await open(ids[1])).status).toBe(200);
        const third = await open(ids[2]);
        expect(third.status).toBe(409);
        expect(third.body.code).toBe('CONTACT_CAP_MONTH');
        expect((await row(ids[2])).status).toBe('ready');
        expect(await usage()).toBe(2);
    });

    test('parallel opens for one customer never go over the per-day cap', async () => {
        const offers = [await kit.makeOffer(A), await kit.makeOffer(A), await kit.makeOffer(A), await kit.makeOffer(A)];
        const c = await kit.grantCustomer(A);
        const ids = [];
        for (const o of offers) ids.push(await queue(o, c));
        const res = await Promise.all(ids.map((id) => open(id)));
        const opened = await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, phoneHash: c.key, status: 'opened' });
        expect(res.filter((r) => r.status === 200).length).toBe(opened);
        expect(opened).toBeLessThanOrEqual(1);
        expect(await usage()).toBe(opened);
    });
});

describe('reminders', () => {
    const remind = (offer, cs, qs = '') => api(admin()).post(`/followup/offers/${offer._id}/remind${qs}`).send(body({ contactKeys: cs.map((c) => c.key) }));
    const outcome = async (offer, c) => {
        const r = await remind(offer, [c], '?preview=true');
        return Object.entries(r.body.counts).find(([k, v]) => k !== 'selected' && v === 1)[0];
    };

    test('first and second reminder reuse the SAME code with their own send key; a third is max_reminders; never a second voucher', async () => {
        await kit.setConfig(A, { perContactPerDay: 3, perContactPerMonth: 10 });
        const offer = await kit.makeOffer(A);
        const c = await queued(offer, 'Remind Me');
        const code = (await FollowupVoucher.findOne({ restaurant: A.restaurant._id, offer: offer._id }).lean()).code;

        expect(await outcome(offer, c)).toBe('not_sent_yet');                                // nothing opened yet
        const early = await remind(offer, [c]);
        expect(early.body).toMatchObject({ queued: 0, counts: { not_sent_yet: 1 } });
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, offer: offer._id })).toBe(1);

        await open(c.id);
        const r1 = await remind(offer, [c]);
        expect(r1.body).toMatchObject({ queued: 1, counts: { eligible: 1 } });
        const id1 = r1.body.items[0].outboxId;
        expect(await outcome(offer, c)).toBe('not_sent_yet');                                // reminder 1 not opened yet
        const t1 = await open(id1);
        expect(t1.status).toBe(200);
        expect(decoded(t1.body.url)).toContain('reminder');
        expect(decoded(t1.body.url)).toContain(formatCode(code));

        const r2 = await remind(offer, [c]);
        expect(r2.body.queued).toBe(1);
        const t2 = await open(r2.body.items[0].outboxId);
        expect(decoded(t2.body.url)).toContain(formatCode(code));
        expect(await outcome(offer, c)).toBe('max_reminders');
        expect((await remind(offer, [c])).body).toMatchObject({ queued: 0, counts: { max_reminders: 1 } });

        const vs = await FollowupVoucher.find({ restaurant: A.restaurant._id, offer: offer._id }).lean();
        expect(vs).toHaveLength(1);
        expect(vs[0]).toMatchObject({ code, reminderCount: 2 });
        const rows = await MessageOutbox.find({ restaurant: A.restaurant._id, offer: offer._id }).sort({ reminderNumber: 1 }).lean();
        expect(rows.map((r) => [r.kind, r.reminderNumber, r.templateKey])).toEqual([['send', 0, 'offer'], ['reminder', 1, 'reminder'], ['reminder', 2, 'reminder']]);
        expect(new Set(rows.map((r) => r.dedupeKey)).size).toBe(3);
        expect(rows[1].dedupeKey).toBe(`offer:${offer._id}:${c.key}:1`);
    });

    test('config.maxReminders below 2 is honoured; the first message may be opened or sent', async () => {
        await kit.setConfig(A, { maxReminders: 1, perContactPerDay: 3 });
        const offer = await kit.makeOffer(A);
        const c = await queued(offer, 'Max One');
        await open(c.id);
        await api(admin()).post(`/followup/outbox/${c.id}/mark-sent`);
        const r1 = await remind(offer, [c]);
        expect(r1.body.queued).toBe(1);
        await open(r1.body.items[0].outboxId);
        expect(await outcome(offer, c)).toBe('max_reminders');
        await kit.setConfig(A, { maxReminders: 0, perContactPerDay: 3 });
        const d = await queued(offer, 'Max Zero');
        await open(d.id);
        expect(await outcome(offer, d)).toBe('max_reminders');
    });

    test('parallel reminder requests produce one row per reminder number', async () => {
        await kit.setConfig(A, { perContactPerDay: 3 });
        const offer = await kit.makeOffer(A);
        const cs = [await queued(offer, 'P1'), await queued(offer, 'P2')];
        for (const c of cs) await open(c.id);
        const res = await Promise.all(Array.from({ length: 5 }, () => remind(offer, cs)));
        res.forEach((r) => expect(r.status).toBe(200));
        expect(res.reduce((a, r) => a + r.body.queued, 0)).toBe(2);
        for (const c of cs) {
            expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.key, kind: 'reminder' })).toBe(1);
            expect((await FollowupVoucher.findOne({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.key }).lean()).reminderCount).toBe(1);
        }
    });

    test('voucher_closed, no_voucher, opted-out and suppressed customers are never reminded; consent is re-checked when the reminder is opened', async () => {
        await kit.setConfig(A, { perContactPerDay: 3 });
        const offer = await kit.makeOffer(A);
        const closed = await queued(offer, 'Closed');
        const gone = await queued(offer, 'Gone');
        const stopped = await queued(offer, 'Stopped');
        const never = await kit.grantCustomer(A, { name: 'Never Sent' });
        for (const c of [closed, gone, stopped]) await open(c.id);
        await FollowupVoucher.updateOne({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: closed.key }, { $set: { status: 'redeemed' } });
        await consent.recordConsent({ restaurant: A.restaurant._id, phone: gone.phone, action: 'withdrawn', source: 'profile' });
        await Suppression.updateOne({ restaurant: A.restaurant._id, phoneHash: stopped.key }, { $setOnInsert: { reason: 'stop' } }, { upsert: true });
        const res = await remind(offer, [closed, gone, stopped, never, { key: 'e'.repeat(64) }]);
        expect(res.body).toMatchObject({ queued: 0, counts: { selected: 5, voucher_closed: 1, suppressed: 2, no_voucher: 1, not_found: 1, eligible: 0 } });
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id, offer: offer._id, kind: 'reminder' })).toBe(0);
        expect(await FollowupVoucher.countDocuments({ restaurant: A.restaurant._id, offer: offer._id })).toBe(3);

        const ok = await queued(offer, 'Reminded');
        await open(ok.id);
        const r = await remind(offer, [ok]);
        await consent.recordConsent({ restaurant: A.restaurant._id, phone: ok.phone, action: 'withdrawn', source: 'profile' });
        expect((await open(r.body.items[0].outboxId)).status).toBe(409);
        expect((await row(r.body.items[0].outboxId)).status).toBe('ready');
    });

    test('reminders respect the per-contact day cap and quiet hours', async () => {
        const offer = await kit.makeOffer(A);
        const c = await queued(offer, 'Capped');
        await open(c.id);                                                  // default perContactPerDay 1: used today
        expect(await outcome(offer, c)).toBe('capped');
        kit.setClock(kit.at('10:00', { plusDays: 1 }));
        const r = await remind(offer, [c]);
        expect(r.body.queued).toBe(1);
        kit.setClock(kit.at('22:00', { plusDays: 1 }));
        expect((await open(r.body.items[0].outboxId)).body.code).toBe('OUTSIDE_QUIET_HOURS');
    });

    test('a reminder counted but whose row is missing (crash) is finished, not skipped', async () => {
        await kit.setConfig(A, { perContactPerDay: 3 });
        const offer = await kit.makeOffer(A);
        const c = await queued(offer, 'Crash');
        await open(c.id);
        await FollowupVoucher.updateOne({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.key }, { $set: { reminderCount: 1 } });
        const r = await remind(offer, [c]);
        expect(r.body.queued).toBe(1);
        const rows = await MessageOutbox.find({ restaurant: A.restaurant._id, offer: offer._id, kind: 'reminder' }).lean();
        expect(rows.map((x) => x.reminderNumber)).toEqual([1]);
        expect((await FollowupVoucher.findOne({ restaurant: A.restaurant._id, offer: offer._id }).lean()).reminderCount).toBe(1);
    });
});

describe('mark-sent and cancel', () => {
    const post = (id, op) => api(admin()).post(`/followup/outbox/${id}/${op}`);

    test('mark-sent only from opened; sent cannot be opened, cancelled or marked again', async () => {
        const offer = await kit.makeOffer(A);
        const c = await queued(offer, 'Sent');
        const early = await post(c.id, 'mark-sent');
        expect(early.status).toBe(409);
        expect(early.body).toMatchObject({ success: false, code: 'NOT_OPENED' });
        await open(c.id);
        const ok = await post(c.id, 'mark-sent');
        expect(ok.status).toBe(200);
        expect(ok.body.item).toMatchObject({ id: c.id, status: 'sent' });
        expect(ok.body.item.sentAt).toBeTruthy();
        expect((await post(c.id, 'mark-sent')).body.code).toBe('NOT_OPENED');
        const reopen = await open(c.id);
        expect(reopen.status).toBe(409);
        expect(reopen.body.code).toBe('NOT_OPENABLE');
        expect((await post(c.id, 'cancel')).status).toBe(409);
        expect((await row(c.id)).status).toBe('sent');
    });

    test('cancel works from ready and opened; cancelled cannot be opened; unknown ids 404; the send key stays used', async () => {
        const offer = await kit.makeOffer(A);
        const a = await queued(offer, 'Cancel Ready');
        const b = await queued(offer, 'Cancel Opened');
        const cancelled = await post(a.id, 'cancel');
        expect(cancelled.status).toBe(200);
        expect(cancelled.body.item.status).toBe('cancelled');
        expect((await open(a.id)).body.code).toBe('NOT_OPENABLE');
        expect((await post(a.id, 'mark-sent')).status).toBe(409);
        await open(b.id);
        expect((await post(b.id, 'cancel')).body.item.status).toBe('cancelled');
        expect(await usage()).toBe(1);                                      // an opened-then-cancelled row stays counted
        expect((await post(b.id, 'cancel')).body.code).toBe('NOT_CANCELLABLE');
        const missing = '0123456789abcdef01234567';
        for (const op of ['open', 'mark-sent', 'cancel']) expect((await post(missing, op)).status).toBe(404);
        const again = await api(admin()).post(`/followup/offers/${offer._id}/send`).send(body({ contactKeys: [a.key] }));
        expect(again.body.counts.already_sent).toBe(1);
    });
});
