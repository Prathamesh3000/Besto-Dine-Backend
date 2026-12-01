/**
 * Customer Follow-up plumbing (unit): plan key + limit, lineup, public shape, staff permissions,
 * unmask rule, feature gate. No Mongo connection needed (schema validation only).
 */
const SubscriptionPlan = require('../models/subscriptionPlan');
const { LINEUP, ALL_OFF, SILVER_FEATURES, GOLD_FEATURES, PREMIUM_FEATURES } = require('../config/planLineup');
const publicPlans = require('../utils/publicPlans');
const { PERMISSION_KEYS, defaultPermissionsForRole } = require('../utils/staffDefaults');
const { canViewFullPhone } = require('../utils/followupAccess');
const { featureGate, FEATURE_LABELS } = require('../middlewares/featureGate');
const Restaurant = require('../models/restaurant');

const bySlug = (s) => LINEUP.find((p) => p.slug === s);

describe('plan line-up', () => {
    test('customerFollowup: ALL_OFF false, Silver off, Gold and Premium on', () => {
        expect(SubscriptionPlan.FEATURE_KEYS).toContain('customerFollowup');
        expect(ALL_OFF.customerFollowup).toBe(false);
        expect(SILVER_FEATURES.customerFollowup).toBe(false);
        expect(GOLD_FEATURES.customerFollowup).toBe(true);
        expect(PREMIUM_FEATURES.customerFollowup).toBe(true);
        expect(bySlug('enterprise').features.customerFollowup).toBe(true);
    });
    test('messagesPerMonth: Silver 0, Gold 0, Premium 1000', () => {
        expect(bySlug('silver').limits.messagesPerMonth).toBe(0);
        expect(bySlug('gold').limits.messagesPerMonth).toBe(0);
        expect(bySlug('premium').limits.messagesPerMonth).toBe(1000);
    });
    test('feature label', () => {
        expect(FEATURE_LABELS.customerFollowup).toBe('Customer Follow-up');
    });
});

describe('SubscriptionPlan limits.messagesPerMonth', () => {
    const make = (v) => new SubscriptionPlan({ name: 'T', slug: 't', price: 1, limits: { messagesPerMonth: v } });
    test('defaults to 0', () => {
        expect(new SubscriptionPlan({ name: 'T', slug: 't', price: 1 }).limits.messagesPerMonth).toBe(0);
    });
    test('accepts whole numbers >= 0', () => {
        expect(make(0).validateSync()).toBeUndefined();
        expect(make(1000).validateSync()).toBeUndefined();
    });
    test('rejects negative and fractional values', () => {
        expect(make(-1).validateSync().errors['limits.messagesPerMonth']).toBeDefined();
        expect(make(1.5).validateSync().errors['limits.messagesPerMonth']).toBeDefined();
    });
    test('public plan shape never exposes it', () => {
        const out = publicPlans.publicPlanShape({
            _id: 'p', name: 'G', slug: 'g', price: 1, billingCycle: 'monthly',
            limits: { maxBranches: 1, maxTables: 1, maxStaff: 1, maxMenuItems: 1, messagesPerMonth: 1000 },
        });
        expect(JSON.stringify(out)).not.toContain('messagesPerMonth');
        expect(out.limits).toEqual({ branches: 1, tables: 1, staff: 1, menuItems: 1 });
    });
    test('Restaurant.getLimit reads the snapshot number', () => {
        const r = new Restaurant({ subscription: { limits: { messagesPerMonth: 1000 } } });
        expect(r.getLimit('messagesPerMonth')).toBe(1000);
        expect(new Restaurant({}).getLimit('messagesPerMonth')).toBe(0);
    });
});

describe('staff permissions', () => {
    test('followup, followupUnmask and followupRedeem exist and are false for every role', () => {
        expect(PERMISSION_KEYS).toEqual(expect.arrayContaining(['followup', 'followupUnmask', 'followupRedeem']));
        for (const role of ['manager', 'captain', 'chef', 'waiter']) {
            const p = defaultPermissionsForRole(role);
            expect(p.followup).toBe(false);
            expect(p.followupUnmask).toBe(false);
            expect(p.followupRedeem).toBe(false);
        }
    });
});

describe('canViewFullPhone', () => {
    test('owner true; non-owner admin false; manager only with followupUnmask', () => {
        expect(canViewFullPhone({ role: 'admin', isTenantOwner: true })).toBe(true);
        expect(canViewFullPhone({ role: 'admin', isTenantOwner: false })).toBe(false);
        expect(canViewFullPhone({ role: 'manager', permissions: { followupUnmask: true } })).toBe(true);
        expect(canViewFullPhone({ role: 'manager', permissions: { followup: true } })).toBe(false);
        expect(canViewFullPhone({ role: 'manager', permissions: { followupUnmask: false } })).toBe(false);
        expect(canViewFullPhone({ role: 'manager' })).toBe(false);
        expect(canViewFullPhone(null)).toBe(false);
    });
});

describe('featureGate customerFollowup', () => {
    const run = (mw, req) => new Promise((resolve) => {
        const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ next: false, status: this.statusCode, body: b }); return this; } };
        mw(req, res, () => resolve({ next: true }));
    });
    const tenant = (features) => ({ subscription: { features, planName: 'Silver' } });
    test('blocks without the feature, passes with it', async () => {
        const blocked = await run(featureGate('customerFollowup'), { restaurant: tenant({ customerFollowup: false }), user: { role: 'admin' } });
        expect(blocked).toMatchObject({ next: false, status: 403, body: { code: 'FEATURE_LOCKED', feature: 'customerFollowup' } });
        expect((await run(featureGate('customerFollowup'), { restaurant: tenant({ customerFollowup: true }), user: { role: 'admin' } })).next).toBe(true);
    });
});
