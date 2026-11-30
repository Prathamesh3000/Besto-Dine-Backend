/**
 * Same-tenant cross-BRANCH guards for inventory ingredients:
 *   (1) recipe save, (2) order deduction / stock check / restore,
 *   (3) purchase order create + receive.
 * A branch-pinned Sub Admin / an order at branch X must never touch branch Y's
 * stock. Legacy rows (Inventory.branch null) stay usable from every branch and
 * tenant-owner flows with no branch keep tenant-level validation.
 */
const path = require('path');
const mongoose = require('mongoose');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');

const BACKEND = path.join(__dirname, '..', '..');
const model = (n) => require(path.join(BACKEND, 'models', n));
const Branch = model('branch');
const Inventory = model('inventory');
const Recipe = model('recipe');
const Supplier = model('supplier');
const PurchaseOrder = model('purchaseOrder');
const MenuItem = model('menuItem');
const Order = model('order');
const { defaultPermissionsForRole } = require(path.join(BACKEND, 'utils/staffDefaults'));
const inventoryController = require(path.join(BACKEND, 'controllers/inventoryController'));

const ctx = useIntegrationApp();
let A; let B; let X; let Y; let subX;
const uniq = () => Math.random().toString(16).slice(2, 8);
const owner = () => ctx.api.as(A.users.admin);
const asX = () => ctx.api.as(subX);
const stock = async (it) => (await Inventory.findById(it._id).lean()).currentStock;

const mkInv = (branch, fields = {}) => Inventory.create({
    restaurant: A.restaurant._id, branch, itemId: `INV-${uniq()}`, name: `Item ${uniq()}`,
    category: 'Raw Ingredients', unit: 'kg', currentStock: 100, minStock: 1, costPerUnit: 10, ...fields,
});
const mkDish = () => MenuItem.create({
    restaurant: A.restaurant._id, category: A.category._id, name: `Dish ${uniq()}`, description: 'd',
    prepStation: 'kitchen', vegType: 'veg', basePrice: 100,
});
const mkRecipe = (dish, branch, ings) => Recipe.create({
    restaurant: A.restaurant._id, branch, menuItem: dish._id,
    ingredients: ings.map((i) => ({ inventoryItem: i._id, quantity: 2, unit: 'kg' })),
});
// A raw order row is enough for the deduction/restore helpers (they read _id, orderId, items, branch).
async function mkOrder(branch, dish, qty = 1) {
    const _id = new mongoose.Types.ObjectId();
    const doc = {
        _id, restaurant: A.restaurant._id, branch, orderId: `ORD-${uniq()}`, inventoryDeducted: false,
        items: [{ menuItem: dish._id, name: dish.name, quantity: qty }],
    };
    await Order.collection.insertOne({ ...doc });
    return doc;
}
const deduct = (o) => inventoryController.deductInventoryForOrder(o, A.restaurant._id, null);
const restore = (o) => inventoryController.restoreInventoryForOrder(o, A.restaurant._id, null);

beforeAll(async () => {
    A = await seedTenant({ label: 'xb-a' });
    B = await seedTenant({ label: 'xb-b' });
    X = await Branch.create({ restaurant: A.restaurant._id, name: 'Branch X', slug: 'bx', isActive: true });
    Y = await Branch.create({ restaurant: A.restaurant._id, name: 'Branch Y', slug: 'by', isActive: true });
    const mkSub = (br, tag) => createUser({
        name: `Sub ${tag}`, email: `sub${tag}.${A.slug}@staff.test`, role: 'admin',
        restaurant: A.restaurant._id, branch: br._id, isTenantOwner: false,
        permissions: defaultPermissionsForRole('admin'),
    });
    subX = await mkSub(X, 'x');
});

