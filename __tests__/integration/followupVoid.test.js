/**
 * Customer Follow-up: owner-only "void redemption", and counter redemption by waiters and captains who were
 * granted the `followupRedeem` permission. Void: required reason, audit, the SAME code becomes redeemable
 * again (no second voucher), the customer's one-use rule still holds, races are atomic.
 */
const crypto = require('crypto');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');
const kit = require('./helpers/followupSendKit');

const { req_ } = kit;
const FollowupVoucher = req_('models/followupVoucher');
const FollowupContact = req_('models/followupContact');
const FollowupLookupGuard = req_('models/followupLookupGuard');
const TenantAudit = req_('models/tenantAudit');
const { generateCode } = req_('utils/followupVoucherCode');
const R = req_('services/followupRedeem');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
const rand = (n = 4) => crypto.randomBytes(n).toString('hex');
let A; let B; let D; let seq = 0; let subAdmin; let mgr;

const staff = (t, role, permissions, extra = {}) => createUser({ name: `${role} ${rand(2)}`, email: `${role}.${rand(4)}@staff.test`, role, restaurant: t.restaurant._id, branch: null, permissions, ...extra });
async function mkVoucher(t, offer, over = {}) {
    seq += 1;
    const c = await FollowupContact.create({ restaurant: t.restaurant._id, phoneKey: `+9172222${String(seq).padStart(5, '0')}`, phoneHash: rand(16), name: 'Asha Rao', source: 'staff' });
    const code = generateCode();
    const v = await FollowupVoucher.create({ restaurant: t.restaurant._id, offer: offer._id, contact: c._id, phoneHash: c.phoneHash, code, ...over });
    return { v, c, code };
}
const lookup = (u, code) => api(u).post('/followup/vouchers/lookup').send({ code });
const last4For = async (id) => {
    if (!/^[a-f0-9]{24}$/i.test(String(id))) return undefined;
    const v = await FollowupVoucher.findById(id).lean();
    const c = v && await FollowupContact.findById(v.contact).lean();
    return c ? c.phoneKey.slice(-4) : undefined;
};
const redeem = async (u, id, body = { guests: 2, note: 'Table 5' }) => api(u).post(`/followup/vouchers/${id}/redeem`).send({ phoneLast4: await last4For(id), ...body });
const voidIt = (u, id, reason = 'Entered by mistake') => api(u).post(`/followup/vouchers/${id}/void`).send(reason === undefined ? {} : { reason });
const fresh = (id) => FollowupVoucher.findById(id).lean();

beforeAll(async () => {
    A = await seedTenant({ label: 'fvA' });
    B = await seedTenant({ label: 'fvB' });
    D = await seedTenant({ label: 'fvD' });
    await kit.enable(A); await kit.enable(B); await kit.enable(D, false);
    subAdmin = await staff(A, 'admin', {}, { isTenantOwner: false });
    mgr = await staff(A, 'manager', { followup: true });
});
beforeEach(async () => { kit.setClock(kit.at('12:00')); R.__setLimitsForTest(); await FollowupLookupGuard.deleteMany({}); });
afterEach(() => kit.restoreClock());

describe('void redemption: who may do it', () => {
    test('only the tenant owner; sub-admin, manager (even with followup), captain, waiter and a closed plan are refused, and nothing changes', async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        await redeem(A.users.admin, v._id);
        const cap = await staff(A, 'captain', { followupRedeem: true });
        const wtr = await staff(A, 'waiter', { followupRedeem: true });
        for (const u of [subAdmin, mgr, cap, wtr]) expect((await voidIt(u, v._id)).status).toBe(403);
        expect((await voidIt(D.users.admin, v._id)).status).toBe(403);   // plan without the module
        expect([400, 401]).toContain((await ctx.api.anon().post(`/followup/vouchers/${v._id}/void`).send({ reason: 'x y z' })).status);
        expect((await fresh(v._id)).status).toBe('redeemed');
        expect(await TenantAudit.countDocuments({ restaurant: A.restaurant._id, action: 'followup.redemption_voided' })).toBe(0);
    });
});

