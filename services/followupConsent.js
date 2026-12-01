'use strict';

/**
 * Consent store for Customer Follow-up (docs/customer-followup.md, sections 3 and 4).
 *
 * Public API (all take the restaurant id explicitly and never throw anything but FollowupError):
 *   CONSENT_VERSION, renderConsentText(restaurantName, version?)
 *   recordConsent({ restaurant: restaurant, phone, action, source, version?, name?, user?, enteredBy?, ip?, userAgent?,
 *                   birthday?, anniversary? })       -> { contact, status }
 *   handleStop({ phone, restaurant?, source? })       -> STOP reply (scope from config)
 *   getConsentStates(restaurant, phoneHashes, channel?) -> Map(hash -> { status, since, source })
 *       status: 'granted' | 'not_asked' | 'withdrawn' | 'suppressed'
 *   getConsentHistory(restaurant, phoneHash)          -> events, newest first
 *   setContactDates(restaurant, phoneKey, { birthday, anniversary }) (needs granted consent)
 *   isSendable(state)                                 -> true only for status 'granted'
 *
 * Rules: STOP (suppression) always wins over consent. A staff entry can never lift a suppression.
 * A customer-originated grant lifts the restaurant's own suppression (and the platform one when
 * config.followup.customerGrantLiftsPlatformStop). Withdrawal clears birthday / anniversary.
 * The consent wording is held here by version; the client only sends the version id.
 */
const config = require('../config');
const logger = require('../utils/logger');
const ConsentEvent = require('../models/consentEvent');
const ConsentState = require('../models/consentState');
const Suppression = require('../models/suppression');
const PlatformSuppression = require('../models/platformSuppression');
const FollowupContact = require('../models/followupContact');
const { FollowupError, toPhoneKey, phoneHash } = require('../utils/followupPhone');

// Read at call time so the documented env overrides (and tests) take effect without a restart of the module cache.
const scopeOf = (envName, cfgValue) => (['platform', 'restaurant'].includes(process.env[envName]) ? process.env[envName] : cfgValue);
const stopReplyScope = () => scopeOf('FOLLOWUP_STOP_REPLY_SCOPE', config.followup.stopReplyScope);
const profileWithdrawalScope = () => scopeOf('FOLLOWUP_PROFILE_WITHDRAWAL_SCOPE', config.followup.profileWithdrawalScope);
const grantLiftsPlatformStop = () => (process.env.FOLLOWUP_GRANT_LIFTS_PLATFORM_STOP === undefined
    ? config.followup.customerGrantLiftsPlatformStop
    : !/^(0|false|no|off)$/i.test(process.env.FOLLOWUP_GRANT_LIFTS_PLATFORM_STOP));

const CHANNELS = ['whatsapp', 'sms'];
const CONSENT_VERSION = 'v1';
const CONSENT_TEXTS = {
    v1: 'I agree to receive offers and updates from {restaurant} on WhatsApp and SMS. I can reply STOP at any time to opt out.',
};
const CUSTOMER_SOURCES = ['signup', 'profile', 'takeaway_checkout'];
const STAFF_SOURCES = ['staff_entry', 'staff_removed'];
const ALL_SOURCES = [...CUSTOMER_SOURCES, ...STAFF_SOURCES, 'stop_reply'];

function renderConsentText(restaurantName, version = CONSENT_VERSION) {
    const t = CONSENT_TEXTS[version];
    if (!t) throw new FollowupError('UNKNOWN_CONSENT_VERSION', 'Unknown consent text version');
    return t.replace('{restaurant}', String(restaurantName || 'this restaurant').slice(0, 100));
}

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
/** { month, day } | null -> validated pair or null. Throws INVALID_DATE for anything else. */
function parseMonthDay(v) {
    if (v === null || v === undefined) return null;
    const month = Number(v.month);
    const day = Number(v.day);
    if (typeof v !== 'object' || !Number.isInteger(month) || !Number.isInteger(day)
        || month < 1 || month > 12 || day < 1 || day > DAYS_IN_MONTH[month - 1]) {
        throw new FollowupError('INVALID_DATE', 'Birthday and anniversary need a valid month and day');
    }
    return { month, day };
}

function contactDateSet(birthday, anniversary) {
    const set = {};
    if (birthday !== undefined) {
        const b = parseMonthDay(birthday);
        set.birthdayMonth = b ? b.month : null;
        set.birthdayDay = b ? b.day : null;
    }
    if (anniversary !== undefined) {
        const a = parseMonthDay(anniversary);
        set.anniversaryMonth = a ? a.month : null;
        set.anniversaryDay = a ? a.day : null;
    }
    return set;
}

