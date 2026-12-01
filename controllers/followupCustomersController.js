'use strict';

/**
 * Customer Follow-up: customers list / detail, staff contact entry, export audit
 * (docs/customer-followup.md sections 4, 7). Rows come from services/followupCustomerView.
 */
const FollowupContact = require('../models/followupContact');
const asyncHandler = require('../utils/asyncHandler');
const { tenantId, strictBranchFilter, pinnedBranchId } = require('../utils/tenantScope');
const { FollowupError, toPhoneKey, phoneHash } = require('../utils/followupPhone');
const { canViewFullPhone } = require('../utils/followupAccess');
const consent = require('../services/followupConsent');
const view = require('../services/followupCustomerView');
const { recordTenantAudit } = require('../services/tenantAuditService');

const FILTERS = ['all', 'optedIn', 'birthdayThisMonth', 'anniversaryThisMonth', 'lapsed', 'vip'];
const SORTS = ['lastVisit', 'name', 'visits', 'spend'];

const scopeOf = (req) => view.scopeFromReq(req, { strictBranchFilter, pinnedBranchId });
const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Wraps a handler: FollowupError -> { success:false, code, message } with its status. */
const followupHandler = (fn, msg) => asyncHandler(async (req, res) => {
    try {
        return await fn(req, res);
    } catch (e) {
        if (e instanceof FollowupError || (e && e.name === 'FollowupError')) return fail(res, e.status || 400, e.code, e.message);
        throw e;
    }
}, msg);

function intParam(v, def, min, max) {
    if (v === undefined || v === '') return def;
    const n = Number(v);
    return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : def;
}

function noTenant(req, res) {
    if (tenantId(req)) return false;
    fail(res, 400, 'NO_RESTAURANT', 'No restaurant selected');
    return true;
}

/** Shared by the list and the CSV export so both apply identical filters. Returns { error } or the parsed query. */
function parseListQuery(q) {
    if (q.filter !== undefined && q.filter !== '' && !FILTERS.includes(q.filter)) return { error: 'INVALID_FILTER' };
    return {
        filter: FILTERS.includes(q.filter) ? q.filter : 'all',
        sort: SORTS.includes(q.sort) ? q.sort : 'lastVisit',
        order: q.order === 'asc' || q.order === 'desc' ? q.order : undefined,
        lapsedDays: intParam(q.lapsedDays, 30, 1, 3650),
        search: typeof q.search === 'string' ? q.search.slice(0, 100) : '',
    };
}
exports.parseListQuery = parseListQuery;

// @route GET /api/v1/followup/customers
exports.listCustomers = followupHandler(async (req, res) => {
    if (noTenant(req, res)) return;
    const q = req.query;
    const parsed = parseListQuery(q);
    if (parsed.error) return fail(res, 400, 'INVALID_FILTER', 'Unknown filter');
    const { filter, sort, order, lapsedDays, search } = parsed;
    const page = intParam(q.page, 1, 1, 100000);
    const limit = intParam(q.limit, 25, 1, 100);
    const allowed = canViewFullPhone(req.user);
    const unmask = q.unmask === 'true' && allowed;

    const { rows, total } = await view.listCustomers(scopeOf(req), {
        search, filter, lapsedDays, sort, order, page, limit, unmask, fullPhoneSearch: allowed, now: new Date(Date.now()),
    });

    if (unmask && rows.length) {
        await recordTenantAudit(req, {
            action: 'followup.phone_unmasked', entityType: 'followup_customers',
            summary: `Full phone numbers shown for ${rows.length} customer${rows.length === 1 ? '' : 's'} in the Follow-up list`,
        });
    }
    res.status(200).json({ success: true, customers: rows, total, page, limit, canViewFullPhone: allowed });
}, 'Failed to fetch customers');

// @route GET /api/v1/followup/customers/:key
exports.getCustomer = followupHandler(async (req, res) => {
    if (noTenant(req, res)) return;
    const unmask = req.query.unmask === 'true' && canViewFullPhone(req.user);
    const row = await view.getCustomer(scopeOf(req), String(req.params.key), { unmask });
    if (!row) return fail(res, 404, 'NOT_FOUND', 'Customer not found');
    if (unmask) {
        await recordTenantAudit(req, {
            action: 'followup.phone_unmasked', entityType: 'followup_customer', entityId: row.key,
            summary: 'Full phone number shown for 1 customer in the Follow-up detail',
        });
    }
    const consentHistory = await view.history(tenantId(req), row.key);
    res.status(200).json({ success: true, customer: { ...row, consentHistory } });
}, 'Failed to fetch customer');

