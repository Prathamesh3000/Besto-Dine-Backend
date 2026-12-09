/**
 * Customer Follow-up Slice 4: the automation API (/followup/automations): shape, validation, permissions,
 * tenant isolation, preview without side effects, run-now, the log, audit rows and the automation templates.
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');
const kit = require('./helpers/followupAutomationKit');

const { req_, customer, setDates, md, rowsOf, wipe, FollowupVoucher, FollowupAutomationRun, FollowupAutomationLog, FollowupAutomation, MessageOutbox, Restaurant } = kit;
const TenantAudit = req_('models/tenantAudit');
const MessageTemplate = req_('models/messageTemplate');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
const REVIEW = 'https://g.page/r/restaurant-a/review';
let A; let B; let D; let mgr; let mgrNoPerm;
const put = (t, type, body, u = t.users.admin) => api(u).put(`/followup/automations/${type}`).send(body);
const audits = (t, action) => TenantAudit.countDocuments({ restaurant: t.restaurant._id, action });

beforeAll(async () => {
    A = await seedTenant({ label: 'apA' });
    B = await seedTenant({ label: 'apB' });
    D = await seedTenant({ label: 'apD' }); // feature off
    await kit.enable(A); await kit.enable(B); await kit.enable(D, false);
    await kit.setLimit(A, 1000);
    mgr = await createUser({ name: 'Mgr', email: `mgr.${A.slug}@staff.test`, role: 'manager', restaurant: A.restaurant._id, branch: null, permissions: { followup: true } });
    mgrNoPerm = await createUser({ name: 'Mgr2', email: `mgr2.${A.slug}@staff.test`, role: 'manager', restaurant: A.restaurant._id, branch: null, permissions: { crm: true } });
});
beforeEach(async () => {
    kit.setClock(kit.at('12:00'));
    await wipe(A, B);
    await TenantAudit.deleteMany({ restaurant: { $in: [A.restaurant._id, B.restaurant._id] } });
    await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { timezone: 'Asia/Kolkata', status: 'active' } });
    await kit.mockMode(A);
});
afterEach(() => { kit.restoreClock(); jest.restoreAllMocks(); });

describe('GET /automations', () => {
    test('always returns all five types, off, with default params and templates', async () => {
        const res = await api(A.users.admin).get('/followup/automations');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, mode: 'mock', canAutoSend: true });
        expect(res.body.automations.map((a) => a.type)).toEqual(['birthday', 'anniversary', 'inactive', 'code_expiry', 'first_visit']);
        const by = Object.fromEntries(res.body.automations.map((a) => [a.type, a]));
        for (const a of res.body.automations) expect(a).toMatchObject({ enabled: false, offerId: null, lastRunAt: null, lastRun: null, templateKey: `automation_${a.type}` });
        expect(by.birthday.params).toEqual({ daysBefore: 0 });
        expect(by.anniversary.params).toEqual({ daysBefore: 0 });
        expect(by.inactive.params).toEqual({ inactiveDays: 30, cooldownDays: 90 });
        expect(by.code_expiry.params).toEqual({ daysBefore: 2 });
        expect(by.first_visit.params).toEqual({ delayHours: 3, reviewUrl: '' });
        expect(by.birthday.label).toBeTruthy();
    });

    test('canAutoSend follows the mode: wa.me mode only prepares ready rows', async () => {
        await kit.setConfig(A, { mode: 'whatsapp_link' });
        const res = await api(A.users.admin).get('/followup/automations');
        expect(res.body).toMatchObject({ mode: 'whatsapp_link', canAutoSend: false });
        await kit.setConfig(A, null);
        expect((await api(A.users.admin).get('/followup/automations')).body).toMatchObject({ mode: 'whatsapp_link', canAutoSend: false });
    });
});

describe('PUT /automations/:type', () => {
    test('saves, returns the automation, merges params over the defaults, and is audited (no review link in the audit)', async () => {
        const offer = await kit.makeOffer(A);
        const res = await put(A, 'birthday', { enabled: true, offerId: String(offer._id), params: { daysBefore: 3 } });
        expect(res.status).toBe(200);
        expect(res.body.automation).toMatchObject({ type: 'birthday', enabled: true, offerId: String(offer._id), params: { daysBefore: 3 }, templateKey: 'automation_birthday' });
        expect((await api(A.users.admin).get('/followup/automations')).body.automations[0]).toMatchObject({ enabled: true, params: { daysBefore: 3 } });
        expect(await audits(A, 'followup.automation_changed')).toBe(1);

        const fv = await put(A, 'first_visit', { enabled: true, params: { reviewUrl: REVIEW, delayHours: 5 } });
        expect(fv.status).toBe(200);
        expect(fv.body.automation.params).toEqual({ delayHours: 5, reviewUrl: REVIEW });
        const log = await TenantAudit.find({ restaurant: A.restaurant._id, action: 'followup.automation_changed' }).lean();
        expect(JSON.stringify(log)).not.toContain('g.page');

        const off = await put(A, 'birthday', { enabled: false });
        expect(off.body.automation).toMatchObject({ enabled: false, offerId: String(offer._id), params: { daysBefore: 3 } });
    });

    test('plain-words 400 AUTOMATION_INVALID for every bad input; nothing is saved', async () => {
        const live = await kit.makeOffer(A);
        const draft = await kit.makeOffer(A, { title: 'Draft', status: 'draft' });
        const foreign = await kit.makeOffer(B);
        const cases = [
            ['birthday', { enabled: true }, /offer/i],
            ['birthday', { enabled: true, offerId: String(draft._id) }, /active offer/i],
            ['birthday', { enabled: true, offerId: String(foreign._id) }, /not found/i],
            ['birthday', { enabled: true, offerId: 'not-an-id' }, /not found/i],
            ['birthday', { enabled: true, offerId: String(live._id), params: { daysBefore: 8 } }, /0 to 7/],
            ['birthday', { enabled: true, offerId: String(live._id), params: { daysBefore: -1 } }, /0 to 7/],
            ['birthday', { enabled: true, offerId: String(live._id), params: { daysBefore: 1.5 } }, /whole number/],
            ['birthday', { enabled: true, offerId: String(live._id), params: { daysBefore: '2' } }, /whole number/],
            ['birthday', { enabled: true, offerId: String(live._id), params: { bogus: 1 } }, /Unknown setting/],
            ['birthday', { enabled: true, offerId: String(live._id), params: [1] }, /params/],
            ['birthday', { enabled: 'yes', offerId: String(live._id) }, /true or false/],
            ['birthday', { enabled: true, offerId: String(live._id), extra: 1 }, /Unknown field/],
            ['anniversary', { enabled: true }, /offer/i],
            ['inactive', { enabled: true, offerId: String(live._id), params: { inactiveDays: 13 } }, /14 to 365/],
            ['inactive', { enabled: true, offerId: String(live._id), params: { inactiveDays: 366 } }, /14 to 365/],
            ['inactive', { enabled: true, offerId: String(live._id), params: { cooldownDays: 29 } }, /30 to 365/],
            ['code_expiry', { enabled: true, params: { daysBefore: 0 } }, /1 to 7/],
            ['code_expiry', { enabled: true, params: { daysBefore: 8 } }, /1 to 7/],
            ['code_expiry', { enabled: true, offerId: String(live._id) }, /fixed offer/],
            ['first_visit', { enabled: true }, /review/i],
            ['first_visit', { enabled: true, params: { reviewUrl: 'http://example.com/r' } }, /https/],
            ['first_visit', { enabled: true, params: { reviewUrl: 'javascript:alert(1)' } }, /https/],
            ['first_visit', { enabled: true, params: { reviewUrl: 'https://exa mple.com/r' } }, /https/],
            ['first_visit', { enabled: true, params: { reviewUrl: REVIEW, delayHours: 0 } }, /1 to 72/],
            ['first_visit', { enabled: true, params: { reviewUrl: REVIEW, delayHours: 73 } }, /1 to 72/],
            ['first_visit', { enabled: true, offerId: String(live._id), params: { reviewUrl: REVIEW } }, /fixed offer/],
        ];
        for (const [type, body, msg] of cases) {
            const res = await put(A, type, body);
            expect([type, JSON.stringify(body), res.status, res.body.code]).toEqual([type, JSON.stringify(body), 400, 'AUTOMATION_INVALID']);
            expect(res.body.message).toMatch(msg);
        }
        expect(await FollowupAutomation.countDocuments({ restaurant: A.restaurant._id })).toBe(0);
        expect(await audits(A, 'followup.automation_changed')).toBe(0);
        expect((await put(A, 'bogus', { enabled: false })).status).toBe(404);
        expect((await put(A, 'birthday', 'text')).status).toBe(400);
    });

    test('an offer that is no longer active cannot stay switched on when saved again', async () => {
        const offer = await kit.makeOffer(A);
        await put(A, 'birthday', { enabled: true, offerId: String(offer._id) });
        await req_('models/followupOffer').updateOne({ restaurant: A.restaurant._id, _id: offer._id }, { $set: { status: 'paused' } });
        const res = await put(A, 'birthday', { enabled: true });
        expect(res.status).toBe(400);
        expect((await put(A, 'birthday', { enabled: false })).status).toBe(200);
    });

    test('tenants are isolated: B never sees or changes A\'s automations, and A\'s offer is not usable by B', async () => {
        const offerA = await kit.makeOffer(A);
        const offerB = await kit.makeOffer(B);
        await put(A, 'birthday', { enabled: true, offerId: String(offerA._id) });
        const seenByB = await api(B.users.admin).get('/followup/automations');
        expect(seenByB.body.automations.every((a) => !a.enabled && a.offerId === null)).toBe(true);
        expect((await put(B, 'birthday', { enabled: true, offerId: String(offerA._id) })).status).toBe(400);
        expect((await put(B, 'birthday', { enabled: true, offerId: String(offerB._id) })).status).toBe(200);
        expect((await api(A.users.admin).get('/followup/automations')).body.automations[0].offerId).toBe(String(offerA._id));
        expect(await FollowupAutomation.countDocuments({ restaurant: A.restaurant._id })).toBe(1);
        expect(await FollowupAutomation.countDocuments({ restaurant: B.restaurant._id })).toBe(1);
    });
});

describe('permissions', () => {
    test('every automation route needs the followup permission and the feature', async () => {
        const routes = [
            ['get', '/followup/automations'], ['put', '/followup/automations/birthday'], ['post', '/followup/automations/birthday/preview'],
            ['post', '/followup/automations/run-now'], ['get', '/followup/automations/log'],
        ];
        for (const u of [A.users.waiter, A.users.chef, A.users.captain, mgrNoPerm]) {
            for (const [m, p] of routes) expect([m, p, (await api(u)[m](p).send({ enabled: false })).status]).toEqual([m, p, 403]);
        }
        for (const [m, p] of routes) {
            const anon = await ctx.api.anon()[m](p).send({});
            expect([m, p, [400, 401].includes(anon.status)]).toEqual([m, p, true]);
        }
        for (const [m, p] of routes) {
            const off = await api(D.users.admin)[m](p).send({ enabled: false });
            expect([m, p, [402, 403, 404].includes(off.status)]).toEqual([m, p, true]);
        }
        expect((await api(mgr).get('/followup/automations')).status).toBe(200);
        expect((await put(A, 'first_visit', { enabled: true, params: { reviewUrl: REVIEW } }, mgr)).status).toBe(200);
        expect((await api(mgr).post('/followup/automations/first_visit/preview')).status).toBe(200);
        expect((await api(mgr).post('/followup/automations/run-now').send({})).status).toBe(200);
        expect((await api(mgr).get('/followup/automations/log')).status).toBe(200);
    });
});

describe('preview', () => {
    test('counts who would be queued, shows masked samples, and changes nothing', async () => {
        const offer = await kit.makeOffer(A);
        const ok = [];
        for (let i = 0; i < 7; i++) { const c = await customer(A, { name: `Guest ${i}` }); await setDates(A, c, { birthday: md(0) }); ok.push(c); }
        const none = await customer(A, { consented: false });
        await req_('models/followupContact').create({ restaurant: A.restaurant._id, phoneKey: kit.toPhoneKey(none.phone), phoneHash: none.key, birthdayMonth: md(0)[0], birthdayDay: md(0)[1] });
        const stop = await customer(A); await setDates(A, stop, { birthday: md(0) });
        await req_('models/suppression').create({ restaurant: A.restaurant._id, phoneHash: stop.key, reason: 'stop' });
        await put(A, 'birthday', { enabled: false, offerId: String(offer._id) });

        const before = await Promise.all([MessageOutbox.countDocuments({ restaurant: A.restaurant._id }), FollowupVoucher.countDocuments({ restaurant: A.restaurant._id }),
            FollowupAutomationRun.countDocuments({ restaurant: A.restaurant._id }), FollowupAutomationLog.countDocuments({ restaurant: A.restaurant._id }), audits(A, 'followup.automation_run')]);
        const res = await api(A.users.admin).post('/followup/automations/birthday/preview');
        expect(res.status).toBe(200);
        expect(res.body.eligible).toBe(7);
        expect(res.body.skipped).toMatchObject({ noConsent: 1, suppressed: 1, alreadySent: 0, capped: 0 });
        expect(res.body.sample).toHaveLength(5);
        for (const s of res.body.sample) {
            expect(Object.keys(s).sort()).toEqual(['name', 'phoneMasked']);
            expect(s.phoneMasked).not.toMatch(/\d{10}/);
            expect(ok.map((c) => c.phone)).not.toContain(s.phoneMasked);
        }
        expect(JSON.stringify(res.body)).not.toMatch(/\d{10}/);
        const after = await Promise.all([MessageOutbox.countDocuments({ restaurant: A.restaurant._id }), FollowupVoucher.countDocuments({ restaurant: A.restaurant._id }),
            FollowupAutomationRun.countDocuments({ restaurant: A.restaurant._id }), FollowupAutomationLog.countDocuments({ restaurant: A.restaurant._id }), audits(A, 'followup.automation_run')]);
        expect(after).toEqual(before);
        expect(await MessageOutbox.countDocuments({ restaurant: A.restaurant._id })).toBe(0);
    });

    test('reports quiet hours when the messages would wait for the window, and accepts settings to try before saving', async () => {
        kit.setClock(kit.at('22:30'));
        const offer = await kit.makeOffer(A);
        const c = await customer(A); await setDates(A, c, { birthday: md(1) });
        let res = await api(A.users.admin).post('/followup/automations/birthday/preview').send({ offerId: String(offer._id) });
        expect(res.body).toMatchObject({ eligible: 0 });
        res = await api(A.users.admin).post('/followup/automations/birthday/preview').send({ offerId: String(offer._id), params: { daysBefore: 1 } });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ eligible: 1, skipped: { quietHours: 1 } });
        expect(await FollowupAutomation.countDocuments({ restaurant: A.restaurant._id })).toBe(0);
    });

    test('a preview of an unfinished rule says what is missing', async () => {
        const res = await api(A.users.admin).post('/followup/automations/first_visit/preview');
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('AUTOMATION_INVALID');
    });
});

describe('run-now and the log', () => {
    test('queues for the caller\'s restaurant only, returns per-type results, audits ids and counts, and logs the run', async () => {
        const offerA = await kit.makeOffer(A);
        const offerB = await kit.makeOffer(B);
        const a1 = await customer(A); await setDates(A, a1, { birthday: md(0) });
        const b1 = await customer(B); await setDates(B, b1, { birthday: md(0) });
        await put(A, 'birthday', { enabled: true, offerId: String(offerA._id) });
        await put(B, 'birthday', { enabled: true, offerId: String(offerB._id) });
        await put(A, 'first_visit', { enabled: true, params: { reviewUrl: REVIEW } });

        const res = await api(A.users.admin).post('/followup/automations/run-now').send({});
        expect(res.status).toBe(200);
        expect(res.body.results).toEqual([
            { type: 'birthday', queued: 1, skipped: 0 },
            { type: 'first_visit', queued: 0, skipped: 0 },
        ]);
        expect((await rowsOf(A)).map((r) => r.phoneHash)).toEqual([a1.key]);
        expect(await rowsOf(B)).toHaveLength(0);

        const audit = await TenantAudit.findOne({ restaurant: A.restaurant._id, action: 'followup.automation_run' }).lean();
        expect(audit).toBeTruthy();
        expect(JSON.stringify(audit)).not.toMatch(/g\.page|\d{10}/);

        const log = await api(A.users.admin).get('/followup/automations/log');
        expect(log.status).toBe(200);
        expect(log.body).toMatchObject({ success: true, total: 2, page: 1, limit: 25 });
        const birthday = log.body.items.find((i) => i.type === 'birthday');
        expect(birthday).toMatchObject({ queued: 1, skipped: 0, reasons: {} });
        expect(birthday.id).toBeTruthy();
        expect(new Date(birthday.at).getTime()).not.toBeNaN();
        const list = (await api(A.users.admin).get('/followup/automations')).body.automations;
        expect(list.find((a) => a.type === 'birthday')).toMatchObject({ lastRun: { queued: 1, skipped: 0 } });
        expect(list.find((a) => a.type === 'birthday').lastRunAt).toBeTruthy();
        // B's log is B's own
        expect((await api(B.users.admin).get('/followup/automations/log')).body.total).toBe(0);

        const again = await api(A.users.admin).post('/followup/automations/run-now').send({ type: 'birthday' });
        expect(again.body.results).toEqual([{ type: 'birthday', queued: 0, skipped: 1 }]);
        const log2 = await api(A.users.admin).get('/followup/automations/log?limit=1&page=2');
        expect(log2.body).toMatchObject({ total: 3, page: 2, limit: 1 });
        expect(log2.body.items).toHaveLength(1);
        const latest = await api(A.users.admin).get('/followup/automations/log?limit=1');
        expect(latest.body.items[0]).toMatchObject({ type: 'birthday', queued: 0, skipped: 1, reasons: { alreadySent: 1 } });
    });

    test('validation: unknown type, a switched-off type, extra fields, and a restaurant that cannot send', async () => {
        const send = (body) => api(A.users.admin).post('/followup/automations/run-now').send(body);
        expect((await send({ type: 'bogus' })).status).toBe(400);
        expect((await send({ type: 'birthday' })).body.code).toBe('AUTOMATION_INVALID');
        expect((await send({ type: 'birthday', extra: 1 })).status).toBe(400);
        expect((await send({})).body.results).toEqual([]);
        await put(A, 'first_visit', { enabled: true, params: { reviewUrl: REVIEW } });
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { status: 'suspended' } });
        const res = await send({});
        expect([403, 404, 409]).toContain(res.status);
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { status: 'active' } });
    });
});

describe('automation templates', () => {
    test('GET /templates lists the five automation templates with defaults', async () => {
        const res = await api(A.users.admin).get('/followup/templates');
        expect(res.status).toBe(200);
        const keys = res.body.templates.map((t) => t.key);
        for (const k of ['offer', 'reminder', 'automation_birthday', 'automation_anniversary', 'automation_inactive', 'automation_code_expiry', 'automation_first_visit']) expect(keys).toContain(k);
        const fv = res.body.templates.find((t) => t.key === 'automation_first_visit');
        expect(fv.isDefault).toBe(true);
        expect(fv.body).toContain('{review_link}');
        expect(fv.placeholders).toContain('review_link');
    });

    test('only the first-visit template may leave out {code}; the others keep the rule', async () => {
        const noCode = 'Hi {name}, thank you from {restaurant}! Review: {review_link}. Reply STOP to opt out.';
        const ok = await api(A.users.admin).put('/followup/templates/automation_first_visit').send({ body: noCode });
        expect(ok.status).toBe(200);
        expect(ok.body.template).toMatchObject({ key: 'automation_first_visit', isDefault: false });
        for (const k of ['offer', 'reminder', 'automation_birthday', 'automation_inactive', 'automation_code_expiry']) {
            const res = await api(A.users.admin).put(`/followup/templates/${k}`).send({ body: noCode });
            expect([k, res.status, res.body.code]).toEqual([k, 400, 'TEMPLATE_INVALID']);
            expect(res.body.message).toMatch(/\{code\}/);
        }
        const stop = await api(A.users.admin).put('/followup/templates/automation_first_visit').send({ body: 'Hi {name} {review_link}' });
        expect(stop.status).toBe(400);
        expect((await MessageTemplate.findOne({ restaurant: A.restaurant._id, key: 'automation_first_visit' }).lean()).body).toBe(noCode);
        expect((await api(B.users.admin).get('/followup/templates')).body.templates.find((t) => t.key === 'automation_first_visit').isDefault).toBe(true);

        const prev = await api(A.users.admin).post('/followup/templates/preview').send({ key: 'automation_first_visit' });
        expect(prev.status).toBe(200);
        expect(prev.body.text).toContain('https://');
        await MessageTemplate.deleteMany({ restaurant: A.restaurant._id });
    });

    test('an edited template is what the queued message uses', async () => {
        await kit.setConfig(A, { mode: 'whatsapp_link' });
        await api(A.users.admin).put('/followup/templates/automation_first_visit').send({ body: 'Thanks {name}! Tell us: {review_link} Reply STOP to opt out.' });
        await customer(A, { name: 'Zoya Khan', hoursAgo: 5 });
        await put(A, 'first_visit', { enabled: true, params: { reviewUrl: REVIEW } });
        await api(A.users.admin).post('/followup/automations/run-now').send({});
        const row = (await rowsOf(A))[0];
        const opened = await api(A.users.admin).post(`/followup/outbox/${row._id}/open`);
        expect(decodeURIComponent(opened.body.url)).toContain(`Thanks Zoya! Tell us: ${REVIEW} Reply STOP to opt out.`);
        await MessageTemplate.deleteMany({ restaurant: A.restaurant._id });
    });
});
