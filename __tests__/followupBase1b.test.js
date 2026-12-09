/**
 * Customer Follow-up 1b base utilities (no database): send window, voucher codes, message templates.
 */
const path = require('path');

const BACKEND = path.join(__dirname, '..');
const { sendWindowStatus, windowError, resolveConfig, DEFAULT_CONFIG } = require(path.join(BACKEND, 'utils/followupWindow'));
const { generateCode, formatCode, normalizeCode, ALPHABET } = require(path.join(BACKEND, 'utils/followupVoucherCode'));
const T = require(path.join(BACKEND, 'utils/followupTemplates'));

// 2026-12-01 HH:MM in India (UTC+5:30)
const ist = (h, m = 0) => new Date(Date.UTC(2026, 11, 1, h - 5, m - 30));

describe('send window (quiet hours, owner decision D2)', () => {
    test('open between 09:00 and 21:00 in the restaurant timezone, closed otherwise, with the next opening time', () => {
        expect(sendWindowStatus(ist(9, 0), 'Asia/Kolkata').open).toBe(true);
        expect(sendWindowStatus(ist(20, 59), 'Asia/Kolkata').open).toBe(true);
        const early = sendWindowStatus(ist(8, 59), 'Asia/Kolkata');
        expect(early.open).toBe(false);
        expect(early.nextOpenAt.toISOString()).toBe('2026-12-01T03:30:00.000Z'); // 09:00 IST same day
        const late = sendWindowStatus(ist(21, 0), 'Asia/Kolkata');
        expect(late.open).toBe(false);
        expect(late.nextOpenAt.toISOString()).toBe('2026-12-02T03:30:00.000Z');  // 09:00 IST next day
        expect(late.opensAtLabel).toContain('09:00');
    });

    test('uses the restaurant timezone, not the server one', () => {
        const noonUtc = new Date(Date.UTC(2026, 11, 1, 12, 0));
        expect(sendWindowStatus(noonUtc, 'Asia/Kolkata').open).toBe(true);          // 17:30 in India
        expect(sendWindowStatus(noonUtc, 'Asia/Tokyo').open).toBe(false);           // 21:00 in Tokyo, closed
        expect(sendWindowStatus(noonUtc, 'America/Los_Angeles').open).toBe(false);  // 04:00 in Los Angeles
    });

    test('a narrower window is honoured; it can never be widened', () => {
        expect(sendWindowStatus(ist(9, 30), 'Asia/Kolkata', '10:00', '20:00').open).toBe(false);
        expect(sendWindowStatus(ist(10, 0), 'Asia/Kolkata', '10:00', '20:00').open).toBe(true);
        expect(windowError('10:00', '20:00')).toBe('');
        expect(windowError('08:00', '20:00')).toMatch(/before 09:00/);
        expect(windowError('09:00', '22:00')).toMatch(/after 21:00/);
        expect(windowError('15:00', '12:00')).toMatch(/before the end/);
        expect(windowError('9am', '21:00')).toMatch(/09:00/);
    });

    test('defaults: 200 a day, 1 a day and 4 a month per customer, 2 reminders', () => {
        expect(resolveConfig(null)).toEqual(DEFAULT_CONFIG);
        expect(DEFAULT_CONFIG).toMatchObject({ dailyCap: 200, perContactPerDay: 1, perContactPerMonth: 4, maxReminders: 2, quietStart: '09:00', quietEnd: '21:00' });
        expect(resolveConfig({ dailyCap: 50, quietStart: '10:00', quietEnd: '20:00', perContactPerDay: 1, perContactPerMonth: 2, maxReminders: 1, mode: 'whatsapp_link' }).dailyCap).toBe(50);
    });
});

describe('voucher codes', () => {
    test('8 characters from the ambiguity-free alphabet, shown as XXXX-XXXX, input forgiving', () => {
        expect(ALPHABET).toHaveLength(32);
        expect(ALPHABET).not.toMatch(/[IO01]/);
        const seen = new Set();
        for (let i = 0; i < 500; i++) {
            const c = generateCode();
            expect(c).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
            seen.add(c);
        }
        expect(seen.size).toBeGreaterThan(495);
        expect(formatCode('ABCD2345')).toBe('ABCD-2345');
        expect(normalizeCode(' abcd-2345 ')).toBe('ABCD2345');
        expect(normalizeCode('ABCD 2345')).toBe('ABCD2345');
        expect(normalizeCode('ABCD0345')).toBeNull();   // 0 is not in the alphabet
        expect(normalizeCode('short')).toBeNull();
        expect(normalizeCode({ $ne: null })).toBeNull();
    });
});

describe('message templates', () => {
    test('the built-in templates are valid, use only allowed placeholders, include {code} and a STOP line', () => {
        for (const [key, body] of Object.entries(T.DEFAULT_TEMPLATES)) {
            expect(T.validateTemplateBody(body, key)).toBe('');
            // the first-visit thank-you carries no offer, so it is the one template without {code}
            if (!T.NO_CODE_KEYS.includes(key)) expect(body).toMatch(/\{code\}/);
            expect(body).toMatch(/STOP/);
        }
    });

    test('rejects unknown placeholders, a missing code, a missing STOP line, stray braces and empty text', () => {
        expect(T.validateTemplateBody('Hi {phone}! {code} Reply STOP')).toMatch(/Unknown placeholder \{phone\}/);
        expect(T.validateTemplateBody('Hi {name}. Reply STOP')).toMatch(/\{code\}/);
        expect(T.validateTemplateBody('Hi {name} {code}')).toMatch(/STOP/);
        expect(T.validateTemplateBody('Hi {name {code} STOP')).toMatch(/Unknown placeholder|Stray/);
        expect(T.validateTemplateBody('   ')).toMatch(/empty/);
        expect(T.validateTemplateBody(null)).toMatch(/empty/);
        expect(T.validateTemplateBody('x'.repeat(1001))).toMatch(/too long/);
    });

    test('renders only the allowed placeholders', () => {
        const out = T.renderTemplate('Hi {name}, {offer} at {restaurant}: {code} till {valid_till}. {unknown} STOP', {
            name: 'Asha', offer: 'Free dessert', restaurant: 'Spice Hut', code: 'ABCD-2345', valid_till: '31 Dec 2026',
        });
        expect(out).toBe('Hi Asha, Free dessert at Spice Hut: ABCD-2345 till 31 Dec 2026. {unknown} STOP');
    });

    test('wa.me link: digits only, message URL-encoded', () => {
        const url = T.buildWaLink('+919876543210', 'Hi Asha & co: code ABCD-2345');
        expect(url).toBe('https://wa.me/919876543210?text=Hi%20Asha%20%26%20co%3A%20code%20ABCD-2345');
        expect(T.formatYmd('2026-12-31')).toBe('31 Dec 2026');
    });
});
