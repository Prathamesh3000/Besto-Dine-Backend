/**
 * Customer Follow-up slice 4 (no database): encryption of a restaurant's WhatsApp credentials at rest, the
 * Graph error classification, and the template placeholder helpers.
 */
const path = require('path');

const BACKEND = path.join(__dirname, '..');
const T = require(path.join(BACKEND, 'utils/followupTemplates'));

// config/index.js is frozen and reads the environment once, so each variant loads a fresh copy of the modules.
function load(env) {
    let mods;
    const saved = {};
    for (const k of Object.keys(env)) saved[k] = process.env[k];
    Object.assign(process.env, env);
    jest.isolateModules(() => {
        mods = { crypt: require(path.join(BACKEND, 'utils/followupCrypto')), graph: require(path.join(BACKEND, 'utils/whatsappGraph')) };
    });
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    return mods;
}
const withKey = (key) => load({ FOLLOWUP_CREDENTIALS_KEY: key, NODE_ENV: 'test' }).crypt;
const crypt = withKey('');
const graph = load({ FOLLOWUP_WHATSAPP_API_BASE: 'http://127.0.0.1:1/v21.0' }).graph;
const savedEnv = process.env.NODE_ENV;
afterEach(() => { process.env.NODE_ENV = savedEnv; });

describe('followupCrypto', () => {
    test('round trip; a random IV per value; versioned payload', () => {
        const a = crypt.encrypt('EAAG-secret-token');
        const b = crypt.encrypt('EAAG-secret-token');
        expect(a).not.toBe(b);
        expect(a.startsWith('v1.')).toBe(true);
        expect(a).not.toContain('EAAG');
        expect(crypt.decrypt(a)).toBe('EAAG-secret-token');
        expect(crypt.decrypt(crypt.encrypt('ünï ✓'))).toBe('ünï ✓');
    });

    test('tampering with any part is detected', () => {
        const [v, iv, tag, ct] = crypt.encrypt('hello-token').split('.');
        const flip = (s) => `${s.slice(0, -2)}${s.endsWith('AA') ? 'BB' : 'AA'}`;
        for (const bad of [`${v}.${flip(iv)}.${tag}.${ct}`, `${v}.${iv}.${flip(tag)}.${ct}`, `${v}.${iv}.${tag}.${flip(ct)}`, `v2.${iv}.${tag}.${ct}`, `${v}.${iv}.${tag}`, '', 'garbage', null]) {
            expect(() => crypt.decrypt(bad)).toThrow(expect.objectContaining({ code: 'CREDENTIALS_UNREADABLE' }));
        }
    });

    test('a different key cannot read it; 64-hex and free-text keys both work', () => {
        const a = withKey('a'.repeat(64));
        const x = a.encrypt('tok');
        expect(a.decrypt(x)).toBe('tok');
        expect(() => withKey('b'.repeat(64)).decrypt(x)).toThrow(expect.objectContaining({ code: 'CREDENTIALS_UNREADABLE' }));
        expect(() => withKey('any passphrase at all').decrypt(x)).toThrow(expect.objectContaining({ code: 'CREDENTIALS_UNREADABLE' }));
        const p = withKey('any passphrase at all');
        expect(p.decrypt(p.encrypt('tok2'))).toBe('tok2');
    });

    test('outside production the JWT_SECRET fallback works with no key', () => {
        process.env.NODE_ENV = 'test';
        expect(crypt.isConfigured()).toBe(true);
        expect(crypt.decrypt(crypt.encrypt('dev'))).toBe('dev');
    });

    test('production without a key: 503 FOLLOWUP_NOT_CONFIGURED, nothing is encrypted or decrypted', () => {
        const good = crypt.encrypt('tok');
        process.env.NODE_ENV = 'production';
        expect(crypt.isConfigured()).toBe(false);
        expect(() => crypt.encrypt('x')).toThrow(expect.objectContaining({ code: 'FOLLOWUP_NOT_CONFIGURED', status: 503 }));
        expect(() => crypt.decrypt(good)).toThrow(expect.objectContaining({ code: 'FOLLOWUP_NOT_CONFIGURED', status: 503 }));
        // with a key it works again in production
        const keyed = withKey('prod-key-1');
        process.env.NODE_ENV = 'production';
        expect(keyed.isConfigured()).toBe(true);
    });
});

