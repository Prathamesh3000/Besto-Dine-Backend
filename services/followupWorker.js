'use strict';

/**
 * Customer Follow-up outbox worker (docs/customer-followup.md sections 4, 5; slice 2). Sends the PROVIDER
 * channel rows (today only the in-process `mock` provider; no network, no real message) that the send
 * endpoint queued as status 'pending'.
 *
 *   processDue({ now, restaurantId?, limit? }) -> { processed, sent, retrying, failed, skipped, rescheduled }
 *
 * Race safety: a row is claimed with ONE findOneAndUpdate (pending -> claimed, 2-minute lease `claimedUntil`),
 * so two workers (or the timer and run-now) never send the same row; a claim whose lease ran out is
 * re-claimable. The provider is also given an idempotency key (restaurant + dedupeKey), so a crash between
 * "sent" and the database write cannot double send.
 *
 * Tenant rules: the cross-tenant scan runs in runAsSystem, every row is then handled in runAsTenant, and every
 * query/update carries `restaurant`. No phone number or message body is stored or logged: the number is read
 * from FollowupContact at send time, the body is rendered at send time and handed to the provider only.
 *
 * Every gate is checked again at send time (not only when queued): restaurant suspended/cancelled, trial
 * locked/read-only, plan feature, mode, STOP and consent, offer live, voucher open, quiet hours (reschedule,
 * never fail), per-contact day/month caps, the restaurant's daily cap and the plan's monthly quota. A failed
 * gate marks the row 'skipped' with a skipReason.
 */
const MessageOutbox = require('../models/messageOutbox');
const FollowupOffer = require('../models/followupOffer');
const FollowupVoucher = require('../models/followupVoucher');
const FollowupContact = require('../models/followupContact');
const Restaurant = require('../models/restaurant');
const consent = require('./followupConsent');
const send = require('./followupSend');
const quota = require('./followupQuota');
const whatsapp = require('./followupWhatsapp');
const config = require('../config');
const logger = require('../utils/logger');
const { hasFeature } = require('../utils/featureAccess');
const { trialState } = require('../utils/trialLock');
const { safeTz, businessDateOf } = require('../utils/businessDate');
const { sendWindowStatus, resolveConfig } = require('../utils/followupWindow');
const { renderTemplate, formatYmd } = require('../utils/followupTemplates');
const { formatCode } = require('../utils/followupVoucherCode');
const { getProvider, PROVIDER_CHANNELS } = require('../utils/messaging');
const { runAsSystem, runAsTenant } = require('../utils/tenantSafe');
const { runWithoutContext } = require('../utils/requestContext');
const FollowupConfig = require('../models/followupConfig');

const MAX_ATTEMPTS = 5;
// Wait after failed attempt N (1-based) before attempt N+1.
const BACKOFF_MS = [60 * 1000, 5 * 60 * 1000, 30 * 60 * 1000, 2 * 3600 * 1000, 6 * 3600 * 1000];
const CLAIM_LEASE_MS = 2 * 60 * 1000;
const BATCH = 50;
const MAX_PER_RUN = 500;
const INTERVAL_MS = 30 * 1000;

/** Delay before the next attempt after `attempts` failed attempts, or null when out of attempts. */
const backoffAfter = (attempts) => (attempts >= MAX_ATTEMPTS ? null : BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1]);

const dueFilter = (now) => ({
    channel: { $in: PROVIDER_CHANNELS },
    $or: [{ status: 'pending', nextAttemptAt: { $lte: now } }, { status: 'claimed', claimedUntil: { $lte: now } }],
});

/** Due rows (pending and due, or claimed with an expired lease). One restaurant when `restaurantId` is given. */
async function scanDue(now, restaurantId, limit) {
    if (restaurantId) {
        return runAsTenant(restaurantId, async () =>
            MessageOutbox.find({ restaurant: restaurantId, ...dueFilter(now) }).sort({ nextAttemptAt: 1, _id: 1 }).limit(limit).select('_id restaurant').lean());
    }
    // AUDIT-EXEMPT: platform-wide outbox sweep across every tenant's due rows (explicit system context; each row is then handled in its own tenant scope)
    return runAsSystem('followup-outbox:due-scan', async () =>
        // await INSIDE the callback: the scope hook reads the context when the query executes
        await MessageOutbox.find({ ...dueFilter(now) }).sort({ nextAttemptAt: 1, _id: 1 }).limit(limit).select('_id restaurant').lean());
}

