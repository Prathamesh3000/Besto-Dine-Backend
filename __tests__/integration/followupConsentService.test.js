/**
 * Customer Follow-up: the shared consent layer (services/followupConsent.js, models, phone helpers).
 * No HTTP here; the capture endpoints are tested in followupConsentCapture.test.js.
 */
const path = require('path');
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant } = require('./helpers/seed');

const BACKEND = path.join(__dirname, '..', '..');
const svc = require(path.join(BACKEND, 'services/followupConsent'));
const { toPhoneKey, phoneHash, maskPhone, displayPhone } = require(path.join(BACKEND, 'utils/followupPhone'));
const config = require(path.join(BACKEND, 'config'));
const ConsentEvent = require(path.join(BACKEND, 'models/consentEvent'));
const ConsentState = require(path.join(BACKEND, 'models/consentState'));
const Suppression = require(path.join(BACKEND, 'models/suppression'));
const PlatformSuppression = require(path.join(BACKEND, 'models/platformSuppression'));
const FollowupContact = require(path.join(BACKEND, 'models/followupContact'));

useIntegrationApp();
let A; let B; let staff;
beforeAll(async () => {
    A = await seedTenant({ label: 'fucsa' });
    B = await seedTenant({ label: 'fucsb' });
    staff = A.users.admin._id;
});

let seq = 0;
const phone = () => { seq += 1; return `98${String(Date.now() % 1e4).padStart(4, '0')}${String(seq).padStart(4, '0')}`; };
const grant = (r, p, over = {}) => svc.recordConsent({ restaurant: r.restaurant._id, phone: p, action: 'granted', source: 'signup', restaurantName: 'Cafe', name: 'Asha', ...over });
const stateOf = async (r, p) => (await svc.getConsentStates(r.restaurant._id, [phoneHash(toPhoneKey(p))])).get(phoneHash(toPhoneKey(p)));

describe('phone helpers', () => {
    test('normalises, hashes deterministically, masks', () => {
        const k = toPhoneKey('+91 98765-43210');
        expect(k).toBe('+919876543210');
        expect(phoneHash(k)).toBe(phoneHash(toPhoneKey('9876543210')));
        expect(phoneHash(k)).toMatch(/^[0-9a-f]{64}$/);
        expect(maskPhone(k)).toBe('+91 ******3210');
        expect(displayPhone(k, { unmask: true })).toBe('+91 98765 43210');
        expect(displayPhone(k)).toBe('+91 ******3210');
        expect(toPhoneKey('12345')).toBeNull();
    });

    test('production without a hash secret refuses (no silent weak key)', () => {
        const prev = { env: process.env.NODE_ENV, secret: process.env.FOLLOWUP_PHONE_HASH_SECRET, cfg: config.followup.phoneHashSecret };
        try {
            process.env.NODE_ENV = 'production';
            delete process.env.FOLLOWUP_PHONE_HASH_SECRET;
            expect(() => phoneHash('+919876543210')).toThrow(expect.objectContaining({ code: 'FOLLOWUP_NOT_CONFIGURED', status: 503 }));
            process.env.FOLLOWUP_PHONE_HASH_SECRET = 'a'.repeat(40);
            expect(() => phoneHash('+919876543210')).not.toThrow();
        } finally {
            process.env.NODE_ENV = prev.env;
            if (prev.secret === undefined) delete process.env.FOLLOWUP_PHONE_HASH_SECRET; else process.env.FOLLOWUP_PHONE_HASH_SECRET = prev.secret;
        }
    });

    test('config declares the follow-up group with documented defaults and sets no secret', () => {
        expect(config.followup.stopReplyScope).toBe('platform');
        expect(config.followup.profileWithdrawalScope).toBe('restaurant');
        expect(config.followup.consentRetentionDaysAfterWithdrawal).toBe(1095);
        expect(config.followup.phoneHashSecret).toBeFalsy();
    });
});

