/**
 * Shared helpers for the Customer Follow-up send suites (followupSend*.test.js).
 * Offers / templates / config are inserted directly with the models (the offers API is another slice).
 * The clock is controlled by stubbing Date.now: the send engine reads time only through Date.now().
 */
const path = require('path');
const BACKEND = path.join(__dirname, '..', '..', '..');
const req_ = (rel) => require(path.join(BACKEND, rel));

const Restaurant = req_('models/restaurant');
const FollowupOffer = req_('models/followupOffer');
const FollowupConfig = req_('models/followupConfig');
const MessageUsage = req_('models/messageUsage');
const { signAccessToken } = req_('middlewares/authMiddleware');
const consent = req_('services/followupConsent');
const { toPhoneKey, phoneHash } = req_('utils/followupPhone');
const { businessDateOf, startOfBusinessDate, addDays } = req_('utils/businessDate');

const realNow = Date.now.bind(Date);
let spy = null;
let counter = 0;

/** A fresh valid Indian mobile. */
const phone = () => `98${String(10000000 + (++counter)).padStart(8, '0')}`;
const hashOf = (p) => phoneHash(toPhoneKey(p));

/** The instant `hhmm` of the business day `plusDays` from the real today, in `tz`. */
function at(hhmm, { tz = 'Asia/Kolkata', plusDays = 0 } = {}) {
    const today = addDays(businessDateOf(new Date(realNow()), tz), plusDays);
    const [h, m] = hhmm.split(':').map(Number);
    return new Date(startOfBusinessDate(today, tz).getTime() + (h * 60 + m) * 60000);
}

/** Freeze "now" at `date` (it keeps ticking from there). */
function setClock(date) {
    if (spy) spy.mockRestore();
    const base = date.getTime();
    const t0 = realNow();
    spy = jest.spyOn(Date, 'now').mockImplementation(() => base + (realNow() - t0));
}
function restoreClock() { if (spy) { spy.mockRestore(); spy = null; } }

const ymd = (plusDays = 0, tz = 'Asia/Kolkata') => addDays(businessDateOf(new Date(Date.now()), tz), plusDays);

async function enable(t, on = true) {
    await Restaurant.updateOne({ _id: t.restaurant._id }, { $set: { 'subscription.features.customerFollowup': on } });
}

/** A customer who agreed to offers. Returns { phone, key }. */
async function grantCustomer(t, { name = 'Asha Rao', phone: p = phone() } = {}) {
    await consent.recordConsent({
        restaurant: t.restaurant._id, phone: p, action: 'granted', source: 'staff_entry', enteredBy: t.users.admin._id, name, restaurantName: 'Cafe',
    });
    return { phone: p, key: hashOf(p) };
}

async function makeOffer(t, over = {}) {
    return FollowupOffer.create({
        restaurant: t.restaurant._id, title: 'Free dessert', validFrom: ymd(-1), validTo: ymd(30), status: 'active', ...over,
    });
}

async function setConfig(t, over) {
    await FollowupConfig.deleteMany({ restaurant: t.restaurant._id });
    if (over) await FollowupConfig.create({ restaurant: t.restaurant._id, key: 'main', ...over });
}
const resetUsage = () => MessageUsage.deleteMany({});

/** A token signed at the (possibly faked) current time: seeded tokens are short-lived and the fake clock jumps hours. */
const tokenFor = (user) => signAccessToken(user);

module.exports = { tokenFor, BACKEND, req_, phone, hashOf, at, setClock, restoreClock, ymd, enable, grantCustomer, makeOffer, setConfig, resetUsage, toPhoneKey };