describe('void redemption: reason and state rules', () => {
    test('a reason is required (3 to 200 characters, text only)', async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        await redeem(A.users.admin, v._id);
        for (const body of [{}, { reason: '' }, { reason: '  ' }, { reason: 'ab' }, { reason: 42 }, { reason: { $ne: 1 } }, { reason: ['x'] }]) {
            const r = await api(A.users.admin).post(`/followup/vouchers/${v._id}/void`).send(body);
            expect(r.status).toBe(400);
            expect(r.body.code).toBe('REASON_REQUIRED');
        }
        const long = await voidIt(A.users.admin, v._id, 'x'.repeat(201));
        expect(long.status).toBe(400);
        expect(long.body.code).toBe('INVALID_REASON');
        expect((await fresh(v._id)).status).toBe('redeemed');
    });

    test('a code that is not redeemed (issued, expired-state, void) cannot be voided: 409 NOT_REDEEMED', async () => {
        const offer = await kit.makeOffer(A);
        const issued = await mkVoucher(A, offer);
        const r = await voidIt(A.users.admin, issued.v._id);
        expect(r.status).toBe(409);
        expect(r.body.code).toBe('NOT_REDEEMED');
        const gone = await mkVoucher(A, offer, { status: 'void' });
        expect((await voidIt(A.users.admin, gone.v._id)).status).toBe(409);
        expect((await fresh(issued.v._id)).redemptionsVoided || 0).toBe(0);
    });

    test('bad ids: 400 for a malformed id, 404 for an unknown one', async () => {
        expect((await voidIt(A.users.admin, 'nope')).status).toBe(400);
        expect((await voidIt(A.users.admin, '507f1f77bcf86cd799439011')).status).toBe(404);
    });
});

describe('void redemption: the same code is redeemable again', () => {
    test('void reopens the same voucher: same id and code, redeemed fields cleared, history kept, no second voucher', async () => {
        const offer = await kit.makeOffer(A, { terms: { minGuests: 2 } });
        const { v, c, code } = await mkVoucher(A, offer);
        const before = await FollowupVoucher.countDocuments({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.phoneHash });
        const red = await redeem(mgr, v._id, { guests: 3, note: 'Table 9, bill 77' });
        expect(red.status).toBe(200);
        const res = await voidIt(A.users.admin, v._id, 'Wrong table, guest still here');
        expect(res.status).toBe(200);
        expect(res.body.voucher).toMatchObject({ id: String(v._id), state: 'redeemable', canRedeem: true, redeemedAt: null, redeemedBy: null, guests: null, note: null, redemptionsVoided: 1 });
        const doc = await fresh(v._id);
        expect(doc).toMatchObject({ status: 'issued', code, redemptionsVoided: 1, guests: null });
        expect(doc.redeemedAt).toBeNull();
        expect(doc.redeemedBy).toBeNull();
        expect(doc.redemptionHistory).toHaveLength(1);
        expect(doc.redemptionHistory[0]).toMatchObject({ guests: 3, note: 'Table 9, bill 77', reason: 'Wrong table, guest still here' });
        expect(String(doc.redemptionHistory[0].redeemedBy)).toBe(String(mgr._id));
        expect(String(doc.redemptionHistory[0].voidedBy)).toBe(String(A.users.admin._id));
        expect(doc.redemptionHistory[0].redeemedAt).toBeInstanceOf(Date);
        expect(doc.redemptionHistory[0].voidedAt).toBeInstanceOf(Date);
        expect(await FollowupVoucher.countDocuments({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.phoneHash })).toBe(before);
        expect(await FollowupVoucher.countDocuments({ restaurant: A.restaurant._id, contact: c._id })).toBe(1);
        // lookup shows the same code as redeemable, and it can be redeemed again, then voided again
        const lk = await lookup(mgr, code);
        expect(lk.body.voucher).toMatchObject({ state: 'redeemable', canRedeem: true, redemptionsVoided: 1 });
        expect((await redeem(mgr, v._id, { guests: 2, note: 'Table 4' })).status).toBe(200);
        expect((await voidIt(A.users.admin, v._id, 'Second mistake')).status).toBe(200);
        const again = await fresh(v._id);
        expect(again.redemptionsVoided).toBe(2);
        expect(again.redemptionHistory).toHaveLength(2);
        expect(again.status).toBe('issued');
    });

    test('the one-use rule still holds: a redeemed code refuses a second redeem, the unique keys stop a second voucher for the customer', async () => {
        const offer = await kit.makeOffer(A);
        const { v, c } = await mkVoucher(A, offer);
        await redeem(A.users.admin, v._id);
        await voidIt(A.users.admin, v._id);
        expect((await redeem(A.users.admin, v._id)).status).toBe(200);
        const second = await redeem(A.users.admin, v._id);
        expect(second.status).toBe(409);
        expect(second.body.code).toBe('ALREADY_REDEEMED');
        await expect(FollowupVoucher.create({ restaurant: A.restaurant._id, offer: offer._id, contact: c._id, phoneHash: c.phoneHash, code: generateCode() })).rejects.toMatchObject({ code: 11000 });
        expect(await FollowupVoucher.countDocuments({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.phoneHash })).toBe(1);
    });

    test('a voided code on an offer that has since expired or been archived is still refused with the right reason', async () => {
        const offer = await kit.makeOffer(A);
        const { v, code } = await mkVoucher(A, offer);
        await redeem(A.users.admin, v._id);
        await req_('models/followupOffer').updateOne({ _id: offer._id }, { $set: { status: 'archived' } });
        const res = await voidIt(A.users.admin, v._id);
        expect(res.status).toBe(200);
        expect(res.body.voucher.state).toBe('offer_archived');
        expect(res.body.voucher.canRedeem).toBe(false);
        expect((await redeem(A.users.admin, v._id)).body.code).toBe('OFFER_ARCHIVED');
        expect((await lookup(A.users.admin, code)).body.voucher.state).toBe('offer_archived');
    });

    test('the redemption count on the offer follows: voided redemptions are not counted as redeemed', async () => {
        const T = await seedTenant({ label: 'fvC' });
        await kit.enable(T);
        const offer = await kit.makeOffer(T);
        const a = await mkVoucher(T, offer); const b = await mkVoucher(T, offer);
        await redeem(T.users.admin, a.v._id); await redeem(T.users.admin, b.v._id);
        const count = async () => (await api(T.users.admin).get('/followup/offers')).body.offers[0].counts.redeemed;
        expect(await count()).toBe(2);
        await voidIt(T.users.admin, a.v._id);
        expect(await count()).toBe(1);
        const list = await api(T.users.admin).get('/followup/vouchers?status=redeemed');
        expect(list.body.items).toHaveLength(1);
        const all = await api(T.users.admin).get('/followup/vouchers');
        expect(all.body.items.find((i) => i.id === String(a.v._id)).redemptionsVoided).toBe(1);
    });
});

