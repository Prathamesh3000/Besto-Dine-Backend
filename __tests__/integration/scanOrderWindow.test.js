/**
 * A diner who scans a table QR must place a FIRST order within the scan
 * order window (default 5 min, utils/scanOrderWindow). After it:
 *   - ordering with that scan token is refused (403 SCAN_SESSION_EXPIRED),
 *   - a table held only by that scan is released by the sweeper.
 * A diner who already ordered is never timed out; a re-scan restarts the window.
 */
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createTable } = require('./helpers/seed');
const { scanTable } = require('./helpers/http');

const BACKEND = path.join(__dirname, '..', '..');
const Table = require(path.join(BACKEND, 'models/table'));
const Order = require(path.join(BACKEND, 'models/order'));
const { signTypedToken, TOKEN_TYPES } = require(path.join(BACKEND, 'middlewares/authMiddleware'));
const { runEmptyOrderSweep } = require(path.join(BACKEND, 'utils/emptyOrderSweeper'));

const ctx = useIntegrationApp();
let T;

beforeAll(async () => {
    T = await seedTenant({ label: 'scanwindow' });
});

const minutesAgo = (m) => new Date(Date.now() - m * 60 * 1000);

// A scan token exactly as the scan endpoint signs it, but issued `ageMin` ago.
function agedScanToken(table, sessionId, ageMin) {
    return signTypedToken(TOKEN_TYPES.SCAN, {
        tableId: String(table._id),
        restaurantId: String(T.restaurant._id),
        qrToken: table.qrToken,
        sessionId,
        iat: Math.floor((Date.now() - ageMin * 60 * 1000) / 1000),
    }, { expiresIn: '4h' });
}

const orderBody = (table, qty = 1) => ({
    type: 'dine-in',
    tableId: String(table._id),
    items: [{ menuItem: String(T.items.paneer._id), name: 'Paneer Tikka', quantity: qty }],
    total: 250 * qty,
});

describe('scan order window', () => {
    test('the scan response tells the app how many minutes it has', async () => {
        const table = await createTable(T, { name: 'SW-0' });
        const { res } = await scanTable(ctx.api, table);
        expect(res.body.orderWindowMinutes).toBe(5);
    });

    test('a fresh scan can place its first order', async () => {
        const table = await createTable(T, { name: 'SW-1' });
        const { scanToken } = await scanTable(ctx.api, table);
        const r = await ctx.api.guest(T, scanToken).post('/orders').send(orderBody(table));
        expect(r.status).toBe(201);
    });

    test('6 minutes after the scan with no order: refused, nothing is created', async () => {
        const table = await createTable(T, { name: 'SW-2' });
        const token = agedScanToken(table, 'sess-late-1', 6);
        const r = await ctx.api.guest(T, token).post('/orders').send(orderBody(table));
        expect(r.status).toBe(403);
        expect(r.body.code).toBe('SCAN_SESSION_EXPIRED');
        expect(await Order.countDocuments({ table: table._id })).toBe(0);
    });

    test('4 minutes after the scan is still inside the window', async () => {
        const table = await createTable(T, { name: 'SW-3' });
        const token = agedScanToken(table, 'sess-ok-1', 4);
        const r = await ctx.api.guest(T, token).post('/orders').send(orderBody(table));
        expect(r.status).toBe(201);
    });

    test('a diner who already ordered is not timed out: a later round with an old token still works', async () => {
        const table = await createTable(T, { name: 'SW-4' });
        const fresh = await scanTable(ctx.api, table);
        const first = await ctx.api.guest(T, fresh.scanToken).post('/orders').send(orderBody(table));
        expect(first.status).toBe(201);
        // same session, but the token is now 30 minutes old
        const old = agedScanToken(table, fresh.sessionId, 30);
        const second = await ctx.api.guest(T, old).post('/orders').send(orderBody(table));
        expect(second.status).toBe(201);
    });

    test('re-scanning restarts the window', async () => {
        const table = await createTable(T, { name: 'SW-5' });
        const stale = agedScanToken(table, 'sess-rescan-1', 6);
        expect((await ctx.api.guest(T, stale).post('/orders').send(orderBody(table))).status).toBe(403);
        const again = await scanTable(ctx.api, table, { 'X-Scan-Token': stale });
        expect(again.res.status).toBe(200);
        const r = await ctx.api.guest(T, again.scanToken).post('/orders').send(orderBody(table));
        expect(r.status).toBe(201);
    });
});