describe('recording consent', () => {
    test('a grant writes events for both channels, the state, and a contact', async () => {
        const p = phone();
        const { contact } = await grant(A, p, { source: 'signup' });
        const h = phoneHash(toPhoneKey(p));
        expect(contact.phoneKey).toBe(toPhoneKey(p));
        expect((await stateOf(A, p)).status).toBe('granted');
        const ev = await ConsentEvent.find({ restaurant: A.restaurant._id, phoneHash: h }).lean();
        expect(ev.map((e) => e.channel).sort()).toEqual(['sms', 'whatsapp']);
        expect(ev[0].text).toMatch(/Cafe/);
        expect(ev[0].textVersion).toBe('v1');
        expect(JSON.stringify(ev)).not.toContain(p); // events hold the hash, never the number
    });

    test('the wording comes from the server version table; an unknown version is refused', async () => {
        await expect(grant(A, phone(), { version: 'v999' })).rejects.toMatchObject({ code: 'UNKNOWN_CONSENT_VERSION' });
        const p = phone();
        await grant(A, p, { restaurantName: 'Spice Hut' });
        const ev = await ConsentEvent.findOne({ restaurant: A.restaurant._id, phoneHash: phoneHash(toPhoneKey(p)) }).lean();
        expect(ev.text).toBe(svc.renderConsentText('Spice Hut'));
    });

    test('a staff entry records who entered it, and is refused without a staff member', async () => {
        const p = phone();
        await expect(grant(A, p, { source: 'staff_entry' })).rejects.toMatchObject({ code: 'STAFF_REQUIRED' });
        await grant(A, p, { source: 'staff_entry', enteredBy: staff });
        const ev = await ConsentEvent.findOne({ restaurant: A.restaurant._id, phoneHash: phoneHash(toPhoneKey(p)) }).lean();
        expect(String(ev.enteredBy)).toBe(String(staff));
        expect(ev.source).toBe('staff_entry');
    });

    test('bad phone, bad action and bad source are rejected', async () => {
        await expect(grant(A, '12345')).rejects.toMatchObject({ code: 'INVALID_PHONE' });
        await expect(grant(A, phone(), { action: 'maybe' })).rejects.toMatchObject({ code: 'INVALID_ACTION' });
        await expect(grant(A, phone(), { source: 'telepathy' })).rejects.toMatchObject({ code: 'INVALID_SOURCE' });
    });

    test('consent is per restaurant: A granting says nothing about B', async () => {
        const p = phone();
        await grant(A, p);
        expect((await stateOf(A, p)).status).toBe('granted');
        expect((await stateOf(B, p)).status).toBe('not_asked');
    });

    test('ConsentEvent is append-only', async () => {
        const p = phone();
        await grant(A, p);
        await expect(ConsentEvent.updateOne({ restaurant: A.restaurant._id }, { $set: { action: 'withdrawn' } })).rejects.toThrow(/append-only/);
        await expect(ConsentEvent.deleteMany({ restaurant: A.restaurant._id })).rejects.toThrow(/append-only/);
    });
});

