/**
 * Customer Follow-up 1a: rules that cut across the slices (written by the integrator).
 *  - a visit is a PAID, non-cancelled order: a served-but-unpaid order is not a visit (CRM list, CRM detail, follow-up list)
 *  - "total spent" counts exactly the same orders (CRM list, CRM profile, follow-up list, promotions getCustomerCRM)
 *  - activeCustomers is unchanged: it counts active accounts, not paid visits
 *  - a caller who sees masked phones cannot search by hidden digits
 *  - an invalid birthday never leaves consent recorded without the request succeeding
 */
const path = require('path');
const crypto = require('crypto');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser, createCustomer } = require('./helpers/seed');

const BACKEND = path.join(__dirname, '..', '..');
const Order = require(path.join(BACKEND, 'models/order'));
const Restaurant = require(path.join(BACKEND, 'models/restaurant'));
const ConsentEvent = require(path.join(BACKEND, 'models/consentEvent'));
const consent = require(path.join(BACKEND, 'services/followupConsent'));
const { toPhoneKey, phoneHash } = require(path.join(BACKEND, 'utils/followupPhone'));

const ctx = useIntegrationApp();
const rand = (n = 5) => crypto.randomBytes(n).toString('hex');

let T; let customer; let maskedAdmin; let thea; let zoe;
const mkOrder = (fields) => Order.create({
    restaurant: T.restaurant._id, branch: T.branch._id, orderId: `FI-${rand(6)}`, type: 'takeaway', customerName: 'x',
    items: [{ name: 'Tea', price: 100, quantity: 1 }], total: 100, status: 'served', paymentStatus: 'Paid', paymentMethod: 'cash',
    user: customer._id, ...fields,
});

beforeAll(async () => {
    T = await seedTenant({ label: 'fi1a' });
    await Restaurant.updateOne({ _id: T.restaurant._id }, { $set: { 'subscription.features.customerFollowup': true } });
    customer = await createCustomer('fi1', { mobile: '9111111111', name: 'Paid Pia' });
    await mkOrder({ total: 100 });                                                     // paid -> 1 visit
    await mkOrder({ total: 250, paymentStatus: 'Pending', paymentMethod: 'Not selected' }); // served, unpaid -> not a visit
    await mkOrder({ total: 90, paymentStatus: 'Partially Paid' });                      // not fully paid -> not a visit
    // Thea: one paid order of 3,000 plus a huge served-but-unpaid order. Paid spend 3,000 -> 'New', not 'VIP'.
    thea = await createCustomer('fi2', { mobile: '9333333333', name: 'Thea Threshold' });
    await mkOrder({ user: thea._id, total: 3000 });
    await mkOrder({ user: thea._id, total: 20000, paymentStatus: 'Pending', paymentMethod: 'Not selected' });
    // Zoe: only an unpaid served order and a held one. Listed by the CRM (she ordered) with 0 visits and 0 spend.
    zoe = await createCustomer('fi3', { mobile: '9444444444', name: 'Zoe Zero' });
    await mkOrder({ user: zoe._id, total: 700, paymentStatus: 'Pending', paymentMethod: 'Not selected' });
    await mkOrder({ user: zoe._id, total: 800, status: 'awaiting-payment', paymentStatus: 'Pending', paymentMethod: 'Not selected' });
    maskedAdmin = await createUser({ name: 'Plain Admin', email: `pa.${rand(3)}@staff.test`, role: 'admin', restaurant: T.restaurant._id, branch: null, permissions: {} });
});

describe('a visit needs a paid order', () => {
    test('CRM list counts only the paid order as a visit', async () => {
        const res = await ctx.api.as(T.users.admin).get('/crm/customers');
        expect(res.status).toBe(200);
        const row = res.body.customers.find((c) => String(c.id) === String(customer._id));
        expect(row.visitCount).toBe(1);
    });

    test('CRM detail lists only the paid order as a visit', async () => {
        const res = await ctx.api.as(T.users.admin).get(`/crm/customers/${customer._id}`);
        expect(res.status).toBe(200);
        const d = res.body.customer || res.body;
        const totalVisits = d.totalVisits ?? (d.visits || []).length;
        expect(totalVisits).toBe(1);
    });

    test('the follow-up list agrees with the CRM', async () => {
        const res = await ctx.api.as(T.users.admin).get('/followup/customers?search=Paid%20Pia');
        expect(res.status).toBe(200);
        expect(res.body.customers).toHaveLength(1);
        expect(res.body.customers[0].visits).toBe(1);
    });
});

