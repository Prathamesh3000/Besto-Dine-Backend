'use strict';

/**
 * Customer rows for Customer Follow-up (docs/customer-followup.md sections 7-8).
 *
 * QUERY STRATEGY (bounded in-memory merge, chosen over one giant aggregation):
 *   1. ONE Order aggregation (tenant + branch scoped) groups qualifying orders by user:
 *      visits, spend, last visit. Qualifying = paid-through-the-kitchen orders: not 'cancelled' and
 *      not 'awaiting-payment' (the same inclusion rule CRM totalSpent uses).
 *   2. Wallet.distinct('user') for tenant-wide callers (wallet-only customers are CRM users too).
 *   3. User.find for those ids in chunks (User is global; scope comes from steps 1-2).
 *   4. FollowupContact.find({restaurant}) (staff-added / consented contacts, birthdays).
 *   5. Merge by phoneHash in memory (several Users or a User + a contact with one phone become one row),
 *      filter / sort / page in memory, THEN read consent only for the page rows (chunked $in). The
 *      'optedIn' filter reads consent for the remaining candidates, chunked.
 * Cost is roughly O(customers of one tenant) per request with a handful of indexed queries and one
 * HMAC per customer. A tenant with ~50k customers is a few hundred ms; beyond ~100k customers move the
 * merge to a materialised per-tenant customer table (not built). MAX_USERS caps step 3 as a safety net.
 *
 * A branch-pinned admin only sees customers with a qualifying order at their branch (CRM rule). Staff-added
 * contacts carry no branch, so they are not listed to a branch-pinned admin until the person orders there

 *
 * Birthday / anniversary come from FollowupContact only. User.dob / User.anniversary are never read.
 */
const Order = require('../models/order');
const Wallet = require('../models/wallet');
const User = require('../models/user');
const FollowupContact = require('../models/followupContact');
const { toPhoneKey, phoneHash, displayPhone } = require('../utils/followupPhone');
const consent = require('./followupConsent');
const { safeTz, businessDateOf } = require('../utils/businessDate');
const { assignTag } = require('../controllers/crmController');

const MAX_USERS = 200000;
const CHUNK = 2000;
// Orders that can be visits: not cancelled, not a pay-first order still held until paid. Whether they
// count as a visit / as spend also needs paymentStatus 'Paid' (utils/customerVisits.js).
const { NOT_A_VISIT_STATUSES: NON_VISIT_STATUSES } = require('../utils/customerVisits');

const chunks = (arr, n = CHUNK) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };

/** { restaurantId, branchMatch, isPinned, tz } from an Express req (as crmController derives them). */
function scopeFromReq(req, { strictBranchFilter, pinnedBranchId }) {
    return {
        restaurantId: req.restaurant._id,
        branchMatch: strictBranchFilter(req),
        isPinned: !!pinnedBranchId(req),
        tz: safeTz(req.restaurant.timezone),
    };
}

