/**
 * Customer Follow-up slice 3: GET /followup/due?days=N. Birthdays / anniversaries (month + day) of customers with
 * granted consent, next occurrence in the restaurant timezone, today included, year wrap, Feb 29, masked phones.
 */
const crypto = require('crypto');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');
const kit = require('./helpers/followupSendKit');

const { req_ } = kit;
const FollowupContact = req_('models/followupContact');
const Suppression = req_('models/suppression');
const ConsentState = req_('models/consentState');
const consent = req_('services/followupConsent');
const { nextOccurrence } = req_('services/followupDue');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
const rand = (n = 4) => crypto.randomBytes(n).toString('hex');
// Noon in Asia/Kolkata on a given calendar date.
const noon = (ymd) => new Date(`${ymd}T06:30:00Z`);
const due = (u, qs = '') => api(u).get(`/followup/due${qs}`);

let A; let B; let D; let mgr; let mgrNoPerm;
const grant = (t, name, dates = {}, phone = kit.phone()) => consent.recordConsent({
    restaurant: t.restaurant._id, phone, action: 'granted', source: 'signup', restaurantName: 'Cafe', name, ...dates,
}).then(() => ({ phone, key: kit.hashOf(phone) }));
const clear = () => Promise.all([FollowupContact.deleteMany({}), Suppression.deleteMany({}), ConsentState.deleteMany({})]);

beforeAll(async () => {
    A = await seedTenant({ label: 'duA' });
    B = await seedTenant({ label: 'duB' });
    D = await seedTenant({ label: 'duD' });
    await kit.enable(A); await kit.enable(B); await kit.enable(D, false);
    const staff = (role, permissions) => createUser({ name: `${role} ${rand(2)}`, email: `${role}.${rand(4)}@staff.test`, role, restaurant: A.restaurant._id, branch: null, permissions });
    mgr = await staff('manager', { followup: true });
    mgrNoPerm = await staff('manager', { crm: true });
});
beforeEach(async () => { await clear(); kit.setClock(noon('2026-12-28')); });
afterEach(() => kit.restoreClock());

describe('nextOccurrence (pure date math)', () => {
    test('today, later this year, already passed (wraps to next year), year end', () => {
        expect(nextOccurrence('2026-12-28', 12, 28)).toEqual({ date: '2026-12-28', daysAway: 0 });
        expect(nextOccurrence('2026-12-28', 12, 31)).toEqual({ date: '2026-12-31', daysAway: 3 });
        expect(nextOccurrence('2026-12-28', 1, 2)).toEqual({ date: '2027-01-02', daysAway: 5 });
        expect(nextOccurrence('2026-12-28', 12, 27)).toEqual({ date: '2027-12-27', daysAway: 364 });
    });
    test('Feb 29: Feb 28 in a non-leap year, Feb 29 in a leap year', () => {
        expect(nextOccurrence('2027-02-25', 2, 29)).toEqual({ date: '2027-02-28', daysAway: 3 });
        expect(nextOccurrence('2028-02-27', 2, 29)).toEqual({ date: '2028-02-29', daysAway: 2 });
        expect(nextOccurrence('2027-03-01', 2, 29)).toEqual({ date: '2028-02-29', daysAway: 365 });
        expect(nextOccurrence('2026-12-30', 2, 29)).toEqual({ date: '2027-02-28', daysAway: 60 });
    });
});

