/**
 * Customer Follow-up slice 1c: counter redemption. POST /followup/vouchers/lookup (never consumes), POST
 * /followup/vouchers/:id/redeem (atomic, re-evaluates every rule), GET /followup/vouchers, the lookup rate limit,
 * tenant isolation, audit, permissions and the renamed offer counts. Dates use the restaurant timezone; the clock
 * is controlled by stubbing Date.now (helpers/followupSendKit).
 */
const crypto = require('crypto');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');
const kit = require('./helpers/followupSendKit');

const { req_ } = kit;
const Restaurant = req_('models/restaurant');
const FollowupVoucher = req_('models/followupVoucher');
const FollowupOffer = req_('models/followupOffer');
const FollowupContact = req_('models/followupContact');
const FollowupConfig = req_('models/followupConfig');
const FollowupLookupGuard = req_('models/followupLookupGuard');
const MessageOutbox = req_('models/messageOutbox');
const TenantAudit = req_('models/tenantAudit');
const { generateCode, formatCode } = req_('utils/followupVoucherCode');
const R = req_('services/followupRedeem');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
const rand = (n = 4) => crypto.randomBytes(n).toString('hex');
let A; let B; let D; let mgr; let mgrNoPerm; let seq = 0;

const weekday = (plus = 0) => new Date(`${kit.ymd(plus)}T00:00:00Z`).getUTCDay();
const staff = (t, role, permissions) => createUser({ name: `${role} ${rand(2)}`, email: `${role}.${rand(4)}@staff.test`, role, restaurant: t.restaurant._id, branch: null, permissions });

/** A customer + voucher for `offer`. Returns { v, c, code }. */
async function mkVoucher(t, offer, { name = 'Asha Rao', status = 'issued', code = generateCode(), ...over } = {}) {
    seq += 1;
    const c = await FollowupContact.create({ restaurant: t.restaurant._id, phoneKey: `+9170000${String(seq).padStart(5, '0')}`, phoneHash: rand(16), name, source: 'staff' });
    const v = await FollowupVoucher.create({ restaurant: t.restaurant._id, offer: offer._id, contact: c._id, phoneHash: c.phoneHash, code, status, ...over });
    return { v, c, code };
}
const lookup = (u, code) => api(u).post('/followup/vouchers/lookup').send({ code });
const last4For = async (id) => {
    if (!/^[a-f0-9]{24}$/i.test(String(id))) return undefined;
    const v = await FollowupVoucher.findById(id).lean();
    const c = v && await FollowupContact.findById(v.contact).lean();
    return c ? c.phoneKey.slice(-4) : undefined;
};
const redeem = async (u, id, body = { guests: 2 }) => api(u).post(`/followup/vouchers/${id}/redeem`).send({ phoneLast4: await last4For(id), ...body });

beforeAll(async () => {
    A = await seedTenant({ label: 'frA' });
    B = await seedTenant({ label: 'frB' });
    D = await seedTenant({ label: 'frD' });
    await kit.enable(A); await kit.enable(B); await kit.enable(D, false);
    mgr = await staff(A, 'manager', { followup: true });
    mgrNoPerm = await staff(A, 'manager', { crm: true });
});
beforeEach(async () => {
    kit.setClock(kit.at('12:00'));
    R.__setLimitsForTest();
    await FollowupLookupGuard.deleteMany({});
});
afterEach(() => kit.restoreClock());