async function loadRecords(scope, { alsoKeys = [] } = {}) {
    const { restaurantId, branchMatch, isPinned } = scope;

    const [orderStats, walletUsers, contacts] = await Promise.all([
        Order.aggregate([
            { $match: { restaurant: restaurantId, ...branchMatch, user: { $ne: null }, status: { $nin: NON_VISIT_STATUSES } } },
            { $group: {
                _id: '$user',
                // A visit is a PAID, non-cancelled order, and spend is the total of exactly those orders.
                visits: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'Paid'] }, 1, 0] } },
                spend: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'Paid'] }, { $ifNull: ['$total', 0] }, 0] } },
                last: { $max: { $cond: [{ $eq: ['$paymentStatus', 'Paid'] }, '$createdAt', null] } },
                // first paid order (the first_visit automation): when it was paid, else created
                first: { $min: { $cond: [{ $eq: ['$paymentStatus', 'Paid'] }, { $ifNull: ['$paidAt', '$createdAt'] }, null] } },
            } },
        ]),
        isPinned ? [] : Wallet.distinct('user', { restaurant: restaurantId }),
        isPinned
            ? (alsoKeys.length ? FollowupContact.find({ restaurant: restaurantId, phoneHash: { $in: alsoKeys } }).lean() : [])
            : FollowupContact.find({ restaurant: restaurantId }).lean(),
    ]);

    const statByUser = new Map(orderStats.map((s) => [String(s._id), s]));
    const userIds = [...new Set([...orderStats.map((s) => String(s._id)), ...walletUsers.filter(Boolean).map(String)])].slice(0, MAX_USERS);

    const users = [];
    for (const ids of chunks(userIds)) {
        // AUDIT-EXEMPT: global User collection; the id set comes from tenant-scoped order / wallet queries above
        users.push(...await User.find({ _id: { $in: ids }, role: 'customer' }).select('name mobile mobileVerified status').lean());
    }

    const byHash = new Map();
    const get = (key, phoneKey) => {
        let r = byHash.get(key);
        if (!r) {
            r = { key, phoneKey, name: '', userId: null, source: null, visits: 0, spend: 0, last: null, first: null, lastUserAt: null, contact: null, verified: null };
            byHash.set(key, r);
        }
        return r;
    };

    for (const u of users) {
        const phoneKey = toPhoneKey(u.mobile);
        if (!phoneKey) continue; // no usable phone: not contactable, not listed
        const r = get(phoneHash(phoneKey), phoneKey);
        const st = statByUser.get(String(u._id));
        if (st) {
            r.visits += st.visits;
            r.spend += st.spend;
            if (st.last && (!r.last || st.last > r.last)) r.last = st.last;
            if (st.first && (!r.first || st.first < r.first)) r.first = st.first;
        }
        // Name / user link from the most recently active user with this phone.
        const at = st && st.last ? st.last : new Date(0);
        if (!r.userId || at > r.lastUserAt) { r.userId = u._id; r.name = u.name || r.name; r.lastUserAt = at; }
        if (u.mobileVerified !== undefined && u.mobileVerified !== null) r.verified = (r.verified === true) || u.mobileVerified === true;
        r.source = 'crm';
    }

    for (const c of contacts) {
        const r = get(c.phoneHash, c.phoneKey);
        r.contact = c;
        if (!r.name) r.name = c.name || '';
        if (!r.source) r.source = c.source || 'staff';
    }

    return [...byHash.values()];
}

const md = (m, d) => (m && d ? { month: m, day: d } : null);

function baseRow(r) {
    const c = r.contact;
    return {
        key: r.key,
        name: r.name || '',
        userId: r.userId || null,
        source: r.source || 'staff',
        lastVisit: r.last ? new Date(r.last).toISOString() : null,
        visits: r.visits,
        totalSpent: r.spend,
        tag: assignTag(r.visits, r.spend),
        birthday: c ? md(c.birthdayMonth, c.birthdayDay) : null,
        anniversary: c ? md(c.anniversaryMonth, c.anniversaryDay) : null,
        phoneVerified: r.verified,
        _phoneKey: r.phoneKey,
    };
}

const ymdNum = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return Math.floor(Date.UTC(y, m - 1, d) / 86400000); };

function applyBasicFilters(rows, { search, filter, lapsedDays, tz, now, fullPhoneSearch = false }) {
    let out = rows;
    const q = String(search || '').trim().toLowerCase();
    if (q) {
        const digits = q.replace(/\D/g, '');
        // A caller who sees only masked numbers may match the last four digits they can see, never the
        // hidden ones (otherwise search would let them probe for full numbers).
        out = out.filter((r) => {
            if ((r.name || '').toLowerCase().includes(q)) return true;
            if (digits.length < 3) return false;
            const all = r._phoneKey.replace(/\D/g, '');
            return fullPhoneSearch ? all.includes(digits) : (digits.length <= 4 && all.slice(-4).includes(digits));
        });
    }
    const today = businessDateOf(now, tz);
    const month = Number(today.slice(5, 7));
    if (filter === 'birthdayThisMonth') out = out.filter((r) => r.birthday && r.birthday.month === month);
    else if (filter === 'anniversaryThisMonth') out = out.filter((r) => r.anniversary && r.anniversary.month === month);
    else if (filter === 'lapsed') {
        const todayN = ymdNum(today);
        out = out.filter((r) => r.lastVisit && todayN - ymdNum(businessDateOf(r.lastVisit, tz)) > lapsedDays);
    } else if (filter === 'vip') out = out.filter((r) => r.tag === 'VIP');
    return out;
}

function sortRows(rows, sort, order) {
    const dir = order === 'asc' ? 1 : -1;
    const cmp = {
        name: (a, b) => (a.name || '').toLowerCase().localeCompare((b.name || '').toLowerCase()) * dir,
        visits: (a, b) => (a.visits - b.visits) * dir,
        spend: (a, b) => (a.totalSpent - b.totalSpent) * dir,
        lastVisit: (a, b) => {
            if (!a.lastVisit && !b.lastVisit) return 0;
            if (!a.lastVisit) return 1;          // never visited: always last
            if (!b.lastVisit) return -1;
            return (a.lastVisit < b.lastVisit ? -1 : a.lastVisit > b.lastVisit ? 1 : 0) * dir;
        },
    }[sort] || null;
    return rows.sort((a, b) => (cmp ? cmp(a, b) : 0) || (a.key < b.key ? -1 : 1));
}

