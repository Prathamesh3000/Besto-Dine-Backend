/**
 * Customer Follow-up slice 1a: GET /followup/customers (+ /:key) and the CRM list fixes it shares rules with.
 * Rows merge CRM customers, staff-added contacts and consented guests by phone; phones are masked unless the
 * owner / a followupUnmask holder asks (and every unmask is audited); visits are real orders only; tenants never mix.
 */
const path = require('path');
const crypto = require('crypto');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser, createCustomer, setWallet } = require('./helpers/seed');
const { settle } = require('./helpers/http');

const BACKEND = path.join(__dirname, '..', '..');
const Order = require(path.join(BACKEND, 'models/order'));
const Branch = require(path.join(BACKEND, 'models/branch'));
const Restaurant = require(path.join(BACKEND, 'models/restaurant'));
const TenantAudit = require(path.join(BACKEND, 'models/tenantAudit'));
const FollowupContact = require(path.join(BACKEND, 'models/followupContact'));
const consent = require(path.join(BACKEND, 'services/followupConsent'));
const view = require(path.join(BACKEND, 'services/followupCustomerView'));
const { toPhoneKey, phoneHash } = require(path.join(BACKEND, 'utils/followupPhone'));
const { businessDateOf } = require(path.join(BACKEND, 'utils/businessDate'));

const ctx = useIntegrationApp();
const rand = (n = 5) => crypto.randomBytes(n).toString('hex');
const DAY = 86400000;
const hashOf = (p) => phoneHash(toPhoneKey(p));
const monthNow = Number(businessDateOf(new Date(), 'Asia/Kolkata').slice(5, 7));
const otherMonth = monthNow === 12 ? 1 : monthNow + 1;

async function mkOrder(t, { daysAgo, ...fields } = {}) {
    const doc = await Order.create({
        restaurant: t.restaurant._id, branch: t.branch._id, orderId: `FU-${rand(6)}`, type: 'takeaway',
        customerName: 'x', items: [{ name: 'Paneer Tikka', price: 200, quantity: 1 }], total: 200,
        status: 'served', paymentStatus: 'Paid', paymentMethod: 'cash', ...fields,
    });
    if (daysAgo !== undefined) await Order.collection.updateOne({ _id: doc._id }, { $set: { createdAt: new Date(Date.now() - daysAgo * DAY) } });
    return doc;
}
const mkHeld = (t, f = {}) => mkOrder(t, { status: 'awaiting-payment', paymentStatus: 'Pending', holdReason: 'counterCash', holdReleaseStatus: 'new', holdExpiresAt: new Date(Date.now() + 1800000), total: 800, ...f });
const enable = (t, on = true) => Restaurant.updateOne({ _id: t.restaurant._id }, { $set: { 'subscription.features.customerFollowup': on } });
const grant = (t, phone, over = {}) => consent.recordConsent({ restaurant: t.restaurant._id, phone, action: 'granted', source: 'signup', restaurantName: 'Cafe', ...over });
const auditCount = (t, action) => TenantAudit.countDocuments({ restaurant: t.restaurant._id, action });

let A; let B; let D; let manager; let managerNoPerm; let plainAdmin; let pinned; let branch2;
let u1; let u2; let u3; let u5; let u6; let u7; let u1Hash;