async function claim(ref, now) {
    return MessageOutbox.findOneAndUpdate(
        { restaurant: ref.restaurant, _id: ref._id, ...dueFilter(now) },
        { $set: { status: 'claimed', claimedUntil: new Date(now.getTime() + CLAIM_LEASE_MS) } },
        { returnDocument: 'after' },
    );
}

/** Update a row we hold the claim on. */
const settle = (row, set) => MessageOutbox.updateOne({ restaurant: row.restaurant, _id: row._id, status: 'claimed' }, { $set: { claimedUntil: null, ...set } });

async function contactCounts(row, tz, at) {
    const { dayStart, monthStart } = send.periodStarts(at, tz);
    const counted = (from) => ({ $or: [{ openedAt: { $gte: from } }, { sentAt: { $gte: from }, channel: { $ne: 'whatsapp_link' } }] });
    const [day, month] = await Promise.all([
        MessageOutbox.countDocuments({ restaurant: row.restaurant, phoneHash: row.phoneHash, _id: { $ne: row._id }, ...counted(dayStart) }),
        MessageOutbox.countDocuments({ restaurant: row.restaurant, phoneHash: row.phoneHash, _id: { $ne: row._id }, ...counted(monthStart) }),
    ]);
    return { day, month };
}

/** The first failing gate as { skip } (row becomes 'skipped') or { reschedule: Date }, else { ok, ...loaded }. */
async function checkGates(row, now) {
    const rid = row.restaurant;
    const restaurant = await Restaurant.findOne({ _id: rid }).lean();
    if (!restaurant || ['suspended', 'cancelled'].includes(restaurant.status)) return { skip: 'RESTAURANT_INACTIVE' };
    const trial = trialState(restaurant, now).state;
    if (trial === 'locked') return { skip: 'TRIAL_LOCKED' };
    if (trial === 'read_only') return { skip: 'TRIAL_READ_ONLY' };
    if (!hasFeature(restaurant, 'customerFollowup', now)) return { skip: 'FEATURE_OFF' };
    const cfg = resolveConfig(await FollowupConfig.findOne({ restaurant: rid, key: 'main' }).lean());
    if (cfg.mode !== row.channel) return { skip: 'MODE_CHANGED' };
    // real WhatsApp: the connection must still be healthy and the template approved at send time
    if (row.channel === 'whatsapp' && !(await whatsapp.readiness(rid, [row.templateKey])).ready) return { skip: 'WHATSAPP_NOT_READY' };

    const st = (await consent.getConsentStates(rid, [row.phoneHash])).get(row.phoneHash) || { status: 'not_asked' };
    if (st.status === 'suppressed') return { skip: 'SUPPRESSED' };
    if (!consent.isSendable(st)) return { skip: 'NO_CONSENT' };

    const tz = safeTz(restaurant.timezone);
    const [offer, voucher, contact] = await Promise.all([
        FollowupOffer.findOne({ restaurant: rid, _id: row.offer }).lean(),
        FollowupVoucher.findOne({ restaurant: rid, _id: row.voucher }).lean(),
        FollowupContact.findOne({ restaurant: rid, _id: row.contact }).lean(),
    ]);
    // AUTOMATION (first_visit thank-you): a row without an offer has no offer / voucher to check
    if (row.offer) {
        if (!send.offerIsLive(offer, tz, now)) return { skip: 'OFFER_INACTIVE' };
        if (!voucher || voucher.status !== 'issued') return { skip: 'VOUCHER_CLOSED' };
    }
    if (!contact || !contact.phoneKey || contact.phoneHash !== row.phoneHash) return { skip: 'NO_PHONE' };

    const win = sendWindowStatus(now, tz, cfg.quietStart, cfg.quietEnd);
    if (!win.open) return { reschedule: win.nextOpenAt };

    const counts = await contactCounts(row, tz, now);
    if (counts.day >= cfg.perContactPerDay) return { skip: 'CONTACT_CAP_DAY' };
    if (counts.month >= cfg.perContactPerMonth) return { skip: 'CONTACT_CAP_MONTH' };
    return { ok: true, restaurant, cfg, tz, offer, voucher, contact };
}