describe('lookup', () => {
    test('shows offer, terms, dates, first name and state; never the phone; leaves the voucher untouched', async () => {
        const offer = await kit.makeOffer(A, { title: 'Free dessert', description: 'Any dessert', occasion: 'birthday', validFrom: kit.ymd(-2), validTo: kit.ymd(9), terms: { minGuests: 2, daysOfWeek: [], note: 'Dine in only' } });
        const { v, c, code } = await mkVoucher(A, offer, { name: 'Asha Rao' });
        const before = JSON.stringify(await FollowupVoucher.findById(v._id).lean());
        let res;
        for (let i = 0; i < 3; i++) res = await lookup(A.users.admin, code);
        expect(res.status).toBe(200);
        expect(res.body.voucher).toMatchObject({
            id: String(v._id), code: formatCode(code), state: 'redeemable', canRedeem: true, refusal: null,
            offer: { id: String(offer._id), title: 'Free dessert', description: 'Any dessert', occasion: 'birthday', validFrom: kit.ymd(-2), validTo: kit.ymd(9), terms: { minGuests: 2, daysOfWeek: [], note: 'Dine in only' } },
            customer: { firstName: 'Asha' }, redeemedAt: null, redeemedBy: null, guests: null, note: null,
        });
        const blob = JSON.stringify(res.body);
        expect(blob).not.toContain(c.phoneKey.replace('+91', ''));
        expect(blob).not.toContain(c.phoneHash);
        expect(res.body.voucher.customer.name).toBe('Asha Rao'); // full name is shown at the counter so staff can greet and verify
        expect(JSON.stringify(await FollowupVoucher.findById(v._id).lean())).toBe(before);
    });

    test('customer with no name reads as Customer; code format is forgiving', async () => {
        const offer = await kit.makeOffer(A);
        const { code } = await mkVoucher(A, offer, { name: 'x' });
        await FollowupContact.updateMany({ restaurant: A.restaurant._id, name: 'x' }, { $set: { name: '   ' } });
        for (const input of [code.toLowerCase(), formatCode(code), ` ${code.slice(0, 4)} ${code.slice(4)} `, formatCode(code).toLowerCase()]) {
            const res = await lookup(A.users.admin, input);
            expect(res.status).toBe(200);
            expect(res.body.voucher.customer.firstName).toBe('Customer');
        }
    });

    test.each([[undefined], [null], [''], ['ABCD0345'], ['ABCD-23'], ['ABCD-2345-9'], [12345678], [{ $ne: 'x' }], [['ABCD2345']]])('malformed code %j gives the not-found answer', async (bad) => {
        const res = await lookup(A.users.admin, bad);
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ success: false, code: 'VOUCHER_NOT_FOUND', message: 'We could not find that code' });
    });

    test('unknown code and another tenant\'s code are identical 404s', async () => {
        const offerB = await kit.makeOffer(B);
        const { code } = await mkVoucher(B, offerB);
        const unknown = await lookup(A.users.admin, generateCode());
        const foreign = await lookup(A.users.admin, code);
        expect(foreign.status).toBe(404);
        expect(foreign.body).toEqual(unknown.body);
    });
});

