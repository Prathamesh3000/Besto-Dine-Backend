'use strict';

/**
 * Message templates for Customer Follow-up. Allowed placeholders, nothing else:
 *   {name} {offer} {code} {valid_till} {restaurant} {review_link}
 * A template must contain {code} and an opt-out line mentioning STOP. The body is rendered when the owner
 * opens the wa.me link; it is never stored in the send log.
 */
const ALLOWED_PLACEHOLDERS = ['name', 'offer', 'code', 'valid_till', 'restaurant', 'review_link'];
// Automation templates (services/followupAutomation.js). first_visit sends no offer, so its template needs no {code}.
const NO_CODE_KEYS = Object.freeze(['automation_first_visit']);
const PLACEHOLDER_RE = new RegExp(`\\{(${ALLOWED_PLACEHOLDERS.join('|')})\\}`, 'g');

const DEFAULT_TEMPLATES = Object.freeze({
    offer: 'Hi {name}! {restaurant} has a treat for you: {offer}. Show code {code} at the counter before {valid_till}. Reply STOP to opt out.',
    reminder: 'Hi {name}, a reminder from {restaurant}: your offer "{offer}" is still waiting. Code {code}, valid till {valid_till}. Reply STOP to opt out.',
    automation_birthday: 'Happy birthday {name}! {restaurant} has a gift for you: {offer}. Show code {code} at the counter before {valid_till}. Reply STOP to opt out.',
    automation_anniversary: 'Happy anniversary {name}! {restaurant} would love to celebrate with you: {offer}. Show code {code} at the counter before {valid_till}. Reply STOP to opt out.',
    automation_inactive: 'Hi {name}, we have missed you at {restaurant}! Come back and enjoy {offer}. Show code {code} at the counter before {valid_till}. Reply STOP to opt out.',
    automation_code_expiry: 'Hi {name}, your offer "{offer}" from {restaurant} ends on {valid_till}. Code {code}. Reply STOP to opt out.',
    automation_first_visit: 'Hi {name}, thank you for dining at {restaurant}! We would love to hear how it went: {review_link}. Reply STOP to opt out.',
});

/** '' when valid, otherwise a human-readable problem. */
function validateTemplateBody(body, key) {
    if (typeof body !== 'string' || !body.trim()) return 'The message cannot be empty';
    if (body.length > 1000) return 'The message is too long (1000 characters at most)';
    const found = [...body.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]);
    const bad = found.filter((p) => !ALLOWED_PLACEHOLDERS.includes(p));
    if (bad.length) return `Unknown placeholder {${bad[0]}}. Allowed: ${ALLOWED_PLACEHOLDERS.map((p) => `{${p}}`).join(' ')}`;
    if (/[{}]/.test(body.replace(PLACEHOLDER_RE, ''))) return 'Stray { or } in the message';
    if (!found.includes('code') && !NO_CODE_KEYS.includes(key)) return 'The message must include {code}';
    if (!/\bSTOP\b/i.test(body)) return 'The message must tell customers they can reply STOP to opt out';
    return '';
}

/** Replace the allowed placeholders. Unknown ones are left untouched (validate first). */
function renderTemplate(body, vars) {
    return String(body).replace(PLACEHOLDER_RE, (_, k) => (vars[k] === undefined || vars[k] === null ? '' : String(vars[k])));
}

/** Placeholders of a body in order of first appearance, e.g. ['name', 'offer', 'code']. Meta's {{1}}, {{2}} follow this order. */
function placeholderOrder(body) {
    const seen = [];
    for (const m of String(body).matchAll(PLACEHOLDER_RE)) if (!seen.includes(m[1])) seen.push(m[1]);
    return seen;
}

/** The body with {name} -> {{1}} etc. (order of first appearance) plus the order list. */
function toPositional(body) {
    const order = placeholderOrder(body);
    const text = String(body).replace(PLACEHOLDER_RE, (_, k) => `{{${order.indexOf(k) + 1}}}`);
    return { text, order };
}

/** wa.me link with the message prefilled. phoneKey is '+91XXXXXXXXXX'. */
function buildWaLink(phoneKey, text) {
    const digits = String(phoneKey || '').replace(/\D/g, '');
    return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

/** '2026-12-31' -> '31 Dec 2026' */
function formatYmd(ymd) {
    const [y, m, d] = String(ymd).split('-').map(Number);
    if (!y) return String(ymd || '');
    return `${d} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${y}`;
}

module.exports = { ALLOWED_PLACEHOLDERS, NO_CODE_KEYS, DEFAULT_TEMPLATES, validateTemplateBody, renderTemplate, placeholderOrder, toPositional, buildWaLink, formatYmd };
