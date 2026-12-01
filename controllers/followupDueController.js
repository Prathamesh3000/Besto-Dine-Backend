'use strict';

/**
 * Customer Follow-up slice 3: GET /followup/due?days=7 and the CSV export GET /followup/customers/export.
 * Phones are masked unless the caller may see them (owner / followupUnmask) AND asks for ?unmask=1; every
 * export is audited and a full-phone export is audited a second time. No phone is ever logged.
 */
const asyncHandler = require('../utils/asyncHandler');
const { tenantId, strictBranchFilter, pinnedBranchId } = require('../utils/tenantScope');
const { FollowupError } = require('../utils/followupPhone');
const { canViewFullPhone } = require('../utils/followupAccess');
const { businessDateOf } = require('../utils/businessDate');
const view = require('../services/followupCustomerView');
const due = require('../services/followupDue');
const customers = require('./followupCustomersController');
const { recordTenantAudit } = require('../services/tenantAuditService');

const MAX_EXPORT_ROWS = 5000;
const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });

const h = (fn, msg) => asyncHandler(async (req, res) => {
    if (!tenantId(req)) return fail(res, 400, 'NO_RESTAURANT', 'No restaurant selected');
    try {
        return await fn(req, res);
    } catch (e) {
        if (e instanceof FollowupError || (e && e.name === 'FollowupError')) return fail(res, e.status || 400, e.code, e.message);
        throw e;
    }
}, msg);

const scopeOf = (req) => view.scopeFromReq(req, { strictBranchFilter, pinnedBranchId });

// @route GET /api/v1/followup/due?days=7
exports.dueList = h(async (req, res) => {
    let days = 7;
    if (req.query.days !== undefined && req.query.days !== '') {
        const n = Number(req.query.days);
        if (typeof req.query.days !== 'string' || !Number.isInteger(n) || n < 1 || n > 60) return fail(res, 400, 'INVALID_DAYS', 'days must be a whole number from 1 to 60');
        days = n;
    }
    const scope = scopeOf(req);
    // A branch-pinned admin sees only the customers the customers list shows them.
    let allowedKeys = null;
    if (scope.isPinned) allowedKeys = new Set((await view.loadRecords(scope)).map((r) => r.key));
    const items = await due.dueItems({ restaurantId: scope.restaurantId, tz: scope.tz, days, now: new Date(Date.now()), allowedKeys });
    res.status(200).json({ success: true, windowDays: days, items, total: items.length });
}, 'Failed to fetch the due list');

// Spreadsheet formula injection: a cell that starts with = + - @ tab or CR is read as a formula by Excel / Sheets.
function csvCell(v) {
    if (v === null || v === undefined) return '';
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const md = (x) => (x ? `${String(x.month).padStart(2, '0')}-${String(x.day).padStart(2, '0')}` : '');
const STATUS_LABEL = { granted: 'granted', withdrawn: 'withdrawn', suppressed: 'suppressed', not_asked: 'not asked' };

// @route GET /api/v1/followup/customers/export?unmask=1&<same filters as the list>
exports.exportCsv = h(async (req, res) => {
    const parsed = customers.parseListQuery(req.query);
    if (parsed.error) return fail(res, 400, 'INVALID_FILTER', 'Unknown filter');
    const allowed = canViewFullPhone(req.user);
    const unmask = allowed && (req.query.unmask === '1' || req.query.unmask === 'true');
    const scope = scopeOf(req);

    const rows = await view.exportCustomers(scope, { ...parsed, unmask, fullPhoneSearch: allowed, max: MAX_EXPORT_ROWS, now: new Date(Date.now()) });
    if (!rows) return fail(res, 413, 'EXPORT_TOO_LARGE', `Too many customers to export at once (limit ${MAX_EXPORT_ROWS}). Narrow the filters and try again.`);

    const lines = [['Name', 'Phone', 'Consent status', 'Visits', 'Total spent', 'Last visit', 'Birthday', 'Anniversary'].join(',')];
    for (const r of rows) {
        const granted = r.consent && r.consent.status === 'granted';
        lines.push([
            r.name, r.phone, STATUS_LABEL[r.consent.status] || r.consent.status, r.visits, r.totalSpent,
            r.lastVisit ? businessDateOf(r.lastVisit, scope.tz) : '',
            granted ? md(r.birthday) : '', granted ? md(r.anniversary) : '',
        ].map(csvCell).join(','));
    }

    await recordTenantAudit(req, {
        action: 'followup.export', entityType: 'followup_export',
        summary: `Exported ${rows.length} customer row${rows.length === 1 ? '' : 's'} from Follow-up (${unmask ? 'full phone numbers' : 'masked phone numbers'})`,
        after: { source: 'followup', rows: rows.length, unmasked: unmask },
    });
    if (unmask && rows.length) {
        await recordTenantAudit(req, {
            action: 'followup.phone_unmasked', entityType: 'followup_export',
            summary: `Full phone numbers exported for ${rows.length} customer${rows.length === 1 ? '' : 's'} from Follow-up`,
            after: { rows: rows.length },
        });
    }

    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="followup-customers-${businessDateOf(new Date(Date.now()), scope.tz)}.csv"`);
    res.set('Cache-Control', 'no-store');
    res.status(200).send(`\uFEFF${lines.join('\r\n')}\r\n`);
}, 'Failed to export customers');

exports.MAX_EXPORT_ROWS = MAX_EXPORT_ROWS;
exports.csvCell = csvCell;