describe('every refusal state, for lookup and redeem', () => {
    const cases = [
        ['redeemed', 'ALREADY_REDEEMED', async () => [await kit.makeOffer(A), { status: 'redeemed', redeemedAt: new Date(), redeemedBy: mgr._id, guests: 2 }]],
        ['void', 'VOUCHER_VOID', async () => [await kit.makeOffer(A), { status: 'void' }]],
        ['offer_archived', 'OFFER_ARCHIVED', async () => [await kit.makeOffer(A, { status: 'archived' }), {}]],
        ['offer_paused', 'OFFER_PAUSED', async () => [await kit.makeOffer(A, { status: 'paused' }), {}]],
        ['offer_draft', 'OFFER_DRAFT', async () => [await kit.makeOffer(A, { status: 'draft' }), {}]],
        ['expired', 'OFFER_EXPIRED', async () => [await kit.makeOffer(A, { validFrom: kit.ymd(-10), validTo: kit.ymd(-1) }), {}]],
        ['not_started', 'OFFER_NOT_STARTED', async () => [await kit.makeOffer(A, { validFrom: kit.ymd(1), validTo: kit.ymd(9) }), {}]],
        ['wrong_day', 'WRONG_DAY', async () => [await kit.makeOffer(A, { terms: { daysOfWeek: [(weekday() + 1) % 7, (weekday() + 3) % 7] } }), {}]],
    ];
    test.each(cases)('%s', async (state, code, make) => {
        const [offer, over] = await make();
        const { v, code: vc } = await mkVoucher(A, offer, over);
        const lk = await lookup(A.users.admin, vc);
        expect(lk.status).toBe(200);
        expect(lk.body.voucher).toMatchObject({ state, canRedeem: false, refusal: { code, message: expect.any(String) } });
        expect(lk.body.voucher.refusal.message.length).toBeGreaterThan(10);
        const rd = await redeem(A.users.admin, v._id);
        expect(rd.status).toBe(409);
        expect(rd.body).toMatchObject({ success: false, code, message: lk.body.voucher.refusal.message });
        if (state === 'wrong_day') {
            const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
            expect(rd.body.message).toContain(names[(weekday() + 1) % 7]);
            expect(rd.body.message).toContain(names[(weekday() + 3) % 7]);
        }
        if (state === 'redeemed') {
            expect(rd.body.redeemedAt).toBeTruthy();
            expect(rd.body.redeemedBy).toEqual({ name: mgr.name });
            expect(lk.body.voucher.redeemedBy).toEqual({ name: mgr.name });
        }
        const after = await FollowupVoucher.findById(v._id).lean();
        expect(after.status).toBe(over.status || 'issued');
    });

    test('today inside validFrom..validTo and on an allowed weekday is redeemable (edges inclusive)', async () => {
        const offer = await kit.makeOffer(A, { validFrom: kit.ymd(0), validTo: kit.ymd(0), terms: { daysOfWeek: [weekday()] } });
        const { code } = await mkVoucher(A, offer);
        expect((await lookup(A.users.admin, code)).body.voucher.state).toBe('redeemable');
    });

    test('state follows the restaurant timezone, not UTC', async () => {
        await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { timezone: 'Pacific/Kiritimati' } }); // UTC+14
        try {
            const tzToday = kit.ymd(0, 'Pacific/Kiritimati');
            const offer = await kit.makeOffer(A, { validFrom: tzToday, validTo: tzToday });
            const { code } = await mkVoucher(A, offer);
            expect((await lookup(A.users.admin, code)).body.voucher.state).toBe('redeemable');
            const past = await kit.makeOffer(A, { validFrom: kit.ymd(-5, 'Pacific/Kiritimati'), validTo: kit.ymd(-1, 'Pacific/Kiritimati') });
            const y = await mkVoucher(A, past);
            expect((await lookup(A.users.admin, y.code)).body.voucher.state).toBe('expired');
        } finally {
            await Restaurant.updateOne({ _id: A.restaurant._id }, { $set: { timezone: 'Asia/Kolkata' } });
        }
    });

    test('rules are re-evaluated at redeem time even after a redeemable lookup', async () => {
        const offer = await kit.makeOffer(A);
        const { v, code } = await mkVoucher(A, offer);
        expect((await lookup(A.users.admin, code)).body.voucher.canRedeem).toBe(true);
        await FollowupOffer.updateOne({ _id: offer._id }, { $set: { status: 'paused' } });
        const rd = await redeem(A.users.admin, v._id);
        expect(rd.status).toBe(409);
        expect(rd.body.code).toBe('OFFER_PAUSED');
    });
});

