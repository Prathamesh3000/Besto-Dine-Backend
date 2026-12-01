/**
 * PUT /api/staff/:id/password — admin sets a staff member's password
 * (routes/staffRoute.js → staffController.setStaffPassword).
 */
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser, DEFAULT_PASSWORD } = require('./helpers/seed');

const BACKEND = path.join(__dirname, '..', '..');
const User = require(path.join(BACKEND, 'models/user'));

const ctx = useIntegrationApp();
let A;
let B;

beforeAll(async () => {
    A = await seedTenant({ label: 'setpwa' });
    B = await seedTenant({ label: 'setpwb' });
});

const NEW_PW = 'Fresh#Pass9';

const login = (tenant, email, password) => ctx.api.anon().post('/auth/login')
    .set('X-Restaurant-Slug', tenant.slug)
    .send({ email, password, loginType: 'staff' });

const freshStaff = (tenant, label, role = 'waiter', extra = {}) => createUser({
    name: `${label} ${tenant.label}`,
    email: `${label}.${tenant.slug}@staff.test`,
    role,
    restaurant: tenant.restaurant._id,
    branch: tenant.branch._id,
    ...extra,
});

const hash = async (id) => (await User.findById(id).select('+password').lean()).password;

describe('admin sets a staff password', () => {
    test('owner sets a password: staff can log in with it, old password stops working, not echoed back', async () => {
        const u = await freshStaff(A, 'setpw-ok');
        const res = await ctx.api.as(A.users.admin).put(`/staff/${u._id}/password`).send({ newPassword: NEW_PW });
        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toContain(NEW_PW);

        expect((await login(A, u.email, NEW_PW)).status).toBe(200);
        expect((await login(A, u.email, DEFAULT_PASSWORD)).status).toBe(401);
        expect((await User.findById(u._id).lean()).mustChangePassword).toBe(false);
    });

    test('mustChangePassword: true is stored', async () => {
        const u = await freshStaff(A, 'setpw-force');
        const res = await ctx.api.as(A.users.admin).put(`/staff/${u._id}/password`).send({ newPassword: NEW_PW, mustChangePassword: true });
        expect(res.status).toBe(200);
        expect((await User.findById(u._id).lean()).mustChangePassword).toBe(true);
    });

    test('weak passwords are rejected and nothing changes', async () => {
        const u = await freshStaff(A, 'setpw-weak');
        const before = await hash(u._id);
        for (const pw of ['short1!', 'alllowercase1!', 'NoDigits!!', 'NoSpecial123', '', undefined, 12345678, 'A1!a'.repeat(40)]) {
            const res = await ctx.api.as(A.users.admin).put(`/staff/${u._id}/password`).send({ newPassword: pw }); // eslint-disable-line no-await-in-loop
            expect(res.status).toBe(400);
        }
        expect(await hash(u._id)).toBe(before);
    });

    test('cannot set own password or the owner password here', async () => {
        const self = await ctx.api.as(A.users.admin).put(`/staff/${A.users.admin._id}/password`).send({ newPassword: NEW_PW });
        expect(self.status).toBe(400);

        const otherAdmin = await freshStaff(A, 'setpw-admin2', 'admin', { branch: null });
        const owner = await ctx.api.as(otherAdmin).put(`/staff/${A.users.admin._id}/password`).send({ newPassword: NEW_PW });
        expect([403, 404]).toContain(owner.status);
        expect((await login(A, A.users.admin.email, NEW_PW)).status).not.toBe(200);
    });

    test('another tenant cannot set the password (404) and the hash is unchanged', async () => {
        const victim = await freshStaff(B, 'setpw-victim');
        const before = await hash(victim._id);
        const res = await ctx.api.as(A.users.admin).put(`/staff/${victim._id}/password`).send({ newPassword: NEW_PW });
        expect([403, 404]).toContain(res.status);
        expect(await hash(victim._id)).toBe(before);
    });

    test('waiter cannot set anyone\'s password', async () => {
        const u = await freshStaff(A, 'setpw-byw');
        const before = await hash(u._id);
        const res = await ctx.api.as(A.users.waiter).put(`/staff/${u._id}/password`).send({ newPassword: NEW_PW });
        expect([401, 403]).toContain(res.status);
        expect(await hash(u._id)).toBe(before);
    });

    test('manager cannot set an admin\'s password', async () => {
        const manager = await freshStaff(A, 'setpw-mgr', 'manager', { permissions: { manageStaff: true } });
        const admin2 = await freshStaff(A, 'setpw-admin3', 'admin');
        const before = await hash(admin2._id);
        const res = await ctx.api.as(manager).put(`/staff/${admin2._id}/password`).send({ newPassword: NEW_PW });
        expect([403]).toContain(res.status);
        expect(await hash(admin2._id)).toBe(before);
    });

    test('invalid id → 400, no 500', async () => {
        const res = await ctx.api.as(A.users.admin).put('/staff/not-an-id/password').send({ newPassword: NEW_PW });
        expect(res.status).toBe(400);
    });
});