describe('sweeper: a table held only by a scan', () => {
    const seat = (ageMin) => ({ keys: [`s:${Math.random().toString(36).slice(2)}`], joinedAt: minutesAgo(ageMin), lastSeenAt: minutesAgo(ageMin) });
    const statusOf = async (t) => (await Table.findById(t._id).lean()).status;

    test('seated only by a scan that is 6+ minutes old, no order: freed', async () => {
        const table = await createTable(T, { name: 'SWP-1' });
        await Table.updateOne({ _id: table._id }, { $set: { status: 'occupied', seats: [seat(6)] } });
        await runEmptyOrderSweep({ restaurant: T.restaurant });
        expect(await statusOf(table)).toBe('free');
    });

    test('a scan seen 1 minute ago keeps the table', async () => {
        const table = await createTable(T, { name: 'SWP-2' });
        await Table.updateOne({ _id: table._id }, { $set: { status: 'occupied', seats: [seat(1)] } });
        await runEmptyOrderSweep({ restaurant: T.restaurant });
        expect(await statusOf(table)).toBe('occupied');
    });

    test('one old seat + one recent seat: the recent diner keeps the table', async () => {
        const table = await createTable(T, { name: 'SWP-3' });
        await Table.updateOne({ _id: table._id }, { $set: { status: 'occupied', seats: [seat(8), seat(1)] } });
        await runEmptyOrderSweep({ restaurant: T.restaurant });
        expect(await statusOf(table)).toBe('occupied');
    });

    test('a table staff seated by hand (no seats) is NOT freed by the short window', async () => {
        const table = await createTable(T, { name: 'SWP-4' });
        await Table.updateOne({ _id: table._id }, { $set: { status: 'occupied', seats: [] } });
        await runEmptyOrderSweep({ restaurant: T.restaurant });
        expect(await statusOf(table)).toBe('occupied');
    });

    test('seats left by scans on a table nobody sat at are cleared after the window (so it never reads "full")', async () => {
        const table = await createTable(T, { name: 'SWP-6', capacity: 2 });
        await Table.updateOne({ _id: table._id }, { $set: { status: 'free', seats: [seat(7), seat(7)] } });
        await runEmptyOrderSweep({ restaurant: T.restaurant });
        const t = await Table.findById(table._id).select('+seats').lean();
        expect(t.status).toBe('free');
        expect(t.seats).toHaveLength(0);
        // and the next diner can scan again instead of getting 409 TABLE_CAPACITY_REACHED
        const again = await scanTable(ctx.api, table);
        expect(again.res.status).toBe(200);
    });

    test('recent scan seats on a free table are kept; so are seats of a party that still has an open order', async () => {
        const recent = await createTable(T, { name: 'SWP-7', capacity: 2 });
        await Table.updateOne({ _id: recent._id }, { $set: { status: 'free', seats: [seat(1)] } });
        const cooking = await createTable(T, { name: 'SWP-8', capacity: 2 });
        const { scanToken } = await scanTable(ctx.api, cooking);
        expect((await ctx.api.guest(T, scanToken).post('/orders').send(orderBody(cooking))).status).toBe(201);
        await Table.updateOne({ _id: cooking._id }, { $set: { status: 'free', 'seats.0.lastSeenAt': minutesAgo(30) } });
        await runEmptyOrderSweep({ restaurant: T.restaurant });
        expect((await Table.findById(recent._id).select('+seats').lean()).seats).toHaveLength(1);
        expect((await Table.findById(cooking._id).select('+seats').lean()).seats.length).toBeGreaterThan(0);
    });

    test('a finished, PAID order left on the table does not pin the leftover scan seats', async () => {
        const table = await createTable(T, { name: 'SWP-9', capacity: 2 });
        const { scanToken } = await scanTable(ctx.api, table);
        const placed = await ctx.api.guest(T, scanToken).post('/orders').send(orderBody(table));
        expect(placed.status).toBe(201);
        await Order.updateOne({ _id: placed.body.order._id }, { $set: { status: 'served', paymentStatus: 'Paid' } });
        await Table.updateOne({ _id: table._id }, { $set: { status: 'free', activeOrder: null, seats: [seat(9), seat(9)] } });
        await runEmptyOrderSweep({ restaurant: T.restaurant });
        expect((await Table.findById(table._id).select('+seats').lean()).seats).toHaveLength(0);
    });

    test('served but UNPAID keeps the seats', async () => {
        const table = await createTable(T, { name: 'SWP-10', capacity: 2 });
        const { scanToken } = await scanTable(ctx.api, table);
        const placed = await ctx.api.guest(T, scanToken).post('/orders').send(orderBody(table));
        await Order.updateOne({ _id: placed.body.order._id }, { $set: { status: 'served', paymentStatus: 'Pending' } });
        await Table.updateOne({ _id: table._id }, { $set: { status: 'free', seats: [seat(9)] } });
        await runEmptyOrderSweep({ restaurant: T.restaurant });
        expect((await Table.findById(table._id).select('+seats').lean()).seats).toHaveLength(1);
    });

    test('a table with an open order is never freed', async () => {
        const table = await createTable(T, { name: 'SWP-5' });
        const { scanToken } = await scanTable(ctx.api, table);
        expect((await ctx.api.guest(T, scanToken).post('/orders').send(orderBody(table))).status).toBe(201);
        await Table.updateOne({ _id: table._id }, { $set: { 'seats.0.lastSeenAt': minutesAgo(20) } });
        await runEmptyOrderSweep({ restaurant: T.restaurant });
        expect(await statusOf(table)).toBe('occupied');
    });
});