describe('redeem', () => {
    test('records redeemedBy, redeemedAt, guests and note; returns the lookup shape with state redeemed', async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        const res = await redeem(mgr, v._id, { guests: 4, note: '  Table 7  ' });
        expect(res.status).toBe(200);
        expect(res.body.voucher).toMatchObject({ id: String(v._id), state: 'redeemed', canRedeem: false, guests: 4, note: 'Table 7', redeemedBy: { name: mgr.name }, customer: { firstName: 'Asha' } });
        expect(res.body.voucher.redeemedAt).toBeTruthy();
        const row = await FollowupVoucher.findById(v._id).lean();
        expect(row).toMatchObject({ status: 'redeemed', guests: 4, billRef: 'Table 7' });
        expect(String(row.redeemedBy)).toBe(String(mgr._id));
        expect(row.redeemedAt.getTime()).toBeGreaterThan(Date.now() - 60000);
        const again = await redeem(mgr, v._id);
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('ALREADY_REDEEMED');
    });

    test('note is optional; unknown keys are ignored', async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        const res = await redeem(mgr, v._id, { guests: 1, restaurant: String(B.restaurant._id), status: 'void', redeemedBy: String(B.users.admin._id), evil: 1 });
        expect(res.status).toBe(200);
        const row = await FollowupVoucher.findById(v._id).lean();
        expect(String(row.restaurant)).toBe(String(A.restaurant._id));
        expect(row.status).toBe('redeemed');
        expect(String(row.redeemedBy)).toBe(String(mgr._id));
        expect(res.body.voucher.note).toBeNull();
    });

    test.each([[undefined], [0], [-1], [501], [1.5], ['2'], [null], [true], [[2]], [{ a: 1 }]])('guests %j is INVALID_GUESTS', async (g) => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        const res = await redeem(mgr, v._id, { guests: g });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_GUESTS');
        expect((await FollowupVoucher.findById(v._id).lean()).status).toBe('issued');
    });

    test.each([[5], [{ a: 1 }], [['x']], ['x'.repeat(121)], [true]])('note %j is INVALID_NOTE', async (n) => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        const res = await redeem(mgr, v._id, { guests: 2, note: n });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_NOTE');
        expect((await FollowupVoucher.findById(v._id).lean()).status).toBe('issued');
    });

    test('a 120 character note and 500 guests are accepted', async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        expect((await redeem(mgr, v._id, { guests: 500, note: 'n'.repeat(120) })).status).toBe(200);
    });

    test('malformed id is 400 INVALID_ID; unknown id is 404 VOUCHER_NOT_FOUND', async () => {
        const bad = await redeem(mgr, 'nope');
        expect(bad.status).toBe(400);
        expect(bad.body).toMatchObject({ success: false, code: 'INVALID_ID' });
        const unknown = await redeem(mgr, '507f1f77bcf86cd799439011');
        expect(unknown.status).toBe(404);
        expect(unknown.body).toEqual({ success: false, code: 'VOUCHER_NOT_FOUND', message: 'We could not find that code' });
    });

    test('MIN_GUESTS states the minimum and leaves the voucher issued', async () => {
        const offer = await kit.makeOffer(A, { terms: { minGuests: 4 } });
        const { v } = await mkVoucher(A, offer);
        const res = await redeem(mgr, v._id, { guests: 3 });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('MIN_GUESTS');
        expect(res.body.message).toContain('4');
        expect((await FollowupVoucher.findById(v._id).lean()).status).toBe('issued');
        expect((await redeem(mgr, v._id, { guests: 4 })).status).toBe(200);
    });

    test('does not require marketing consent', async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer); // contact has no consent record at all
        expect((await redeem(mgr, v._id)).status).toBe(200);
    });

    test('a second voucher cannot exist for the same customer and offer', async () => {
        const offer = await kit.makeOffer(A);
        const { c } = await mkVoucher(A, offer);
        await expect(FollowupVoucher.create({ restaurant: A.restaurant._id, offer: offer._id, contact: c._id, phoneHash: c.phoneHash, code: generateCode() })).rejects.toThrow(/E11000|duplicate/i);
        expect(await FollowupVoucher.countDocuments({ restaurant: A.restaurant._id, offer: offer._id, phoneHash: c.phoneHash })).toBe(1);
    });

    test('writes a tenant audit row without phone, name or code', async () => {
        const offer = await kit.makeOffer(A, { title: 'Audit dessert' });
        const { v, code, c } = await mkVoucher(A, offer, { name: 'Zainab Khan' });
        expect((await redeem(mgr, v._id, { guests: 3, note: 'T9' })).status).toBe(200);
        const row = await TenantAudit.findOne({ restaurant: A.restaurant._id, action: 'followup.voucher_redeemed', entityId: String(v._id) }).lean();
        expect(row).toBeTruthy();
        expect(row.entityType).toBe('followup_voucher');
        expect(row.summary).toContain('Audit dessert');
        expect(row.summary).toContain('3');
        const blob = JSON.stringify(row);
        for (const secret of [code, formatCode(code), 'Zainab', 'Khan', c.phoneKey, c.phoneHash]) expect(blob).not.toContain(secret);
    });

    test('refused redemptions write no audit row', async () => {
        const offer = await kit.makeOffer(A, { status: 'paused' });
        const { v } = await mkVoucher(A, offer);
        await redeem(mgr, v._id);
        expect(await TenantAudit.countDocuments({ restaurant: A.restaurant._id, action: 'followup.voucher_redeemed', entityId: String(v._id) })).toBe(0);
    });
});

