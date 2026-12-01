/**
 * POST /combos/import?preview=1 - review the combos sheet BEFORE importing it.
 * Same parsing / validation / duplicate rules as the real import, nothing
 * written. Combos reference existing dishes by name, so unresolved names show
 * up as warnings and the combo's resolved items are returned for the preview.
 */
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant } = require('./helpers/seed');

const BACKEND = path.join(__dirname, '..', '..');
const Combo = require(path.join(BACKEND, 'models/combo'));

const ctx = useIntegrationApp();
let T;

const HEADER = 'name,description,price,categories,vegType,serveUpto,originalPrice,discount,discountType,availableDays,startTime,endTime,status';
const csv = (rows) => Buffer.from([HEADER, ...rows].join('\n'), 'utf8');
const post = (q, rows) => ctx.api.as(T.users.admin, T).post(`/combos/import${q}`).attach('file', csv(rows), 'combos.csv');
const count = () => Combo.countDocuments({ restaurant: T.restaurant._id, name: /^Preview Combo/ });

let ROWS;
beforeAll(async () => {
    T = await seedTenant({ label: 'cmbpv' });
    const paneer = T.items.paneer.name;
    const naan = T.items.naan.name;
    ROWS = [
        `Preview Combo Good,"Paneer with naan, saves money",250,Mains=${paneer}||Breads=${naan},veg,2-3 person,320,22,Percentage,Sat|Sun,12:00,15:00,active`,
        `Preview Combo Partial,One item is missing,200,Mains=${paneer}|No Such Dish,veg,2-3 person,,,Percentage,,,,active`,
        'Preview Combo Empty,Nothing resolves,100,Mains=Ghost Dish,veg,2-3 person,,,Percentage,,,,active',
        `Preview Combo BadServe,Wrong serve,100,Mains=${paneer},veg,9 person,,,Percentage,,,,active`,
    ];
});

describe('combo import preview', () => {
    test('returns the combos with their resolved items, warns about missing dishes, rejects bad rows, writes NOTHING', async () => {
        const res = await post('?preview=1', ROWS);
        expect(res.status).toBe(200);
        expect(res.body.preview).toBe(true);
        expect(res.body.willCreate).toBe(2);
        expect(res.body.items.map((i) => i.name)).toEqual(['Preview Combo Good', 'Preview Combo Partial']);

        const good = res.body.items[0];
        expect(good).toMatchObject({ price: 250, originalPrice: 320, discount: 22, discountType: 'Percentage', vegType: 'veg', startTime: '12:00', endTime: '15:00' });
        expect(good.availableDays).toEqual(['Sat', 'Sun']);
        expect(good.categories.map((c) => c.name)).toEqual(['Mains', 'Breads']);
        expect(good.categories[0].items[0]).toMatchObject({ name: T.items.paneer.name });

        // the combo with one missing dish is still created, with the dish it could find
        expect(res.body.items[1].categories[0].items).toHaveLength(1);
        expect(res.body.warnings.map((w) => w.row)).toEqual([3]);
        expect(res.body.warnings[0].message).toMatch(/No Such Dish/);

        // rows that cannot be created
        expect(res.body.errors.map((e) => e.row)).toEqual([4, 5]);
        expect(await count()).toBe(0);
    });

    test('the real import creates what the preview promised; the same sheet previews as already existing', async () => {
        const real = await post('', ROWS);
        expect(real.status).toBe(200);
        expect(real.body.created).toBe(2);
        expect(await count()).toBe(2);

        const again = await post('?preview=1', ROWS);
        expect(again.body.willCreate).toBe(0);
        expect(again.body.skippedCount).toBe(2);
        expect(await count()).toBe(2);
    });

    test('a missing file is a 400 in preview mode too', async () => {
        expect((await ctx.api.as(T.users.admin, T).post('/combos/import?preview=1')).status).toBe(400);
    });
});
