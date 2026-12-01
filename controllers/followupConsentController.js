'use strict';

/**
 * Customer Follow-up: consent capture endpoints (docs/customer-followup.md, sections 3, 4, 6, 7).
 *   GET /followup/consent-text   public, per tenant
 *   GET /followup/me, PUT /followup/me   the logged-in customer's own consent and dates
 * Also exports the helpers the register and order-create hooks share. Phone numbers and names
 * are never logged here.
 */
const Restaurant = require('../models/restaurant');
const User = require('../models/user');
const FollowupContact = require('../models/followupContact');
const logger = require('../utils/logger');
const { hasFeature } = require('../utils/featureAccess');
const { trialState } = require('../utils/trialLock');
const { FollowupError, toPhoneKey, phoneHash } = require('../utils/followupPhone');
const consent = require('../services/followupConsent');

const FEATURE_KEY = 'customerFollowup';
const unavailable = (res) => res.status(404).json({ success: false, code: 'FOLLOWUP_UNAVAILABLE', message: 'Not available' });

/** Tenant exists, is live (not suspended / cancelled / trial-locked) and has the feature. */
function followupAvailable(restaurant) {
    if (!restaurant) return false;
    if (['suspended', 'cancelled'].includes(restaurant.status)) return false;
    if (trialState(restaurant).state === 'locked') return false;
    return hasFeature(restaurant, FEATURE_KEY);
}

const clientIp = (req) => req.ip || '';
const userAgentOf = (req) => String((req.headers && req.headers['user-agent']) || '');
/** Only a string version is passed on; anything else becomes '' which the service rejects as unknown. */
const versionOf = (v) => (typeof v === 'string' ? v.slice(0, 20) : '');

function sendError(res, err) {
    if (err instanceof FollowupError) {
        return res.status(err.status || 400).json({ success: false, code: err.code, message: err.message });
    }
    logger.error('Follow-up consent error', { error: err && err.message });
    return res.status(500).json({ success: false, message: 'Something went wrong' });
}

/** Resolve the tenant from the X-Restaurant-Slug header (for strict-exempt routes such as register). */
async function resolveRestaurantFromHeader(req) {
    if (req.restaurant) return req.restaurant;
    const rawSlug = req.headers['x-restaurant-slug'] || req.headers['x-restaurant'];
    const slug = rawSlug ? String(rawSlug).trim().toLowerCase() : null;
    if (!slug || !/^[a-z0-9][a-z0-9-]{1,59}$/.test(slug)) return null;
    return Restaurant.findOne({ slug }).lean();
}

const getConsentText = (req, res) => {
    try {
        if (!followupAvailable(req.restaurant)) return unavailable(res);
        return res.json({
            success: true,
            version: consent.CONSENT_VERSION,
            text: consent.renderConsentText(req.restaurant.name, consent.CONSENT_VERSION),
        });
    } catch (err) { return sendError(res, err); }
};

const monthDay = (month, day) => (month && day ? { month, day } : null);

async function loadMe(req) {
    const mobile = (await User.findById(req.user._id).select('mobile').lean())?.mobile;
    const phoneKey = toPhoneKey(mobile);
    if (!phoneKey) throw new FollowupError('NO_MOBILE', 'Add a valid mobile number to your profile first', 400);
    return { restaurant: req.restaurant, phoneKey, hash: phoneHash(phoneKey) };
}

async function buildMe(ctx) {
    const st = (await consent.getConsentStates(ctx.restaurant._id, [ctx.hash])).get(ctx.hash)
        || { status: 'not_asked', since: null };
    const contact = await FollowupContact.findOne({ restaurant: ctx.restaurant._id, phoneKey: ctx.phoneKey })
        .select('birthdayMonth birthdayDay anniversaryMonth anniversaryDay').lean();
    const granted = consent.isSendable(st);
    return {
        success: true,
        restaurant: { name: ctx.restaurant.name },
        consent: { status: st.status, since: st.since || null },
        birthday: granted && contact ? monthDay(contact.birthdayMonth, contact.birthdayDay) : null,
        anniversary: granted && contact ? monthDay(contact.anniversaryMonth, contact.anniversaryDay) : null,
        consentText: {
            version: consent.CONSENT_VERSION,
            text: consent.renderConsentText(ctx.restaurant.name, consent.CONSENT_VERSION),
        },
    };
}

function guardCustomer(req, res) {
    if (!req.user || req.user.role !== 'customer') {
        res.status(403).json({ success: false, message: 'Only customers can manage their own follow-up preferences' });
        return false;
    }
    if (!followupAvailable(req.restaurant)) { unavailable(res); return false; }
    return true;
}