beforeAll(async () => {
    A = await seedTenant({ label: 'fcA' });
    B = await seedTenant({ label: 'fcB' });
    D = await seedTenant({ label: 'fcD' }); // feature off
    await enable(A); await enable(B); await enable(D, false);
    branch2 = await Branch.create({ restaurant: A.restaurant._id, name: 'Second', slug: 'second', isActive: true });

    const staff = (role, extra) => createUser({ name: `${role} ${rand(2)}`, email: `${role}.${rand(4)}@staff.test`, role, restaurant: A.restaurant._id, branch: null, permissions: {}, ...extra });
    manager = await staff('manager', { permissions: { followup: true, followupUnmask: true } });
    managerNoPerm = await staff('manager', { permissions: { crm: true } });
    plainAdmin = await staff('admin');                                   // admin but NOT the owner, no followupUnmask
    pinned = await staff('admin', { branch: branch2._id });              // branch-pinned sub admin

    // u1: one real visit + a cancelled and a held order. User.dob / anniversary must never surface.
    u1 = await createCustomer('fc1', { mobile: '9000000001', name: 'Asha Crm', dob: new Date('1990-03-14'), anniversary: new Date('2015-05-21') });
    u1Hash = hashOf('9000000001');
    await mkOrder(A, { user: u1._id, total: 1000, daysAgo: 3 });
    await mkOrder(A, { user: u1._id, total: 500, status: 'cancelled', paymentStatus: 'Pending', daysAgo: 1 });
    await mkHeld(A, { user: u1._id });
    await setWallet(A, u1, { balance: 50 });
    await grant(A, '9000000001', { name: 'Asha C', birthday: { month: monthNow, day: 5 }, user: u1._id });
    // u2: only a held order, no wallet -> not a CRM customer here
    u2 = await createCustomer('fc2', { mobile: '9000000002', name: 'Held Hari' });
    await mkHeld(A, { user: u2._id });
    // u3: wallet only
    u3 = await createCustomer('fc3', { mobile: '9000000003', name: 'Wallet Wendy', dob: new Date('1992-07-01') });
    await setWallet(A, u3, { balance: 10 });
    // u4: has an order but no mobile -> excluded
    const u4 = await createCustomer('fc4', { name: 'No Phone' });
    await mkOrder(A, { user: u4._id });
    // u5: VIP (10 visits), last 90 days ago
    u5 = await createCustomer('fc5', { mobile: '9000000005', name: 'Vip Vik' });
    for (let i = 0; i < 10; i++) await mkOrder(A, { user: u5._id, total: 90, daysAgo: 90 + i });
    // u6: Regular (3 visits), last 10 days ago
    u6 = await createCustomer('fc6', { mobile: '9000000006', name: 'Reg Ria' });
    for (let i = 0; i < 3; i++) await mkOrder(A, { user: u6._id, total: 100, daysAgo: 10 + i });
    // u7: ordered at branch2 only
    u7 = await createCustomer('fc7', { mobile: '9000000007', name: 'Branch Bo' });
    await mkOrder(A, { user: u7._id, branch: branch2._id, total: 300, daysAgo: 2 });

    // Contacts: staff-added (birthday this month, anniversary next month), consented guest, not asked.
    await consent.recordConsent({ restaurant: A.restaurant._id, phone: '9000000010', action: 'granted', source: 'staff_entry', enteredBy: A.users.admin._id, name: 'Staff Sam', restaurantName: 'Cafe', birthday: { month: monthNow, day: 15 }, anniversary: { month: otherMonth, day: 2 } });
    await grant(A, '9000000011', { source: 'takeaway_checkout', name: 'Guest Gia', anniversary: { month: monthNow, day: 20 } });
    await FollowupContact.create({ restaurant: A.restaurant._id, phoneKey: '+919000000012', phoneHash: hashOf('9000000012'), name: 'No Ask', source: 'staff' });

    // Tenant B: the SAME customer u1 (5000 spend) plus a B-only contact and B-only customer.
    await mkOrder(B, { user: u1._id, total: 5000, daysAgo: 4 });
    await grant(B, '9000000020', { name: 'B Only Contact' });
    const bOnly = await createCustomer('fcb', { mobile: '9000000021', name: 'B Only Cust' });
    await mkOrder(B, { user: bOnly._id });
    await settle();
});

const api = (u) => ctx.api.as(u);
const list = (u, qs = '') => api(u).get(`/followup/customers${qs}`);
const names = (res) => res.body.customers.map((c) => c.name);

