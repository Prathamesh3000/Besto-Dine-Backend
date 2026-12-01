/** Customer Follow-up slice 1b: pure offer/config validation and state computation (services/followupSettings). */
const S = require('../services/followupSettings');

const base = { title: 'Free dessert', validFrom: '2026-12-01', validTo: '2026-12-31' };
const err = (fn) => { try { fn(); } catch (e) { return e; } return null; };

describe('offerState', () => {
    const o = (status, validFrom = '2026-12-10', validTo = '2026-12-20') => ({ status, validFrom, validTo });
    test('stored statuses win', () => {
        for (const s of ['draft', 'paused', 'archived']) expect(S.offerState(o(s), '2026-12-15')).toBe(s);
    });
    test('active: upcoming / live / expired, inclusive on both ends', () => {
        expect(S.offerState(o('active'), '2026-12-09')).toBe('upcoming');
        expect(S.offerState(o('active'), '2026-12-10')).toBe('live');
        expect(S.offerState(o('active'), '2026-12-20')).toBe('live');
        expect(S.offerState(o('active'), '2026-12-21')).toBe('expired');
    });
    test('isOfferLive needs active and inside the window', () => {
        expect(S.isOfferLive(o('active'), '2026-12-20')).toBe(true);
        expect(S.isOfferLive(o('paused'), '2026-12-15')).toBe(false);
        expect(S.isOfferLive(o('active'), '2026-12-21')).toBe(false);
    });
});

describe('parseOfferInput', () => {
    const today = '2026-12-05';
    test('accepts a minimal body and ignores unknown keys', () => {
        const out = S.parseOfferInput({ ...base, restaurant: 'x', createdBy: 'y', status: 'archived', foo: 1 }, { today });
        expect(out).toEqual(base);
    });
    test.each([
        [{ ...base, title: '' }],
        [{ ...base, title: { $ne: null } }],
        [{ ...base, title: 'x'.repeat(121) }],
        [{ ...base, validFrom: '2026-02-31' }],
        [{ ...base, validTo: '2026/12/31' }],
        [{ ...base, validFrom: '2026-12-31', validTo: '2026-12-01' }],
        [{ ...base, validFrom: '2026-11-01', validTo: '2026-12-04' }],
        [{ ...base, occasion: 'party' }],
        [{ ...base, terms: { minGuests: 501 } }],
        [{ ...base, terms: { minGuests: -1 } }],
        [{ ...base, terms: { minGuests: 2.5 } }],
        [{ ...base, terms: { minGuests: '2' } }],
        [{ ...base, terms: { daysOfWeek: [1, 1] } }],
        [{ ...base, terms: { daysOfWeek: [7] } }],
        [{ ...base, terms: { daysOfWeek: [-1] } }],
        [{ ...base, terms: { daysOfWeek: 'mon' } }],
        [{ ...base, terms: 'x' }],
        [{ ...base, terms: { note: 'n'.repeat(501) } }],
    ])('rejects %j', (body) => {
        expect(err(() => S.parseOfferInput(body, { today })).code).toBe('OFFER_INVALID');
    });
    test('missing required fields on create', () => {
        expect(err(() => S.parseOfferInput({ validFrom: base.validFrom, validTo: base.validTo }, { today })).code).toBe('OFFER_INVALID');
        expect(err(() => S.parseOfferInput({ title: 't', validTo: base.validTo }, { today })).code).toBe('OFFER_INVALID');
    });
    test('update: omitted fields come from the existing offer; reversed merged range rejected', () => {
        const existing = { ...base, validFrom: '2026-12-01', validTo: '2026-12-31' };
        expect(S.parseOfferInput({ title: 'New' }, { today, existing })).toEqual({ title: 'New' });
        expect(err(() => S.parseOfferInput({ validFrom: '2027-01-05' }, { today, existing })).code).toBe('OFFER_INVALID');
    });
    test('update: an already-expired offer may keep its dates, but validTo cannot be moved into the past', () => {
        const existing = { ...base, validFrom: '2026-11-01', validTo: '2026-11-30' };
        expect(S.parseOfferInput({ title: 'Edited' }, { today, existing })).toEqual({ title: 'Edited' });
        expect(err(() => S.parseOfferInput({ validTo: '2026-12-01' }, { today, existing })).code).toBe('OFFER_INVALID');
        expect(S.parseOfferInput({ validTo: '2026-12-05' }, { today, existing })).toEqual({ validTo: '2026-12-05' });
    });
    test('terms are flattened to dotted keys with sorted days', () => {
        const out = S.parseOfferInput({ ...base, terms: { minGuests: 2, daysOfWeek: [6, 0], note: ' n ' } }, { today });
        expect(out).toMatchObject({ 'terms.minGuests': 2, 'terms.daysOfWeek': [0, 6], 'terms.note': 'n' });
    });
});

describe('parseNewStatus / parseConfigInput', () => {
    test('status', () => {
        expect(S.parseNewStatus(undefined)).toBe('draft');
        expect(S.parseNewStatus('active')).toBe('active');
        expect(err(() => S.parseNewStatus('archived')).code).toBe('OFFER_INVALID');
    });
    const cur = { quietStart: '09:00', quietEnd: '21:00' };
    test('config ranges and window', () => {
        expect(S.parseConfigInput({ quietStart: '10:00', dailyCap: 50 }, cur)).toEqual({ quietStart: '10:00', dailyCap: 50 });
        for (const b of [{ dailyCap: 0 }, { dailyCap: 5001 }, { perContactPerDay: 4 }, { perContactPerMonth: 11 }, { maxReminders: 3 }, { maxReminders: 1.5 }, { dailyCap: '5' },
            { quietStart: '08:00' }, { quietEnd: '22:00' }, { quietStart: '15:00', quietEnd: '14:00' }, { quietStart: 'x' }, { quietStart: 900 }]) {
            expect(err(() => S.parseConfigInput(b, cur)).code).toBe('CONFIG_INVALID');
        }
    });
    test('a lone quietEnd is checked against the current start', () => {
        expect(err(() => S.parseConfigInput({ quietEnd: '09:30' }, { quietStart: '10:00', quietEnd: '21:00' })).code).toBe('CONFIG_INVALID');
    });
});