const getMe = async (req, res) => {
    try {
        if (!guardCustomer(req, res)) return undefined;
        return res.json(await buildMe(await loadMe(req)));
    } catch (err) { return sendError(res, err); }
};

const putMe = async (req, res) => {
    try {
        if (!guardCustomer(req, res)) return undefined;
        const body = req.body || {};
        if (typeof body.granted !== 'boolean') {
            return res.status(400).json({ success: false, code: 'INVALID_INPUT', message: 'granted must be true or false' });
        }
        const ctx = await loadMe(req);
        const dates = {};
        if (Object.prototype.hasOwnProperty.call(body, 'birthday')) dates.birthday = body.birthday;
        if (Object.prototype.hasOwnProperty.call(body, 'anniversary')) dates.anniversary = body.anniversary;
        const who = { name: req.user.name, user: req.user._id, ip: clientIp(req), userAgent: userAgentOf(req) };

        if (body.granted) {
            const cur = (await consent.getConsentStates(ctx.restaurant._id, [ctx.hash])).get(ctx.hash);
            if (!consent.isSendable(cur)) {
                await consent.recordConsent({
                    restaurant: ctx.restaurant._id, restaurantName: ctx.restaurant.name, phone: ctx.phoneKey,
                    action: 'granted', source: 'profile', version: versionOf(body.version), ...who, ...dates,
                });
            } else if (Object.keys(dates).length) {
                await consent.setContactDates(ctx.restaurant._id, ctx.phoneKey, dates);
            }
        } else {
            // Dates cannot be set while not opted in (clearing is fine; withdrawal clears them anyway).
            if (Object.values(dates).some((v) => v !== null && v !== undefined)) {
                throw new FollowupError('NO_CONSENT', 'Birthday and anniversary can only be saved for customers who opted in', 409);
            }
            await consent.recordConsent({
                restaurant: ctx.restaurant._id, phone: ctx.phoneKey, action: 'withdrawn', source: 'profile', ...who,
            });
        }
        return res.json(await buildMe(ctx));
    } catch (err) { return sendError(res, err); }
};

/**
 * Register hook. Never throws, never logs a phone or name. `user` is the freshly created User.
 * Only an exact boolean true records anything.
 */
async function recordSignupConsent(req, user) {
    try {
        if (!req.body || req.body.followupConsent !== true) return;
        const restaurant = await resolveRestaurantFromHeader(req);
        if (!followupAvailable(restaurant)) return;
        await consent.recordConsent({
            restaurant: restaurant._id, restaurantName: restaurant.name, phone: user.mobile,
            action: 'granted', source: 'signup', version: versionOf(req.body.followupConsentVersion),
            name: user.name, user: user._id, ip: clientIp(req), userAgent: userAgentOf(req),
        });
    } catch (err) {
        logger.error('Follow-up consent not recorded at signup', { code: err && err.code, userId: String(user && user._id) });
    }
}

/**
 * Takeaway-checkout hook (post-response task). Never throws; logs a code and the orderId only.
 * `order` is the committed order, `phone` the contact phone the order carried.
 */
async function recordCheckoutConsent(req, { order, phone, name }) {
    const orderId = order && order.orderId;
    try {
        const restaurant = req.restaurant;
        if (!followupAvailable(restaurant)) return;
        const staff = req.user && ['admin', 'manager', 'waiter', 'captain'].includes(req.user.role);
        if (!toPhoneKey(phone)) {
            logger.warn('Follow-up consent skipped at checkout', { code: 'FOLLOWUP_CONSENT_SKIPPED', orderId });
            return;
        }
        await consent.recordConsent({
            restaurant: restaurant._id, restaurantName: restaurant.name, phone,
            action: 'granted', source: staff ? 'staff_entry' : 'takeaway_checkout',
            version: versionOf(req.body.followupConsentVersion),
            name: name && name !== 'Guest' ? name : undefined,
            user: !staff && req.user && req.user.role === 'customer' ? req.user._id : null,
            enteredBy: staff ? req.user._id : null,
            ip: clientIp(req), userAgent: userAgentOf(req),
        });
    } catch (err) {
        logger.error('Follow-up consent failed at checkout', { code: 'FOLLOWUP_CONSENT_FAILED', reason: err && err.code, orderId });
    }
}

module.exports = {
    FEATURE_KEY, followupAvailable, resolveRestaurantFromHeader,
    getConsentText, getMe, putMe, recordSignupConsent, recordCheckoutConsent,
};