describe('list: merge, shape, scoping', () => {
    test('merges CRM users, staff contacts and consented guests by phone (one row per phone)', async () => {
        const res = await list(A.users.admin, '?limit=100');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, total: 8, page: 1, limit: 100, canViewFullPhone: true });
        const keys = res.body.customers.map((c) => c.key);
        expect(new Set(keys).size).toBe(keys.length);
        // u1 merged with its signup consent contact: ONE row, CRM source, consent granted, contact date kept
        const asha = res.body.customers.find((c) => c.key === u1Hash);
        expect(asha).toMatchObject({ source: 'crm', userId: String(u1._id), visits: 1, totalSpent: 1000, tag: 'New', canSend: true, phoneVerified: null });
        expect(asha.consent).toMatchObject({ status: 'granted', source: 'signup' });
        expect(asha.birthday).toEqual({ month: monthNow, day: 5 });
        expect(asha.anniversary).toBeNull();
        // contact-only rows
        const sam = res.body.customers.find((c) => c.name === 'Staff Sam');
        expect(sam).toMatchObject({ source: 'staff', userId: null, visits: 0, lastVisit: null, canSend: true });
        expect(sam.consent.source).toBe('staff_entry');
        const gia = res.body.customers.find((c) => c.name === 'Guest Gia');
        expect(gia.source).toBe('checkout');
        expect(gia.consent.status).toBe('granted');
        const noAsk = res.body.customers.find((c) => c.name === 'No Ask');
        expect(noAsk).toMatchObject({ canSend: false, consent: { status: 'not_asked', since: null, source: null } });
        // wallet-only CRM customer is listed, 0 visits
        expect(res.body.customers.find((c) => c.name === 'Wallet Wendy')).toMatchObject({ visits: 0, totalSpent: 0, consent: { status: 'not_asked' } });
        // held-only customer, customer without a phone, other-tenant people: not listed
        expect(names(res)).not.toContain('No Phone');
        expect(names(res)).not.toContain('Held Hari');
        expect(names(res)).not.toContain('B Only Contact');
        expect(res.body.customers.find((c) => c.key === hashOf('9000000002'))).toBeUndefined();
        expect(res.body.customers.find((c) => c.name === 'Vip Vik')).toMatchObject({ visits: 10, tag: 'VIP' });
        expect(res.body.customers.find((c) => c.name === 'Reg Ria')).toMatchObject({ visits: 3, tag: 'Regular' });
    });

    test('held, unpaid and cancelled orders are not visits, spend or lastVisit', async () => {
        const res = await list(A.users.admin, '?search=asha');
        const asha = res.body.customers[0];
        expect(asha.visits).toBe(1);
        expect(asha.totalSpent).toBe(1000);
        // lastVisit is the served order (3 days ago), not the cancelled one (1 day ago) nor the held one (now)
        const ageDays = (Date.now() - new Date(asha.lastVisit).getTime()) / DAY;
        expect(ageDays).toBeGreaterThan(2.9);
        expect(ageDays).toBeLessThan(3.1);
    });

    test('User.dob / User.anniversary are never used', async () => {
        const res = await list(A.users.admin, '?limit=100');
        const wendy = res.body.customers.find((c) => c.name === 'Wallet Wendy');
        expect(wendy.birthday).toBeNull();
        expect(wendy.anniversary).toBeNull();
        expect(JSON.stringify(res.body)).not.toMatch(/1990-03-14|1992-07-01|2015-05-21/);
        const month = await list(A.users.admin, '?filter=birthdayThisMonth&limit=100');
        expect(names(month)).not.toContain('Wallet Wendy');
        const detail = await api(A.users.admin).get(`/followup/customers/${u1Hash}`);
        expect(JSON.stringify(detail.body)).not.toMatch(/1990-03-14|2015-05-21/);
        expect(detail.body.customer.anniversary).toBeNull();
    });

    test('a customer shared by two tenants: A sees only A numbers, B only B numbers', async () => {
        const a = (await list(A.users.admin, '?search=asha')).body.customers[0];
        expect(a).toMatchObject({ visits: 1, totalSpent: 1000, consent: { status: 'granted' } });
        const b = await list(B.users.admin, '?limit=100');
        const bRow = b.body.customers.find((c) => c.key === u1Hash);
        expect(bRow).toMatchObject({ visits: 1, totalSpent: 5000, canSend: false, consent: { status: 'not_asked' }, birthday: null });
        expect(b.body.total).toBe(3);
        expect(names(b).sort()).toEqual(['Asha Crm', 'B Only Contact', 'B Only Cust'].sort());
        const aAll = await list(A.users.admin, '?limit=100');
        expect(JSON.stringify(aAll.body)).not.toMatch(/B Only/);
    });

    test("detail of another tenant's key is 404, malformed key is 404", async () => {
        const bOnlyKey = hashOf('9000000020');
        expect((await api(A.users.admin).get(`/followup/customers/${bOnlyKey}`)).status).toBe(404);
        expect((await api(A.users.admin).get(`/followup/customers/${hashOf('9000000021')}`)).status).toBe(404);
        expect((await api(B.users.admin).get(`/followup/customers/${bOnlyKey}`)).status).toBe(200);
        expect((await api(A.users.admin).get('/followup/customers/not-a-key')).status).toBe(404);
        expect((await api(A.users.admin).get(`/followup/customers/${hashOf('9000000099')}`)).status).toBe(404);
    });

    test('branch-pinned admin sees only customers who ordered at their branch', async () => {
        const res = await list(pinned, '?limit=100');
        expect(res.status).toBe(200);
        expect(names(res)).toEqual(['Branch Bo']);
        expect(res.body.canViewFullPhone).toBe(false);
        // a customer / contact of another branch is not reachable by key either
        expect((await api(pinned).get(`/followup/customers/${hashOf('9000000010')}`)).status).toBe(404);
        expect((await api(pinned).get(`/followup/customers/${u1Hash}`)).status).toBe(404);
    });

    test('detail returns consent history with who entered it', async () => {
        const sam = await api(A.users.admin).get(`/followup/customers/${hashOf('9000000010')}`);
        expect(sam.status).toBe(200);
        expect(sam.body.customer.consentHistory[0]).toMatchObject({ action: 'granted', source: 'staff_entry', textVersion: 'v1', enteredByName: A.users.admin.name });
        expect(sam.body.customer.phone).toBe('+91 ******0010');
        const asha = await api(A.users.admin).get(`/followup/customers/${u1Hash}`);
        expect(asha.body.customer.consentHistory[0]).toMatchObject({ action: 'granted', source: 'signup', enteredByName: null });
        expect(asha.body.customer.visits).toBe(1);
    });
});