async function suppressionFor(restaurant, hash) {
    const [local, platform] = await Promise.all([
        Suppression.findOne({ restaurant: restaurant, phoneHash: hash }).select('_id').lean(),
        PlatformSuppression.findOne({ phoneHash: hash }).select('_id').lean(),
    ]);
    return { local: !!local, platform: !!platform };
}

async function upsertState(restaurant, hash, channel, status, source) {
    await ConsentState.updateOne(
        { restaurant: restaurant, phoneHash: hash, channel },
        { $set: { status, source, since: new Date() } },
        { upsert: true },
    );
}

async function upsertSuppression(restaurant, hash, reason, source) {
    try {
        await Suppression.updateOne(
            { restaurant: restaurant, phoneHash: hash },
            { $setOnInsert: { reason, source, at: new Date() } },
            { upsert: true },
        );
    } catch (e) {
        if (e && e.code !== 11000) throw e; // a concurrent upsert won: same outcome
    }
}

async function upsertPlatformSuppression(hash, reason, source) {
    try {
        await PlatformSuppression.updateOne(
            { phoneHash: hash },
            { $setOnInsert: { reason, source, at: new Date() } },
            { upsert: true },
        );
    } catch (e) {
        if (e && e.code !== 11000) throw e;
    }
}

async function upsertContact(restaurant, phoneKey, hash, { name, user, contactSource, dates }) {
    const set = { phoneHash: hash };
    if (name) set.name = String(name).trim().slice(0, 100);
    if (user) set.user = user;
    Object.assign(set, dates || {});
    try {
        return await FollowupContact.findOneAndUpdate(
            { restaurant: restaurant, phoneKey },
            { $set: set, $setOnInsert: { source: contactSource } },
            { upsert: true, returnDocument: 'after' },
        );
    } catch (e) {
        if (e && e.code === 11000) {
            return FollowupContact.findOneAndUpdate({ restaurant: restaurant, phoneKey }, { $set: set }, { returnDocument: 'after' });
        }
        throw e;
    }
}

const CONTACT_SOURCE_BY_CONSENT_SOURCE = {
    signup: 'signup', profile: 'profile', takeaway_checkout: 'checkout', staff_entry: 'staff', staff_removed: 'staff', stop_reply: 'staff',
};

async function recordConsent({
    restaurant, phone, action, source, version = CONSENT_VERSION, restaurantName,
    name, user = null, enteredBy = null, ip = '', userAgent = '', birthday, anniversary,
}) {
    if (!restaurant) throw new FollowupError('NO_RESTAURANT', 'A restaurant is required');
    if (!['granted', 'withdrawn'].includes(action)) throw new FollowupError('INVALID_ACTION', 'Invalid consent action');
    if (!ALL_SOURCES.includes(source)) throw new FollowupError('INVALID_SOURCE', 'Invalid consent source');
    if (STAFF_SOURCES.includes(source) && !enteredBy) {
        throw new FollowupError('STAFF_REQUIRED', 'A staff entry must record which staff member entered it');
    }
    const phoneKey = toPhoneKey(phone);
    if (!phoneKey) throw new FollowupError('INVALID_PHONE', 'Please provide a valid 10-digit mobile number');
    const hash = phoneHash(phoneKey);
    const text = action === 'granted' ? renderConsentText(restaurantName, version) : '';
    if (action === 'granted' && !version) throw new FollowupError('UNKNOWN_CONSENT_VERSION', 'Unknown consent text version');

    // Validate the dates BEFORE any write, so an invalid date can never leave consent recorded but the
    // request rejected.
    const dates = action === 'withdrawn' ? contactDateSet(null, null) : contactDateSet(birthday, anniversary);

    const supp = await suppressionFor(restaurant, hash);
    const customerOriginated = CUSTOMER_SOURCES.includes(source);

    if (action === 'granted' && (supp.local || supp.platform)) {
        if (!customerOriginated) {
            throw new FollowupError('SUPPRESSED', 'Customer opted out. They must opt in themselves.', 409);
        }
        // An explicit customer opt-in lifts the restaurant's own STOP, and the platform one when configured.
        if (supp.local) await Suppression.deleteOne({ restaurant: restaurant, phoneHash: hash });
        if (supp.platform && grantLiftsPlatformStop()) {
            await PlatformSuppression.deleteOne({ phoneHash: hash });
        }
    }

    const now = new Date();
    for (const channel of CHANNELS) {
        await ConsentEvent.create({
            restaurant: restaurant, phoneHash: hash, channel, action, source,
            textVersion: action === 'granted' ? version : '', text,
            user, enteredBy, ip: String(ip || '').slice(0, 64), userAgent: String(userAgent || '').slice(0, 300), at: now,
        });
        await upsertState(restaurant, hash, channel, action, source);
    }

    const contact = await upsertContact(restaurant, phoneKey, hash, {
        name, user, contactSource: CONTACT_SOURCE_BY_CONSENT_SOURCE[source], dates,
    });

    if (action === 'withdrawn') {
        const scope = source === 'stop_reply' ? stopReplyScope()
            : source === 'profile' ? profileWithdrawalScope() : 'restaurant';
        const reason = source === 'stop_reply' ? 'stop' : 'withdrawn';
        if (scope === 'platform') await upsertPlatformSuppression(hash, reason, source);
        else await upsertSuppression(restaurant, hash, reason, source);
    }

    return { contact, status: action };
}

