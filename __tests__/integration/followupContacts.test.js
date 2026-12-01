/**
 * Customer Follow-up slice 1a: staff entry and consent changes.
 *   POST /followup/contacts, PUT /followup/contacts/:key, POST /followup/contacts/:key/consent,
 *   POST /followup/audit/export
 */
const path = require('path');
const crypto = require('crypto');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser, createCustomer } = require('./helpers/seed');

const BACKEND = path.join(__dirname, '..', '..');
const Order = require(path.join(BACKEND, 'models/order'));
const Restaurant = require(path.join(BACKEND, 'models/restaurant'));
const TenantAudit = require(path.join(BACKEND, 'models/tenantAudit'));
const FollowupContact = require(path.join(BACKEND, 'models/followupContact'));
const ConsentEvent = require(path.join(BACKEND, 'models/consentEvent'));
const Suppression = require(path.join(BACKEND, 'models/suppression'));
const consent = require(path.join(BACKEND, 'services/followupConsent'));
const { toPhoneKey, phoneHash } = require(path.join(BACKEND, 'utils/followupPhone'));

const ctx = useIntegrationApp();
const rand = (n = 4) => crypto.randomBytes(n).toString('hex');
const hashOf = (p) => phoneHash(toPhoneKey(p));
const api = (u) => ctx.api.as(u);

let A; let B; let D; let manager; let admin2;
const audits = (t, action) => TenantAudit.find({ restaurant: t.restaurant._id, action }).lean();
const events = (t, p) => ConsentEvent.find({ restaurant: t.restaurant._id, phoneHash: hashOf(p) }).sort({ at: 1 }).lean();
const contactOf = (t, p) => FollowupContact.findOne({ restaurant: t.restaurant._id, phoneHash: hashOf(p) }).lean();
const post = (u, body) => api(u).post('/followup/contacts').send(body);

beforeAll(async () => {
    A = await seedTenant({ label: 'fkA' });
    B = await seedTenant({ label: 'fkB' });
    D = await seedTenant({ label: 'fkD' });
    for (const t of [A, B]) await Restaurant.updateOne({ _id: t.restaurant._id }, { $set: { 'subscription.features.customerFollowup': true } });
    await Restaurant.updateOne({ _id: D.restaurant._id }, { $set: { 'subscription.features.customerFollowup': false } });
    manager = await createUser({ name: 'Mgr M', email: `mgr.${rand()}@staff.test`, role: 'manager', restaurant: A.restaurant._id, branch: null, permissions: { followup: true } });
    admin2 = await createUser({ name: 'Admin Two', email: `ad2.${rand()}@staff.test`, role: 'admin', restaurant: A.restaurant._id, branch: null, permissions: {} });
});

