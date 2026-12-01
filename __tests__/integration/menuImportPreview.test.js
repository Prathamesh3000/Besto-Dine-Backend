/**
 * POST /menu/import?preview=1 - review the sheet BEFORE importing it.
 * Same parsing and validation as the real import, but nothing is written:
 * no dishes and no categories. The real import afterwards creates exactly
 * what the preview promised.
 */
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant } = require('./helpers/seed');

const BACKEND = path.join(__dirname, '..', '..');
const MenuItem = require(path.join(BACKEND, 'models/menuItem'));
const Category = require(path.join(BACKEND, 'models/category'));

const ctx = useIntegrationApp();
let T;

const HEADER = 'name,description,category,basePrice,vegType,offerPercentage,isFeatured,availableDays,startTime,endTime,ingredients,sizes,toppings,images,healthTags,isHealthy,healthLevel';
const csv = (rows) => Buffer.from([HEADER, ...rows].join('\n'), 'utf8');
const ROWS = [
    'Preview Pizza,"Wood fired, with basil",Preview Cat,250,veg,10,true,Sat|Sun,12:00,15:00,Dough|Cheese,Small:250:7 inch|Large:450:13 inch,Extra Cheese:40:veg|Chicken:60:non-veg,https://images.unsplash.com/photo-1513104890138-7c749659a591?w=800,Vegetarian,true,Medium',
    'Preview Kebab,Grilled chicken,Preview Cat,320,non-veg,0,false,,,,Chicken|Peanut,,,,,false,',
    ',missing name,Preview Cat,100,veg,0,false,,,,,,,,,false,',
    'Bad Price,price is wrong,Preview Cat,abc,veg,0,false,,,,,,,,,false,',
];

const post = (q, rows = ROWS) => ctx.api.as(T.users.admin, T).post(`/menu/import${q}`).attach('file', csv(rows), 'sheet.csv');
const count = () => MenuItem.countDocuments({ restaurant: T.restaurant._id, name: /^Preview / });
const catCount = () => Category.countDocuments({ restaurant: T.restaurant._id, name: /^Preview Cat$/i });

beforeAll(async () => { T = await seedTenant({ label: 'imppv' }); });

describe('menu import preview', () => {
    test('returns the parsed dishes and the row errors, and writes NOTHING (no items, no category)', async () => {
        const res = await post('?preview=1');
        expect(res.status).toBe(200);
        expect(res.body.preview).toBe(true);
        expect(res.body.willCreate).toBe(2);
        expect(res.body.items.map((i) => i.name)).toEqual(['Preview Pizza', 'Preview Kebab']);
        expect(res.body.errorCount).toBe(2);
        expect(res.body.errors.map((e) => e.row)).toEqual([4, 5]);

        const pizza = res.body.items[0];
        expect(pizza).toMatchObject({
            categoryName: 'Preview Cat', categoryIsNew: true, basePrice: 250, offerPercentage: 10, finalPrice: 225,
            vegType: 'veg', isFeatured: true, startTime: '12:00', endTime: '15:00', healthLevel: 'Medium',
        });
        expect(pizza.availableDays).toEqual(['Sat', 'Sun']);
        expect(pizza.sizes).toHaveLength(2);
        expect(pizza.toppings.map((t) => t.type)).toEqual(['veg', 'non-veg']);
        expect(pizza.images).toHaveLength(1);
        expect(res.body.items[1].vegType).toBe('non-veg');

        expect(await count()).toBe(0);
        expect(await catCount()).toBe(0);
    });

    test('previewing twice still writes nothing', async () => {
        await post('?preview=1');
        await post('?preview=true');
        expect(await count()).toBe(0);
        expect(await catCount()).toBe(0);
    });

    test('the real import then creates exactly what the preview promised', async () => {
        const res = await post('');
        expect(res.status).toBe(200);
        expect(res.body.preview).toBeUndefined();
        expect(res.body.created).toBe(2);
        expect(res.body.errorCount).toBe(2);
        expect(await count()).toBe(2);
        expect(await catCount()).toBe(1);
    });

    test('after the import, previewing the same sheet reports the dishes as already existing', async () => {
        const res = await post('?preview=1');
        expect(res.body.willCreate).toBe(0);
        expect(res.body.skippedCount).toBe(2);
        expect(res.body.items).toEqual([]);
        expect(await count()).toBe(2);
    });

    test('a duplicate row inside one sheet is skipped in the preview exactly like in the import', async () => {
        const dup = ['Preview Dup,first,Preview NewCat,100,veg,0,false,,,,,,,,,false,', 'Preview Dup,second,Preview NewCat,100,veg,0,false,,,,,,,,,false,'];
        const res = await post('?preview=1', dup);
        expect(res.body.willCreate).toBe(1);
        expect(res.body.skippedCount).toBe(1);
        expect(await Category.countDocuments({ restaurant: T.restaurant._id, name: /^Preview NewCat$/i })).toBe(0);
    });

    test('a missing file is still a 400 in preview mode; staff cannot preview', async () => {
        expect((await ctx.api.as(T.users.admin, T).post('/menu/import?preview=1')).status).toBe(400);
        expect([401, 403]).toContain((await ctx.api.as(T.users.waiter, T).post('/menu/import?preview=1').attach('file', csv(ROWS), 'sheet.csv')).status);
    });
});