describe('(1) recipe save', () => {
    const save = (api, dish, items) => api.post('/inventory/recipes').send({
        menuItemId: String(dish._id), ingredients: items.map((i) => ({ inventoryItem: String(i._id), quantity: 1, unit: 'kg' })),
    });

    test("Sub Admin X cannot save a recipe using branch Y's item (400, names the item)", async () => {
        const dish = await mkDish();
        const yItem = await mkInv(Y._id);
        const r = await save(asX(), dish, [yItem]);
        expect(r.status).toBe(400);
        expect(JSON.stringify(r.body)).toContain(String(yItem._id));
        expect(JSON.stringify(r.body)).toMatch(/another branch/i);
        expect(await Recipe.countDocuments({ menuItem: dish._id })).toBe(0);
    });

    test("a mixed X + Y ingredient list is refused as a whole", async () => {
        const dish = await mkDish();
        const r = await save(asX(), dish, [await mkInv(X._id), await mkInv(Y._id)]);
        expect(r.status).toBe(400);
        expect(await Recipe.countDocuments({ menuItem: dish._id })).toBe(0);
    });

    test("Sub Admin X saves with X's item and a null-branch (legacy) item", async () => {
        const dish = await mkDish();
        const r = await save(asX(), dish, [await mkInv(X._id), await mkInv(null)]);
        expect(r.status).toBe(200);
        expect(String(r.body.recipe.branch)).toBe(String(X._id));
        expect(r.body.recipe.ingredients).toHaveLength(2);
    });

    test('owner tenant-level recipe (no branch) may point at any branch items', async () => {
        const dish = await mkDish();
        const r = await save(owner(), dish, [await mkInv(Y._id), await mkInv(X._id)]);
        expect(r.status).toBe(200);
        expect(r.body.recipe.branch ?? null).toBeNull();
    });

    test('cross-tenant item still refused for a branch admin', async () => {
        const dish = await mkDish();
        const bItem = await Inventory.create({
            restaurant: B.restaurant._id, branch: B.branch._id, itemId: 'INV-1', name: 'B-Item', category: 'Raw Ingredients',
            unit: 'kg', currentStock: 5, minStock: 1, costPerUnit: 1,
        });
        const r = await save(asX(), dish, [bItem]);
        expect(r.status).toBe(400);
        expect(await Recipe.countDocuments({ menuItem: dish._id })).toBe(0);
    });
});

describe('(2) deduction / check / restore', () => {
    test("order at X with an owner tenant-level recipe pointing at Y's item never touches Y; X item untouched; restore leaves Y", async () => {
        const dish = await mkDish();
        const yItem = await mkInv(Y._id);
        await mkRecipe(dish, null, [yItem]);
        const order = await mkOrder(X._id, dish);

        const chk = await inventoryController.checkInventoryForOrder(order.items, A.restaurant._id, X._id);
        expect(chk.shortages.some((s) => String(s.ingredient) === String(yItem._id) && s.reason === 'wrong-branch')).toBe(true);

        const r = await deduct(order);
        expect(r.deducted).toEqual([]);
        expect(r.errors).toEqual([expect.objectContaining({ inventoryItem: yItem._id, reason: 'ingredient belongs to another branch' })]);
        expect(await stock(yItem)).toBe(100);
        expect((await Inventory.findById(yItem._id).lean()).adjustmentHistory || []).toHaveLength(0);

        const back = await restore(order);
        expect(await stock(yItem)).toBe(100);
        expect(back.restored).toEqual([]);
    });

    test('order at X deducts X item and null-branch item, not a Y item in the same recipe', async () => {
        const dish = await mkDish();
        const xi = await mkInv(X._id); const ni = await mkInv(null); const yi = await mkInv(Y._id);
        await mkRecipe(dish, null, [xi, ni, yi]);
        const order = await mkOrder(X._id, dish);
        const r = await deduct(order);
        expect(r.deducted).toHaveLength(2);
        expect(r.errors).toHaveLength(1);
        expect(await stock(xi)).toBe(98);
        expect(await stock(ni)).toBe(98);
        expect(await stock(yi)).toBe(100);
        await restore(order);
        expect(await stock(xi)).toBe(100);
        expect(await stock(ni)).toBe(100);
        expect(await stock(yi)).toBe(100);
    });

    test('Main branch order using Main items deducts and restores', async () => {
        const dish = await mkDish();
        const mi = await mkInv(A.branch._id);
        await mkRecipe(dish, A.branch._id, [mi]);
        const order = await mkOrder(A.branch._id, dish);
        const r = await deduct(order);
        expect(r.errors).toEqual([]);
        expect(await stock(mi)).toBe(98);
        await restore(order);
        expect(await stock(mi)).toBe(100);
    });

    test('order with no branch deducts as before (any branch item)', async () => {
        const dish = await mkDish();
        const yi = await mkInv(Y._id);
        await mkRecipe(dish, null, [yi]);
        const order = await mkOrder(null, dish);
        const r = await deduct(order);
        expect(r.errors).toEqual([]);
        expect(await stock(yi)).toBe(98);
        await restore(order);
        expect(await stock(yi)).toBe(100);
    });

    test('restore still gives back a row that WAS deducted for the order (tagged path survives the guard)', async () => {
        const dish = await mkDish();
        const yi = await mkInv(Y._id);
        await mkRecipe(dish, null, [yi]);
        const order = await mkOrder(null, dish); // deducted with no branch (pre-fix behaviour)
        await deduct(order);
        expect(await stock(yi)).toBe(98);
        await restore({ ...order, branch: X._id }); // order now carries branch X
        expect(await stock(yi)).toBe(100);
    });
});