describe('POST /followup/contacts', () => {
    test('agreed=true records a staff_entry with who entered it, writes an audit row, returns a masked customer', async () => {
        const res = await post(manager, { name: '  Priya Singh ', phone: '+91 98765-40001', agreed: true, birthday: { month: 3, day: 14 } });
        expect(res.status).toBe(201);
        expect(res.body.customer).toMatchObject({
            name: 'Priya Singh', phone: '+91 ******0001', phoneMasked: true, source: 'staff', userId: null, visits: 0, canSend: true,
            birthday: { month: 3, day: 14 }, anniversary: null,
        });
        expect(res.body.customer.consent).toMatchObject({ status: 'granted', source: 'staff_entry' });
        expect(JSON.stringify(res.body)).not.toMatch(/9876540001|98765 40001/);
        const evs = await events(A, '9876540001');
        expect(evs.length).toBe(2); // whatsapp + sms
        expect(evs.every((e) => e.action === 'granted' && e.source === 'staff_entry' && String(e.enteredBy) === String(manager._id))).toBe(true);
        expect(evs[0].text).toContain('Integration FKA');
        const rows = (await audits(A, 'followup.consent_staff_entry')).filter((r) => r.entityId === hashOf('9876540001'));
        expect(rows).toHaveLength(1);
        expect(String(rows[0].actor.id)).toBe(String(manager._id));
        expect(JSON.stringify(rows[0])).not.toMatch(/9876540001/);
        expect((await contactOf(A, '9876540001')).birthdayMonth).toBe(3);
    });

    test('agreed=false creates the contact as not_asked: cannot be sent to, no consent event, no audit', async () => {
        const before = (await audits(A, 'followup.consent_staff_entry')).length;
        const res = await post(A.users.admin, { name: 'Ravi', phone: '9876540002', agreed: false });
        expect(res.status).toBe(201);
        expect(res.body.customer).toMatchObject({ name: 'Ravi', canSend: false, consent: { status: 'not_asked' } });
        expect(await events(A, '9876540002')).toHaveLength(0);
        expect((await audits(A, 'followup.consent_staff_entry')).length).toBe(before);
        expect(await contactOf(A, '9876540002')).toBeTruthy();
        const opted = await api(A.users.admin).get('/followup/customers?filter=optedIn&limit=100');
        expect(opted.body.customers.map((c) => c.name)).not.toContain('Ravi');
    });

    test('dates without consent are refused (409 NO_CONSENT); dates with consent are saved', async () => {
        const res = await post(A.users.admin, { name: 'Dev', phone: '9876540003', agreed: false, anniversary: { month: 6, day: 1 } });
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ success: false, code: 'NO_CONSENT' });
        const ok = await post(A.users.admin, { name: 'Dev', phone: '9876540003', agreed: true, anniversary: { month: 6, day: 1 } });
        expect(ok.status).toBe(201);
        expect(ok.body.customer.anniversary).toEqual({ month: 6, day: 1 });
    });

    test('validation: name, phone, agreed, dates; nothing is written for a bad request', async () => {
        const bad = [
            [{ phone: '9876540004', agreed: true }, 'INVALID_NAME'],
            [{ name: '   ', phone: '9876540004', agreed: true }, 'INVALID_NAME'],
            [{ name: 'X'.repeat(101), phone: '9876540004', agreed: true }, 'INVALID_NAME'],
            [{ name: 'Z', phone: '12345', agreed: true }, 'INVALID_PHONE'],
            [{ name: 'Z', agreed: true }, 'INVALID_PHONE'],
            [{ name: 'Z', phone: '9876540004' }, 'INVALID_AGREED'],
            [{ name: 'Z', phone: '9876540004', agreed: 'yes' }, 'INVALID_AGREED'],
            [{ name: 'Z', phone: '9876540004', agreed: true, birthday: { month: 2, day: 30 } }, 'INVALID_DATE'],
            [{ name: 'Z', phone: '9876540004', agreed: true, birthday: { month: 13, day: 1 } }, 'INVALID_DATE'],
            [{ name: 'Z', phone: '9876540004', agreed: true, birthday: 'x' }, 'INVALID_DATE'],
        ];
        for (const [body, code] of bad) {
            const res = await post(A.users.admin, body);
            expect([res.status, res.body.code]).toEqual([400, code]);
        }
        expect(await events(A, '9876540004')).toHaveLength(0);
        expect(await contactOf(A, '9876540004')).toBeNull();
    });

    test('a suppressed customer cannot be re-granted by staff; the customer can do it themselves', async () => {
        await consent.recordConsent({ restaurant: A.restaurant._id, phone: '9876540005', action: 'withdrawn', source: 'profile' });
        expect(await Suppression.countDocuments({ restaurant: A.restaurant._id, phoneHash: hashOf('9876540005') })).toBe(1);
        const res = await post(A.users.admin, { name: 'Sup', phone: '9876540005', agreed: true });
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ success: false, code: 'SUPPRESSED', message: 'Customer opted out. They must opt in themselves.' });
        // not even a contact row is created by the refused staff entry... the earlier withdrawal created one; consent stays withdrawn
        const list = await api(A.users.admin).get('/followup/customers?search=9876540005');
        expect(list.body.customers[0].consent.status).toBe('suppressed');
        expect(list.body.customers[0].canSend).toBe(false);
        // the base lets the customer opt back in
        await consent.recordConsent({ restaurant: A.restaurant._id, phone: '9876540005', action: 'granted', source: 'signup', restaurantName: 'Cafe' });
        const after = await api(A.users.admin).get('/followup/customers?search=9876540005');
        expect(after.body.customers[0]).toMatchObject({ canSend: true, consent: { status: 'granted' } });
    });

    test('already opted in: a staff entry adds no duplicate evidence and does not overwrite the source', async () => {
        await consent.recordConsent({ restaurant: A.restaurant._id, phone: '9876540006', action: 'granted', source: 'signup', restaurantName: 'Cafe', name: 'Self' });
        const res = await post(A.users.admin, { name: 'Self Named', phone: '9876540006', agreed: true });
        expect(res.status).toBe(201);
        expect(res.body.customer.consent.source).toBe('signup');
        expect((await events(A, '9876540006')).length).toBe(2);
    });

    test('permissions: waiter, manager without followup, tenant without the feature are refused; nothing written', async () => {
        const noPerm = await createUser({ name: 'M2', email: `m2.${rand()}@staff.test`, role: 'manager', restaurant: A.restaurant._id, branch: null, permissions: { crm: true } });
        const body = { name: 'Nope', phone: '9876540007', agreed: true };
        expect((await post(A.users.waiter, body)).status).toBe(403);
        expect((await post(noPerm, body)).status).toBe(403);
        expect((await post(D.users.admin, body)).status).toBe(403);
        expect(await contactOf(A, '9876540007')).toBeNull();
        expect(await FollowupContact.countDocuments({ restaurant: D.restaurant._id })).toBe(0);
    });

    test('tenant isolation: the same phone in two tenants is two independent contacts', async () => {
        await post(A.users.admin, { name: 'Shared A', phone: '9876540008', agreed: true });
        const b = await post(B.users.admin, { name: 'Shared B', phone: '9876540008', agreed: false });
        expect(b.body.customer).toMatchObject({ name: 'Shared B', canSend: false });
        const a = await api(A.users.admin).get('/followup/customers?search=9876540008');
        expect(a.body.customers).toHaveLength(1);
        expect(a.body.customers[0]).toMatchObject({ name: 'Shared A', canSend: true });
    });
});