describe('customer-specific redemption (phone check)', () => {
    test('lookup shows the full customer name and history but never the phone', async () => {
        const offer = await kit.makeOffer(A);
        const { code, c } = await mkVoucher(A, offer, { name: 'Zainab Khan' });
        const res = await lookup(A.users.admin, code);
        expect(res.body.voucher.customer).toMatchObject({ firstName: 'Zainab', name: 'Zainab Khan', redeemedBefore: 0, lastDigitsRequired: true });
        const blob = JSON.stringify(res.body);
        expect(blob).not.toContain(c.phoneKey.slice(-4) + '"');
        expect(blob).not.toContain(c.phoneKey);
    });
    test('redeem without the digits is refused and the code stays usable', async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        const res = await api(mgr).post(`/followup/vouchers/${v._id}/redeem`).send({ guests: 2 });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('PHONE_CHECK_REQUIRED');
        expect((await FollowupVoucher.findById(v._id).lean()).status).toBe('issued');
    });
    test('wrong digits (someone else holding the code) are refused with 403 and nothing is consumed', async () => {
        const offer = await kit.makeOffer(A);
        const { v, c } = await mkVoucher(A, offer);
        const wrong = c.phoneKey.slice(-4) === '0000' ? '1111' : '0000';
        const res = await api(mgr).post(`/followup/vouchers/${v._id}/redeem`).send({ guests: 2, phoneLast4: wrong });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('PHONE_MISMATCH');
        expect((await FollowupVoucher.findById(v._id).lean()).status).toBe('issued');
    });
    test('malformed digits are a 400', async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        for (const bad of ['12', 'abcd', 12345, '12 34']) {
            const res = await api(mgr).post(`/followup/vouchers/${v._id}/redeem`).send({ guests: 2, phoneLast4: bad });
            expect(res.status).toBe(400);
            expect(res.body.code).toBe('INVALID_PHONE_CHECK');
        }
    });
    test('the owner can switch the check off in the follow-up config', async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        await FollowupConfig.updateOne({ restaurant: A.restaurant._id, key: 'main' }, { $set: { requirePhoneCheck: false } }, { upsert: true });
        try {
            const res = await api(mgr).post(`/followup/vouchers/${v._id}/redeem`).send({ guests: 2 });
            expect(res.status).toBe(200);
        } finally {
            await FollowupConfig.updateOne({ restaurant: A.restaurant._id, key: 'main' }, { $set: { requirePhoneCheck: true } });
        }
    });
});

describe('tenant isolation', () => {
    test('tenant B can neither look up, redeem nor list tenant A\'s voucher; answers match unknown ones', async () => {
        const offer = await kit.makeOffer(A);
        const { v, code } = await mkVoucher(A, offer);
        const lk = await lookup(B.users.admin, code);
        expect(lk.status).toBe(404);
        expect(lk.body.code).toBe('VOUCHER_NOT_FOUND');
        const rd = await redeem(B.users.admin, v._id);
        expect(rd.status).toBe(404);
        expect(rd.body).toEqual(lk.body);
        const list = await api(B.users.admin).get('/followup/vouchers');
        expect(list.body.items.find((i) => i.id === String(v._id))).toBeUndefined();
        const byOffer = await api(B.users.admin).get(`/followup/vouchers?offer=${offer._id}`);
        expect(byOffer.body.total).toBe(0);
        expect((await FollowupVoucher.findById(v._id).lean()).status).toBe('issued');
    });

    test('the same code value can exist in two tenants and each resolves its own', async () => {
        const offerA = await kit.makeOffer(A); const offerB = await kit.makeOffer(B);
        const code = generateCode();
        const a = await mkVoucher(A, offerA, { code, name: 'Alpha One' });
        const b = await mkVoucher(B, offerB, { code, name: 'Beta One' });
        expect((await lookup(A.users.admin, code)).body.voucher).toMatchObject({ id: String(a.v._id), customer: { firstName: 'Alpha' } });
        expect((await lookup(B.users.admin, code)).body.voucher).toMatchObject({ id: String(b.v._id), customer: { firstName: 'Beta' } });
    });
});