describe('list: phone masking and audit', () => {
    test('masked by default, no audit row', async () => {
        const before = await auditCount(A, 'followup.phone_unmasked');
        const res = await list(A.users.admin, '?limit=100');
        const asha = res.body.customers.find((c) => c.key === u1Hash);
        expect(asha).toMatchObject({ phone: '+91 ******0001', phoneMasked: true });
        expect(JSON.stringify(res.body)).not.toMatch(/9000000001|90000 00001/);
        expect(await auditCount(A, 'followup.phone_unmasked')).toBe(before);
    });

    test('owner with ?unmask=true gets full numbers and exactly one audit row (no numbers in it)', async () => {
        const before = await auditCount(A, 'followup.phone_unmasked');
        const res = await list(A.users.admin, '?unmask=true&limit=100');
        expect(res.body.customers.find((c) => c.key === u1Hash)).toMatchObject({ phone: '+91 90000 00001', phoneMasked: false });
        expect(await auditCount(A, 'followup.phone_unmasked')).toBe(before + 1);
        const row = await TenantAudit.findOne({ restaurant: A.restaurant._id, action: 'followup.phone_unmasked' }).sort({ createdAt: -1 }).lean();
        expect(row.summary).toMatch(/8 customers/);
        expect(JSON.stringify(row)).not.toMatch(/90000/);
        expect(String(row.actor.id)).toBe(String(A.users.admin._id));
    });

    test('non-owner admin without followupUnmask stays masked and writes no audit row', async () => {
        const before = await auditCount(A, 'followup.phone_unmasked');
        const res = await list(plainAdmin, '?unmask=true&limit=100');
        expect(res.status).toBe(200);
        expect(res.body.canViewFullPhone).toBe(false);
        expect(res.body.customers.every((c) => c.phoneMasked === true && c.phone.startsWith('+91 ******'))).toBe(true);
        expect(await auditCount(A, 'followup.phone_unmasked')).toBe(before);
    });

    test('manager with followupUnmask can unmask, and it is audited', async () => {
        const before = await auditCount(A, 'followup.phone_unmasked');
        const res = await list(manager, '?unmask=true&search=asha');
        expect(res.body.canViewFullPhone).toBe(true);
        expect(res.body.customers[0].phone).toBe('+91 90000 00001');
        expect(await auditCount(A, 'followup.phone_unmasked')).toBe(before + 1);
    });

    test('detail follows the same rule and audits an unmask', async () => {
        const masked = await api(plainAdmin).get(`/followup/customers/${u1Hash}?unmask=true`);
        expect(masked.body.customer).toMatchObject({ phone: '+91 ******0001', phoneMasked: true });
        const before = await auditCount(A, 'followup.phone_unmasked');
        const full = await api(A.users.admin).get(`/followup/customers/${u1Hash}?unmask=true`);
        expect(full.body.customer.phone).toBe('+91 90000 00001');
        expect(await auditCount(A, 'followup.phone_unmasked')).toBe(before + 1);
    });

    test('CRM list and detail: masked, phoneMasked, canViewFullPhone, audited unmask, visit rule', async () => {
        const before = await auditCount(A, 'followup.phone_unmasked');
        const res = await api(A.users.admin).get('/crm/customers');
        const row = res.body.customers.find((c) => String(c.id) === String(u1._id));
        expect(row).toMatchObject({ phone: '+91 ******0001', phoneMasked: true, visitCount: 1, spending: 1000 });
        expect(res.body.canViewFullPhone).toBe(true);
        expect(row.lastVisit).toMatch(/^\d{1,2}\/\d{1,2}\/\d{4}$/);
        expect(await auditCount(A, 'followup.phone_unmasked')).toBe(before);
        const full = await api(A.users.admin).get('/crm/customers?unmask=true');
        expect(full.body.customers.find((c) => String(c.id) === String(u1._id)).phone).toBe('9000000001');
        expect(await auditCount(A, 'followup.phone_unmasked')).toBe(before + 1);
        const noPerm = await api(plainAdmin).get('/crm/customers?unmask=true');
        expect(noPerm.body.customers.find((c) => String(c.id) === String(u1._id)).phone).toBe('+91 ******0001');
        expect(noPerm.body.canViewFullPhone).toBe(false);
        expect(await auditCount(A, 'followup.phone_unmasked')).toBe(before + 1);

        const det = await api(A.users.admin).get(`/crm/customers/${u1._id}`);
        expect(det.body.customer).toMatchObject({ phone: '+91 ******0001', phoneMasked: true, totalVisits: 1, totalSpend: 1000 });
        expect(det.body.visits).toHaveLength(1); // the cancelled and held orders are not visits
        // birthday from the follow-up contact, anniversary not shared, never User.dob / anniversary
        expect(det.body.customer.birthday).toMatch(/^5 [A-Z][a-z]+$/);
        expect(det.body.customer.anniversary).toBe('Not shared');
        expect(JSON.stringify(det.body)).not.toMatch(/1990|2015/);
        const wendy = await api(A.users.admin).get(`/crm/customers/${u3._id}`);
        expect(wendy.body.customer.birthday).toBe('Not shared');
        expect(wendy.body.customer.anniversary).toBe('Not shared');
        const detFull = await api(A.users.admin).get(`/crm/customers/${u1._id}?unmask=true`);
        expect(detFull.body.customer.phone).toBe('9000000001');
    });

    test('CRM lastVisit is Never and visitCount 0 when the only order is held', async () => {
        const res = await api(A.users.admin).get('/crm/customers');
        const hari = res.body.customers.find((c) => String(c.id) === String(u2._id));
        expect(hari).toMatchObject({ visitCount: 0, lastVisit: 'Never', spending: 0 });
    });
});