describe('PUT /followup/contacts/:key', () => {
    let key;
    beforeAll(async () => {
        await post(A.users.admin, { name: 'Edit Me', phone: '9876541001', agreed: true });
        await post(A.users.admin, { name: 'Cold', phone: '9876541002', agreed: false });
        key = hashOf('9876541001');
    });

    test('sets, then clears (null) birthday and anniversary and renames', async () => {
        const set = await api(A.users.admin).put(`/followup/contacts/${key}`).send({ name: 'Edited', birthday: { month: 7, day: 4 }, anniversary: { month: 12, day: 25 } });
        expect(set.status).toBe(200);
        expect(set.body.customer).toMatchObject({ name: 'Edited', birthday: { month: 7, day: 4 }, anniversary: { month: 12, day: 25 } });
        const part = await api(A.users.admin).put(`/followup/contacts/${key}`).send({ birthday: null });
        expect(part.body.customer).toMatchObject({ birthday: null, anniversary: { month: 12, day: 25 } });
        const cleared = await api(A.users.admin).put(`/followup/contacts/${key}`).send({ anniversary: null });
        expect(cleared.body.customer).toMatchObject({ birthday: null, anniversary: null, name: 'Edited' });
    });

    test('dates need consent (409 NO_CONSENT) but clearing is always allowed', async () => {
        const cold = hashOf('9876541002');
        const res = await api(A.users.admin).put(`/followup/contacts/${cold}`).send({ birthday: { month: 1, day: 1 } });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('NO_CONSENT');
        expect((await api(A.users.admin).put(`/followup/contacts/${cold}`).send({ birthday: null })).status).toBe(200);
    });

    test('validation and unknown / foreign keys', async () => {
        const put = (k, body) => api(A.users.admin).put(`/followup/contacts/${k}`).send(body);
        expect((await put(key, {})).status).toBe(400);
        expect((await put(key, { birthday: { month: 2, day: 31 } })).body.code).toBe('INVALID_DATE');
        expect((await put(key, { name: '' })).status).toBe(400);
        expect((await put(hashOf('9876549999'), { name: 'x' })).status).toBe(404);
        expect((await put('abc', { name: 'x' })).status).toBe(404);
        // B's contact is not editable from A
        await post(B.users.admin, { name: 'B Person', phone: '9876541003', agreed: true });
        const res = await put(hashOf('9876541003'), { name: 'Hijacked' });
        expect(res.status).toBe(404);
        expect((await contactOf(B, '9876541003')).name).toBe('B Person');
    });
});

