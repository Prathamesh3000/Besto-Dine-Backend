/**
 * Back-fill the Customer Follow-up module on existing databases
 * (docs/customer-followup.md §9, config/planLineup.js).
 *
 *   cd Backend && node migrations/addCustomerFollowupKey.js            # DRY RUN (default, no writes)
 *   cd Backend && node migrations/addCustomerFollowupKey.js --apply    # writes
 *
 * What it does (idempotent, only fills MISSING fields, never overwrites a
 * value a Super Admin already set):
 *   1. Plans: sets features.customerFollowup and limits.messagesPerMonth from
 *      the line-up (Silver off/0, Gold on/0, Premium on/1000, Enterprise
 *      on/0). Plans outside the line-up (legacy, bespoke) get off/0.
 *   2. Restaurants: copies the same two values onto the tenant's
 *      subscription.features / subscription.limits snapshot, taken from the
 *      tenant's plan (so a tenant on Gold gets it on, one on a legacy plan off).
 */
const { LINEUP } = require('../config/planLineup');

const FEATURE = 'customerFollowup';
const LIMIT = 'messagesPerMonth';

function targetFor(slug) {
    const spec = LINEUP.find((p) => p.slug === slug);
    if (!spec) return { feature: false, limit: 0 };
    return { feature: spec.features[FEATURE] === true, limit: spec.limits[LIMIT] || 0 };
}

async function addCustomerFollowupKey({ SubscriptionPlan, Restaurant }, { apply = false, log = console.log } = {}) {
    const report = { apply, plans: 0, restaurants: 0 };

    const plans = await SubscriptionPlan.find({}).lean();
    for (const plan of plans) {
        const t = targetFor(plan.slug);
        const set = {};
        if (plan.features?.[FEATURE] === undefined) set[`features.${FEATURE}`] = t.feature;
        if (plan.limits?.[LIMIT] === undefined) set[`limits.${LIMIT}`] = t.limit;
        const effFeature = set[`features.${FEATURE}`] ?? plan.features?.[FEATURE] === true;
        const effLimit = set[`limits.${LIMIT}`] ?? plan.limits?.[LIMIT] ?? 0;

        if (Object.keys(set).length) {
            report.plans += 1;
            log(`• plan ${plan.slug}: ${JSON.stringify(set)}`);
            if (apply) await SubscriptionPlan.updateOne({ _id: plan._id }, { $set: set });
        }

        // Tenants on this plan: fill only the missing snapshot fields.
        const fMissing = { 'subscription.plan': plan._id, [`subscription.features.${FEATURE}`]: { $exists: false } };
        const lMissing = { 'subscription.plan': plan._id, [`subscription.limits.${LIMIT}`]: { $exists: false } };
        const fCount = await Restaurant.countDocuments(fMissing);
        const lCount = await Restaurant.countDocuments(lMissing);
        if (fCount || lCount) {
            report.restaurants += Math.max(fCount, lCount);
            log(`• tenants on ${plan.slug}: ${fCount} feature, ${lCount} limit snapshot(s) to fill (${FEATURE}=${effFeature}, ${LIMIT}=${effLimit})`);
            if (apply) {
                if (fCount) await Restaurant.updateMany(fMissing, { $set: { [`subscription.features.${FEATURE}`]: !!effFeature } });
                if (lCount) await Restaurant.updateMany(lMissing, { $set: { [`subscription.limits.${LIMIT}`]: effLimit } });
            }
        }
    }
    if (!apply) log('DRY RUN: nothing written. Re-run with --apply to write.');
    return report;
}

module.exports = { addCustomerFollowupKey, targetFor };

if (require.main === module) {
    const mongoose = require('mongoose');
    require('dotenv').config();
    const SubscriptionPlan = require('../models/subscriptionPlan');
    const Restaurant = require('../models/restaurant');
    const apply = process.argv.includes('--apply');

    (async () => {
        const uri = process.env.MONGO_URL;
        if (!uri) { console.error('MONGO_URL not set'); process.exit(1); }
        require('dns').setServers(['8.8.8.8', '1.1.1.1']);
        await mongoose.connect(uri, { serverSelectionTimeoutMS: 30000, family: 4 });
        console.log(`Connected${apply ? ' (APPLY, writing)' : ' (DRY RUN, no writes)'}`);
        const report = await addCustomerFollowupKey({ SubscriptionPlan, Restaurant }, { apply });
        console.log(JSON.stringify(report, null, 2));
        await mongoose.disconnect();
        process.exit(0);
    })().catch((e) => { console.error(e); process.exit(1); });
}
