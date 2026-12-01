/**
 * Customer sign-in banner chosen by each restaurant's admin:
 *   PATCH /settings/landingPage { loginBanner }  →  GET /public/restaurants/:slug
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant } = require('./helpers/seed');

const ctx = useIntegrationApp();
let A;
let B;

const patch = (t, body) => ctx.api.as(t.users.admin).patch('/settings/landingPage').send(body);
const pub = (slug) => ctx.api.anon().get(`/public/restaurants/${slug}`);

beforeAll(async () => {
    A = await seedTenant({ label: 'lbn-a' });
    B = await seedTenant({ label: 'lbn-b' });
});

describe('customer login banner', () => {
    test('unset: empty banner (the app falls back to the default)', async () => {
        const res = await pub(A.slug);
        expect(res.status).toBe(200);
        expect(res.body.data.loginBanner).toEqual({ image: '', title: '', subtitle: '' });
    });

    test('admin saves it; the public profile of THAT restaurant (only) returns it', async () => {
        const res = await patch(A, { loginBanner: { image: 'https://cdn.example.com/a.jpg', title: 'Welcome to A', subtitle: 'Best dosa in town' } });
        expect(res.status).toBe(200);
        expect((await pub(A.slug)).body.data.loginBanner).toEqual({ image: 'https://cdn.example.com/a.jpg', title: 'Welcome to A', subtitle: 'Best dosa in town' });
        expect((await pub(B.slug)).body.data.loginBanner).toEqual({ image: '', title: '', subtitle: '' });
    });

    test('partial update keeps the other fields; empty string resets one', async () => {
        await patch(A, { loginBanner: { title: 'New title' } });
        let b = (await pub(A.slug)).body.data.loginBanner;
        expect(b).toMatchObject({ image: 'https://cdn.example.com/a.jpg', title: 'New title', subtitle: 'Best dosa in town' });
        await patch(A, { loginBanner: { image: '' } });
        b = (await pub(A.slug)).body.data.loginBanner;
        expect(b.image).toBe('');
        expect(b.title).toBe('New title');
    });

    test('rejects a non-http image and over-long text', async () => {
        expect((await patch(A, { loginBanner: { image: 'javascript:alert(1)' } })).status).toBe(400);
        expect((await patch(A, { loginBanner: { title: 'x'.repeat(81) } })).status).toBe(400);
        expect((await patch(A, { loginBanner: { subtitle: 'x'.repeat(201) } })).status).toBe(400);
    });
});