describe('list: filters, search, paging, sorting', () => {
    test('optedIn', async () => {
        const res = await list(A.users.admin, '?filter=optedIn&limit=100');
        expect(names(res).sort()).toEqual(['Asha Crm', 'Guest Gia', 'Staff Sam'].sort());
        expect(res.body.total).toBe(3);
    });
    test('birthdayThisMonth / anniversaryThisMonth', async () => {
        const b = await list(A.users.admin, '?filter=birthdayThisMonth&limit=100');
        expect(names(b).sort()).toEqual(['Asha Crm', 'Staff Sam']);
        const a = await list(A.users.admin, '?filter=anniversaryThisMonth&limit=100');
        expect(names(a)).toEqual(['Guest Gia']); // Sam's anniversary is next month
    });
    test('lapsed N days (default 30) needs a visit older than N days', async () => {
        expect(names(await list(A.users.admin, '?filter=lapsed'))).toEqual(['Vip Vik']);
        expect(names(await list(A.users.admin, '?filter=lapsed&lapsedDays=5')).sort()).toEqual(['Reg Ria', 'Vip Vik']);
        expect(names(await list(A.users.admin, '?filter=lapsed&lapsedDays=400'))).toEqual([]);
    });
    test('vip', async () => {
        expect(names(await list(A.users.admin, '?filter=vip'))).toEqual(['Vip Vik']);
    });
    test('unknown filter is a 400', async () => {
        const res = await list(A.users.admin, '?filter=everything');
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_FILTER');
    });
    test('search by name and by phone digits', async () => {
        expect(names(await list(A.users.admin, '?search=vip'))).toEqual(['Vip Vik']);
        expect(names(await list(A.users.admin, '?search=9000000010'))).toEqual(['Staff Sam']);
        expect(names(await list(A.users.admin, '?search=0010'))).toEqual(['Staff Sam']);
        expect(names(await list(A.users.admin, '?search=%2B91%2090000%2000006'))).toEqual(['Reg Ria']);
        expect(names(await list(A.users.admin, '?search=zzz'))).toEqual([]);
        // another tenant's phone is never found
        expect(names(await list(A.users.admin, '?search=9000000020'))).toEqual([]);
        expect(names(await list(A.users.admin, '?search=9000000021'))).toEqual([]);
    });
    test('paging (limit max 100, default 25) and sorting', async () => {
        const p1 = await list(A.users.admin, '?sort=name&order=asc&limit=3&page=1');
        const p2 = await list(A.users.admin, '?sort=name&order=asc&limit=3&page=2');
        const p3 = await list(A.users.admin, '?sort=name&order=asc&limit=3&page=3');
        expect(p1.body).toMatchObject({ total: 8, page: 1, limit: 3 });
        expect(names(p1)).toEqual(['Asha Crm', 'Branch Bo', 'Guest Gia']);
        expect(names(p2)).toEqual(['No Ask', 'Reg Ria', 'Staff Sam']);
        expect(names(p3)).toEqual(['Vip Vik', 'Wallet Wendy']);
        expect((await list(A.users.admin, '?limit=100000')).body.limit).toBe(100);
        expect((await list(A.users.admin)).body.limit).toBe(25);
        const byVisits = await list(A.users.admin, '?sort=visits&order=desc&limit=2');
        expect(names(byVisits)).toEqual(['Vip Vik', 'Reg Ria']);
        const bySpend = await list(A.users.admin, '?sort=spend&order=desc&limit=1');
        expect(names(bySpend)).toEqual(['Asha Crm']);
        const byLast = await list(A.users.admin, '?sort=lastVisit&limit=3'); // default desc
        expect(names(byLast)).toEqual(['Branch Bo', 'Asha Crm', 'Reg Ria']);
        const byLastAsc = await list(A.users.admin, '?sort=lastVisit&order=asc&limit=3');
        expect(names(byLastAsc)).toEqual(['Vip Vik', 'Reg Ria', 'Asha Crm']); // never-visited rows always last
    });
});