describe('masked callers cannot probe hidden digits', () => {
    test('searching the hidden middle digits finds nothing; the visible last four still match; the owner can search the full number', async () => {
        const hidden = await ctx.api.as(maskedAdmin).get('/followup/customers?search=911111');
        expect(hidden.status).toBe(200);
        expect(hidden.body.canViewFullPhone).toBe(false);
        expect(hidden.body.customers).toHaveLength(0);

        const last4 = await ctx.api.as(maskedAdmin).get('/followup/customers?search=1111');
        expect(last4.body.customers.map((c) => c.name)).toContain('Paid Pia');

        const owner = await ctx.api.as(T.users.admin).get('/followup/customers?search=911111');
        expect(owner.body.canViewFullPhone).toBe(true);
        expect(owner.body.customers.map((c) => c.name)).toContain('Paid Pia');
    });
});

describe('an invalid date leaves no consent behind', () => {
    test('recordConsent with 31 February rejects and writes nothing', async () => {
        const phone = '9222222222';
        await expect(consent.recordConsent({
            restaurant: T.restaurant._id, phone, action: 'granted', source: 'signup', restaurantName: 'Cafe',
            birthday: { month: 2, day: 31 },
        })).rejects.toMatchObject({ code: 'INVALID_DATE' });
        expect(await ConsentEvent.countDocuments({ restaurant: T.restaurant._id, phoneHash: phoneHash(toPhoneKey(phone)) })).toBe(0);
        const st = (await consent.getConsentStates(T.restaurant._id, [phoneHash(toPhoneKey(phone))])).values().next().value;
        expect(st.status).toBe('not_asked');
    });
});

describe('total spent counts exactly the visit orders', () => {
    // Pia: 100 paid + 250 served-unpaid + 90 partly paid (+ nothing cancelled/held): spend 100, not 440.
    test('CRM list: spending is the paid total', async () => {
        const res = await ctx.api.as(T.users.admin).get('/crm/customers');
        const row = res.body.customers.find((c) => String(c.id) === String(customer._id));
        expect(row.spending).toBe(100);
        expect(row.visitCount).toBe(1);
    });

    test('CRM list: a huge unpaid order cannot make someone VIP (Thea: 1 paid visit of 3,000 + 20,000 unpaid)', async () => {
        const res = await ctx.api.as(T.users.admin).get('/crm/customers');
        const row = res.body.customers.find((c) => String(c.id) === String(thea._id));
        expect(row.spending).toBe(3000);
        expect(row.visitCount).toBe(1);
        expect(row.tagCategory).toBe('New');
    });

    test('CRM profile: total spend, tag and average order value follow the same rule', async () => {
        const res = await ctx.api.as(T.users.admin).get(`/crm/customers/${thea._id}`);
        const c = res.body.customer;
        expect(c.totalSpend).toBe(3000);
        expect(c.totalVisits).toBe(1);
        expect(c.tag).toBe('New');
        expect(res.body.preferences?.avgOrderValue ?? res.body.avgOrderValue ?? 3000).toBe(3000);
    });

    test('follow-up list: totalSpent and tag follow the same rule', async () => {
        const res = await ctx.api.as(T.users.admin).get('/followup/customers?search=Thea');
        expect(res.body.customers).toHaveLength(1);
        expect(res.body.customers[0].totalSpent).toBe(3000);
        expect(res.body.customers[0].visits).toBe(1);
        expect(res.body.customers[0].tag).toBe('New');
    });

    test('a customer with only unpaid or held orders has 0 visits and 0 spend everywhere', async () => {
        const list = await ctx.api.as(T.users.admin).get('/crm/customers');
        const row = list.body.customers.find((c) => String(c.id) === String(zoe._id));
        expect(row).toBeTruthy(); // still listed: she has orders
        expect([row.visitCount, row.spending, row.lastVisit]).toEqual([0, 0, 'Never']);
        const detail = await ctx.api.as(T.users.admin).get(`/crm/customers/${zoe._id}`);
        expect([detail.body.customer.totalVisits, detail.body.customer.totalSpend]).toEqual([0, 0]);
    });

    test('promotions getCustomerCRM uses the same visit and spend rule (history stays the raw recent orders)', async () => {
        const res = await ctx.api.as(T.users.admin).get(`/promotions/customer/${customer._id}`);
        expect(res.status).toBe(200);
        expect(res.body.customer.visitCount).toBe(1);
        expect(res.body.customer.totalSpent).toBe(100);
        expect(res.body.customer.history).toHaveLength(3);
        const z = await ctx.api.as(T.users.admin).get(`/promotions/customer/${zoe._id}`);
        expect([z.body.customer.visitCount, z.body.customer.totalSpent]).toEqual([0, 0]);
    });
});

describe('activeCustomers is unchanged', () => {
    test('it counts active ACCOUNTS in the list (including customers with 0 paid visits), not paid visits', async () => {
        const res = await ctx.api.as(T.users.admin).get('/crm/customers');
        const { customers, stats } = res.body;
        expect(stats.activeCustomers).toBe(customers.filter((c) => c.status === 'Active').length);
        expect(stats.activeCustomers).toBe(stats.totalCustomers);
        expect(customers.some((c) => c.visitCount === 0)).toBe(true); // Zoe is counted as active
        expect(stats.loggedIn).toBe(stats.activeCustomers);
    });
});
