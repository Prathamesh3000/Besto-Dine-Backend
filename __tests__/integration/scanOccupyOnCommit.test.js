/**
 * A QR scan must NOT occupy a table. The table becomes occupied only once the
 * diner commits: logs in (POST /tables/:id/claim) or continues as guest
 * (POST /tables/:id/occupy, proven by the scan token), or places an order.
 */
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createTable, createCustomer } = require('./helpers/seed');
const { scanTable } = require('./helpers/http');

const BACKEND = path.join(__dirname, '..', '..');
const Table = require(path.join(BACKEND, 'models/table'));

const ctx = useIntegrationApp();
let T;

beforeAll(async () => {
    T = await seedTenant({ label: 'occupycommit' });
});

const statusOf = async (t) => (await Table.findById(t._id).lean()).status;

describe('table occupancy is committed by login / guest, not by the scan', () => {
    test('scanning leaves a free table free, however many times', async () => {
        const table = await createTable(T, { name: 'OC-1' });
        await scanTable(ctx.api, table);
        await scanTable(ctx.api, table);
        expect(await statusOf(table)).toBe('free');
    });

    test('guest occupy with the scan token occupies the table; repeat is a no-op 200', async () => {
        const table = await createTable(T, { name: 'OC-2' });
        const { scanToken } = await scanTable(ctx.api, table);
        const r = await ctx.api.guest(T, scanToken).post(`/tables/${table._id}/occupy`).send({});
        expect(r.status).toBe(200);
        expect(r.body.occupied).toBe(true);
        expect(await statusOf(table)).toBe('occupied');
        const again = await ctx.api.guest(T, scanToken).post(`/tables/${table._id}/occupy`).send({});
        expect(again.status).toBe(200);
        expect(again.body.occupied).toBe(false);
    });

    test('guest occupy without a scan token is refused and the table stays free', async () => {
        const table = await createTable(T, { name: 'OC-3' });
        const r = await ctx.api.guest(T).post(`/tables/${table._id}/occupy`).send({});
        expect(r.status).toBe(401);
        expect(r.body.code).toBe('SCAN_TOKEN_REQUIRED');
        expect(await statusOf(table)).toBe('free');
    });

    test('a scan token for another table cannot occupy this one', async () => {
        const a = await createTable(T, { name: 'OC-4A' });
        const b = await createTable(T, { name: 'OC-4B' });
        const { scanToken } = await scanTable(ctx.api, a);
        const r = await ctx.api.guest(T, scanToken).post(`/tables/${b._id}/occupy`).send({});
        expect(r.status).toBe(403);
        expect(r.body.code).toBe('SCAN_TABLE_MISMATCH');
        expect(await statusOf(b)).toBe('free');
    });

    test('a garbage scan token is refused', async () => {
        const table = await createTable(T, { name: 'OC-5' });
        const r = await ctx.api.guest(T, 'not-a-token').post(`/tables/${table._id}/occupy`).send({});
        expect(r.status).toBe(401);
        expect(await statusOf(table)).toBe('free');
    });

    test('logged-in customer claim occupies a free table', async () => {
        const table = await createTable(T, { name: 'OC-6' });
        const cust = await createCustomer('occ6');
        const { scanToken } = await scanTable(ctx.api, table);
        expect(await statusOf(table)).toBe('free');
        const r = await ctx.api.customerAtTable(cust, T, scanToken).post(`/tables/${table._id}/claim`).send({});
        expect(r.status).toBe(200);
        expect(await statusOf(table)).toBe('occupied');
    });

    test('placing an order still occupies the table', async () => {
        const table = await createTable(T, { name: 'OC-7' });
        const { scanToken } = await scanTable(ctx.api, table);
        const place = await ctx.api.guest(T, scanToken).post('/orders').send({
            type: 'dine-in', tableId: String(table._id),
            items: [{ menuItem: String(T.items.paneer._id), name: 'Paneer Tikka', quantity: 1 }], total: 250,
        });
        expect(place.status).toBe(201);
        expect(await statusOf(table)).toBe('occupied');
    });
});