describe('list', () => {
    test('filters by status and offer, sorts, pages, caps limit, never shows phone or other tenants', async () => {
        const T = await seedTenant({ label: 'frL' });
        await kit.enable(T);
        const tAdmin = T.users.admin;
        const o1 = await kit.makeOffer(T, { title: 'First offer' });
        const o2 = await kit.makeOffer(T, { title: 'Second offer' });
        const t0 = Date.now();
        const a = await mkVoucher(T, o1, { name: 'Anna Lee', issuedAt: new Date(t0 - 5000) });
        await mkVoucher(T, o1, { name: 'Ben Roy', issuedAt: new Date(t0 - 4000) });
        const c = await mkVoucher(T, o2, { name: 'Cara Das', issuedAt: new Date(t0 - 3000) });
        await mkVoucher(T, o2, { name: 'Dev Rao', status: 'void', issuedAt: new Date(t0 - 2000) });
        const staffT = await staff(T, 'manager', { followup: true });
        expect((await redeem(staffT, a.v._id, { guests: 2, note: 'T1' })).status).toBe(200);
        kit.setClock(new Date(Date.now() + 5000));
        expect((await redeem(staffT, c.v._id, { guests: 5 })).status).toBe(200);
        await mkVoucher(B, await kit.makeOffer(B), { name: 'Other Tenant' });

        const all = await api(tAdmin).get('/followup/vouchers');
        expect(all.status).toBe(200);
        expect(all.body).toMatchObject({ success: true, total: 4, page: 1, limit: 25 });
        expect(all.body.items.map((i) => i.customerFirstName)).toEqual(['Dev', 'Cara', 'Ben', 'Anna']); // issuedAt desc
        expect(JSON.stringify(all.body)).not.toMatch(/\+91|phoneHash|Other/);
        expect(all.body.items[3]).toEqual({
            id: String(a.v._id), code: formatCode(a.code), offerId: String(o1._id), offerTitle: 'First offer', customerFirstName: 'Anna',
            status: 'redeemed', issuedAt: expect.any(String), redeemedAt: expect.any(String), redeemedByName: staffT.name, guests: 2, note: 'T1', redemptionsVoided: 0,
        });
        const red = await api(tAdmin).get('/followup/vouchers?status=redeemed');
        expect(red.body.items.map((i) => i.customerFirstName)).toEqual(['Cara', 'Anna']); // newest redeemedAt first
        expect(red.body.total).toBe(2);
        expect((await api(tAdmin).get('/followup/vouchers?status=void')).body.items.map((i) => i.customerFirstName)).toEqual(['Dev']);
        expect((await api(tAdmin).get(`/followup/vouchers?offer=${o1._id}`)).body.total).toBe(2);
        expect((await api(tAdmin).get(`/followup/vouchers?offer=${o2._id}&status=redeemed`)).body.items.map((i) => i.customerFirstName)).toEqual(['Cara']);
        const p2 = await api(tAdmin).get('/followup/vouchers?limit=3&page=2');
        expect(p2.body.items).toHaveLength(1);
        expect(p2.body.total).toBe(4);
        expect((await api(tAdmin).get('/followup/vouchers?limit=9999')).body.limit).toBe(100);
    });

    test('bad filters are 400', async () => {
        const u = A.users.admin;
        expect((await api(u).get('/followup/vouchers?status=nonsense')).body.code).toBe('INVALID_STATUS');
        expect([200, 400]).toContain((await api(u).get('/followup/vouchers?status[$ne]=x')).status);
        expect((await api(u).get('/followup/vouchers?offer=zzz')).body.code).toBe('INVALID_ID');
        expect([200, 400]).toContain((await api(u).get('/followup/vouchers?offer[$ne]=x')).status);
    });
});