/** Handle one claimed row. Returns 'sent' | 'retrying' | 'failed' | 'skipped' | 'rescheduled'. */
async function handle(row, now) {
    const g = await checkGates(row, now);
    if (g.reschedule) {
        await settle(row, { status: 'pending', nextAttemptAt: g.reschedule });
        return 'rescheduled';
    }
    if (g.skip) {
        await settle(row, { status: 'skipped', skipReason: g.skip });
        return 'skipped';
    }
    const { restaurant, cfg, tz, offer, voucher, contact } = g;
    const rid = row.restaurant;

    // Reserve the restaurant's daily cap, then the plan's monthly quota (both atomic, guarded). Released below
    // unless the provider confirms the send.
    const day = businessDateOf(now, tz);
    if (!(await quota.reserveDay(rid, day, cfg.dailyCap))) {
        await settle(row, { status: 'skipped', skipReason: 'DAILY_CAP' });
        return 'skipped';
    }
    const limit = (restaurant.subscription && restaurant.subscription.limits && restaurant.subscription.limits.messagesPerMonth) || 0;
    const q = await quota.reserve(rid, { at: now, tz, limit });
    if (!q.ok) {
        await quota.releaseDay(rid, day);
        await settle(row, { status: 'skipped', skipReason: q.reason });
        return 'skipped';
    }
    const giveBack = async () => {
        await quota.release(rid, { period: q.period });
        await quota.releaseDay(rid, day);
    };

    const body = await send.templateBody(rid, row.templateKey);
    const variables = {
        name: String(contact.name || '').trim().split(/\s+/)[0] || 'there',
        offer: offer ? offer.title : '', code: voucher ? formatCode(voucher.code) : '', valid_till: offer ? formatYmd(offer.validTo) : '', restaurant: restaurant.name,
        ...(await require('./followupAutomation').extraVariables(rid, row)), // AUTOMATION: {review_link}
    };
    const provider = getProvider(row.channel);
    let result;
    try {
        result = await provider.send({
            to: contact.phoneKey, channel: row.channel, template: { key: row.templateKey, body }, variables,
            text: renderTemplate(body, variables), idempotencyKey: `${rid}:${row.dedupeKey}`,
            meta: { outboxId: String(row._id), restaurant: String(rid) },
        });
    } catch (_e) {
        result = { ok: false, retryable: true, errorCode: 'PROVIDER_EXCEPTION', costUnits: 0 };
    }

    if (result && result.ok) {
        await settle(row, {
            status: 'sent', sentAt: now, providerMessageId: result.providerMessageId || '', costUnits: result.costUnits || 0, errorCode: '',
        });
        return 'sent';
    }
    await giveBack();
    const errorCode = String((result && result.errorCode) || 'SEND_FAILED').slice(0, 60);
    const attempts = (row.attempts || 0) + 1;
    const wait = result && result.retryable ? backoffAfter(attempts) : null;
    if (wait === null) {
        await settle(row, { status: 'failed', attempts, errorCode });
        return 'failed';
    }
    await settle(row, { status: 'pending', attempts, errorCode, nextAttemptAt: new Date(now.getTime() + wait) });
    return 'retrying';
}

/**
 * Send every due row. With `restaurantId` only that restaurant's rows are touched (run-now); otherwise every
 * tenant's (the timer). `now` is injectable for tests.
 */
async function processDue({ now = new Date(Date.now()), restaurantId = null, limit = MAX_PER_RUN } = {}) {
    const out = { processed: 0, sent: 0, retrying: 0, failed: 0, skipped: 0, rescheduled: 0 };
    while (out.processed < limit) {
        const due = await scanDue(now, restaurantId, Math.min(BATCH, limit - out.processed));
        if (!due.length) break;
        let claimedAny = false;
        for (const ref of due) {
            await runAsTenant(ref.restaurant, async () => {
                const row = await claim(ref, now);
                if (!row) return;
                claimedAny = true;
                try {
                    const outcome = await handle(row, now);
                    out.processed += 1;
                    out[outcome] += 1;
                } catch (e) {
                    // leave the claim: its lease runs out and the row is picked up again
                    logger.warn('followup.outbox.row_error', { outboxId: String(row._id), error: e && e.message });
                }
            });
        }
        if (!claimedAny) break;
    }
    return out;
}

/** Registers the 30-second job (server.js). FOLLOWUP_OUTBOX_DISABLED=true switches it off on this instance. */
function startFollowupOutboxJob() {
    if (config.followup.outboxDisabled) {
        logger.info('Follow-up outbox job disabled via FOLLOWUP_OUTBOX_DISABLED');
        return;
    }
    require('../utils/scheduler').scheduleJob('followup-outbox', INTERVAL_MS, async () => {
        const r = await runWithoutContext(() => processDue());
        if (r.processed) logger.info('followup.outbox.tick', r);
    }, { initialDelayMs: 20 * 1000 });
}

module.exports = { MAX_ATTEMPTS, BACKOFF_MS, CLAIM_LEASE_MS, backoffAfter, processDue, startFollowupOutboxJob };
