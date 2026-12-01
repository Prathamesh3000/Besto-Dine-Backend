/**
 * Shared helpers for the Customer Follow-up slice 2 suites (worker, quota, mock inbound): mock-mode setup,
 * queueing through the real API, customers with a chosen phone suffix, and the plan's monthly quota.
 */
const kit = require('./followupSendKit');

const { req_ } = kit;
const Restaurant = req_('models/restaurant');
const MessageOutbox = req_('models/messageOutbox');
const MessageUsage = req_('models/messageUsage');
const worker = req_('services/followupWorker');

let counter = 0;
/** A valid mobile whose last four digits are `suffix` (e.g. '0000' retryable failure, '0001' permanent). */
const phoneEnding = (suffix) => `9${String(10000 + (++counter)).padStart(5, '0')}${suffix}`.slice(0, 10);

/** An ordinary mobile (its last four digits are never 0000 or 0001, which the mock provider fails on purpose). */
const safePhone = () => phoneEnding(String(1000 + (counter % 8000)));
/** kit.grantCustomer with a phone that never trips the mock provider's failure numbers. */
const grantCustomer = (t, opts = {}) => kit.grantCustomer(t, { phone: safePhone(), ...opts });

/** Mock mode for the tenant, optionally with other config fields. */
const mockMode = (t, over = {}) => kit.setConfig(t, { mode: 'mock', ...over });
const setLimit = (t, n) => Restaurant.updateOne({ _id: t.restaurant._id }, { $set: { 'subscription.limits.messagesPerMonth': n } });
const body = (b) => ({ channel: 'mock', ...b });

/** Queue `offer` for the customers through POST /offers/:id/send; returns the outbox ids. */
async function queue(api, t, offer, customers) {
    const res = await api(t.users.admin).post(`/followup/offers/${offer._id}/send`).send(body({ contactKeys: customers.map((c) => c.key) }));
    if (res.status !== 200) throw new Error(`queue failed ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.items.map((i) => i.outboxId);
}

const row = (id) => MessageOutbox.findById(id).lean();
const usageDoc = (t, day) => MessageUsage.findOne({ restaurant: t.restaurant._id, day }).lean();
const monthSent = async (t, period) => ((await usageDoc(t, period)) || {}).monthSent || 0;
/** Run the worker for one restaurant at the (possibly stubbed) current time, or at `now`. */
const run = (t, now = new Date(Date.now())) => worker.processDue({ now, restaurantId: t.restaurant._id });

module.exports = { ...kit, grantCustomer, safePhone, phoneEnding, mockMode, setLimit, queue, row, usageDoc, monthSent, run, worker, MessageOutbox, MessageUsage, Restaurant };
