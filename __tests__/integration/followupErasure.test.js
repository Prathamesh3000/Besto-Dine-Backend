/**
 * Customer Follow-up slice 3: DELETE /followup/contacts/:key. Owner only, reason required. Erases the contact's
 * personal data in THIS restaurant, cancels queued messages, voids unredeemed codes, keeps hash-only STOP evidence.
 */
const crypto = require('crypto');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser, createCustomer, setWallet } = require('./helpers/seed');
const kit = require('./helpers/followupSendKit');

const { req_ } = kit;
const FollowupContact = req_('models/followupContact');
const FollowupVoucher = req_('models/followupVoucher');
const MessageOutbox = req_('models/messageOutbox');
const ConsentState = req_('models/consentState');
const ConsentEvent = req_('models/consentEvent');
const Suppression = req_('models/suppression');
const User = req_('models/user');
const TenantAudit = req_('models/tenantAudit');
const consent = req_('services/followupConsent');
const { generateCode } = req_('utils/followupVoucherCode');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
const rand = (n = 4) => crypto.randomBytes(n).toString('hex');
const erase = (u, key, body = { reason: 'Customer asked us to delete their data' }) => api(u).delete(`/followup/contacts/${key}`).send(body);

let A; let B; let D; let mgr; let subAdmin;

async function mkPerson(t, { name = 'Erase Eva', phone = kit.phone(), user = null } = {}) {
    await consent.recordConsent({ restaurant: t.restaurant._id, phone, action: 'granted', source: 'staff_entry', enteredBy: t.users.admin._id, restaurantName: 'Cafe', name, user, birthday: { month: 3, day: 4 }, anniversary: { month: 5, day: 6 } });
    const key = kit.hashOf(phone);
    const contact = await FollowupContact.findOne({ restaurant: t.restaurant._id, phoneHash: key }).lean();
    return { phone, key, contact };
}
async function mkVoucher(t, person, offer, status = 'issued') {
    return FollowupVoucher.create({ restaurant: t.restaurant._id, offer: offer._id, contact: person.contact._id, phoneHash: person.key, code: generateCode(), status });
}
// Raw insert so 'pending' / 'claimed' work whether or not the schema enum lists them yet.
async function mkOutbox(t, person, offer, voucher, status, n) {
    await MessageOutbox.collection.insertOne({
        restaurant: t.restaurant._id, offer: offer._id, voucher: voucher._id, contact: person.contact._id, phoneHash: person.key,
        phoneMasked: '+91 ******0000', channel: 'whatsapp_link', kind: 'send', reminderNumber: n, templateKey: 'offer',
        dedupeKey: `offer:${offer._id}:${person.key}:${n}:${status}`, status, createdAt: new Date(), updatedAt: new Date(),
    });
}

beforeAll(async () => {
    A = await seedTenant({ label: 'erA' });
    B = await seedTenant({ label: 'erB' });
    D = await seedTenant({ label: 'erD' });
    await kit.enable(A); await kit.enable(B); await kit.enable(D, false);
    const staff = (role, permissions, extra = {}) => createUser({ name: `${role} ${rand(2)}`, email: `${role}.${rand(4)}@staff.test`, role, restaurant: A.restaurant._id, branch: null, permissions, ...extra });
    mgr = await staff('manager', { followup: true, followupUnmask: true });
    subAdmin = await staff('admin', {}, { isTenantOwner: false });
});