/** Attach consent + phone display to rows; strips internal fields. */
async function decorate(restaurantId, rows, { unmask = false } = {}) {
    const states = new Map();
    for (const part of chunks(rows.map((r) => r.key))) {
        for (const [k, v] of await consent.getConsentStates(restaurantId, part)) states.set(k, v);
    }
    return rows.map(({ _phoneKey, ...r }) => {
        const st = states.get(r.key) || { status: 'not_asked', since: null, source: null };
        return {
            ...r,
            phone: displayPhone(_phoneKey, { unmask }),
            phoneMasked: !unmask,
            consent: { status: st.status, since: st.since || null, source: st.source || null },
            canSend: consent.isSendable(st),
        };
    });
}

/** Filtered (and optedIn-narrowed) rows in final sort order, undecorated. Shared by the list and the export. */
async function selectRows(scope, { search, filter = 'all', lapsedDays = 30, sort = 'lastVisit', order, fullPhoneSearch = false, now = new Date() }) {
    const records = (await loadRecords(scope)).map(baseRow);
    let rows = applyBasicFilters(records, { search, filter, lapsedDays, tz: scope.tz, now, fullPhoneSearch });

    if (filter === 'optedIn') {
        const keep = new Set();
        for (const part of chunks(rows.map((r) => r.key))) {
            for (const [k, v] of await consent.getConsentStates(scope.restaurantId, part)) if (consent.isSendable(v)) keep.add(k);
        }
        rows = rows.filter((r) => keep.has(r.key));
    }

    sortRows(rows, sort, order || (sort === 'name' ? 'asc' : 'desc'));
    return rows;
}

/**
 * Filtered, sorted, paged rows. `unmask` is the caller's already-authorised decision.
 * Returns { rows, total }.
 */
async function listCustomers(scope, { page = 1, limit = 25, unmask = false, ...q }) {
    const rows = await selectRows(scope, q);
    const total = rows.length;
    const pageRows = rows.slice((page - 1) * limit, page * limit);
    return { rows: await decorate(scope.restaurantId, pageRows, { unmask }), total };
}

/** Every row matching the same filters as listCustomers (no paging), decorated; null when more than `max` match. */
async function exportCustomers(scope, { unmask = false, max = Infinity, ...q }) {
    const rows = await selectRows(scope, q);
    if (rows.length > max) return null;
    return decorate(scope.restaurantId, rows, { unmask });
}

/**
 * One row by phoneHash, or null (other tenants' keys, unknown keys, and for a branch-pinned admin anyone without
 * an order at their branch). `includeContact` additionally shows a contact row to a branch-pinned admin: only used
 * to answer a staff add / consent change they just made.
 */
async function getCustomer(scope, key, { unmask = false, includeContact = false } = {}) {
    const rec = (await loadRecords(scope, { alsoKeys: includeContact ? [key] : [] })).find((r) => r.key === key);
    if (!rec) return null;
    const [row] = await decorate(scope.restaurantId, [baseRow(rec)], { unmask });
    return row;
}

/**
 * { key, phoneKey, name, contact|null } for a key the caller may act on, else null. Same visibility as the list
 * (branch-pinned admins: only customers with an order at their branch). A CRM-only customer has contact: null.
 */
async function resolveKey(scope, key) {
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return null;
    const rec = (await loadRecords(scope)).find((r) => r.key === key);
    if (!rec) return null;
    const contact = rec.contact
        ? await FollowupContact.findOne({ _id: rec.contact._id })
        : await FollowupContact.findOne({ restaurant: scope.restaurantId, phoneHash: key });
    return { key, phoneKey: rec.phoneKey, name: rec.name, contact };
}

async function history(restaurantId, key) {
    const events = await consent.getConsentHistory(restaurantId, key);
    return events.map((e) => ({
        action: e.action, source: e.source, at: e.at, textVersion: e.textVersion || '',
        enteredByName: e.enteredBy && e.enteredBy.name ? e.enteredBy.name : null,
    }));
}

module.exports = { scopeFromReq, loadRecords, listCustomers, exportCustomers, getCustomer, resolveKey, history, NON_VISIT_STATUSES, MAX_USERS };
