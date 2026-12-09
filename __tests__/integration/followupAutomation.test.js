/**
 * Customer Follow-up Slice 4: the automation evaluator (services/followupAutomation.js). Who each rule picks, who it
 * never touches (consent / STOP / suppressed), the per-customer-per-period dedupe (also under a race), caps, quiet
 * hours, the two modes, the outbox rows and the worker sending a first-visit message that has no offer or voucher.
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant } = require('./helpers/seed');
const kit = require('./helpers/followupAutomationKit');

const { req_, auto, customer, setDates, md, setAuto, evaluate, rowsOf, wipe, DAY, HOUR, Order, FollowupVoucher, FollowupAutomationRun, FollowupAutomationLog, MessageOutbox, Restaurant } = kit;
const Suppression = req_('models/suppression');
const PlatformSuppression = req_('models/platformSuppression');
const consent = req_('services/followupConsent');
const mock = req_('utils/messaging/mock');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
let A; let B;
const IST = 'Asia/Kolkata';
const REVIEW = 'https://g.page/r/restaurant-a/review';

beforeAll(async () => {
    A = await seedTenant({ label: 'auA' });
    B = await seedTenant({ label: 'auB' });
    for (const t of [A, B]) { await kit.enable(t); await kit.setLimit(t, 1000); }
});
beforeEach(async () => {
    kit.setClock(kit.at('12:00'));
    await wipe(A, B);
    await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { timezone: IST, status: 'active' } });
    await kit.mockMode(A);
    await kit.mockMode(B);
    mock._reset();
});
afterEach(() => { kit.restoreClock(); jest.restoreAllMocks(); });

describe('birthday and anniversary', () => {
    test('picks the customers whose date is today, queues one pending mock row with a voucher, nobody else', async () => {
        const offer = await kit.makeOffer(A, { occasion: 'birthday' });
        const today = await customer(A); await setDates(A, today, { birthday: md(0) });
        const tomorrow = await customer(A); await setDates(A, tomorrow, { birthday: md(1) });
        const anniv = await customer(A); await setDates(A, anniv, { anniversary: md(0) });
        await setAuto(A, 'birthday', { offer: offer._id });

        const r = await evaluate(A);
        expect(r.by.birthday).toMatchObject({ queued: 1 });
        const rows = await rowsOf(A);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            phoneHash: today.key, kind: 'automation', automationType: 'birthday', status: 'pending', channel: 'mock', templateKey: 'automation_birthday', reminderNumber: 0,
        });
        expect(rows[0].offer.toString()).toBe(offer._id.toString());
        expect(rows[0].voucher).toBeTruthy();
        expect(rows[0].dedupeKey).toMatch(/^auto:birthday:/);
        expect(rows[0].phoneMasked).not.toMatch(/\d{10}/);
        expect(await FollowupVoucher.countDocuments({ restaurant: A.restaurant._id, offer: offer._id })).toBe(1);

        await setAuto(A, 'anniversary', { offer: offer._id });
        const r2 = await evaluate(A, { types: ['anniversary'] });
        expect(r2.by.anniversary.queued).toBe(1);
        expect((await rowsOf(A, { automationType: 'anniversary' }))[0].phoneHash).toBe(anniv.key);
    });

    test('daysBefore looks that many days ahead (and across the year end)', async () => {
        kit.setClock(new Date('2026-12-30T06:30:00Z')); // 12:00 IST
        const offer = await kit.makeOffer(A);
        const ny = await customer(A); await setDates(A, ny, { birthday: [1, 2] });
        const soon = await customer(A); await setDates(A, soon, { birthday: [1, 5] });
        await setAuto(A, 'birthday', { offer: offer._id, params: { daysBefore: 3 } });
        const r = await evaluate(A);
        expect(r.by.birthday.queued).toBe(1);
        const row = (await rowsOf(A))[0];
        expect(row.phoneHash).toBe(ny.key);
        expect(row.dedupeKey).toMatch(/:2027$/); // period = year of the occasion
    });

    test('29 Feb is queued on 28 Feb in a non-leap year, and on 29 Feb in a leap year (never twice)', async () => {
        kit.setClock(new Date('2027-02-28T06:30:00Z'));
        const offer = await kit.makeOffer(A);
        const leapling = await customer(A); await setDates(A, leapling, { birthday: [2, 29] });
        await setAuto(A, 'birthday', { offer: offer._id });
        expect((await evaluate(A)).by.birthday.queued).toBe(1);

        await wipe(A);
        kit.setClock(new Date('2028-02-28T06:30:00Z'));
        const offer2 = await kit.makeOffer(A);
        const leapling2 = await customer(A); await setDates(A, leapling2, { birthday: [2, 29] });
        await setAuto(A, 'birthday', { offer: offer2._id });
        expect((await evaluate(A)).by.birthday.queued).toBe(0);
        kit.setClock(new Date('2028-02-29T06:30:00Z'));
        const offer3 = await kit.makeOffer(A);
        await setAuto(A, 'birthday', { offer: offer3._id });
        expect((await evaluate(A)).by.birthday.queued).toBe(1);
    });

    test('"today" is read in the restaurant timezone', async () => {
        // 2026-12-31 19:00 UTC = 1 Jan 00:30 in Kolkata, still 31 Dec in New York
        kit.setClock(new Date('2026-12-31T19:00:00Z'));
        const offer = await kit.makeOffer(A);
        const jan1 = await customer(A); await setDates(A, jan1, { birthday: [1, 1] });
        const dec31 = await customer(A); await setDates(A, dec31, { birthday: [12, 31] });
        await setAuto(A, 'birthday', { offer: offer._id });
        let r = await evaluate(A);
        expect(r.by.birthday.queued).toBe(1);
        expect((await rowsOf(A))[0].phoneHash).toBe(jan1.key);
        // 00:30 is inside quiet hours: queued for the next opening (09:00 Kolkata), not sent now
        expect((await rowsOf(A))[0].nextAttemptAt.getTime()).toBe(new Date('2027-01-01T03:30:00Z').getTime());

        await wipe(A);
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { timezone: 'America/New_York' } });
        const offer2 = await kit.makeOffer(A, { title: 'Other' });
        const j = await customer(A); await setDates(A, j, { birthday: [1, 1] });
        const d = await customer(A); await setDates(A, d, { birthday: [12, 31] });
        await setAuto(A, 'birthday', { offer: offer2._id });
        r = await evaluate(A);
        expect(r.by.birthday.queued).toBe(1);
        expect((await rowsOf(A))[0].phoneHash).toBe(d.key);
    });

    test('consent, withdrawal, local STOP and platform STOP exclude a customer; the counts say why', async () => {
        const offer = await kit.makeOffer(A);
        const ok = await customer(A); await setDates(A, ok, { birthday: md(0) });
        const withdrawn = await customer(A); await setDates(A, withdrawn, { birthday: md(0) });
        await consent.recordConsent({ restaurant: A.restaurant._id, phone: withdrawn.phone, action: 'withdrawn', source: 'profile' });
        await setDates(A, withdrawn, { birthday: md(0) }); // withdrawal clears dates: put it back to prove consent is what excludes
        const neverAsked = await customer(A, { consented: false });
        await kit.req_('models/followupContact').create({ restaurant: A.restaurant._id, phoneKey: kit.toPhoneKey(neverAsked.phone), phoneHash: neverAsked.key, name: 'No Ask', birthdayMonth: md(0)[0], birthdayDay: md(0)[1] });
        const stopLocal = await customer(A); await setDates(A, stopLocal, { birthday: md(0) });
        await Suppression.create({ restaurant: A.restaurant._id, phoneHash: stopLocal.key, reason: 'stop' });
        const stopPlatform = await customer(A); await setDates(A, stopPlatform, { birthday: md(0) });
        await PlatformSuppression.create({ phoneHash: stopPlatform.key, reason: 'stop' });
        await setAuto(A, 'birthday', { offer: offer._id });

        const r = await evaluate(A);
        expect(r.by.birthday.queued).toBe(1);
        expect((await rowsOf(A)).map((x) => x.phoneHash)).toEqual([ok.key]);
        const why = r.by.birthday.reasons;
        expect(why.noConsent).toBeGreaterThanOrEqual(1); // never asked
        expect(why.suppressed).toBeGreaterThanOrEqual(2); // local STOP and platform STOP (a withdrawal also counts as one)
        expect(why.noConsent + why.suppressed).toBe(4);
    });

    test('a customer who already has that offer is skipped as already sent; a paused offer queues nothing', async () => {
        const offer = await kit.makeOffer(A);
        const c = await customer(A); await setDates(A, c, { birthday: md(0) });
        await kit.queue(api, A, offer, [c]); // a manual send of the same offer first
        await setAuto(A, 'birthday', { offer: offer._id });
        let r = await evaluate(A);
        expect(r.by.birthday).toMatchObject({ queued: 0, reasons: { alreadySent: 1 } });
        expect(await rowsOf(A)).toHaveLength(0);

        const paused = await kit.makeOffer(A, { title: 'Paused', status: 'paused' });
        await setAuto(A, 'birthday', { offer: paused._id });
        r = await evaluate(A);
        expect(r.by.birthday).toMatchObject({ queued: 0, reasons: { offerInactive: 1 } });
    });
});

describe('dedupe', () => {
    test('running twice queues once; the second run reports it as already sent', async () => {
        const offer = await kit.makeOffer(A);
        const c = await customer(A); await setDates(A, c, { birthday: md(0) });
        await setAuto(A, 'birthday', { offer: offer._id });
        expect((await evaluate(A)).by.birthday.queued).toBe(1);
        const second = await evaluate(A);
        expect(second.by.birthday).toMatchObject({ queued: 0, reasons: { alreadySent: 1 } });
        expect(await rowsOf(A)).toHaveLength(1);
        expect(await FollowupAutomationRun.countDocuments({ restaurant: A.restaurant._id })).toBe(1);
    });

    test('two evaluators racing for the same customers queue each message exactly once', async () => {
        const offer = await kit.makeOffer(A);
        for (let i = 0; i < 6; i++) { const c = await customer(A); await setDates(A, c, { birthday: md(0) }); }
        await setAuto(A, 'birthday', { offer: offer._id });
        const [r1, r2] = await Promise.all([evaluate(A), evaluate(A)]);
        expect(r1.by.birthday.queued + r2.by.birthday.queued).toBe(6);
        expect(await rowsOf(A)).toHaveLength(6);
        expect(await FollowupVoucher.countDocuments({ restaurant: A.restaurant._id })).toBe(6);
        expect(await FollowupAutomationRun.countDocuments({ restaurant: A.restaurant._id })).toBe(6);
    });

    test('a different year is a new period (a new offer is needed for a new code)', async () => {
        const offer = await kit.makeOffer(A);
        const c = await customer(A); await setDates(A, c, { birthday: md(0) });
        await setAuto(A, 'birthday', { offer: offer._id });
        await evaluate(A);
        const next = await kit.makeOffer(A, { title: 'Next year', validTo: kit.ymd(400) });
        kit.setClock(new Date(Date.now() + 365 * DAY));
        await setAuto(A, 'birthday', { offer: next._id });
        const r = await evaluate(A);
        expect(r.by.birthday.queued).toBe(1);
        expect(await rowsOf(A)).toHaveLength(2);
    });
});

describe('caps and quiet hours', () => {
    test('per-customer daily cap: a customer who already got a message today is capped', async () => {
        const offer = await kit.makeOffer(A);
        const c = await customer(A); await setDates(A, c, { birthday: md(0) });
        const other = await kit.makeOffer(A, { title: 'Earlier' });
        const [id] = await kit.queue(api, A, other, [c]);
        await MessageOutbox.updateOne({ restaurant: A.restaurant._id, _id: id }, { $set: { status: 'sent', sentAt: new Date(Date.now()) } });
        await setAuto(A, 'birthday', { offer: offer._id });
        const r = await evaluate(A);
        expect(r.by.birthday).toMatchObject({ queued: 0, reasons: { capped: 1 } });
    });

    test('the restaurant daily cap limits how many are queued in one go', async () => {
        await kit.mockMode(A, { dailyCap: 2 });
        const offer = await kit.makeOffer(A);
        for (let i = 0; i < 4; i++) { const c = await customer(A); await setDates(A, c, { birthday: md(0) }); }
        await setAuto(A, 'birthday', { offer: offer._id });
        const r = await evaluate(A);
        expect(r.by.birthday).toMatchObject({ queued: 2, reasons: { capped: 2 } });
        expect((await evaluate(A)).by.birthday.queued).toBe(0); // the two waiting rows still use the cap
    });

    test('outside the send window the row is queued for the next opening; wa.me rows are simply ready', async () => {
        kit.setClock(kit.at('22:30'));
        const offer = await kit.makeOffer(A);
        const c = await customer(A); await setDates(A, c, { birthday: md(0) });
        await setAuto(A, 'birthday', { offer: offer._id });
        const r = await evaluate(A);
        expect(r.by.birthday.queued).toBe(1);
        const row = (await rowsOf(A))[0];
        expect(row.status).toBe('pending');
        expect(row.nextAttemptAt.getTime()).toBe(kit.at('09:00', { plusDays: 1 }).getTime());

        await wipe(A);
        await kit.setConfig(A, { mode: 'whatsapp_link' });
        const offer2 = await kit.makeOffer(A, { title: 'Link' });
        const c2 = await customer(A); await setDates(A, c2, { birthday: md(0) });
        await setAuto(A, 'birthday', { offer: offer2._id });
        await evaluate(A);
        expect(await rowsOf(A)).toEqual([expect.objectContaining({ status: 'ready', channel: 'whatsapp_link' })]);
    });
});

describe('modes', () => {
    test('mock -> pending rows the worker sends; whatsapp_link -> ready rows, still logged as queued', async () => {
        const offer = await kit.makeOffer(A);
        const c = await customer(A); await setDates(A, c, { birthday: md(0) });
        await setAuto(A, 'birthday', { offer: offer._id });
        await evaluate(A);
        let row = (await rowsOf(A))[0];
        expect(row).toMatchObject({ status: 'pending', channel: 'mock' });
        const worked = await kit.run(A);
        expect(worked.sent).toBe(1);
        expect(await MessageOutbox.findById(row._id).lean()).toMatchObject({ status: 'sent' });

        await wipe(A);
        await kit.setConfig(A, { mode: 'whatsapp_link' });
        const offer2 = await kit.makeOffer(A, { title: 'Second' });
        const c2 = await customer(A); await setDates(A, c2, { birthday: md(0) });
        await setAuto(A, 'birthday', { offer: offer2._id });
        const r = await evaluate(A);
        expect(r.by.birthday.queued).toBe(1);
        row = (await rowsOf(A))[0];
        expect(row).toMatchObject({ status: 'ready', channel: 'whatsapp_link' });
        expect(await FollowupAutomationLog.countDocuments({ restaurant: A.restaurant._id })).toBe(1);
        const opened = await api(A.users.admin).post(`/followup/outbox/${row._id}/open`);
        expect(opened.status).toBe(200);
        expect(decodeURIComponent(opened.body.url)).toContain('Happy birthday');
        expect(opened.body.url).toMatch(/^https:\/\/wa\.me\//);
    });
});

describe('inactive', () => {
    test('last PAID visit more than inactiveDays ago; unpaid, cancelled and never-ordered customers are not inactive', async () => {
        const offer = await kit.makeOffer(A);
        const lapsed = await customer(A, { hoursAgo: 60 * 24 });
        const recent = await customer(A, { hoursAgo: [10 * 24, 70 * 24] });
        const unpaidOnly = await customer(A, { hoursAgo: 60 * 24, paymentStatus: 'Pending' });
        const cancelled = await customer(A, { hoursAgo: 60 * 24, status: 'cancelled' });
        const never = await customer(A);
        await setAuto(A, 'inactive', { offer: offer._id, params: { inactiveDays: 30, cooldownDays: 90 } });
        const r = await evaluate(A);
        expect(r.by.inactive.queued).toBe(1);
        const rows = await rowsOf(A);
        expect(rows.map((x) => x.phoneHash)).toEqual([lapsed.key]);
        expect(rows[0].dedupeKey).toMatch(/^auto:inactive:/);
        expect([recent, unpaidOnly, cancelled, never].map((c) => c.key)).not.toContain(rows[0].phoneHash);
    });

    test('edge: exactly inactiveDays ago is not inactive yet, one day more is', async () => {
        const offer = await kit.makeOffer(A);
        const edge = await customer(A, { hoursAgo: 30 * 24 });
        const over = await customer(A, { hoursAgo: 31 * 24 });
        await setAuto(A, 'inactive', { offer: offer._id, params: { inactiveDays: 30 } });
        await evaluate(A);
        expect((await rowsOf(A)).map((x) => x.phoneHash)).toEqual([over.key]);
        expect(edge.key).toBeTruthy();
    });

    test('cooldown: not messaged again before cooldownDays, and a new offer is needed for a new code', async () => {
        const offer = await kit.makeOffer(A);
        const c = await customer(A, { hoursAgo: 60 * 24 });
        await setAuto(A, 'inactive', { offer: offer._id, params: { inactiveDays: 30, cooldownDays: 30 } });
        expect((await evaluate(A)).by.inactive.queued).toBe(1);

        const second = await kit.makeOffer(A, { title: 'Win-back 2', validTo: kit.ymd(90) });
        await setAuto(A, 'inactive', { offer: second._id, params: { inactiveDays: 30, cooldownDays: 30 } });
        kit.setClock(new Date(Date.now() + 20 * DAY));
        expect((await evaluate(A)).by.inactive).toMatchObject({ queued: 0, reasons: { alreadySent: 1 } });
        kit.setClock(new Date(Date.now() + 12 * DAY)); // 32 days after the first message
        const r3 = await evaluate(A); expect(r3.by.inactive).toMatchObject({ queued: 1 });
        expect(await rowsOf(A, { phoneHash: c.key })).toHaveLength(2);
    });

    test('two racing evaluators queue an inactive customer once', async () => {
        const offer = await kit.makeOffer(A);
        for (let i = 0; i < 4; i++) await customer(A, { hoursAgo: 60 * 24 });
        await setAuto(A, 'inactive', { offer: offer._id });
        const [a, b] = await Promise.all([evaluate(A), evaluate(A)]);
        expect(a.by.inactive.queued + b.by.inactive.queued).toBe(4);
        expect(await rowsOf(A)).toHaveLength(4);
    });
});

describe('code_expiry', () => {
    async function sentVoucher(offer, over = {}) {
        const c = await customer(A);
        const [id] = await kit.queue(api, A, offer, [c]);
        await MessageOutbox.updateOne({ restaurant: A.restaurant._id, _id: id }, { $set: { status: 'sent', sentAt: new Date(Date.now() - 3 * DAY), ...over } });
        return { c, id };
    }

    test('reminds an issued, unredeemed voucher whose offer ends in daysBefore days, once', async () => {
        const ending = await kit.makeOffer(A, { title: 'Ends soon', validTo: kit.ymd(2) });
        const later = await kit.makeOffer(A, { title: 'Later', validTo: kit.ymd(5) });
        const a = await sentVoucher(ending);
        const redeemed = await sentVoucher(ending);
        await FollowupVoucher.updateOne({ restaurant: A.restaurant._id, phoneHash: redeemed.c.key }, { $set: { status: 'redeemed' } });
        await sentVoucher(later);
        await setAuto(A, 'code_expiry', { params: { daysBefore: 2 } });
        const r = await evaluate(A);
        expect(r.by.code_expiry.queued).toBe(1);
        const rows = await rowsOf(A);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ phoneHash: a.c.key, automationType: 'code_expiry', reminderNumber: 1, templateKey: 'automation_code_expiry' });
        expect(rows[0].offer.toString()).toBe(ending._id.toString());
        expect((await FollowupVoucher.findOne({ restaurant: A.restaurant._id, phoneHash: a.c.key }).lean()).reminderCount).toBe(1);
        expect((await evaluate(A)).by.code_expiry.queued).toBe(0);
    });

    test('reminder rules: the first message must have gone out, and the reminder allowance is shared with manual reminders', async () => {
        const offer = await kit.makeOffer(A, { validTo: kit.ymd(2) });
        const waiting = await sentVoucher(offer, { status: 'ready', sentAt: null });
        const maxed = await sentVoucher(offer);
        await FollowupVoucher.updateOne({ restaurant: A.restaurant._id, phoneHash: maxed.c.key }, { $set: { reminderCount: 2 } });
        await setAuto(A, 'code_expiry');
        const r = await evaluate(A);
        expect(r.by.code_expiry).toMatchObject({ queued: 0, reasons: { notSentYet: 1, maxReminders: 1 } });
        expect(waiting.c.key).toBeTruthy();
    });

    test('a race with a manual reminder never double-counts the voucher', async () => {
        const offer = await kit.makeOffer(A, { validTo: kit.ymd(2) });
        const { c } = await sentVoucher(offer);
        await setAuto(A, 'code_expiry');
        await Promise.all([evaluate(A), evaluate(A)]);
        expect((await FollowupVoucher.findOne({ restaurant: A.restaurant._id, phoneHash: c.key }).lean()).reminderCount).toBe(1);
        expect(await rowsOf(A)).toHaveLength(1);
    });
});

describe('first_visit', () => {
    test('first paid order at least delayHours ago and under 7 days ago; one thank-you ever; no offer or voucher', async () => {
        const due = await customer(A, { hoursAgo: 4 });
        const tooSoon = await customer(A, { hoursAgo: 1 });
        const tooOld = await customer(A, { hoursAgo: 8 * 24 });
        const unpaid = await customer(A, { hoursAgo: 4, paymentStatus: 'Pending' });
        const returning = await customer(A, { hoursAgo: [4, 20 * 24] }); // first order was 20 days ago
        await setAuto(A, 'first_visit', { params: { delayHours: 3, reviewUrl: REVIEW } });
        const r = await evaluate(A);
        expect(r.by.first_visit.queued).toBe(1);
        const rows = await rowsOf(A);
        expect(rows.map((x) => x.phoneHash)).toEqual([due.key]);
        expect(rows[0]).toMatchObject({ kind: 'automation', automationType: 'first_visit', templateKey: 'automation_first_visit', status: 'pending', offer: null, voucher: null });
        expect(rows[0].dedupeKey).toBe(`auto:first_visit:${due.key}:first`);
        expect(await FollowupVoucher.countDocuments({ restaurant: A.restaurant._id })).toBe(0);

        // later the 1-hour customer becomes due; the first one is never messaged again
        kit.setClock(new Date(Date.now() + 3 * HOUR));
        const again = await evaluate(A);
        expect(again.by.first_visit.queued).toBe(1);
        expect((await rowsOf(A, { phoneHash: tooSoon.key }))).toHaveLength(1);
        expect((await rowsOf(A, { phoneHash: due.key }))).toHaveLength(1);
        expect([tooOld, unpaid, returning].map((c) => c.key).some((k) => rows.some((x) => x.phoneHash === k))).toBe(false);
    });

    test('the worker sends it in mock mode and a wa.me row opens with the review link filled in', async () => {
        await customer(A, { name: 'Meera Shah', hoursAgo: 5 });
        await setAuto(A, 'first_visit', { params: { delayHours: 3, reviewUrl: REVIEW } });
        await evaluate(A);
        const sendSpy = jest.spyOn(mock, 'send');
        const out = await kit.run(A);
        expect(out).toMatchObject({ processed: 1, sent: 1 });
        const arg = sendSpy.mock.calls[0][0];
        expect(arg.text).toContain(REVIEW);
        expect(arg.text).toContain('Meera');
        expect(arg.text).not.toContain('{');
        expect(arg.template.key).toBe('automation_first_visit');
        expect((await rowsOf(A))[0]).toMatchObject({ status: 'sent' });

        await wipe(A);
        await kit.setConfig(A, { mode: 'whatsapp_link' });
        await customer(A, { name: 'Ravi Kumar', hoursAgo: 5 });
        await setAuto(A, 'first_visit', { params: { delayHours: 3, reviewUrl: REVIEW } });
        await evaluate(A);
        const row = (await rowsOf(A))[0];
        expect(row.status).toBe('ready');
        const opened = await api(A.users.admin).post(`/followup/outbox/${row._id}/open`);
        expect(opened.status).toBe(200);
        const text = decodeURIComponent(opened.body.url);
        expect(text).toContain(REVIEW);
        expect(text).toContain('Ravi');
        expect(text).not.toContain('{');
        expect(opened.body.item).toMatchObject({ offerId: null, offerTitle: '', automationType: 'first_visit', kind: 'automation' });
        expect((await api(A.users.admin).get('/followup/outbox')).body.items).toHaveLength(1);
        expect((await api(A.users.admin).get('/followup/outbox?kind=automation')).body.items).toHaveLength(1);
    });

    test('a consented-only rule: a customer who never agreed gets nothing', async () => {
        await customer(A, { hoursAgo: 5, consented: false });
        await setAuto(A, 'first_visit', { params: { delayHours: 3, reviewUrl: REVIEW } });
        const r = await evaluate(A);
        expect(r.by.first_visit.queued).toBe(0);
        expect(await rowsOf(A)).toHaveLength(0);
    });
});

describe('gates and the timer', () => {
    test('a locked, suspended or plan-less restaurant is not evaluated; a disabled automation never runs', async () => {
        const offer = await kit.makeOffer(A);
        const c = await customer(A); await setDates(A, c, { birthday: md(0) });
        await setAuto(A, 'birthday', { offer: offer._id });
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { status: 'suspended' } });
        expect((await evaluate(A)).gated).toBe('RESTAURANT_INACTIVE');
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { status: 'active' } });
        await kit.enable(A, false);
        expect((await evaluate(A)).gated).toBe('FEATURE_OFF');
        await kit.enable(A, true);
        await FollowupAutomationRun.deleteMany({ restaurant: A.restaurant._id });
        await auto.listAutomations(A.restaurant._id);
        await kit.req_('models/followupAutomation').updateOne({ restaurant: A.restaurant._id, type: 'birthday' }, { $set: { enabled: false } });
        expect((await evaluate(A)).results).toEqual([]);
        expect(await rowsOf(A)).toHaveLength(0);
    });

    test('runAllTenants walks every tenant with something on, each in its own scope', async () => {
        const offerA = await kit.makeOffer(A);
        const offerB = await kit.makeOffer(B);
        const ca = await customer(A); await setDates(A, ca, { birthday: md(0) });
        const cb = await customer(B); await setDates(B, cb, { birthday: md(0) });
        await setAuto(A, 'birthday', { offer: offerA._id });
        await setAuto(B, 'birthday', { offer: offerB._id });
        const r = await auto.runAllTenants({ now: new Date(Date.now()) });
        expect(r.queued).toBeGreaterThanOrEqual(2);
        expect((await rowsOf(A)).map((x) => x.phoneHash)).toEqual([ca.key]);
        expect((await rowsOf(B)).map((x) => x.phoneHash)).toEqual([cb.key]);
        // the log of the timer records what was queued, per tenant
        expect(await FollowupAutomationLog.countDocuments({ restaurant: A.restaurant._id, trigger: 'timer' })).toBe(1);
        expect(await FollowupAutomationLog.countDocuments({ restaurant: B.restaurant._id, trigger: 'timer' })).toBe(1);
    });

    test('the job is registered every 15 minutes unless FOLLOWUP_AUTOMATION_DISABLED is true', () => {
        const registered = (env) => {
            const calls = [];
            jest.isolateModules(() => {
                const prev = process.env.FOLLOWUP_AUTOMATION_DISABLED;
                if (env === undefined) delete process.env.FOLLOWUP_AUTOMATION_DISABLED; else process.env.FOLLOWUP_AUTOMATION_DISABLED = env;
                try {
                    const sched = require('../../utils/scheduler');
                    jest.spyOn(sched, 'scheduleJob').mockImplementation((...a) => { calls.push(a); });
                    require('../../services/followupAutomation').startFollowupAutomationJob();
                } finally {
                    if (prev === undefined) delete process.env.FOLLOWUP_AUTOMATION_DISABLED; else process.env.FOLLOWUP_AUTOMATION_DISABLED = prev;
                }
            });
            return calls;
        };
        const on = registered(undefined);
        expect(on).toHaveLength(1);
        expect(on[0][0]).toBe('followup-automation');
        expect(on[0][1]).toBe(15 * 60 * 1000);
        expect(registered('true')).toHaveLength(0);
    });
});

describe('tenant isolation', () => {
    test('A\'s evaluator never reads or queues B\'s customers, vouchers or orders', async () => {
        const offerA = await kit.makeOffer(A);
        const offerB = await kit.makeOffer(B);
        const cb = await customer(B, { hoursAgo: 60 * 24 }); await setDates(B, cb, { birthday: md(0) });
        await setAuto(A, 'birthday', { offer: offerA._id });
        await setAuto(A, 'inactive', { offer: offerA._id });
        await setAuto(A, 'first_visit', { params: { reviewUrl: REVIEW } });
        const r = await evaluate(A);
        expect(r.results.reduce((s, x) => s + x.queued, 0)).toBe(0);
        expect(await rowsOf(B)).toHaveLength(0);
        expect(await FollowupVoucher.countDocuments({ restaurant: B.restaurant._id })).toBe(0);
        // an offer id of the other tenant is not usable as an automation offer
        await setAuto(A, 'birthday', { offer: offerB._id });
        expect((await evaluate(A, { types: ['birthday'] })).by.birthday).toMatchObject({ queued: 0, reasons: { offerInactive: 1 } });
        expect(await Order.countDocuments({ restaurant: A.restaurant._id })).toBe(0);
    });
});