describe('filters in the restaurant timezone (service, fixed clock)', () => {
    const scope = (t, tz) => ({ restaurantId: t.restaurant._id, branchMatch: {}, isPinned: false, tz });
    let T;
    beforeAll(async () => {
        T = await seedTenant({ label: 'fcT' });
        await enable(T);
        const mk = (p, name, birthday, anniversary) => consent.recordConsent({ restaurant: T.restaurant._id, phone: p, action: 'granted', source: 'staff_entry', enteredBy: T.users.admin._id, name, restaurantName: 'Cafe', birthday, anniversary });
        await mk('9100000001', 'Jan Born', { month: 1, day: 1 });
        await mk('9100000002', 'Dec Born', { month: 12, day: 31 });
        await mk('9100000003', 'Leap Born', { month: 2, day: 29 }, { month: 2, day: 29 });
        const cu = await createCustomer('fcT1', { mobile: '9100000004', name: 'Visitor' });
        // last visit 20 Dec 2026 15:30 IST
        const o = await mkOrder(T, { user: cu._id });
        await Order.collection.updateOne({ _id: o._id }, { $set: { createdAt: new Date('2026-12-20T10:00:00Z') } });
    });
    const ls = (tz, now, filter, extra = {}) => view.listCustomers(scope(T, tz), { filter, now: new Date(now), limit: 100, ...extra }).then((r) => r.rows.map((x) => x.name).sort());

    test('year boundary: the same instant is January in Kolkata and December in New York', async () => {
        const now = '2026-12-31T20:00:00Z'; // 01:30 on 1 Jan 2027 in Kolkata, 15:00 on 31 Dec in New York
        expect(await ls('Asia/Kolkata', now, 'birthdayThisMonth')).toEqual(['Jan Born']);
        expect(await ls('America/New_York', now, 'birthdayThisMonth')).toEqual(['Dec Born']);
    });
    test('Feb 29 contacts are "this month" in February of a non-leap year, and in a leap year', async () => {
        expect(await ls('Asia/Kolkata', '2027-02-10T05:00:00Z', 'birthdayThisMonth')).toEqual(['Leap Born']);
        expect(await ls('Asia/Kolkata', '2027-02-10T05:00:00Z', 'anniversaryThisMonth')).toEqual(['Leap Born']);
        expect(await ls('Asia/Kolkata', '2028-02-29T05:00:00Z', 'birthdayThisMonth')).toEqual(['Leap Born']);
        expect(await ls('Asia/Kolkata', '2027-03-01T05:00:00Z', 'birthdayThisMonth')).toEqual([]);
    });
    test('lapsed compares calendar days in the restaurant timezone', async () => {
        // visit 20 Dec 15:30 IST. On 19 Jan 2027 (IST) that is 30 days: not lapsed; on 20 Jan it is 31: lapsed.
        expect(await ls('Asia/Kolkata', '2027-01-19T06:00:00Z', 'lapsed')).toEqual([]);
        expect(await ls('Asia/Kolkata', '2027-01-20T06:00:00Z', 'lapsed')).toEqual(['Visitor']);
        // 19:00Z on 19 Jan is already 20 Jan in Kolkata but still 19 Jan in New York
        expect(await ls('Asia/Kolkata', '2027-01-19T19:00:00Z', 'lapsed')).toEqual(['Visitor']);
        expect(await ls('America/New_York', '2027-01-19T19:00:00Z', 'lapsed')).toEqual([]);
        expect(await ls('Asia/Kolkata', '2027-01-19T06:00:00Z', 'lapsed', { lapsedDays: 29 })).toEqual(['Visitor']);
    });
});

describe('access', () => {
    test('waiter, manager without the followup permission and tenants without the feature are refused', async () => {
        expect((await list(A.users.waiter)).status).toBe(403);
        expect((await list(managerNoPerm)).status).toBe(403);
        expect((await list(D.users.admin)).status).toBe(403);
        expect((await api(D.users.admin).get(`/followup/customers/${u1Hash}`)).status).toBe(403);
        expect([400, 401]).toContain((await ctx.api.anon().get('/followup/customers')).status);
        expect((await list(A.users.admin)).status).toBe(200);
    });
});