describe('lookup rate limit', () => {
    const miss = (u) => lookup(u, generateCode());
    test('8 misses lock lookups for 15 minutes with retryAfterSeconds, even for a valid code; a hit does not reset', async () => {
        const u = await staff(A, 'manager', { followup: true });
        const offer = await kit.makeOffer(A);
        const { code } = await mkVoucher(A, offer);
        for (let i = 0; i < 4; i++) expect((await miss(u)).status).toBe(404);
        expect((await lookup(u, code)).status).toBe(200); // a hit in the middle
        for (let i = 0; i < 4; i++) expect((await miss(u)).status).toBe(404); // the 8th miss still answers 404
        const locked = await lookup(u, code);
        expect(locked.status).toBe(429);
        expect(locked.body).toMatchObject({ success: false, code: 'LOOKUP_RATE_LIMITED', message: expect.any(String), retryAfterSeconds: expect.any(Number) });
        expect(locked.body.retryAfterSeconds).toBeGreaterThan(14 * 60);
        expect(locked.body.retryAfterSeconds).toBeLessThanOrEqual(15 * 60);
        expect(Number(locked.headers['retry-after'])).toBe(locked.body.retryAfterSeconds);
        expect((await miss(u)).status).toBe(429);
    });

    test('another user in the same tenant and another tenant are not affected', async () => {
        const u = await staff(A, 'manager', { followup: true });
        const other = await staff(A, 'manager', { followup: true });
        const offer = await kit.makeOffer(A); const { code } = await mkVoucher(A, offer);
        for (let i = 0; i < 8; i++) await miss(u);
        expect((await lookup(u, code)).status).toBe(429);
        expect((await lookup(other, code)).status).toBe(200);
        for (let i = 0; i < 7; i++) await miss(B.users.admin);
        expect((await lookup(B.users.admin, generateCode())).status).toBe(404); // 8th miss for B, its own counter
        expect((await lookup(other, code)).status).toBe(200);
    });

    test('the lockout ends after 15 minutes; misses older than 10 minutes do not add up', async () => {
        const u = await staff(A, 'manager', { followup: true });
        const offer = await kit.makeOffer(A); const { code } = await mkVoucher(A, offer);
        for (let i = 0; i < 8; i++) await miss(u);
        expect((await lookup(u, code)).status).toBe(429);
        kit.setClock(new Date(Date.now() + 14 * 60000));
        expect((await lookup(u, code)).status).toBe(429);
        kit.setClock(new Date(Date.now() + 2 * 60000));
        expect((await lookup(u, code)).status).toBe(200);
        const w = await staff(A, 'manager', { followup: true });
        for (let i = 0; i < 7; i++) await miss(w);
        kit.setClock(new Date(Date.now() + 11 * 60000));
        for (let i = 0; i < 7; i++) expect((await miss(w)).status).toBe(404);
        expect((await lookup(w, code)).status).toBe(200);
    });

    test('30 lookups per minute: the 31st is refused with a retry hint, and the next minute is open again', async () => {
        const u = await staff(A, 'manager', { followup: true });
        const offer = await kit.makeOffer(A); const { code } = await mkVoucher(A, offer);
        kit.setClock(kit.at('12:00'));
        for (let i = 0; i < 30; i++) expect((await lookup(u, code)).status).toBe(200);
        const over = await lookup(u, code);
        expect(over.status).toBe(429);
        expect(over.body.code).toBe('LOOKUP_RATE_LIMITED');
        expect(over.body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
        expect(over.body.retryAfterSeconds).toBeLessThanOrEqual(60);
        kit.setClock(new Date(Date.now() + 61000));
        expect((await lookup(u, code)).status).toBe(200);
    });

    test('redeeming a malformed or unknown id counts as a miss', async () => {
        const u = await staff(A, 'manager', { followup: true });
        const offer = await kit.makeOffer(A); const { code } = await mkVoucher(A, offer);
        for (let i = 0; i < 4; i++) expect((await redeem(u, 'bad')).status).toBe(400);
        for (let i = 0; i < 4; i++) expect((await redeem(u, '507f1f77bcf86cd799439011')).status).toBe(404);
        expect((await lookup(u, code)).status).toBe(429);
    });

    test('thresholds come from the exported constants and the test setter', async () => {
        expect(R.getLimits()).toEqual({
            lookupsPerMinute: 30, missesToLock: 8, ipLookupsPerMinute: 60, ipMissesToLock: 24,
            restaurantLookupsPerMinute: 120, restaurantMissesToLock: 60, missWindowMinutes: 10, lockMinutes: 15,
        });
        R.__setLimitsForTest({ missesToLock: 2 });
        const u = await staff(A, 'manager', { followup: true });
        await miss(u); await miss(u);
        expect((await miss(u)).status).toBe(429);
    });

    test('counters live in the database, scoped by restaurant and user', async () => {
        const u = await staff(A, 'manager', { followup: true });
        await miss(u);
        const rows = await FollowupLookupGuard.find({ scope: 'user', subject: String(u._id) }).lean();
        expect(rows.length).toBeGreaterThanOrEqual(2);
        rows.forEach((r) => expect(String(r.restaurant)).toBe(String(A.restaurant._id)));
    });
});

describe('permissions', () => {
    test.each([['post', '/followup/vouchers/lookup'], ['post', '/followup/vouchers/507f1f77bcf86cd799439011/redeem'], ['get', '/followup/vouchers']])('%s %s', async (m, p) => {
        const send = (u) => api(u)[m](p).send({ code: 'ABCD2345', guests: 1 });
        expect((await send(A.users.waiter)).status).toBe(403);
        expect((await send(mgrNoPerm)).status).toBe(403);
        expect((await send(D.users.admin)).status).toBe(403);
        expect([400, 401]).toContain((await ctx.api.anon()[m](p).send({ code: 'ABCD2345' })).status);
        expect((await send(mgr)).status).not.toBe(403);
    });

    test('a refused permission does not touch the voucher', async () => {
        const offer = await kit.makeOffer(A);
        const { v } = await mkVoucher(A, offer);
        expect((await redeem(mgrNoPerm, v._id)).status).toBe(403);
        expect((await FollowupVoucher.findById(v._id).lean()).status).toBe('issued');
    });
});

describe('offer counts and stats after redemption', () => {
    test('queued/opened/markedSent/redeemed in list, detail and stats; redeeming raises redeemed in both places', async () => {
        const T = await seedTenant({ label: 'frC' });
        await kit.enable(T);
        const tm = await staff(T, 'manager', { followup: true });
        const offer = await kit.makeOffer(T);
        const items = [];
        for (let i = 0; i < 4; i++) items.push(await mkVoucher(T, offer));
        let n = 0;
        const ob = (x, kind, status, rn = 0) => MessageOutbox.create({ restaurant: T.restaurant._id, offer: offer._id, voucher: x.v._id, contact: x.c._id, phoneHash: x.c.phoneHash, phoneMasked: '+91 *****43210', kind, reminderNumber: rn, status, dedupeKey: `offer:${offer._id}:${x.c.phoneHash}:${rn}:${kind}:${n++}` });
        await ob(items[0], 'send', 'ready'); await ob(items[1], 'send', 'opened'); await ob(items[2], 'send', 'sent'); await ob(items[3], 'send', 'cancelled');
        const read = async () => ({
            list: (await api(T.users.admin).get('/followup/offers')).body.offers[0].counts,
            one: (await api(T.users.admin).get(`/followup/offers/${offer._id}`)).body.offer.counts,
            stats: (await api(T.users.admin).get(`/followup/offers/${offer._id}/stats`)).body.stats,
        });
        const before = await read();
        expect(before.list).toEqual({ queued: 3, opened: 2, markedSent: 1, sent: 0, redeemed: 0 });
        expect(before.one).toEqual(before.list);
        expect(before.stats).toEqual({ vouchersIssued: 4, queued: 3, opened: 2, markedSent: 1, reminders: 0, redeemed: 0, skipped: 0, cancelled: 1, sent: 0, failed: 0, pending: 0 });
        expect(before.stats).not.toHaveProperty('sends');
        expect(before.stats).not.toHaveProperty('sentMarked');
        expect((await redeem(tm, items[1].v._id)).status).toBe(200);
        const after = await read();
        expect(after.list).toEqual({ queued: 3, opened: 2, markedSent: 1, sent: 0, redeemed: 1 });
        expect(after.one.redeemed).toBe(1);
        expect(after.stats.redeemed).toBe(1);
    });
});
