'use strict';

/**
 * Message templates for Customer Follow-up. Allowed placeholders, nothing else:
 *   {name} {offer} {code} {valid_till} {restaurant}
 * A template must contain {code} and an opt-out line mentioning STOP. The body is rendered when the owner
 * opens the wa.me link; it is never stored in the send log.
 */
const ALLOWED_PLACEHOLDERS = ['name', 'offer', 'code', 'valid_till', 'restaurant'];

const DEFAULT_TEMPLATES = Object.freeze({
    offer: 'Hi {name}! {restaurant} has a treat for you: {offer}. Show code {code} at the counter before {valid_till}. Reply STOP to opt out.',
    reminder: 'Hi {name}, a reminder from {restaurant}: your offer "{offer}" is still waiting. Code {code}, valid till {valid_till}. Reply STOP to opt out.',
});

/** '' when valid, otherwise a human-readable problem. */
function validateTemplateBody(body) {
    if (typeof body !== 'string' || !body.trim()) return 'The message cannot be empty';
    if (body.length > 1000) return 'The message is too long (1000 characters at most)';
    const found = [...body.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]);
    const bad = found.filter((p) => !ALLOWED_PLACEHOLDERS.includes(p));
    if (bad.length) return `Unknown placeholder {${bad[0]}}. Allowed: ${ALLOWED_PLACEHOLDERS.map((p) => `{${p}}`).join(' ')}`;
    if (/[{}]/.test(body.replace(/\{(name|offer|code|valid_till|restaurant)\}/g, ''))) return 'Stray { or } in the message';
    if (!found.includes('code')) return 'The message must include {code}';
    if (!/\bSTOP\b/i.test(body)) return 'The message must tell customers they can reply STOP to opt out';
    return '';
}

/** Replace the allowed placeholders. Unknown ones are left untouched (validate first). */
function renderTemplate(body, vars) {
    return String(body).replace(/\{(name|offer|code|valid_till|restaurant)\}/g, (_, k) => (vars[k] === undefined || vars[k] === null ? '' : String(vars[k])));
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

module.exports = { ALLOWED_PLACEHOLDERS, DEFAULT_TEMPLATES, validateTemplateBody, renderTemplate, buildWaLink, formatYmd };
