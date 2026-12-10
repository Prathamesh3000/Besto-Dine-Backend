/** Customer Follow-up slice 1c: two staff redeeming the same code at the same moment: exactly one wins. */
const crypto = require('crypto');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');
const kit = require('./helpers/followupSendKit');

const { req_ } = kit;
const FollowupVoucher = req_('models/followupVoucher');
const FollowupContact = req_('models/followupContact');
const TenantAudit = req_('models/tenantAudit');
const { generateCode } = req_('utils/followupVoucherCode');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
const rand = (n = 4) => crypto.randomBytes(n).toString('hex');

test('Promise.all of two redeems (and of five): exactly one 200, the rest 409 ALREADY_REDEEMED; the DB shows the winner', async () => {
    const A = await seedTenant({ label: 'rcA' });
    await kit.enable(A);
    const staff = [];
    for (let i = 0; i < 5; i++) staff.push(await createUser({ name: `S${i}`, email: `s${i}.${rand()}@staff.test`, role: 'manager', restaurant: A.restaurant._id, branch: null, permissions: { followup: true } }));
    const offer = await kit.makeOffer(A);
    const mk = async () => {
        const c = await FollowupContact.create({ restaurant: A.restaurant._id, phoneKey: `+9171${Math.floor(Math.random() * 1e8)}`, phoneHash: rand(16), name: 'Race Runner', source: 'staff' });
        return FollowupVoucher.create({ restaurant: A.restaurant._id, offer: offer._id, contact: c._id, phoneHash: c.phoneHash, code: generateCode() });
    };
    for (const n of [2, 5]) {
        const v = await mk();
        const phoneLast4 = (await FollowupContact.findById(v.contact).lean()).phoneKey.slice(-4);
        const results = await Promise.all(staff.slice(0, n).map((u, i) => api(u).post(`/followup/vouchers/${v._id}/redeem`).send({ guests: i + 1, note: `T${i}`, phoneLast4 })));
        const ok = results.filter((r) => r.status === 200);
        const lost = results.filter((r) => r.status === 409);
        expect(ok).toHaveLength(1);
        expect(lost).toHaveLength(n - 1);
        lost.forEach((r) => expect(r.body.code).toBe('ALREADY_REDEEMED'));
        const winnerIdx = results.indexOf(ok[0]);
        const row = await FollowupVoucher.findById(v._id).lean();
        expect(row.status).toBe('redeemed');
        expect(String(row.redeemedBy)).toBe(String(staff[winnerIdx]._id));
        expect(row.guests).toBe(winnerIdx + 1);
        expect(row.billRef).toBe(`T${winnerIdx}`);
        expect(await TenantAudit.countDocuments({ restaurant: A.restaurant._id, action: 'followup.voucher_redeemed', entityId: String(v._id) })).toBe(1);
        lost.forEach((r) => expect(r.body.redeemedBy).toEqual({ name: `S${winnerIdx}` }));
    }
});
