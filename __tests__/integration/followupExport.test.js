/**
 * Customer Follow-up slice 3: GET /followup/customers/export (CSV). Same filters as the list, masked phones unless
 * the caller may see full numbers AND asks with ?unmask=1, formula-injection guard, 5000 row cap, audit, isolation.
 */
const crypto = require('crypto');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser, createCustomer } = require('./helpers/seed');
const kit = require('./helpers/followupSendKit');

const { req_ } = kit;
const Order = req_('models/order');
const FollowupContact = req_('models/followupContact');
const TenantAudit = req_('models/tenantAudit');
const Suppression = req_('models/suppression');
const consent = req_('services/followupConsent');
const logger = req_('utils/logger');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
const rand = (n = 4) => crypto.randomBytes(n).toString('hex');
const exp = (u, qs = '') => api(u).get(`/followup/customers/export${qs}`).buffer(true).parse((res, cb) => { let d = ''; res.setEncoding('utf8'); res.on('data', (c) => { d += c; }); res.on('end', () => cb(null, d)); });

/** Minimal RFC 4180 parser (quotes, doubled quotes, CRLF). */
function parseCsv(text) {
    const rows = []; let row = []; let cell = ''; let q = false;
    const s = text.replace(/^\uFEFF/, '');
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (q) { if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
        else if (ch === '"') q = true;
        else if (ch === ',') { row.push(cell); cell = ''; }
        else if (ch === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
        else cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows;
}
const table = (res) => { const [head, ...rows] = parseCsv(res.body); return { head, rows, names: rows.map((r) => r[0]) }; };
const audits = (t, action) => TenantAudit.find({ restaurant: t.restaurant._id, action }).sort({ _id: 1 }).lean();

let A; let B; let C; let D; let mgrUnmask; let mgrPlain; let subAdmin; let cust;
const monthNow = () => Number(new Date().toISOString().slice(5, 7));

beforeAll(async () => {
    A = await seedTenant({ label: 'exA' });
    B = await seedTenant({ label: 'exB' });
    C = await seedTenant({ label: 'exC' });
    D = await seedTenant({ label: 'exD' });
    await kit.enable(A); await kit.enable(B); await kit.enable(C); await kit.enable(D, false);
    const staff = (role, permissions, extra = {}) => createUser({ name: `${role} ${rand(2)}`, email: `${role}.${rand(4)}@staff.test`, role, restaurant: A.restaurant._id, branch: null, permissions, ...extra });
    mgrUnmask = await staff('manager', { followup: true, followupUnmask: true });
    mgrPlain = await staff('manager', { followup: true });
    subAdmin = await staff('admin', {}, { isTenantOwner: false });

    cust = await createCustomer('exc', { mobile: '9000000101', name: 'Visitor Vik' });
    await Order.create({ restaurant: A.restaurant._id, branch: A.branch._id, orderId: `EX-${rand(5)}`, type: 'takeaway', customerName: 'x', items: [{ name: 'Tikka', price: 200, quantity: 1 }], total: 450, status: 'served', paymentStatus: 'Paid', paymentMethod: 'cash', user: cust._id });
    await consent.recordConsent({ restaurant: A.restaurant._id, phone: '9000000101', action: 'granted', source: 'signup', restaurantName: 'Cafe', name: 'Visitor Vik', user: cust._id, birthday: { month: 3, day: 9 }, anniversary: { month: 11, day: 2 } });
    await consent.recordConsent({ restaurant: A.restaurant._id, phone: '9000000102', action: 'granted', source: 'staff_entry', enteredBy: A.users.admin._id, restaurantName: 'Cafe', name: 'Staff Sia', birthday: { month: monthNow(), day: 12 } });
    // Not asked but has dates stored directly: dates must NOT be exported
    await FollowupContact.create({ restaurant: A.restaurant._id, phoneKey: '+919000000103', phoneHash: kit.hashOf('9000000103'), name: 'Quiet Quin', birthdayMonth: 5, birthdayDay: 5, anniversaryMonth: 6, anniversaryDay: 6 });
    await consent.recordConsent({ restaurant: B.restaurant._id, phone: '9000000199', action: 'granted', source: 'staff_entry', enteredBy: B.users.admin._id, restaurantName: 'Cafe', name: 'Bee Secret' });
});

describe('export: content', () => {
    test('CSV headers, columns, masked by default, birthday/anniversary only for consented customers', async () => {
        const res = await exp(A.users.admin);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/text\/csv/);
        expect(res.headers['content-disposition']).toMatch(/^attachment; filename="followup-customers-\d{4}-\d{2}-\d{2}\.csv"$/);
        expect(res.headers['cache-control']).toMatch(/no-store/);
        const t = table(res);
        expect(t.head).toEqual(['Name', 'Phone', 'Consent status', 'Visits', 'Total spent', 'Last visit', 'Birthday', 'Anniversary']);
        expect(t.names.sort()).toEqual(['Quiet Quin', 'Staff Sia', 'Visitor Vik']);
        const row = (n) => t.rows.find((r) => r[0] === n);
        expect(row('Visitor Vik')).toEqual(['Visitor Vik', "'+91 ******0101", 'granted', '1', '450', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), '03-09', '11-02']);
        expect(row('Quiet Quin').slice(2)).toEqual(['not asked', '0', '0', '', '', '']);   // dates withheld without consent
        expect(res.body).not.toMatch(/9000000101|90000 00101/);
        expect(res.body).not.toContain('Bee Secret');
    });

    test('same filters as the list endpoint', async () => {
        const qsList = ['?filter=optedIn', '?search=sia', '?filter=birthdayThisMonth', '?sort=name&order=asc', '?search=0101'];
        for (const qs of qsList) {
            const list = await api(A.users.admin).get(`/followup/customers${qs}${qs.includes('?') ? '&' : '?'}limit=100`);
            const csv = table(await exp(A.users.admin, qs));
            expect(csv.names).toEqual(list.body.customers.map((c) => c.name));
        }
        expect((await exp(A.users.admin, '?filter=nope')).status).toBe(400);
    });

    test('formula injection: cells starting with = + - @ tab or CR are prefixed; commas and quotes are escaped', async () => {
        const names = ['=HYPERLINK("http://x","y")', '+SUM(1,2)', '-2+3', '@cmd', 'Normal, "Quoted" Nia'];
        for (const [i, n] of names.entries()) {
            await FollowupContact.create({ restaurant: C.restaurant._id, phoneKey: `+919000000${300 + i}`, phoneHash: rand(16), name: n });
        }
        let t;
        try { t = table(await exp(C.users.admin)); } finally { await FollowupContact.deleteMany({ restaurant: C.restaurant._id }); }
        const set = new Set(t.names);
        expect(set).toEqual(new Set(["'=HYPERLINK(\"http://x\",\"y\")", "'+SUM(1,2)", "'-2+3", "'@cmd", 'Normal, "Quoted" Nia']));
        for (const r of t.rows) { expect(r).toHaveLength(8); expect(/^[=+\-@\t\r]/.test(r[0])).toBe(false); }
    });

    test('csvCell guards tab and CR starts too (Mongoose trims them from stored names, so unit level)', () => {
        const { csvCell } = require(`${kit.BACKEND}/controllers/followupDueController`);
        expect(csvCell('\tx')).toBe("'"+'\tx');
        expect(csvCell('\rx')).toBe(`"'\rx"`);
        expect(csvCell('=1+1')).toBe("'=1+1");
        expect(csvCell(null)).toBe('');
        expect(csvCell(12)).toBe('12');
    });
});