function cleanName(v, { required }) {
    if (v === undefined && !required) return undefined;
    if (typeof v !== 'string' || !v.trim()) throw new FollowupError('INVALID_NAME', 'Name is required');
    if (v.trim().length > 100) throw new FollowupError('INVALID_NAME', 'Name is too long (100 characters max)');
    return v.trim();
}

async function rowFor(req, key) {
    // Mutating responses never carry a full phone number.
    return view.getCustomer(scopeOf(req), key, { unmask: false, includeContact: true });
}

// @route POST /api/v1/followup/contacts
exports.addContact = followupHandler(async (req, res) => {
    if (noTenant(req, res)) return;
    const body = isObj(req.body) ? req.body : {};
    const name = cleanName(body.name, { required: true });
    const phoneKey = toPhoneKey(body.phone);
    if (!phoneKey) throw new FollowupError('INVALID_PHONE', 'Please provide a valid 10-digit mobile number');
    if (typeof body.agreed !== 'boolean') throw new FollowupError('INVALID_AGREED', 'Say whether the customer agreed to offers (true or false)');
    const birthday = body.birthday === undefined ? undefined : consent.parseMonthDay(body.birthday);
    const anniversary = body.anniversary === undefined ? undefined : consent.parseMonthDay(body.anniversary);
    const hasDates = !!(birthday || anniversary);
    const restaurant = tenantId(req);
    const hash = phoneHash(phoneKey);

    if (hasDates && !body.agreed) {
        const st = (await consent.getConsentStates(restaurant, [hash])).get(hash);
        if (!consent.isSendable(st)) throw new FollowupError('NO_CONSENT', 'Birthday and anniversary can only be saved for customers who opted in', 409);
    }

    if (body.agreed) {
        const st = (await consent.getConsentStates(restaurant, [hash])).get(hash);
        if (st.status === 'granted') {
            // Already opted in (by the customer or earlier staff entry): no duplicate evidence row.
            await upsertContact(restaurant, phoneKey, hash, name);
            if (birthday !== undefined || anniversary !== undefined) {
                await consent.setContactDates(restaurant, phoneKey, { birthday, anniversary });
            }
        } else {
            await consent.recordConsent({
                restaurant, phone: phoneKey, action: 'granted', source: 'staff_entry', restaurantName: req.restaurant.name,
                name, enteredBy: req.user._id, ip: req.ip, userAgent: req.get ? req.get('user-agent') : '', birthday, anniversary,
            });
            await recordTenantAudit(req, {
                action: 'followup.consent_staff_entry', entityType: 'followup_customer', entityId: hash,
                summary: 'Staff recorded that a customer agreed to receive offers',
            });
        }
    } else {
        await upsertContact(restaurant, phoneKey, hash, name);
        if (birthday !== undefined || anniversary !== undefined) {
            await consent.setContactDates(restaurant, phoneKey, { birthday, anniversary });
        }
    }

    res.status(201).json({ success: true, customer: await rowFor(req, hash) });
}, 'Failed to add customer');

async function upsertContact(restaurant, phoneKey, hash, name) {
    try {
        return await FollowupContact.findOneAndUpdate(
            { restaurant: restaurant, phoneKey },
            { $set: { phoneHash: hash, name }, $setOnInsert: { source: 'staff' } },
            { upsert: true, returnDocument: 'after' },
        );
    } catch (e) {
        if (e && e.code === 11000) return FollowupContact.findOneAndUpdate({ restaurant: restaurant, phoneKey }, { $set: { name } }, { returnDocument: 'after' });
        throw e;
    }
}

/** The contact for :key, created from the CRM customer's phone on first use. Throws NOT_FOUND (404). */
async function ensureContact(req, key) {
    const restaurant = tenantId(req);
    const found = await view.resolveKey(scopeOf(req), key);
    if (!found) throw new FollowupError('NOT_FOUND', 'Customer not found', 404);
    if (found.contact) return found.contact;
    return upsertContactFromCrm(restaurant, found);
}