describe('birthday and anniversary (month and day, per restaurant, with consent)', () => {
    test('saved with a grant, never with a year, and per restaurant', async () => {
        const p = phone();
        await grant(A, p, { birthday: { month: 3, day: 14 }, anniversary: { month: 11, day: 2 } });
        const c = await FollowupContact.findOne({ restaurant: A.restaurant._id, phoneKey: toPhoneKey(p) }).lean();
        expect([c.birthdayMonth, c.birthdayDay, c.anniversaryMonth, c.anniversaryDay]).toEqual([3, 14, 11, 2]);
        expect(Object.keys(c).some((k) => /year/i.test(k))).toBe(false);
        expect(await FollowupContact.findOne({ restaurant: B.restaurant._id, phoneKey: toPhoneKey(p) })).toBeNull();
    });

    test('invalid dates are refused (31 Feb, month 13, half a date)', async () => {
        await expect(grant(A, phone(), { birthday: { month: 2, day: 31 } })).rejects.toMatchObject({ code: 'INVALID_DATE' });
        await expect(grant(A, phone(), { birthday: { month: 13, day: 1 } })).rejects.toMatchObject({ code: 'INVALID_DATE' });
        await expect(grant(A, phone(), { anniversary: { month: 4 } })).rejects.toMatchObject({ code: 'INVALID_DATE' });
        await grant(A, phone(), { birthday: { month: 2, day: 29 } }); // leap day is a real birthday
    });

    test('withdrawal clears the dates', async () => {
        const p = phone();
        await grant(A, p, { birthday: { month: 3, day: 14 } });
        await svc.recordConsent({ restaurant: A.restaurant._id, phone: p, action: 'withdrawn', source: 'profile' });
        const c = await FollowupContact.findOne({ restaurant: A.restaurant._id, phoneKey: toPhoneKey(p) }).lean();
        expect([c.birthdayMonth, c.birthdayDay]).toEqual([null, null]);
    });

    test('dates can only be saved while consent is granted', async () => {
        const p = phone();
        await grant(A, p);
        await svc.recordConsent({ restaurant: A.restaurant._id, phone: p, action: 'withdrawn', source: 'profile' });
        await expect(svc.setContactDates(A.restaurant._id, toPhoneKey(p), { birthday: { month: 5, day: 5 } }))
            .rejects.toMatchObject({ code: 'NO_CONSENT' });
        const q = phone();
        await grant(A, q);
        const c = await svc.setContactDates(A.restaurant._id, toPhoneKey(q), { birthday: { month: 5, day: 5 } });
        expect([c.birthdayMonth, c.birthdayDay]).toEqual([5, 5]);
    });

    test('User.dob is never read: the module has no reference to it', () => {
        const fs = require('fs');
        for (const f of ['services/followupConsent.js', 'models/followupContact.js', 'utils/followupPhone.js']) {
            const src = fs.readFileSync(path.join(BACKEND, f), 'utf8');
            expect(src).not.toMatch(/require\(['"][./]*models\/user['"]\)/);
            expect(src).not.toMatch(/\buser\.(dob|anniversary)\b|['"]dob['"]/);
        }
    });
});

describe('STOP and suppression', () => {
    test('a profile withdrawal suppresses at that restaurant only (default scope)', async () => {
        const p = phone();
        await grant(A, p);
        await grant(B, p);
        await svc.recordConsent({ restaurant: A.restaurant._id, phone: p, action: 'withdrawn', source: 'profile' });
        expect((await stateOf(A, p)).status).toBe('suppressed');
        expect((await stateOf(B, p)).status).toBe('granted');
        expect(await Suppression.countDocuments({ restaurant: A.restaurant._id, phoneHash: phoneHash(toPhoneKey(p)) })).toBe(1);
    });

    test('a STOP reply is platform-wide by default and beats granted consent everywhere', async () => {
        const p = phone();
        await grant(A, p);
        await grant(B, p);
        await svc.handleStop({ phone: p });
        expect(await PlatformSuppression.countDocuments({ phoneHash: phoneHash(toPhoneKey(p)) })).toBe(1);
        expect((await stateOf(A, p)).status).toBe('suppressed');
        expect((await stateOf(B, p)).status).toBe('suppressed');
        expect(svc.isSendable(await stateOf(A, p))).toBe(false);
    });

    test('the scope is configuration: restaurant scope suppresses only the named restaurant', async () => {
        const p = phone();
        await grant(A, p);
        await grant(B, p);
        process.env.FOLLOWUP_STOP_REPLY_SCOPE = 'restaurant';
        try {
            await svc.handleStop({ phone: p, restaurant: A.restaurant._id });
            await expect(svc.handleStop({ phone: p })).rejects.toMatchObject({ code: 'NO_RESTAURANT' });
        } finally { delete process.env.FOLLOWUP_STOP_REPLY_SCOPE; }
        expect((await stateOf(A, p)).status).toBe('suppressed');
        expect((await stateOf(B, p)).status).toBe('granted');
    });

    test('a staff entry cannot lift a STOP; the customer can by opting in themselves', async () => {
        const p = phone();
        await grant(A, p);
        await svc.recordConsent({ restaurant: A.restaurant._id, phone: p, action: 'withdrawn', source: 'profile' });
        await expect(grant(A, p, { source: 'staff_entry', enteredBy: staff })).rejects.toMatchObject({ code: 'SUPPRESSED', status: 409 });
        expect((await stateOf(A, p)).status).toBe('suppressed');
        await grant(A, p, { source: 'profile' });
        expect((await stateOf(A, p)).status).toBe('granted');
    });

    test('a customer opt-in lifts a platform STOP only when configured to', async () => {
        const p = phone();
        await grant(A, p);
        await svc.handleStop({ phone: p });
        process.env.FOLLOWUP_GRANT_LIFTS_PLATFORM_STOP = 'false';
        try {
            await grant(A, p, { source: 'takeaway_checkout' });
            expect((await stateOf(A, p)).status).toBe('suppressed');
        } finally { delete process.env.FOLLOWUP_GRANT_LIFTS_PLATFORM_STOP; }
        await grant(A, p, { source: 'takeaway_checkout' });
        expect((await stateOf(A, p)).status).toBe('granted');
    });

    test('suppression rows hold only a hash, never the number', async () => {
        const p = phone();
        await grant(A, p);
        await svc.handleStop({ phone: p });
        await svc.recordConsent({ restaurant: A.restaurant._id, phone: p, action: 'withdrawn', source: 'staff_removed', enteredBy: staff });
        const rows = [
            ...(await Suppression.find({ restaurant: A.restaurant._id }).lean()),
            ...(await PlatformSuppression.find({}).lean()),
        ];
        expect(JSON.stringify(rows)).not.toContain(p);
    });

    test('never-asked customers report not_asked and are not sendable', async () => {
        const st = await stateOf(A, phone());
        expect(st.status).toBe('not_asked');
        expect(svc.isSendable(st)).toBe(false);
    });
});
