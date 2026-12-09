/**
 * Customer Follow-up slice 2 (no database): the messaging provider layer. The mock provider's rules, the
 * sms NOT_INTEGRATED placeholder, the whatsapp provider's no-connection answer, the registry, and the retry backoff table.
 */
const path = require('path');

const BACKEND = path.join(__dirname, '..');
const records = [];
jest.mock('../utils/logger', () => {
    const make = (level) => (...args) => { records.push({ level, args }); };
    return { info: make('info'), warn: make('warn'), error: make('error'), debug: make('debug') };
});
const messaging = require(path.join(BACKEND, 'utils/messaging'));
const mock = require(path.join(BACKEND, 'utils/messaging/mock'));
const { backoffAfter, BACKOFF_MS, MAX_ATTEMPTS } = require(path.join(BACKEND, 'services/followupWorker'));

const send = (to, over = {}) => mock.send({ to, channel: 'mock', template: { key: 'offer', body: 'Hi {name}, code {code}. Reply STOP' }, variables: { name: 'Asha', code: 'ABCD-2345' }, idempotencyKey: `k-${to}-${Math.random()}`, ...over });

beforeEach(() => { records.length = 0; mock._reset(); });

describe('mock provider', () => {
    test('a normal number succeeds: ok, sent, a mock id, 1 cost unit, nothing retryable', async () => {
        const r = await send('+919876543210');
        expect(r).toMatchObject({ ok: true, status: 'sent', retryable: false, errorCode: '', costUnits: 1 });
        expect(r.providerMessageId).toMatch(/^mock_[0-9a-f]{16}$/);
    });

    test('numbers ending 0000 fail retryably, numbers ending 0001 fail permanently (no cost)', async () => {
        expect(await send('+919876540000')).toMatchObject({ ok: false, retryable: true, errorCode: 'MOCK_TEMPORARY_FAILURE', costUnits: 0, providerMessageId: '' });
        expect(await send('+919876540001')).toMatchObject({ ok: false, retryable: false, errorCode: 'MOCK_INVALID_NUMBER', costUnits: 0 });
    });

    test('the idempotency key is honoured: same key, same providerMessageId, one log line saying so; another key is a new id', async () => {
        const a = await send('+919876543210', { idempotencyKey: 'same' });
        const b = await send('+919876543210', { idempotencyKey: 'same' });
        expect(b.providerMessageId).toBe(a.providerMessageId);
        expect(records.map((r) => r.args[1].outcome)).toEqual(['sent', 'duplicate_ignored']);
        const c = await send('+919876543210', { idempotencyKey: 'other' });
        expect(c.providerMessageId).not.toBe(a.providerMessageId);
    });

    test('logs one record per send with the phone MASKED; the raw number, the body and the variables never reach the logger', async () => {
        await send('+919876543210');
        await send('+919876540000');
        await send('+919876540001');
        expect(records).toHaveLength(3);
        for (const r of records) expect(r.args[0]).toBe('followup.mock.send');
        expect(records[0].args[1]).toMatchObject({ provider: 'mock', to: '+91 ******3210', outcome: 'sent', templateKey: 'offer' });
        const all = JSON.stringify(records);
        for (const secret of ['9876543210', '9876540000', '9876540001', 'Asha', 'ABCD-2345', 'Reply STOP', 'k-']) expect(all).not.toContain(secret);
    });

    test('never throws, whatever it is given', async () => {
        for (const bad of [undefined, null, {}, { to: null }, { to: {} }]) {
            const r = await mock.send(bad);
            expect(typeof r.ok).toBe('boolean');
        }
    });

    test('templates are auto-approved', async () => {
        expect(await mock.submitTemplate({ key: 'offer' })).toMatchObject({ ok: true, status: 'approved' });
        expect(await mock.getTemplateStatus('x')).toEqual({ status: 'approved' });
        expect(mock.capabilities.needsTemplateApproval).toBe(false);
    });

    test('verifyInbound reads { phone, text } (or a request with a body) and rejects the rest', () => {
        expect(mock.verifyInbound({ phone: '98765 43210', text: 'STOP' })).toEqual({ ok: true, from: '+919876543210', text: 'STOP' });
        expect(mock.verifyInbound({ body: { phone: '+919876543210', text: 'hi' } })).toMatchObject({ ok: true, from: '+919876543210' });
        for (const bad of [null, {}, { phone: '123', text: 'x' }, { phone: '9876543210' }, { phone: 9876543210, text: 'x' }]) expect(mock.verifyInbound(bad)).toEqual({ ok: false });
    });
});

describe('sms is not integrated, whatsapp needs a restaurant connection, and the registry', () => {
    test('sms always fails permanently with NOT_INTEGRATED and never throws', async () => {
        const p = messaging.getProvider('sms');
        expect(await p.send({ to: '+919876543210', channel: 'sms' })).toMatchObject({ ok: false, retryable: false, errorCode: 'NOT_INTEGRATED' });
        expect(p.verifyInbound({ phone: '9876543210', text: 'STOP' })).toEqual({ ok: false });
        expect((await p.submitTemplate({})).ok).toBe(false);
    });

    test('whatsapp without a restaurant fails permanently (WHATSAPP_NOT_READY) and never throws; it no longer answers NOT_INTEGRATED', async () => {
        const p = messaging.getProvider('whatsapp');
        expect(await p.send({ to: '+919876543210', channel: 'whatsapp' })).toMatchObject({ ok: false, retryable: false, errorCode: 'WHATSAPP_NOT_READY', costUnits: 0 });
        expect(await p.send()).toMatchObject({ ok: false, retryable: false });
        expect(p.verifyInbound({ phone: '9876543210', text: 'STOP' })).toEqual({ ok: false });
        expect(p.capabilities.needsTemplateApproval).toBe(true);
    });

    test('mode picks the provider: whatsapp_link has none (the owner taps a link), mock is in-process', () => {
        expect(messaging.forMode('whatsapp_link')).toBeNull();
        expect(messaging.forMode('mock')).toBe(mock);
        expect(messaging.getProvider('nope')).toBeNull();
        expect(messaging.PROVIDER_CHANNELS).toEqual(['mock', 'whatsapp', 'sms']);
        expect(messaging.MODES).toEqual(['whatsapp_link', 'mock', 'whatsapp']);
        expect(messaging.forMode('whatsapp')).toBe(messaging.getProvider('whatsapp'));
    });
});

describe('retry backoff', () => {
    test('1m, 5m, 30m, 2h, 6h table; 5 attempts then give up', () => {
        expect(BACKOFF_MS).toEqual([60000, 300000, 1800000, 7200000, 21600000]);
        expect(MAX_ATTEMPTS).toBe(5);
        expect([1, 2, 3, 4].map(backoffAfter)).toEqual([60000, 300000, 1800000, 7200000]);
        expect(backoffAfter(5)).toBeNull();
        expect(backoffAfter(9)).toBeNull();
    });
});
