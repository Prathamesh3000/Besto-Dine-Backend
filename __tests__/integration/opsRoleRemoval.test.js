/**
 * Switching a floor role OFF for a restaurant (Super Admin -> Operations):
 *   - that role's active staff are signed out on the server (access token is
 *     dead, refresh sessions revoked) - not just shown a "not used" page;
 *   - the restaurant's admin gets a persisted notification naming the role
 *     and the staff who were signed out, and another when it comes back;
 *   - the operations-updated event carries rolesRemoved / rolesRestored;
 *   - roles that stayed on, other tenants and accounts are untouched.
 * Per-branch overrides behave the same for the staff pinned to that branch.
 */
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');

const BACKEND = path.join(__dirname, '..', '..');
const User = require(path.join(BACKEND, 'models/user'));
const Notification = require(path.join(BACKEND, 'models/notification'));
const { profileFromPreset, normaliseProfile } = require(path.join(BACKEND, 'utils/operationsProfile'));

const ctx = useIntegrationApp();
let T;
let OTHER;
let saFull;

beforeAll(async () => {
    T = await seedTenant({ label: 'rolerm' });
    OTHER = await seedTenant({ label: 'rolerm2' });
    saFull = await createUser({ name: 'Root', email: 'root.rolerm@platform.test', role: 'superadmin', superadminLevel: 'full' });
});

const base = (t = T) => `/superadmin/restaurants/${t.restaurant._id}/operations`;
const allOn = () => ({ ...profileFromPreset('fullService') });
const withModules = (modules) => normaliseProfile({ preset: 'custom', modules: { qrOrdering: true, waiter: true, captain: true, chef: true, customerPayment: true, ...modules } });
const save = (t, operations) => ctx.api.as(saFull).put(base(t)).send({ operations });

// Every call a signed-in staff member makes: the access token must be valid.
const me = (user) => ctx.api.as(user).get('/auth/me');

describe('role switched off', () => {
    test('chef off: the chef is signed out on the server, others keep working', async () => {
        expect((await me(T.users.chef)).status).toBe(200);
        const res = await save(T, withModules({ chef: false, customerPayment: true }));
        expect(res.status).toBe(200);
        expect(res.body.data.roleChanges.removed).toEqual(['chef']);
        expect(res.body.data.roleChanges.signedOut.chef.map((u) => u.email)).toEqual([T.users.chef.email]);

        // the chef's access token no longer works at all (401, not just 403)
        expect((await me(T.users.chef)).status).toBe(401);
        // everyone else still does
        expect((await me(T.users.waiter)).status).toBe(200);
        expect((await me(T.users.captain)).status).toBe(200);
        expect((await me(T.users.admin)).status).toBe(200);
        // not deleted
        expect((await User.findById(T.users.chef._id).lean()).status).toBe('active');
    });

    test('the admin gets a persisted notification naming the role and the staff', async () => {
        const notes = await Notification.find({ restaurant: T.restaurant._id, title: /Chef .* access switched off/ }).lean();
        expect(notes).toHaveLength(1);
        expect(notes[0].recipientRole).toBe('admin');
        expect(notes[0].priority).toBe('high');
        expect(notes[0].description).toContain('1 account was signed out');
        expect(notes[0].description).toContain(T.users.chef.name);
    });

    test('another restaurant is untouched', async () => {
        expect((await me(OTHER.users.chef)).status).toBe(200);
        expect(await Notification.countDocuments({ restaurant: OTHER.restaurant._id, title: /access switched/ })).toBe(0);
    });

    test('saving again with the chef still off does not sign out or notify twice', async () => {
        const before = await Notification.countDocuments({ restaurant: T.restaurant._id, title: /access switched/ });
        const res = await save(T, withModules({ chef: false, customerPayment: true }));
        expect(res.status).toBe(200);
        expect(res.body.data.roleChanges.removed).toEqual([]);
        expect(await Notification.countDocuments({ restaurant: T.restaurant._id, title: /access switched/ })).toBe(before);
    });

    test('chef back on: the admin is told, and the chef can log in again', async () => {
        const res = await save(T, allOn());
        expect(res.status).toBe(200);
        expect(res.body.data.roleChanges.restored).toEqual(['chef']);
        const back = await Notification.find({ restaurant: T.restaurant._id, title: /Chef .* access switched back on/ }).lean();
        expect(back).toHaveLength(1);
        // a fresh login works (old token stays dead: the account was signed out)
        const login = await ctx.api.anon().post('/auth/login').send({ email: T.users.chef.email, password: require('./helpers/seed').DEFAULT_PASSWORD });
        expect(login.status).toBe(200);
    });

    test('waiter and captain off together: both are signed out, one notification each', async () => {
        const res = await save(T, withModules({ waiter: false, captain: false }));
        expect(res.status).toBe(200);
        expect(res.body.data.roleChanges.removed.sort()).toEqual(['captain', 'waiter']);
        expect((await me(T.users.waiter)).status).toBe(401);
        expect((await me(T.users.captain)).status).toBe(401);
        expect(await Notification.countDocuments({ restaurant: T.restaurant._id, title: /(Waiter|Captain) access switched off/ })).toBe(2);
    });
});
