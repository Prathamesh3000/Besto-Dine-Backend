/** Back-fill migration for the customerFollowup key: dry run writes nothing, --apply writes. */
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant } = require('./helpers/seed');

const BACKEND = path.join(__dirname, '..', '..');
const { addCustomerFollowupKey } = require(path.join(BACKEND, 'migrations/addCustomerFollowupKey'));
const SubscriptionPlan = require(path.join(BACKEND, 'models/subscriptionPlan'));
const Restaurant = require(path.join(BACKEND, 'models/restaurant'));

useIntegrationApp();

test('dry run writes nothing; apply fills plans and tenant snapshots; re-run is a no-op', async () => {
    const T = await seedTenant({ label: 'fumig' });
    const col = SubscriptionPlan.collection;
    // Old-shape plans (no key, no limit) and a tenant snapshot on one of them.
    await col.deleteMany({ slug: { $in: ['gold', 'premium'] } });
    const gold = await col.insertOne({ name: 'Gold', slug: 'gold', price: 1, features: { dineIn: true }, limits: { maxBranches: 3 } });
    const prem = await col.insertOne({ name: 'Premium', slug: 'premium', price: 2, features: {}, limits: {} });
    await Restaurant.collection.updateOne(
        { _id: T.restaurant._id },
        { $set: { 'subscription.plan': gold.insertedId }, $unset: { 'subscription.features.customerFollowup': '', 'subscription.limits.messagesPerMonth': '' } },
    );

    const dry = await addCustomerFollowupKey({ SubscriptionPlan, Restaurant }, { log: () => {} });
    expect(dry.apply).toBe(false);
    expect(dry.plans).toBeGreaterThanOrEqual(2);
    let g = await col.findOne({ _id: gold.insertedId });
    expect(g.features.customerFollowup).toBeUndefined();
    expect(g.limits.messagesPerMonth).toBeUndefined();
    let r = await Restaurant.collection.findOne({ _id: T.restaurant._id });
    expect(r.subscription.features?.customerFollowup).toBeUndefined();

    await addCustomerFollowupKey({ SubscriptionPlan, Restaurant }, { apply: true, log: () => {} });
    g = await col.findOne({ _id: gold.insertedId });
    const p = await col.findOne({ _id: prem.insertedId });
    expect(g.features.customerFollowup).toBe(true);
    expect(g.limits.messagesPerMonth).toBe(0);
    expect(p.features.customerFollowup).toBe(true);
    expect(p.limits.messagesPerMonth).toBe(1000);
    r = await Restaurant.collection.findOne({ _id: T.restaurant._id });
    expect(r.subscription.features.customerFollowup).toBe(true);
    expect(r.subscription.limits.messagesPerMonth).toBe(0);

    const again = await addCustomerFollowupKey({ SubscriptionPlan, Restaurant }, { apply: true, log: () => {} });
    expect(again.restaurants).toBe(0);
});