describe('erasure: effects', () => {
    test('deletes the contact, cancels queued rows, voids unredeemed codes, keeps redeemed ones and the user account', async () => {
        const u = await createCustomer('erx', { mobile: '9100000001', name: 'Account Holder' });
        await setWallet(A, u, { balance: 5 });   // makes the account a CRM customer of A
        const p = await mkPerson(A, { name: 'Erase Eva', phone: '9100000001', user: u._id });
        const offer = await kit.makeOffer(A);
        const offer2 = await kit.makeOffer(A, { title: 'Second' });
        const offer3 = await kit.makeOffer(A, { title: 'Third' });
        const v1 = await mkVoucher(A, p, offer); const v2 = await mkVoucher(A, p, offer2); const v3 = await mkVoucher(A, p, offer3, 'redeemed');
        await mkOutbox(A, p, offer, v1, 'ready', 0); await mkOutbox(A, p, offer, v1, 'pending', 1); await mkOutbox(A, p, offer2, v2, 'claimed', 0);
        await mkOutbox(A, p, offer3, v3, 'sent', 0);
        await mkOutbox(A, p, offer2, v2, 'opened', 1);

        const res = await erase(A.users.admin, p.key);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, erased: { contact: 1, outboxCancelled: 3, vouchersVoided: 2 } });

        expect(await FollowupContact.countDocuments({ restaurant: A.restaurant._id, phoneHash: p.key })).toBe(0);
        const byStatus = async (st) => MessageOutbox.collection.countDocuments({ restaurant: A.restaurant._id, phoneHash: p.key, status: st });
        expect(await byStatus('cancelled')).toBe(3);
        expect(await byStatus('sent')).toBe(1);      // already sent: history untouched
        expect(await byStatus('opened')).toBe(1);
        expect((await FollowupVoucher.findById(v1._id)).status).toBe('void');
        expect((await FollowupVoucher.findById(v2._id)).status).toBe('void');
        expect((await FollowupVoucher.findById(v3._id)).status).toBe('redeemed');
        expect(await ConsentState.countDocuments({ restaurant: A.restaurant._id, phoneHash: p.key })).toBe(0);
        expect(await ConsentEvent.countDocuments({ restaurant: A.restaurant._id, phoneHash: p.key })).toBeGreaterThan(0);   // evidence kept
        expect(await User.findById(u._id).lean()).toMatchObject({ name: 'Account Holder', mobile: '9100000001' });

        // The list no longer shows the contact's data (the CRM user, if any, is still a customer but has no consent / dates)
        const list = await api(A.users.admin).get('/followup/customers?limit=100');
        const row = list.body.customers.find((c) => c.key === p.key);
        expect(row.birthday).toBeNull();
        expect(row.anniversary).toBeNull();
        expect(row.consent.status).toBe('not_asked');
        expect(row.canSend).toBe(false);
        const due = await api(A.users.admin).get('/followup/due?days=60');
        expect(due.body.items.find((i) => i.key === p.key)).toBeUndefined();
    });

    test('a contact that is not a user disappears from the customers list entirely', async () => {
        const p = await mkPerson(A, { name: 'Gone Gus' });
        expect((await api(A.users.admin).get('/followup/customers?search=Gone Gus')).body.total).toBe(1);
        expect((await erase(A.users.admin, p.key)).status).toBe(200);
        expect((await api(A.users.admin).get('/followup/customers?search=Gone Gus')).body.total).toBe(0);
        expect((await api(A.users.admin).get(`/followup/customers/${p.key}`)).status).toBe(404);
    });

    test('hash-only suppression survives, so a staff entry for the same number is still refused', async () => {
        const p = await mkPerson(A, { name: 'Stop Sue' });
        await Suppression.create({ restaurant: A.restaurant._id, phoneHash: p.key, reason: 'stop', source: 'test' });
        expect((await erase(A.users.admin, p.key)).status).toBe(200);
        expect(await Suppression.countDocuments({ restaurant: A.restaurant._id, phoneHash: p.key })).toBe(1);
        await expect(consent.recordConsent({ restaurant: A.restaurant._id, phone: p.phone, action: 'granted', source: 'staff_entry', enteredBy: A.users.admin._id, restaurantName: 'Cafe' }))
            .rejects.toMatchObject({ code: 'SUPPRESSED' });
        const st = (await consent.getConsentStates(A.restaurant._id, [p.key])).get(p.key);
        expect(st.status).toBe('suppressed');
    });

    test('idempotent: the second call is 404 and changes nothing', async () => {
        const p = await mkPerson(A, { name: 'Twice Tia' });
        expect((await erase(A.users.admin, p.key)).status).toBe(200);
        const again = await erase(A.users.admin, p.key);
        expect(again.status).toBe(404);
        expect(again.body.code).toBe('NOT_FOUND');
        expect(await TenantAudit.countDocuments({ restaurant: A.restaurant._id, action: 'followup.contact_erased', entityId: String(p.contact._id) })).toBe(1);
    });

    test('two parallel erasures: exactly one wins', async () => {
        const p = await mkPerson(A, { name: 'Race Ray' });
        const offer = await kit.makeOffer(A);
        const v = await mkVoucher(A, p, offer);
        await mkOutbox(A, p, offer, v, 'ready', 0);
        const [r1, r2] = await Promise.all([erase(A.users.admin, p.key), erase(A.users.admin, p.key)]);
        expect([r1.status, r2.status].sort()).toEqual([200, 404]);
        const win = r1.status === 200 ? r1 : r2;
        expect(win.body.erased).toEqual({ contact: 1, outboxCancelled: 1, vouchersVoided: 1 });
    });

    test('a person can sign up again afterwards (new contact, no old name or dates)', async () => {
        const p = await mkPerson(A, { name: 'Again Ann' });
        await erase(A.users.admin, p.key);
        await consent.recordConsent({ restaurant: A.restaurant._id, phone: p.phone, action: 'granted', source: 'signup', restaurantName: 'Cafe' });
        const c = await FollowupContact.findOne({ restaurant: A.restaurant._id, phoneHash: p.key }).lean();
        expect(c.name).toBe('');
        expect(c.birthdayMonth).toBeNull();
    });
});