async function upsertContactFromCrm(restaurant, found) {
    try {
        return await FollowupContact.findOneAndUpdate(
            { restaurant: restaurant, phoneKey: found.phoneKey },
            { $set: { phoneHash: found.key, ...(found.name ? { name: found.name } : {}) }, $setOnInsert: { source: 'crm' } },
            { upsert: true, returnDocument: 'after' },
        );
    } catch (e) {
        if (e && e.code === 11000) return FollowupContact.findOne({ restaurant: restaurant, phoneKey: found.phoneKey });
        throw e;
    }
}

// @route PUT /api/v1/followup/contacts/:key
exports.updateContact = followupHandler(async (req, res) => {
    if (noTenant(req, res)) return;
    const body = isObj(req.body) ? req.body : {};
    const name = cleanName(body.name, { required: false });
    const birthday = body.birthday === undefined ? undefined : consent.parseMonthDay(body.birthday);
    const anniversary = body.anniversary === undefined ? undefined : consent.parseMonthDay(body.anniversary);
    if (name === undefined && birthday === undefined && anniversary === undefined) {
        throw new FollowupError('NOTHING_TO_UPDATE', 'Send a name, birthday or anniversary to update');
    }
    const restaurant = tenantId(req);
    const contact = await ensureContact(req, String(req.params.key));

    if (birthday !== undefined || anniversary !== undefined) {
        // Throws NO_CONSENT (409) when setting a date for someone who has not opted in. Clearing is always allowed.
        await consent.setContactDates(restaurant, contact.phoneKey, { birthday, anniversary });
    }
    if (name !== undefined) {
        await FollowupContact.updateOne({ restaurant: restaurant, _id: contact._id }, { $set: { name } });
    }
    res.status(200).json({ success: true, customer: await rowFor(req, contact.phoneHash) });
}, 'Failed to update customer');

// @route POST /api/v1/followup/contacts/:key/consent
exports.setConsent = followupHandler(async (req, res) => {
    if (noTenant(req, res)) return;
    const action = isObj(req.body) ? req.body.action : undefined;
    if (!['granted', 'withdrawn'].includes(action)) throw new FollowupError('INVALID_ACTION', "Action must be 'granted' or 'withdrawn'");
    const restaurant = tenantId(req);
    const contact = await ensureContact(req, String(req.params.key));

    await consent.recordConsent({
        restaurant, phone: contact.phoneKey, action,
        source: action === 'granted' ? 'staff_entry' : 'staff_removed',
        restaurantName: req.restaurant.name, enteredBy: req.user._id,
        ip: req.ip, userAgent: req.get ? req.get('user-agent') : '',
    });
    await recordTenantAudit(req, {
        action: action === 'granted' ? 'followup.consent_staff_entry' : 'followup.consent_removed',
        entityType: 'followup_customer', entityId: contact.phoneHash,
        summary: action === 'granted'
            ? 'Staff recorded that a customer agreed to receive offers'
            : 'Staff recorded that a customer asked to stop receiving offers',
    });
    res.status(200).json({ success: true, customer: await rowFor(req, contact.phoneHash) });
}, 'Failed to update consent');

// @route POST /api/v1/followup/audit/export
exports.auditExport = followupHandler(async (req, res) => {
    if (noTenant(req, res)) return;
    const body = isObj(req.body) ? req.body : {};
    if (!['crm', 'followup'].includes(body.source)) throw new FollowupError('INVALID_SOURCE', "Source must be 'crm' or 'followup'");
    if (!Number.isInteger(body.rows) || body.rows < 0 || body.rows > 1000000) throw new FollowupError('INVALID_ROWS', 'Rows must be a whole number');
    if (typeof body.unmasked !== 'boolean') throw new FollowupError('INVALID_UNMASKED', 'unmasked must be true or false');
    if (body.unmasked && !canViewFullPhone(req.user)) {
        return fail(res, 403, 'UNMASK_FORBIDDEN', 'You do not have permission to export full phone numbers');
    }
    await recordTenantAudit(req, {
        action: 'followup.export', entityType: 'followup_export',
        summary: `Exported ${body.rows} customer row${body.rows === 1 ? '' : 's'} from ${body.source === 'crm' ? 'CRM' : 'Follow-up'} (${body.unmasked ? 'full phone numbers' : 'masked phone numbers'})`,
        after: { source: body.source, rows: body.rows, unmasked: body.unmasked },
    });
    res.status(200).json({ success: true });
}, 'Failed to record export');
