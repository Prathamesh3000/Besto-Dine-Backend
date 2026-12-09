/**
 * Customers pay the restaurant's OWN UPI ID. The server hands out the QR only to the order's owner, and
 * "I have paid" is only a claim: it alerts billing staff and never marks anything paid.
 */
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createCustomer } = require('./helpers/seed');
const { settle } = require('./helpers/http');

const BACKEND = path.join(__dirname, '..', '..');
const Order = require(path.join(BACKEND, 'models/order'));
const Settings = require(path.join(BACKEND, 'models/settings'));
const Notification = require(path.join(BACKEND, 'models/notification'));

const ctx = useIntegrationApp();
let A; let B; let diner; let other;
const takeaway = (t) => ({ type: 'takeaway', pickupLocation: 'Counter', items: [{ menuItem: String(t.items.paneer._id), name: 'Paneer Tikka', quantity: 1, price: 1 }], total: 5000, customerName: 'Asha', phone: '9876500123' });

async function setUpi(t, upiId) {
    await Settings.updateMany({ restaurant: t.restaurant._id }, { $set: { 'payments.upiId': upiId, 'payments.upiPayeeName': 'Hotel Test' } });
    if (!(await Settings.exists({ restaurant: t.restaurant._id }))) {
        await Settings.create({ restaurant: t.restaurant._id, payments: { upiId, upiPayeeName: 'Hotel Test' } });
    }
    require(path.join(BACKEND, 'utils/settingsCache')).clearAll?.();
}

async function newOrder() {
    const r = await ctx.api.as(diner, A).post('/orders').send(takeaway(A));
    expect(r.status).toBe(201);
    return r.body.order.orderId;
}

beforeAll(async () => {
    A = await seedTenant({ label: 'upiA' });
    B = await seedTenant({ label: 'upiB' });
    diner = await createCustomer('upiA', { mobile: '9876500123' });
    other = await createCustomer('upiO', { mobile: '9876500999' });
    await setUpi(A, 'hoteltest@okaxis');
});

test('available only when the restaurant has a UPI ID', async () => {
    expect((await ctx.api.guest(A).get('/orders/upi-available')).body).toMatchObject({ success: true, available: true });
    expect((await ctx.api.guest(B).get('/orders/upi-available')).body).toMatchObject({ success: true, available: false });
});

test("the owner of the order gets the restaurant's QR for the amount due", async () => {
    const id = await newOrder();
    const order = await Order.findOne({ orderId: id }).lean();
    const r = await ctx.api.as(diner, A).get(`/orders/${id}/upi-checkout`);
    expect(r.status).toBe(200);
    expect(r.body.amount).toBe(order.total);
    expect(decodeURIComponent(r.body.upiUri)).toContain('pa=hoteltest@okaxis');
    expect(r.body.qrDataUrl).toMatch(/^data:image\/png;base64,/);
});

test('another customer, an anonymous caller and another restaurant get nothing', async () => {
    const id = await newOrder();
    expect((await ctx.api.as(other, A).get(`/orders/${id}/upi-checkout`)).status).toBe(403);
    expect((await ctx.api.guest(A).get(`/orders/${id}/upi-checkout`)).status).toBe(401);
    expect((await ctx.api.as(other, B).get(`/orders/${id}/upi-checkout`)).status).toBe(404);
});

test('"I have paid" alerts staff to check and marks NOTHING paid', async () => {
    const id = await newOrder();
    await Notification.deleteMany({ restaurant: A.restaurant._id });
    const r = await ctx.api.as(diner, A).post(`/orders/${id}/request-counter-payment`).send({ method: 'upi' });
    expect(r.status).toBe(200);
    await settle(400);
    const order = await Order.findOne({ orderId: id }).lean();
    expect(order.paymentStatus).toBe('Pending');
    expect(order.paymentMethod).toBe('upi');
    expect(order.upiClaimedAt).toBeInstanceOf(Date);
    const notes = await Notification.find({ restaurant: A.restaurant._id }).lean();
    expect(notes.some((n) => n.title === 'UPI Payment to Check' && /UPI app/.test(n.description))).toBe(true);
    expect(notes.filter((n) => n.title === 'UPI Payment to Check').every((n) => n.meta && n.meta.method === 'upi')).toBe(true);
});

test('the cash request is unchanged', async () => {
    const id = await newOrder();
    await ctx.api.as(diner, A).post(`/orders/${id}/request-counter-payment`).send({});
    const order = await Order.findOne({ orderId: id }).lean();
    expect(order.paymentMethod).toBe('cash');
    expect(order.upiClaimedAt).toBeUndefined();
});

test('a paid order has no QR', async () => {
    const id = await newOrder();
    await Order.updateOne({ orderId: id }, { $set: { paymentStatus: 'Paid' } });
    expect((await ctx.api.as(diner, A).get(`/orders/${id}/upi-checkout`)).status).toBe(400);
});

test('billing staff confirm the claim as a manual UPI payment; a waiter cannot', async () => {
    const id = await newOrder();
    await ctx.api.as(diner, A).post(`/orders/${id}/request-counter-payment`).send({ method: 'upi' });
    const order = await Order.findOne({ orderId: id }).lean();
    const body = { paymentStatus: 'Paid', paymentMethod: 'upi', manualConfirm: true, amountPaid: order.total };
    expect((await ctx.api.as(A.users.waiter).patch(`/orders/${order._id}/status`).send(body)).status).toBe(403);
    const r = await ctx.api.as(A.users.admin).patch(`/orders/${order._id}/status`).send(body);
    expect(r.status).toBe(200);
    const after = await Order.findById(order._id).lean();
    expect(after.paymentStatus).toBe('Paid');
    expect(after.payment.method).toBe('upi-qr-manual');
});

test('staff open the hotel QR with the human order number from a notification, or the internal id', async () => {
    const id = await newOrder();
    const order = await Order.findOne({ orderId: id }).lean();
    await ctx.api.as(diner, A).post(`/orders/${id}/request-counter-payment`).send({ method: 'upi' });
    for (const ref of [id, String(order._id)]) {
        const r = await ctx.api.as(A.users.admin).get(`/orders/${ref}/upi-qr`);
        expect(r.status).toBe(200);
        expect(r.body.orderId).toBe(id);
        expect(r.body.amount).toBe(order.total);
    }
    expect((await ctx.api.as(B.users.admin).get(`/orders/${id}/upi-qr`)).status).toBe(404);
    expect((await ctx.api.as(A.users.admin).get('/orders/NO-SUCH-ORDER/upi-qr')).status).toBe(404);
});