describe('erasure: audit', () => {
    test('writes followup.contact_erased with ids and counts only (no name, phone or reason)', async () => {
        const p = await mkPerson(A, { name: 'Audit Abe', phone: '9100000077' });
        const offer = await kit.makeOffer(A); const v = await mkVoucher(A, p, offer);
        await mkOutbox(A, p, offer, v, 'ready', 0);
        await TenantAudit.deleteMany({ restaurant: A.restaurant._id, action: 'followup.contact_erased' });
        await erase(A.users.admin, p.key, { reason: 'Secret reason about Audit Abe' });
        const rows = await TenantAudit.find({ restaurant: A.restaurant._id, action: 'followup.contact_erased' }).lean();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ entityType: 'followup_contact', entityId: String(p.contact._id), after: { outboxCancelled: 1, vouchersVoided: 1 } });
        expect(JSON.stringify(rows[0])).not.toMatch(/Audit Abe|9100000077|Secret reason|91000 00077/);
    });
});

describe('erasure: input, permissions and isolation', () => {
    test('reason is required: 3 to 200 characters, text only; nothing is erased on a bad request', async () => {
        const p = await mkPerson(A, { name: 'Reason Rex' });
        for (const body of [{}, { reason: '' }, { reason: '  ' }, { reason: 'ab' }, { reason: 42 }, { reason: { $ne: 1 } }, { reason: ['x'] }, { reason: 'x'.repeat(201) }]) {
            const r = await erase(A.users.admin, p.key, body);
            expect(r.status).toBe(400);
        }
        expect((await api(A.users.admin).delete(`/followup/contacts/${p.key}`)).status).toBe(400);
        expect(await FollowupContact.countDocuments({ restaurant: A.restaurant._id, phoneHash: p.key })).toBe(1);
        expect((await erase(A.users.admin, p.key, { reason: 'x'.repeat(200) })).status).toBe(200);
    });

    test('owner only: sub-admin, manager (even with followup and unmask), waiter, a plan without the module and anonymous are refused', async () => {
        const p = await mkPerson(A, { name: 'Guarded Gil' });
        for (const u of [subAdmin, mgr, A.users.waiter, A.users.captain, D.users.admin]) expect((await erase(u, p.key)).status).toBe(403);
        expect([400, 401]).toContain((await ctx.api.anon().delete(`/followup/contacts/${p.key}`).send({ reason: 'abc def' })).status);
        expect(await FollowupContact.countDocuments({ restaurant: A.restaurant._id, phoneHash: p.key })).toBe(1);
        expect(await TenantAudit.countDocuments({ restaurant: A.restaurant._id, action: 'followup.contact_erased', entityId: String(p.contact._id) })).toBe(0);
    });

    test('another restaurant\'s owner cannot erase this contact (404) and a malformed key is 404', async () => {
        const p = await mkPerson(A, { name: 'Tenant Tess' });
        const offer = await kit.makeOffer(A); const v = await mkVoucher(A, p, offer);
        expect((await erase(B.users.admin, p.key)).status).toBe(404);
        expect((await erase(A.users.admin, 'not-a-hash')).status).toBe(404);
        expect((await erase(A.users.admin, 'f'.repeat(64))).status).toBe(404);
        expect(await FollowupContact.countDocuments({ restaurant: A.restaurant._id, phoneHash: p.key })).toBe(1);
        expect((await FollowupVoucher.findById(v._id)).status).toBe('issued');
    });

    test('the same number in two restaurants: erasing in A leaves B untouched', async () => {
        const phone = kit.phone();
        const pa = await mkPerson(A, { name: 'Both Bea', phone });
        const pb = await mkPerson(B, { name: 'Both Bea', phone });
        const offerB = await kit.makeOffer(B); const vb = await mkVoucher(B, pb, offerB);
        await mkOutbox(B, pb, offerB, vb, 'ready', 0);
        expect((await erase(A.users.admin, pa.key)).status).toBe(200);
        expect(await FollowupContact.countDocuments({ restaurant: B.restaurant._id, phoneHash: pb.key })).toBe(1);
        expect(await ConsentState.countDocuments({ restaurant: B.restaurant._id, phoneHash: pb.key })).toBeGreaterThan(0);
        expect((await FollowupVoucher.findById(vb._id)).status).toBe('issued');
        expect(await MessageOutbox.collection.countDocuments({ restaurant: B.restaurant._id, phoneHash: pb.key, status: 'ready' })).toBe(1);
    });
});
