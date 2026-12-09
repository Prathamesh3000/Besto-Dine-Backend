/**
 * Shared helpers for the follow-up automation suites (followupAutomation*.test.js): customers with dated paid
 * orders, contact birthdays, and running the evaluator at a fixed clock.
 */
const crypto = require('crypto');
const kit = require('./followupWorkerKit');
const { createCustomer } = require('./seed');

const { req_ } = kit;
const Order = req_('models/order');
const Restaurant = req_('models/restaurant');
const FollowupContact = req_('models/followupContact');
const FollowupVoucher = req_('models/followupVoucher');
const FollowupAutomation = req_('models/followupAutomation');
const FollowupAutomationRun = req_('models/followupAutomationRun');
const FollowupAutomationLog = req_('models/followupAutomationLog');
const MessageOutbox = req_('models/messageOutbox');
const auto = req_('services/followupAutomation');
const { businessDateOf } = req_('utils/businessDate');

const DAY = 86400000;
const HOUR = 3600000;
const rand = (n = 4) => crypto.randomBytes(n).toString('hex');

/** A consented customer with (optionally) a registered user and paid orders `hoursAgo` hours back. */
async function customer(t, { name = 'Asha Rao', hoursAgo = [], paymentStatus = 'Paid', status = 'served', consented = true } = {}) {
    const phone = kit.safePhone();
    const key = kit.hashOf(phone);
    if (consented) await kit.grantCustomer(t, { name, phone });
    let user = null;
    const ago = [].concat(hoursAgo);
    if (ago.length) {
        user = await createCustomer('auto', { mobile: phone, name });
        for (const h of ago) {
            const at = new Date(Date.now() - h * HOUR);
            const o = await Order.create({
                restaurant: t.restaurant._id, branch: t.branch._id, orderId: `AU-${rand(6)}`, type: 'takeaway', user: user._id,
                customerName: name, items: [{ name: 'Paneer Tikka', price: 200, quantity: 1 }], total: 200, status, paymentStatus, paymentMethod: 'cash',
            });
            await Order.collection.updateOne({ _id: o._id }, { $set: { createdAt: at, paidAt: at } });
        }
    }
    return { phone, key, user };
}

/** Set the stored birthday / anniversary (month, day) of a customer's contact. */
async function setDates(t, c, { birthday, anniversary } = {}) {
    const set = {};
    if (birthday) Object.assign(set, { birthdayMonth: birthday[0], birthdayDay: birthday[1] });
    if (anniversary) Object.assign(set, { anniversaryMonth: anniversary[0], anniversaryDay: anniversary[1] });
    await FollowupContact.updateOne({ restaurant: t.restaurant._id, phoneHash: c.key }, { $set: set });
}

/** [month, day] of the business date `plusDays` from the (faked) today. */
const md = (plusDays = 0, tz = 'Asia/Kolkata') => { const y = kit.ymd(plusDays, tz); return [Number(y.slice(5, 7)), Number(y.slice(8, 10))]; };

const restaurantDoc = (t) => Restaurant.findById(t.restaurant._id).lean();

async function setAuto(t, type, over = {}) {
    const defaults = auto.DEFAULT_PARAMS[type];
    return FollowupAutomation.findOneAndUpdate(
        { restaurant: t.restaurant._id, type },
        { $set: { enabled: true, templateKey: auto.templateKeyFor(type), params: { ...defaults, ...(over.params || {}) }, ...(over.offer !== undefined ? { offer: over.offer } : {}) } },
        { upsert: true, returnDocument: 'after' },
    );
}

/** Run the evaluator for the tenant at the faked now. Returns the results keyed by type. */
async function evaluate(t, opts = {}) {
    const r = await auto.evaluateTenant(await restaurantDoc(t), { now: new Date(Date.now()), ...opts });
    return { ...r, by: Object.fromEntries(r.results.map((x) => [x.type, x])) };
}

const rowsOf = (t, filter = {}) => MessageOutbox.find({ restaurant: t.restaurant._id, kind: 'automation', ...filter }).lean();
const ConsentState = req_('models/consentState');
const wipe = async (...ts) => {
    for (const t of ts) {
        const r = { restaurant: t.restaurant._id };
        await Promise.all([FollowupContact.deleteMany(r), ConsentState.deleteMany(r), req_('models/suppression').deleteMany(r),MessageOutbox.deleteMany(r), FollowupVoucher.deleteMany(r), FollowupAutomation.deleteMany(r),
            FollowupAutomationRun.deleteMany(r), FollowupAutomationLog.deleteMany(r), Order.deleteMany(r)]);
    }
    await kit.resetUsage();
};

module.exports = { ...kit, DAY, HOUR, customer, setDates, md, restaurantDoc, setAuto, evaluate, rowsOf, wipe, auto, businessDateOf, Order, FollowupContact, FollowupVoucher, FollowupAutomation, FollowupAutomationRun, FollowupAutomationLog, MessageOutbox };