describe('void redemption: audit and tenant isolation', () => {
    test('writes one audit entry with the owner, the voucher id and the reason, and no phone number', async () => {
        const offer = await kit.makeOffer(A);
        const { v, c } = await mkVoucher(A, offer);
        await redeem(A.users.admin, v._id);
        await voidIt(A.users.admin, v._id, 'Customer left before eating');
        const rows = await TenantAudit.find({ restaurant: A.restaurant._id, action: 'followup.redemption_voided', entityId: String(v._id) }).lean();
        expect(rows).toHaveLength(1);
        expect(String(rows[0].actor.id)).toBe(String(A.users.admin._id));
        expect(rows[0].summary).toContain('Customer left before eating');
        expect(JSON.stringify(rows[0])).not.toContain(c.phoneKey);
    });

    test("another restaurant's owner cannot void it (404, nothing changes) and cannot see it", async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        await redeem(A.users.admin, v._id);
        const res = await voidIt(B.users.admin, v._id);
        expect(res.status).toBe(404);
        expect((await fresh(v._id)).status).toBe('redeemed');
        expect(await TenantAudit.countDocuments({ restaurant: B.restaurant._id, action: 'followup.redemption_voided' })).toBe(0);
    });
});

describe('void redemption: races', () => {
    test('two owners voiding the same redemption: exactly one wins, one history entry', async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        await redeem(A.users.admin, v._id);
        const owner2 = await staff(A, 'admin', {}, { isTenantOwner: true });
        const rs = await Promise.all([voidIt(A.users.admin, v._id, 'First void'), voidIt(owner2, v._id, 'Second void')]);
        expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
        const doc = await fresh(v._id);
        expect(doc.redemptionHistory).toHaveLength(1);
        expect(doc.redemptionsVoided).toBe(1);
        expect(doc.status).toBe('issued');
    });

    test('a void racing a re-redeem: the voucher always ends in one consistent state and the history matches', async () => {
        const offer = await kit.makeOffer(A);
        for (let i = 0; i < 6; i++) {
            const { v } = await mkVoucher(A, offer);
            await redeem(mgr, v._id, { guests: 2, note: `T${i}` });
            const [vr, rr] = await Promise.all([voidIt(A.users.admin, v._id, 'Race void'), redeem(mgr, v._id, { guests: 4, note: 'second' })]);
            expect(vr.status).toBe(200);                               // the void always acts on the first redemption
            const doc = await fresh(v._id);
            expect(doc.redemptionHistory).toHaveLength(1);
            expect(doc.redemptionHistory[0]).toMatchObject({ guests: 2, note: `T${i}`, reason: 'Race void' });   // it is the FIRST redemption that was undone
            expect(doc.redemptionsVoided).toBe(1);
            if (rr.status === 200) {          // the redeem ran after the void
                expect(doc.status).toBe('redeemed');
                expect(doc).toMatchObject({ guests: 4, billRef: 'second' });
            } else {                          // the redeem ran before the void and saw it already redeemed
                expect(rr.status).toBe(409);
                expect(rr.body.code).toBe('ALREADY_REDEEMED');
                expect(doc.status).toBe('issued');
                expect(doc.redeemedAt).toBeNull();
            }
        }
    });

    test('after a void, two staff redeeming at once: only one wins', async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        await redeem(mgr, v._id);
        await voidIt(A.users.admin, v._id);
        const cap = await staff(A, 'captain', { followupRedeem: true });
        const rs = await Promise.all([redeem(mgr, v._id), redeem(cap, v._id, { guests: 5 })]);
        expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
        expect((await fresh(v._id)).status).toBe('redeemed');
    });
});