describe('export: phone masking and permissions', () => {
    test('owner and manager with followupUnmask get full numbers only with ?unmask=1; everyone else stays masked', async () => {
        for (const u of [A.users.admin, mgrUnmask]) {
            expect((await exp(u)).body).not.toMatch(/90000 00101/);
            const r = await exp(u, '?unmask=1');
            expect(r.status).toBe(200);
            expect(table(r).rows.find((x) => x[0] === 'Visitor Vik')[1]).toBe("'+91 90000 00101");
        }
        for (const u of [mgrPlain, subAdmin]) {
            const r = await exp(u, '?unmask=1');
            expect(r.status).toBe(200);
            expect(r.body).not.toMatch(/90000 00101/);
            expect(table(r).rows.find((x) => x[0] === 'Visitor Vik')[1]).toBe("'+91 ******0101");
        }
    });

    test('every export is audited (rows only); a full-phone export is audited twice; no names or phones in audit rows', async () => {
        await TenantAudit.deleteMany({ restaurant: A.restaurant._id });
        await exp(A.users.admin);
        await exp(mgrPlain, '?unmask=1');
        expect((await audits(A, 'followup.export')).map((a) => a.after.unmasked)).toEqual([false, false]);
        expect(await audits(A, 'followup.phone_unmasked')).toHaveLength(0);
        await exp(mgrUnmask, '?unmask=1');
        const ex = await audits(A, 'followup.export');
        expect(ex).toHaveLength(3);
        expect(ex[2].after).toEqual({ source: 'followup', rows: 3, unmasked: true });
        const un = await audits(A, 'followup.phone_unmasked');
        expect(un).toHaveLength(1);
        expect(un[0].after).toEqual({ rows: 3 });
        expect(JSON.stringify([...ex, ...un])).not.toMatch(/Visitor|9000000101|90000 00101/);
        expect(await audits(B, 'followup.export')).toHaveLength(0);
    });

    test('no phone number, name or CSV row reaches the logger or console', async () => {
        const spies = ['info', 'warn', 'error', 'debug', 'log'].filter((m) => typeof logger[m] === 'function').map((m) => jest.spyOn(logger, m));
        const cons = ['log', 'info', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        try {
            await exp(A.users.admin, '?unmask=1');
            await exp(mgrPlain);
            const logged = JSON.stringify([...spies, ...cons].map((s) => s.mock.calls));
            expect(logged).not.toMatch(/9000000101|90000 00101|Visitor/);
        } finally { [...spies, ...cons].forEach((s) => s.mockRestore()); }
    });

    test('access: waiter, manager without followup, plan without the module and anonymous are refused', async () => {
        const noPerm = await createUser({ name: 'np', email: `np.${rand(4)}@staff.test`, role: 'manager', restaurant: A.restaurant._id, branch: null, permissions: { crm: true } });
        for (const u of [A.users.waiter, noPerm, D.users.admin]) expect((await exp(u)).status).toBe(403);
        expect([400, 401]).toContain((await ctx.api.anon().get('/followup/customers/export')).status);
    });
});

describe('export: isolation and cap', () => {
    test('another tenant sees only its own rows', async () => {
        const t = table(await exp(B.users.admin, '?unmask=1'));
        expect(t.names).toEqual(['Bee Secret']);
    });

    test('suppressed customers are exported with their status and no dates', async () => {
        await Suppression.create({ restaurant: A.restaurant._id, phoneHash: kit.hashOf('9000000102'), reason: 'stop', source: 'test' });
        try {
            const row = table(await exp(A.users.admin)).rows.find((r) => r[0] === 'Staff Sia');
            expect(row[2]).toBe('suppressed');
            expect(row[6]).toBe('');
        } finally { await Suppression.deleteMany({ restaurant: A.restaurant._id }); }
    });

    test('more than 5000 matching customers: 413 EXPORT_TOO_LARGE, nothing exported, no export audit; narrowing works', async () => {
        const docs = [];
        for (let i = 0; i < 5001; i++) docs.push({ restaurant: C.restaurant._id, phoneKey: `+919${String(i).padStart(9, '0')}`, phoneHash: rand(16), name: i === 7 ? 'Needle Nell' : `Bulk ${i}` });
        await FollowupContact.insertMany(docs);
        try {
            await TenantAudit.deleteMany({ restaurant: C.restaurant._id });
            const res = await api(C.users.admin).get('/followup/customers/export');
            expect(res.status).toBe(413);
            expect(res.body).toMatchObject({ success: false, code: 'EXPORT_TOO_LARGE' });
            expect(await audits(C, 'followup.export')).toHaveLength(0);
            const narrow = await exp(C.users.admin, '?search=needle');
            expect(narrow.status).toBe(200);
            expect(table(narrow).names).toEqual(['Needle Nell']);
        } finally { await FollowupContact.deleteMany({ restaurant: C.restaurant._id }); }
    }, 60000);
});
