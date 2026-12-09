/** Pure date math and template rules of the follow-up automations (no database). */
const d = require('../utils/followupAutomationDates');
const { validateTemplateBody, renderTemplate, DEFAULT_TEMPLATES, ALLOWED_PLACEHOLDERS } = require('../utils/followupTemplates');

describe('occasion dates', () => {
    test('leap years', () => {
        expect([2024, 2028, 2000, 1900, 2027].map(d.isLeap)).toEqual([true, true, true, false, false]);
    });
    test('the occasion date is today + daysBefore, across month and year ends', () => {
        expect(d.occasionDate('2026-12-30', 0)).toBe('2026-12-30');
        expect(d.occasionDate('2026-12-30', 3)).toBe('2027-01-02');
        expect(d.occasionDate('2027-02-27', 2)).toBe('2027-03-01');
        expect(d.occasionDate('2028-02-27', 2)).toBe('2028-02-29');
    });
    test('matches the same month and day', () => {
        expect(d.matchesOccasion(3, 14, '2026-03-14')).toBe(true);
        expect(d.matchesOccasion(3, 14, '2026-03-15')).toBe(false);
        expect(d.matchesOccasion(3, 14, '2026-04-14')).toBe(false);
    });
    test('29 Feb is celebrated on 28 Feb in a non-leap year, and only on 29 Feb in a leap year', () => {
        expect(d.matchesOccasion(2, 29, '2027-02-28')).toBe(true);
        expect(d.matchesOccasion(2, 29, '2027-03-01')).toBe(false);
        expect(d.matchesOccasion(2, 29, '2028-02-28')).toBe(false);
        expect(d.matchesOccasion(2, 29, '2028-02-29')).toBe(true);
        expect(d.matchesOccasion(2, 28, '2027-02-28')).toBe(true);
    });
    test('the Mongo filter follows the same rule', () => {
        expect(d.occasionFilter('birthday', '2027-02-28')).toEqual({ $or: [{ birthdayMonth: 2, birthdayDay: 28 }, { birthdayMonth: 2, birthdayDay: 29 }] });
        expect(d.occasionFilter('birthday', '2028-02-28')).toEqual({ birthdayMonth: 2, birthdayDay: 28 });
        expect(d.occasionFilter('anniversary', '2026-12-25')).toEqual({ anniversaryMonth: 12, anniversaryDay: 25 });
    });
    test('the period of an occasion is the year it falls in (a 1 Jan birthday sent on 30 Dec belongs to the new year)', () => {
        expect(d.occasionYear(d.occasionDate('2026-12-30', 3))).toBe('2027');
    });
});

describe('inactive cooldown', () => {
    test('days between and the bucket', () => {
        expect(d.daysBetween('2026-01-01', '2026-03-02')).toBe(60);
        expect(d.daysBetween('2026-03-02', '2026-01-01')).toBe(-60);
        expect(d.cooldownBucket('2026-06-01', 90)).toBe(d.cooldownBucket('2026-06-01', 90));
        expect(d.cooldownBucket('2026-06-01', 90)).not.toBe(d.cooldownBucket('2026-09-15', 90));
    });
});

describe('automation templates', () => {
    const keys = ['automation_birthday', 'automation_anniversary', 'automation_inactive', 'automation_code_expiry', 'automation_first_visit'];
    test('every built-in default is valid for its own key, has STOP, uses allowed placeholders only', () => {
        for (const k of keys) {
            expect(DEFAULT_TEMPLATES[k]).toBeTruthy();
            expect(validateTemplateBody(DEFAULT_TEMPLATES[k], k)).toBe('');
            expect(DEFAULT_TEMPLATES[k]).toMatch(/\bSTOP\b/);
        }
        for (const k of keys.filter((x) => x !== 'automation_first_visit')) expect(DEFAULT_TEMPLATES[k]).toContain('{code}');
        expect(DEFAULT_TEMPLATES.automation_first_visit).not.toContain('{code}');
        expect(DEFAULT_TEMPLATES.automation_first_visit).toContain('{review_link}');
    });
    test('{code} stays mandatory everywhere except first_visit', () => {
        const noCode = 'Hi {name}, thanks from {restaurant}. Reply STOP to opt out.';
        expect(validateTemplateBody(noCode)).toMatch(/\{code\}/);
        for (const k of ['offer', 'reminder', 'automation_birthday', 'automation_anniversary', 'automation_inactive', 'automation_code_expiry']) {
            expect(validateTemplateBody(noCode, k)).toMatch(/\{code\}/);
        }
        expect(validateTemplateBody(noCode, 'automation_first_visit')).toBe('');
    });
    test('STOP and placeholders are still checked for first_visit', () => {
        expect(validateTemplateBody('Thanks {name}, review us {review_link}', 'automation_first_visit')).toMatch(/STOP/);
        expect(validateTemplateBody('Thanks {name} {bogus}. STOP', 'automation_first_visit')).toMatch(/Unknown placeholder/);
        expect(ALLOWED_PLACEHOLDERS).toContain('review_link');
    });
    test('{review_link} is rendered', () => {
        expect(renderTemplate('go {review_link} now', { review_link: 'https://g.page/r/abc' })).toBe('go https://g.page/r/abc now');
    });
});