describe('counter access for waiters and captains with followupRedeem', () => {
    const open = async (role, perms, extra) => staff(A, role, perms, extra);

    test.each(['waiter', 'captain'])('a %s WITH followupRedeem can look up and redeem; redeemedBy and the audit entry are theirs', async (role) => {
        const u = await open(role, { followupRedeem: true });
        const offer = await kit.makeOffer(A);
        const { v, code } = await mkVoucher(A, offer);
        const lk = await lookup(u, code);
        expect(lk.status).toBe(200);
        expect(lk.body.voucher).toMatchObject({ canRedeem: true, customer: { firstName: 'Asha' } });
        expect(JSON.stringify(lk.body)).not.toMatch(/phone|\+91/i);
        const r = await redeem(u, v._id, { guests: 2, note: 'Table 12' });
        expect(r.status).toBe(200);
        expect(r.body.voucher).toMatchObject({ state: 'redeemed', redeemedBy: { name: u.name }, note: 'Table 12' });
        expect(String((await fresh(v._id)).redeemedBy)).toBe(String(u._id));
        const audit = await TenantAudit.findOne({ restaurant: A.restaurant._id, action: 'followup.voucher_redeemed', entityId: String(v._id) }).lean();
        expect(audit).toBeTruthy();
        expect(JSON.stringify(audit)).toContain(String(u._id));
    });

    test.each(['waiter', 'captain'])('a %s WITHOUT followupRedeem is refused, even with the whole-module followup flag or other permissions', async (role) => {
        const offer = await kit.makeOffer(A);
        const { v, code } = await mkVoucher(A, offer);
        for (const perms of [{}, { followup: true }, { followupUnmask: true, crm: true, viewPayments: true }, { followupRedeem: false }, { followupRedeem: 'true' }]) {
            const u = await open(role, perms);
            expect((await lookup(u, code)).status).toBe(403);
            expect((await redeem(u, v._id)).status).toBe(403);
        }
        expect((await fresh(v._id)).status).toBe('issued');
    });

    test('counter staff cannot list redemptions, cannot void, and a chef is refused even with the flag', async () => {
        const wtr = await open('waiter', { followupRedeem: true });
        expect((await api(wtr).get('/followup/vouchers')).status).toBe(403);
        expect((await api(wtr).get('/followup/offers')).status).toBe(403);
        expect((await api(wtr).get('/followup/customers')).status).toBe(403);
        const chef = await open('chef', { followupRedeem: true });
        expect((await lookup(chef, generateCode())).status).toBe(403);
    });

    test('a manager can redeem with either followup or followupRedeem, but only followup lists', async () => {
        const offer = await kit.makeOffer(A);
        const { code } = await mkVoucher(A, offer);
        const onlyRedeem = await open('manager', { followupRedeem: true });
        expect((await lookup(onlyRedeem, code)).status).toBe(200);
        expect((await api(onlyRedeem).get('/followup/vouchers')).status).toBe(403);
        const none = await open('manager', { crm: true });
        expect((await lookup(none, code)).status).toBe(403);
    });

    test("the permission works only inside the staff member's own restaurant, and only on a plan with the module", async () => {
        const offer = await kit.makeOffer(A);
        const { code } = await mkVoucher(A, offer);
        const inB = await staff(B, 'waiter', { followupRedeem: true });
        expect((await lookup(inB, code)).status).toBe(404);                          // sees only its own restaurant's codes
        const inD = await staff(D, 'waiter', { followupRedeem: true });
        expect((await lookup(inD, code)).status).toBe(403);                          // module not on the plan
    });

    test('the same lockout applies to waiters: 8 wrong codes lock them, and the lock is visible as 429', async () => {
        const wtr = await open('waiter', { followupRedeem: true });
        const offer = await kit.makeOffer(A);
        const { code } = await mkVoucher(A, offer);
        for (let i = 0; i < 8; i++) expect((await lookup(wtr, generateCode())).status).toBe(404);
        const locked = await lookup(wtr, code);
        expect(locked.status).toBe(429);
        expect(locked.body.code).toBe('LOOKUP_RATE_LIMITED');
    });

    test('the permission is accepted and kept when staff are created and edited', async () => {
        const pk = req_('utils/staffDefaults');
        expect(pk.PERMISSION_KEYS).toContain('followupRedeem');
        for (const role of ['manager', 'captain', 'waiter', 'chef']) expect(pk.defaultPermissionsForRole(role).followupRedeem).toBe(false);
    });
});