describe('(3) purchase orders', () => {
    const mkSup = () => Supplier.create({ restaurant: A.restaurant._id, code: `SUP-${uniq()}`, name: `Sup ${uniq()}`, mobile: '9876543210' });
    const lines = (items) => items.map((i) => ({ inventoryItem: String(i._id), orderedQty: 10, rate: 10, taxPercent: 0 }));

    test("Sub Admin X cannot create a PO with a line for Y's item (400); nothing saved", async () => {
        const sup = await mkSup();
        const yi = await mkInv(Y._id);
        const before = await PurchaseOrder.countDocuments({ restaurant: A.restaurant._id });
        const r = await asX().post('/purchase-orders').send({ supplier: String(sup._id), lines: lines([yi]) });
        expect(r.status).toBe(400);
        expect(JSON.stringify(r.body)).toMatch(/another branch/i);
        expect(await PurchaseOrder.countDocuments({ restaurant: A.restaurant._id })).toBe(before);
    });

    test('PO at X with X item + null item creates and receives, raising stock', async () => {
        const sup = await mkSup();
        const xi = await mkInv(X._id); const ni = await mkInv(null);
        const c = await asX().post('/purchase-orders').send({ supplier: String(sup._id), lines: lines([xi, ni]) });
        expect(c.status).toBe(201);
        const rc = await asX().post(`/purchase-orders/${c.body.order._id}/receive`)
            .send({ lines: [xi, ni].map((i) => ({ inventoryItem: String(i._id), qty: 10 })) });
        expect(rc.status).toBe(200);
        expect(await stock(xi)).toBe(110);
        expect(await stock(ni)).toBe(110);
    });

    test("a pre-existing PO at X whose line points at Y cannot raise Y on receive", async () => {
        const sup = await mkSup();
        const yi = await mkInv(Y._id);
        const po = await PurchaseOrder.create({
            restaurant: A.restaurant._id, branch: X._id, poNumber: `PO-${uniq()}`, supplier: sup._id, supplierName: sup.name,
            status: 'ordered', grandTotal: 100, subTotal: 100,
            lines: [{ inventoryItem: yi._id, name: yi.name, unit: 'kg', orderedQty: 10, rate: 10 }],
        });
        const rc = await asX().post(`/purchase-orders/${po._id}/receive`).send({ lines: [{ inventoryItem: String(yi._id), qty: 10 }] });
        expect(rc.status).toBe(400);
        expect(await stock(yi)).toBe(100);
        const saved = await PurchaseOrder.findById(po._id).lean();
        expect(saved.receipts || []).toHaveLength(0);
    });

    test('owner PO with no branch keeps tenant-level validation (any branch item, receive works)', async () => {
        const sup = await mkSup();
        const yi = await mkInv(Y._id);
        const c = await owner().post('/purchase-orders').send({ supplier: String(sup._id), lines: lines([yi]) });
        expect(c.status).toBe(201);
        expect(c.body.order.branch ?? null).toBeNull();
        const rc = await owner().post(`/purchase-orders/${c.body.order._id}/receive`).send({ lines: [{ inventoryItem: String(yi._id), qty: 10 }] });
        expect(rc.status).toBe(200);
        expect(await stock(yi)).toBe(110);
    });

    test('cross-tenant item on a PO still refused', async () => {
        const sup = await mkSup();
        const bItem = await Inventory.create({
            restaurant: B.restaurant._id, branch: B.branch._id, itemId: 'INV-9', name: 'B-Item2', category: 'Raw Ingredients',
            unit: 'kg', currentStock: 5, minStock: 1, costPerUnit: 1,
        });
        const r = await asX().post('/purchase-orders').send({ supplier: String(sup._id), lines: lines([bItem]) });
        expect(r.status).toBe(400);
    });
});
