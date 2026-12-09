/**
 * Freeing a table completes its service requests, so it must also remove the table's alert entries.
 * Without that the grid keeps showing the table yellow ("Alert") for weeks although it is free, which
 * reads as occupied while the dashboard (correctly) counts it as free.
 */
const path = require('path');
const mongoose = require('mongoose');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createTable } = require('./helpers/seed');

const BACKEND = path.join(__dirname, '..', '..');
const Table = require(path.join(BACKEND, 'models/table'));
const Request = require(path.join(BACKEND, 'models/request'));
const { freeTableOrUnmergeGroup } = require(path.join(BACKEND, 'utils/tableMerge'));

useIntegrationApp();
let A; let B;
beforeAll(async () => { A = await seedTenant({ label: 'tfaA' }); B = await seedTenant({ label: 'tfaB' }); });

async function tableWithAlert(t, name) {
    const table = await createTable(t, { name });
    const requestId = new mongoose.Types.ObjectId();
    await Request.collection.insertOne({ _id: requestId, restaurant: t.restaurant._id, branch: t.branch._id, table: table._id, type: 'water', status: 'pending', createdAt: new Date() });
    await Table.updateOne({ _id: table._id }, { $set: { status: 'occupied' }, $push: { alerts: { reason: `${name} waiting for water`, type: 'water', requestId, timestamp: new Date() } } });
    return { table, requestId };
}

test('freeing a table completes its request AND removes the alert', async () => {
    const { table, requestId } = await tableWithAlert(A, 'ALERT-1');
    await freeTableOrUnmergeGroup(table._id, { restaurant: A.restaurant._id });
    const after = await Table.findById(table._id).lean();
    expect(after.status).toBe('free');
    expect(after.alerts).toHaveLength(0);
    expect((await Request.collection.findOne({ _id: requestId })).status).toBe('completed');
});

test("another restaurant's table keeps its alert", async () => {
    const mine = await tableWithAlert(A, 'ALERT-2');
    const other = await tableWithAlert(B, 'ALERT-3');
    await freeTableOrUnmergeGroup(mine.table._id, { restaurant: A.restaurant._id });
    expect((await Table.findById(other.table._id).lean()).alerts).toHaveLength(1);
});