/** A STOP reply. With scope 'platform' (default) no restaurant is needed: the hash is suppressed everywhere. */
async function handleStop({ phone, restaurant = null, source = 'stop_reply' }) {
    const phoneKey = toPhoneKey(phone);
    if (!phoneKey) throw new FollowupError('INVALID_PHONE', 'Please provide a valid 10-digit mobile number');
    const hash = phoneHash(phoneKey);
    if (stopReplyScope() === 'platform') {
        await upsertPlatformSuppression(hash, 'stop', source);
        return { scope: 'platform' };
    }
    if (!restaurant) throw new FollowupError('NO_RESTAURANT', 'A restaurant is required for a restaurant-scoped STOP');
    await recordConsent({ restaurant: restaurant, phone, action: 'withdrawn', source });
    return { scope: 'restaurant' };
}

/** Map(phoneHash -> { status, since, source }). 'suppressed' beats every stored consent state. */
async function getConsentStates(restaurant, phoneHashes, channel = 'whatsapp') {
    const hashes = [...new Set((phoneHashes || []).filter((h) => typeof h === 'string' && h))];
    const out = new Map();
    for (const h of hashes) out.set(h, { status: 'not_asked', since: null, source: null });
    if (!hashes.length) return out;
    const [states, local, platform] = await Promise.all([
        ConsentState.find({ restaurant: restaurant, phoneHash: { $in: hashes }, channel }).select('phoneHash status since source').lean(),
        Suppression.find({ restaurant: restaurant, phoneHash: { $in: hashes } }).select('phoneHash').lean(),
        PlatformSuppression.find({ phoneHash: { $in: hashes } }).select('phoneHash').lean(),
    ]);
    for (const s of states) out.set(s.phoneHash, { status: s.status, since: s.since, source: s.source || null });
    for (const s of [...local, ...platform]) {
        const cur = out.get(s.phoneHash) || { since: null, source: null };
        out.set(s.phoneHash, { ...cur, status: 'suppressed' });
    }
    return out;
}

const isSendable = (state) => !!state && state.status === 'granted';

async function getConsentHistory(restaurant, hash, limit = 50) {
    return ConsentEvent.find({ restaurant: restaurant, phoneHash: hash, channel: 'whatsapp' })
        .sort({ at: -1 }).limit(limit)
        .select('action source textVersion enteredBy at').populate('enteredBy', 'name').lean();
}

/** Birthday / anniversary can only be held for a contact whose consent is currently granted. */
async function setContactDates(restaurant, phoneKey, { birthday, anniversary }) {
    const hash = phoneHash(phoneKey);
    const dates = contactDateSet(birthday, anniversary);
    const clearing = Object.values(dates).every((v) => v === null);
    if (!clearing) {
        const st = (await getConsentStates(restaurant, [hash])).get(hash);
        if (!isSendable(st)) throw new FollowupError('NO_CONSENT', 'Birthday and anniversary can only be saved for customers who opted in', 409);
    }
    const contact = await FollowupContact.findOneAndUpdate({ restaurant: restaurant, phoneKey }, { $set: dates }, { returnDocument: 'after' });
    if (!contact) throw new FollowupError('NOT_FOUND', 'Customer not found', 404);
    return contact;
}

module.exports = {
    CHANNELS, CONSENT_VERSION, CONSENT_TEXTS, CUSTOMER_SOURCES, STAFF_SOURCES,
    renderConsentText, parseMonthDay, recordConsent, handleStop, getConsentStates, getConsentHistory,
    setContactDates, isSendable, FollowupError,
};
