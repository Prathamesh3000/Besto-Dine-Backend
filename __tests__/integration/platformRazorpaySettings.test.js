/**
 * Super admin Razorpay settings: where restaurant SUBSCRIPTION money goes. Owner-level super admin only,
 * secrets write-only and encrypted, env keys until something is saved, billing uses the saved pair.
 */
const path = require('path');
const crypto = require('crypto');

const mockRzp = { used: [], reject: false };
jest.mock('razorpay', () => jest.fn().mockImplementation((opts) => {
    mockRzp.used.push(opts.key_id);
    return { orders: { all: async () => { if (mockRzp.reject || opts.key_secret === 'wrong-secret') { const e = new Error('auth'); e.statusCode = 401; throw e; } return { items: [] }; } } };
}));

const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');

const BACKEND = path.join(__dirname, '..', '..');
const req_ = (p) => require(path.join(BACKEND, p));
const PlatformRazorpay = req_('models/platformRazorpay');
const SubscriptionPlan = req_('models/subscriptionPlan');
const AuditLog = req_('models/auditLog');
const platformRazorpay = req_('services/platformRazorpay');
const billing = req_('utils/razorpayBilling');

const ctx = useIntegrationApp();
const URL = '/superadmin/settings/razorpay';
const KEY = 'rzp_live_AbCdEfGh1234';
const SECRET = 'super-secret-value-9876';
let owner; let support; let tenant;

beforeAll(async () => {
    tenant = await seedTenant({ label: 'rzpA' });
    const sa = (level) => createUser({ name: `sa ${level}`, email: `sa.${level}.${crypto.randomBytes(3).toString('hex')}@platform.test`, role: 'superadmin', superadminLevel: level, restaurant: null, branch: null });
    owner = await sa('full');
    support = await sa('support');
});
beforeEach(async () => {
    await PlatformRazorpay.deleteMany({});
    platformRazorpay.__resetForTest();
    mockRzp.reject = false;
});

const as = (u) => ctx.api.as(u);
const save = (body = {}) => as(owner).put(URL).send({ keyId: KEY, keySecret: SECRET, webhookSecret: 'whsec-123456', ...body });

test('only the owner-level super admin: support super admin, restaurant owner and anonymous are refused', async () => {
    for (const r of [await as(support).get(URL), await as(support).put(URL).send({ keyId: KEY, keySecret: SECRET }), await as(tenant.users.admin).get(URL), await ctx.api.anon().get(URL)]) {
        expect([400, 401, 403]).toContain(r.status);
    }
    expect(await PlatformRazorpay.countDocuments({})).toBe(0);
});

test('nothing saved: billing uses the env keys', async () => {
    const r = await as(owner).get(URL);
    expect(r.status).toBe(200);
    expect(r.body.saved).toBeNull();
    expect(r.body.active).toMatchObject({ source: 'env', keyId: process.env.RAZORPAY_KEY_ID || '' });
});

test('saving encrypts the secrets, never returns them, and billing switches to the saved keys', async () => {
    const r = await save();
    expect(r.status).toBe(200);
    expect(r.body.saved).toMatchObject({ keyId: KEY, secretLast4: '9876', webhookSecretSet: true });
    expect(r.body.active).toMatchObject({ source: 'saved', mode: 'live' });
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    expect(JSON.stringify(r.body)).not.toContain('whsec-123456');
    const raw = await PlatformRazorpay.collection.findOne({});
    expect(JSON.stringify(raw)).not.toContain(SECRET);
    expect(JSON.stringify(raw)).not.toContain('whsec-123456');
    expect(platformRazorpay.credentials()).toMatchObject({ keyId: KEY, keySecret: SECRET, source: 'saved' });
    expect(platformRazorpay.webhookSecrets()).toContain('whsec-123456');
    mockRzp.used.length = 0;
    expect(billing.isBillingConfigured()).toBe(true);
    expect(mockRzp.used).toContain(KEY);
    const audit = await AuditLog.find({ action: 'platform.razorpay_updated' }).lean();
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain(SECRET);
});

test('keys Razorpay rejects are not saved', async () => {
    const r = await save({ keySecret: 'wrong-secret' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('RAZORPAY_AUTH_FAILED');
    expect(await PlatformRazorpay.countDocuments({})).toBe(0);
});

test('bad key id, and a new key id without its secret, are refused', async () => {
    expect((await save({ keyId: 'abc' })).status).toBe(400);
    await save();
    const r = await as(owner).put(URL).send({ keyId: 'rzp_live_ZzZzZzZz9999' });
    expect(r.status).toBe(400);
    expect((await PlatformRazorpay.findOne({}).lean()).keyId).toBe(KEY);
});

test('a blank secret on the same key id keeps the stored one', async () => {
    await save();
    const r = await as(owner).put(URL).send({ keyId: KEY, webhookSecret: 'new-hook-secret' });
    expect(r.status).toBe(200);
    expect(platformRazorpay.credentials().keySecret).toBe(SECRET);
    expect(platformRazorpay.webhookSecrets()).toContain('new-hook-secret');
});

test('changing the account forgets the Razorpay plan ids so they are re-created', async () => {
    await SubscriptionPlan.collection.updateMany({}, { $set: { razorpayPlanId: 'plan_old', razorpayPlanIds: { monthly: 'plan_old' }, razorpayPlanAmounts: { monthly: 100 } } });
    await save();
    for (const p of await SubscriptionPlan.find({}).lean()) {
        expect(p.razorpayPlanId || '').toBe('');
        expect(p.razorpayPlanIds?.monthly || '').toBe('');
    }
});

test('removing the saved keys goes back to the env keys', async () => {
    await save();
    const r = await as(owner).delete(URL);
    expect(r.status).toBe(200);
    expect(r.body.saved).toBeNull();
    expect(r.body.active.source).toBe('env');
});