describe('Graph error classification', () => {
    const c = (status, code, sub) => graph.classify(status, { code, error_subcode: sub });
    test.each([
        [401, 190, 'WHATSAPP_AUTH_FAILED', false], [401, undefined, 'WHATSAPP_AUTH_FAILED', false], [400, 190, 'WHATSAPP_AUTH_FAILED', false],
        [429, 130429, 'WHATSAPP_RATE_LIMITED', true], [429, undefined, 'WHATSAPP_RATE_LIMITED', true], [400, 80007, 'WHATSAPP_RATE_LIMITED', true],
        [400, 131026, 'INVALID_RECIPIENT', false], [400, 131030, 'INVALID_RECIPIENT', false],
        [400, 132001, 'TEMPLATE_NOT_APPROVED', false], [400, 132015, 'TEMPLATE_NOT_APPROVED', false],
        [400, 132000, 'TEMPLATE_PARAMS_MISMATCH', false],
        [500, undefined, 'WHATSAPP_UNAVAILABLE', true], [503, 2, 'WHATSAPP_UNAVAILABLE', true], [400, 131000, 'WHATSAPP_UNAVAILABLE', true],
        [400, 100, 'WHATSAPP_INVALID', false], [403, 999999, 'WHATSAPP_REJECTED', false],
    ])('HTTP %s code %s -> %s (retryable %s)', (status, code, want, retryable) => {
        expect(c(status, code)).toEqual({ code: want, retryable });
    });
    test('a missing error body still classifies by HTTP status', () => {
        expect(graph.classify(502, null)).toEqual({ code: 'WHATSAPP_UNAVAILABLE', retryable: true });
        expect(graph.classify(401, undefined).code).toBe('WHATSAPP_AUTH_FAILED');
    });
    test('an unreachable server is retryable and the message never carries the token', async () => {
        const r = await graph.getPhoneNumber({ phoneNumberId: '12345678', accessToken: 'SECRET-TOKEN-XYZ' });
        expect(r).toMatchObject({ ok: false, code: 'WHATSAPP_NETWORK', retryable: true });
        expect(JSON.stringify(r)).not.toContain('SECRET-TOKEN-XYZ');

    });
});

describe('templates: {review_link}, positional variables', () => {
    test('review_link is allowed, rendered and validated', () => {
        expect(T.ALLOWED_PLACEHOLDERS).toContain('review_link');
        expect(T.validateTemplateBody('Hi {name}, code {code}, review {review_link}. Reply STOP to opt out.')).toBe('');
        expect(T.validateTemplateBody('Hi {name}, code {code}, {nope}. Reply STOP')).toMatch(/Unknown placeholder/);
        expect(T.renderTemplate('go {review_link}', { review_link: 'https://x.test/r' })).toBe('go https://x.test/r');
        for (const [key, body] of Object.entries(T.DEFAULT_TEMPLATES)) expect(T.validateTemplateBody(body, key)).toBe('');
    });
    test('positional order follows first appearance and repeats reuse the number', () => {
        const r = T.toPositional('Hi {name}! {restaurant}: {offer}. Code {code}, till {valid_till}. {name} STOP {review_link}');
        expect(r.order).toEqual(['name', 'restaurant', 'offer', 'code', 'valid_till', 'review_link']);
        expect(r.text).toBe('Hi {{1}}! {{2}}: {{3}}. Code {{4}}, till {{5}}. {{1}} STOP {{6}}');
    });
});