describe('GET /followup/due', () => {
    test('window includes today and ends after N days, wraps the year, sorts soonest first', async () => {
        await grant(A, 'Today Tia', { birthday: { month: 12, day: 28 } });
        await grant(A, 'Edge Ed', { anniversary: { month: 1, day: 3 } });      // 6 days away (last day of a 7 day window)
        await grant(A, 'Late Lia', { birthday: { month: 1, day: 4 } });        // 7 days away: outside
        await grant(A, 'Past Pat', { birthday: { month: 12, day: 20 } });      // passed 8 days ago: next year
        await grant(A, 'Wrap Wes', { birthday: { month: 1, day: 1 }, anniversary: { month: 12, day: 30 } });
        const res = await due(A.users.admin);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, windowDays: 7, total: 4 });
        expect(res.body.items.map((i) => [i.name, i.kind, i.date, i.daysAway])).toEqual([
            ['Today Tia', 'birthday', '2026-12-28', 0],
            ['Wrap Wes', 'anniversary', '2026-12-30', 2],
            ['Wrap Wes', 'birthday', '2027-01-01', 4],
            ['Edge Ed', 'anniversary', '2027-01-03', 6],
        ]);
        expect(res.body.items[0]).toMatchObject({ month: 12, day: 28, marketingConsent: 'granted' });
        expect(typeof res.body.items[0].key).toBe('string');
        const wide = await due(A.users.admin, '?days=60');
        expect(wide.body.windowDays).toBe(60);
        expect(wide.body.items.map((i) => i.name)).toContain('Late Lia');
        expect(wide.body.items.map((i) => i.name)).not.toContain('Past Pat');
        expect((await due(A.users.admin, '?days=1')).body.items.map((i) => i.name)).toEqual(['Today Tia']);
    });

    test('Feb 29 birthdays show as Feb 28 in a non-leap year and Feb 29 in a leap year', async () => {
        await grant(A, 'Leap Lou', { birthday: { month: 2, day: 29 } });
        kit.setClock(noon('2027-02-26'));
        let r = await due(A.users.admin, '?days=7');
        expect(r.body.items).toHaveLength(1);
        expect(r.body.items[0]).toMatchObject({ month: 2, day: 29, date: '2027-02-28', daysAway: 2 });
        kit.setClock(noon('2028-02-26'));
        r = await due(A.users.admin, '?days=7');
        expect(r.body.items[0]).toMatchObject({ date: '2028-02-29', daysAway: 3 });
    });

    test('uses the restaurant timezone for "today"', async () => {
        const { Restaurant } = { Restaurant: req_('models/restaurant') };
        await grant(A, 'Tz Tom', { birthday: { month: 12, day: 28 } });
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { timezone: 'America/Los_Angeles' } });
        kit.setClock(new Date('2026-12-28T03:00:00Z'));   // still Dec 27 evening in Los Angeles
        try {
            const r = await due(A.users.admin, '?days=7');
            expect(r.body.items[0]).toMatchObject({ date: '2026-12-28', daysAway: 1 });
        } finally {
            await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { timezone: 'Asia/Kolkata' } });
        }
    });

    test('only customers with granted consent: not asked, withdrawn and suppressed are left out', async () => {
        await grant(A, 'Ok Olive', { birthday: { month: 12, day: 29 } });
        await FollowupContact.create({ restaurant: A.restaurant._id, phoneKey: '+919800000091', phoneHash: kit.hashOf('9800000091'), name: 'Not Asked', birthdayMonth: 12, birthdayDay: 29 });
        const w = await grant(A, 'Withdrawn Wil', { birthday: { month: 12, day: 29 } });
        await ConsentState.updateMany({ restaurant: A.restaurant._id, phoneHash: w.key }, { $set: { status: 'withdrawn' } });
        const s = await grant(A, 'Stopped Sam', { birthday: { month: 12, day: 29 } });
        await Suppression.create({ restaurant: A.restaurant._id, phoneHash: s.key, reason: 'stop', source: 'test' });
        const res = await due(A.users.admin);
        expect(res.body.items.map((i) => i.name)).toEqual(['Ok Olive']);
    });

    test('tenant isolation: another restaurant\'s contacts never appear', async () => {
        await grant(B, 'Bee Only', { birthday: { month: 12, day: 28 } });
        await grant(A, 'Ay Only', { birthday: { month: 12, day: 28 } });
        expect((await due(A.users.admin)).body.items.map((i) => i.name)).toEqual(['Ay Only']);
        expect((await due(B.users.admin)).body.items.map((i) => i.name)).toEqual(['Bee Only']);
    });

    test('phones are masked, no full number anywhere in the response, key is the customers-list key', async () => {
        const g = await grant(A, 'Masked Mia', { birthday: { month: 12, day: 28 } }, '9876543210');
        const res = await due(A.users.admin, '?days=7');
        expect(res.body.items[0].phoneMasked).toBe('+91 ******3210');
        expect(res.body.items[0].key).toBe(g.key);
        expect(JSON.stringify(res.body)).not.toMatch(/9876543210|98765 43210|\+919876/);
        const list = await api(A.users.admin).get('/followup/customers?search=Masked');
        expect(list.body.customers.map((c) => c.key)).toContain(g.key);
    });

    test('days validation and defaults', async () => {
        for (const bad of ['0', '61', '-1', 'abc', '1.5', '7x']) expect((await due(A.users.admin, `?days=${bad}`)).status).toBe(400);
        expect((await due(A.users.admin, '?days=60')).status).toBe(200);
        expect((await due(A.users.admin)).body.windowDays).toBe(7);
    });

    test('access: owner, manager with followup; not manager without it, waiter, plan without the module, anonymous', async () => {
        expect((await due(mgr)).status).toBe(200);
        expect((await due(mgrNoPerm)).status).toBe(403);
        expect((await due(A.users.waiter)).status).toBe(403);
        expect((await due(D.users.admin)).status).toBe(403);
        expect([400, 401]).toContain((await ctx.api.anon().get('/followup/due')).status);
    });
});