describe('POST /followup/contacts/:key/consent', () => {
    test('withdrawn: staff_removed event, dates cleared, suppression, audit; staff cannot grant again', async () => {
        await post(A.users.admin, { name: 'Leaver', phone: '9876542001', agreed: true, birthday: { month: 5, day: 5 } });
        const key = hashOf('9876542001');
        const res = await api(manager).post(`/followup/contacts/${key}/consent`).send({ action: 'withdrawn' });
        expect(res.status).toBe(200);
        expect(res.body.customer).toMatchObject({ canSend: false, consent: { status: 'suppressed' }, birthday: null, anniversary: null });
        const evs = await events(A, '9876542001');
        const last = evs[evs.length - 1];
        expect(last).toMatchObject({ action: 'withdrawn', source: 'staff_removed' });
        expect(String(last.enteredBy)).toBe(String(manager._id));
        expect(await Suppression.countDocuments({ restaurant: A.restaurant._id, phoneHash: key })).toBe(1);
        expect((await audits(A, 'followup.consent_removed')).filter((r) => r.entityId === key)).toHaveLength(1);
        const again = await api(A.users.admin).post(`/followup/contacts/${key}/consent`).send({ action: 'granted' });
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('SUPPRESSED');
        // dates cannot be set either
        const date = await api(A.users.admin).put(`/followup/contacts/${key}`).send({ birthday: { month: 5, day: 5 } });
        expect(date.status).toBe(409);
    });

    test('granted on a not-asked contact is a staff_entry with audit', async () => {
        await post(A.users.admin, { name: 'Warm', phone: '9876542002', agreed: false });
        const key = hashOf('9876542002');
        const res = await api(admin2).post(`/followup/contacts/${key}/consent`).send({ action: 'granted' });
        expect(res.status).toBe(200);
        expect(res.body.customer).toMatchObject({ canSend: true, consent: { status: 'granted', source: 'staff_entry' } });
        const evs = await events(A, '9876542002');
        expect(String(evs[0].enteredBy)).toBe(String(admin2._id));
        expect((await audits(A, 'followup.consent_staff_entry')).filter((r) => r.entityId === key)).toHaveLength(1);
    });

    test('a CRM-only customer gets a contact row on the first consent action', async () => {
        const cu = await createCustomer('fkcrm', { mobile: '9876542003', name: 'Crm Carl' });
        await Order.create({ restaurant: A.restaurant._id, branch: A.branch._id, orderId: `FK-${rand(5)}`, type: 'takeaway', user: cu._id, items: [{ name: 'x', price: 100, quantity: 1 }], total: 100, status: 'served', paymentStatus: 'Paid' });
        const key = hashOf('9876542003');
        expect(await contactOf(A, '9876542003')).toBeNull();
        const res = await api(A.users.admin).post(`/followup/contacts/${key}/consent`).send({ action: 'granted' });
        expect(res.status).toBe(200);
        expect(res.body.customer).toMatchObject({ name: 'Crm Carl', source: 'crm', visits: 1, canSend: true });
        expect((await contactOf(A, '9876542003')).source).toBe('crm');
    });

    test('invalid action, unknown key, other tenant key, no permission', async () => {
        const key = hashOf('9876542002');
        expect((await api(A.users.admin).post(`/followup/contacts/${key}/consent`).send({ action: 'maybe' })).body.code).toBe('INVALID_ACTION');
        expect((await api(A.users.admin).post(`/followup/contacts/${key}/consent`).send({})).status).toBe(400);
        expect((await api(A.users.admin).post(`/followup/contacts/${hashOf('9876549998')}/consent`).send({ action: 'granted' })).status).toBe(404);
        await post(B.users.admin, { name: 'B Two', phone: '9876542004', agreed: true });
        const evBefore = await ConsentEvent.countDocuments({ restaurant: B.restaurant._id });
        expect((await api(A.users.admin).post(`/followup/contacts/${hashOf('9876542004')}/consent`).send({ action: 'withdrawn' })).status).toBe(404);
        expect(await ConsentEvent.countDocuments({ restaurant: B.restaurant._id })).toBe(evBefore);
        expect((await api(A.users.waiter).post(`/followup/contacts/${key}/consent`).send({ action: 'withdrawn' })).status).toBe(403);
    });
});

describe('POST /followup/audit/export', () => {
    test('writes a followup.export audit row with counts and flags, never numbers', async () => {
        const before = (await audits(A, 'followup.export')).length;
        const res = await api(A.users.admin).post('/followup/audit/export').send({ source: 'followup', rows: 12, unmasked: true });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true });
        const rows = await audits(A, 'followup.export');
        expect(rows.length).toBe(before + 1);
        const row = rows[rows.length - 1];
        expect(row.summary).toMatch(/12 customer rows.*Follow-up.*full phone numbers/);
        expect(row.after).toMatchObject({ source: 'followup', rows: 12, unmasked: true });
        const masked = await api(manager).post('/followup/audit/export').send({ source: 'crm', rows: 1, unmasked: false });
        expect(masked.status).toBe(200);
        expect((await audits(A, 'followup.export')).length).toBe(before + 2);
    });

    test('validation, and an unmasked export from someone who may not unmask is refused and not logged as one', async () => {
        const before = (await audits(A, 'followup.export')).length;
        const post2 = (u, b) => api(u).post('/followup/audit/export').send(b);
        expect((await post2(A.users.admin, { source: 'x', rows: 1, unmasked: false })).status).toBe(400);
        expect((await post2(A.users.admin, { source: 'crm', rows: -1, unmasked: false })).status).toBe(400);
        expect((await post2(A.users.admin, { source: 'crm', rows: 'many', unmasked: false })).status).toBe(400);
        expect((await post2(A.users.admin, { source: 'crm', rows: 1, unmasked: 'yes' })).status).toBe(400);
        const forbidden = await post2(admin2, { source: 'crm', rows: 5, unmasked: true });
        expect(forbidden.status).toBe(403);
        expect(forbidden.body.code).toBe('UNMASK_FORBIDDEN');
        expect((await post2(A.users.waiter, { source: 'crm', rows: 1, unmasked: false })).status).toBe(403);
        expect((await post2(D.users.admin, { source: 'crm', rows: 1, unmasked: false })).status).toBe(403);
        expect((await audits(A, 'followup.export')).length).toBe(before);
    });
});
