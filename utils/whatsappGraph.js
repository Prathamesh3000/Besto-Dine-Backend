'use strict';

/**
 * Minimal client for the WhatsApp Business Cloud API (Meta Graph). Base URL from config
 * (config.followup.whatsappApiBase, env FOLLOWUP_WHATSAPP_API_BASE); tests point it at a local fake server.
 * Global fetch, 10 s timeout. Never logs or returns the access token; error messages come from a fixed table,
 * never from the response body.
 *
 * Every function resolves to { ok: true, ...data } or { ok: false, code, retryable, status, message }.
 * It never throws.
 */
const config = require('../config');

const TIMEOUT_MS = 10 * 1000;

// Graph error code (error.code / error_subcode) -> our code, retryable?
const CODE_MAP = Object.freeze({
    190: ['WHATSAPP_AUTH_FAILED', false], 102: ['WHATSAPP_AUTH_FAILED', false], 10: ['WHATSAPP_AUTH_FAILED', false],
    130429: ['WHATSAPP_RATE_LIMITED', true], 80007: ['WHATSAPP_RATE_LIMITED', true], 4: ['WHATSAPP_RATE_LIMITED', true],
    17: ['WHATSAPP_RATE_LIMITED', true], 32: ['WHATSAPP_RATE_LIMITED', true], 613: ['WHATSAPP_RATE_LIMITED', true],
    131056: ['WHATSAPP_RATE_LIMITED', true], 131048: ['WHATSAPP_RATE_LIMITED', true],
    131026: ['INVALID_RECIPIENT', false], 131021: ['INVALID_RECIPIENT', false], 131030: ['INVALID_RECIPIENT', false],
    131049: ['RECIPIENT_NOT_REACHABLE', false], 131047: ['RECIPIENT_NOT_REACHABLE', false], 131050: ['RECIPIENT_OPTED_OUT', false],
    132001: ['TEMPLATE_NOT_APPROVED', false], 132015: ['TEMPLATE_NOT_APPROVED', false], 132016: ['TEMPLATE_NOT_APPROVED', false],
    132000: ['TEMPLATE_PARAMS_MISMATCH', false], 132005: ['TEMPLATE_PARAMS_MISMATCH', false],
    132007: ['TEMPLATE_PARAMS_MISMATCH', false], 132012: ['TEMPLATE_PARAMS_MISMATCH', false],
    131000: ['WHATSAPP_UNAVAILABLE', true], 131008: ['WHATSAPP_REJECTED', false], 131009: ['WHATSAPP_REJECTED', false],
    131016: ['WHATSAPP_UNAVAILABLE', true], 131042: ['WHATSAPP_REJECTED', false], 131053: ['WHATSAPP_REJECTED', false],
});

const MESSAGES = Object.freeze({
    WHATSAPP_AUTH_FAILED: 'Meta rejected the access token',
    WHATSAPP_RATE_LIMITED: 'WhatsApp is rate limiting this account',
    INVALID_RECIPIENT: 'WhatsApp does not accept this number',
    RECIPIENT_NOT_REACHABLE: 'WhatsApp could not deliver to this number',
    RECIPIENT_OPTED_OUT: 'The customer opted out of WhatsApp messages',
    TEMPLATE_NOT_APPROVED: 'The message template is not approved on WhatsApp',
    TEMPLATE_PARAMS_MISMATCH: 'The message template does not match its variables',
    WHATSAPP_UNAVAILABLE: 'WhatsApp is temporarily unavailable',
    WHATSAPP_REJECTED: 'WhatsApp rejected the request',
    WHATSAPP_NETWORK: 'Could not reach WhatsApp',
    WHATSAPP_INVALID: 'WhatsApp does not recognise these ids',
});

/** Map an HTTP status and parsed Graph error to { code, retryable }. */
function classify(httpStatus, graphError) {
    const gc = graphError && Number(graphError.code);
    const sub = graphError && Number(graphError.error_subcode);
    const hit = CODE_MAP[sub] || CODE_MAP[gc];
    if (hit) return { code: hit[0], retryable: hit[1] };
    if (httpStatus === 401) return { code: 'WHATSAPP_AUTH_FAILED', retryable: false };
    if (httpStatus === 429) return { code: 'WHATSAPP_RATE_LIMITED', retryable: true };
    if (httpStatus >= 500) return { code: 'WHATSAPP_UNAVAILABLE', retryable: true };
    if (httpStatus === 404 || (httpStatus === 400 && gc === 100)) return { code: 'WHATSAPP_INVALID', retryable: false };
    return { code: 'WHATSAPP_REJECTED', retryable: false };
}

const fail = (httpStatus, graphError) => {
    const { code, retryable } = classify(httpStatus, graphError);
    return { ok: false, code, retryable, status: httpStatus, message: MESSAGES[code] };
};

async function call(method, path, { token, body, query } = {}) {
    const base = String(config.followup.whatsappApiBase || '').replace(/\/+$/, '');
    const qs = query ? `?${new URLSearchParams(query).toString()}` : '';
    try {
        const res = await fetch(`${base}/${path}${qs}`, {
            method,
            headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        let json = null;
        try { json = await res.json(); } catch (_e) { json = null; }
        if (!res.ok) return fail(res.status, json && json.error);
        if (json && json.error) return fail(res.status, json.error);
        return { ok: true, status: res.status, json: json || {} };
    } catch (_e) {
        return { ok: false, code: 'WHATSAPP_NETWORK', retryable: true, status: 0, message: MESSAGES.WHATSAPP_NETWORK };
    }
}

const idOk = (v) => typeof v === 'string' && /^[0-9]{5,30}$/.test(v);

/** { ok, displayPhoneNumber, verifiedName, qualityRating } */
async function getPhoneNumber({ phoneNumberId, accessToken }) {
    if (!idOk(phoneNumberId)) return { ok: false, code: 'WHATSAPP_INVALID', retryable: false, status: 400, message: MESSAGES.WHATSAPP_INVALID };
    const r = await call('GET', encodeURIComponent(phoneNumberId), { token: accessToken, query: { fields: 'display_phone_number,verified_name,quality_rating' } });
    if (!r.ok) return r;
    return {
        ok: true, displayPhoneNumber: String(r.json.display_phone_number || ''), verifiedName: String(r.json.verified_name || ''),
        qualityRating: String(r.json.quality_rating || ''),
    };
}

/** Send an approved template with positional body parameters. { ok, providerMessageId } */
async function sendTemplate({ phoneNumberId, accessToken, to, name, language = 'en', params = [] }) {
    const parameters = params.map((p) => ({ type: 'text', text: String(p) }));
    const r = await call('POST', `${encodeURIComponent(phoneNumberId)}/messages`, {
        token: accessToken,
        body: {
            messaging_product: 'whatsapp', recipient_type: 'individual', to: String(to).replace(/\D/g, ''), type: 'template',
            template: { name, language: { code: language }, ...(parameters.length ? { components: [{ type: 'body', parameters }] } : {}) },
        },
    });
    if (!r.ok) return r;
    const id = r.json.messages && r.json.messages[0] && r.json.messages[0].id;
    if (!id) return { ok: false, code: 'WHATSAPP_UNAVAILABLE', retryable: true, status: r.status, message: MESSAGES.WHATSAPP_UNAVAILABLE };
    return { ok: true, providerMessageId: String(id) };
}

const metaStatus = (s) => {
    const v = String(s || '').toUpperCase();
    if (v === 'APPROVED') return 'approved';
    if (v === 'REJECTED') return 'rejected';
    if (v === 'PAUSED' || v === 'DISABLED') return 'paused';
    return 'pending';
};

/** Create a MARKETING template. body uses {{1}}..; examples are the sample values. { ok, metaId, metaStatus } */
async function submitTemplate({ wabaId, accessToken, name, language = 'en', body, examples = [] }) {
    const component = { type: 'BODY', text: body, ...(examples.length ? { example: { body_text: [examples.map(String)] } } : {}) };
    const r = await call('POST', `${encodeURIComponent(wabaId)}/message_templates`, {
        token: accessToken, body: { name, language, category: 'MARKETING', components: [component] },
    });
    if (!r.ok) return r;
    return { ok: true, metaId: String(r.json.id || ''), metaStatus: metaStatus(r.json.status || 'PENDING') };
}

/** All templates of the account: [{ name, language, metaStatus, metaId, reason }] */
async function listTemplates({ wabaId, accessToken }) {
    const out = [];
    let query = { fields: 'name,language,status,id,rejected_reason', limit: '100' };
    for (let page = 0; page < 20; page += 1) {
        const r = await call('GET', `${encodeURIComponent(wabaId)}/message_templates`, { token: accessToken, query });
        if (!r.ok) return r;
        for (const t of (Array.isArray(r.json.data) ? r.json.data : [])) {
            out.push({
                name: String(t.name || ''), language: String(t.language || ''), metaStatus: metaStatus(t.status), metaId: String(t.id || ''),
                reason: t.rejected_reason && t.rejected_reason !== 'NONE' ? String(t.rejected_reason).slice(0, 200) : '',
            });
        }
        const after = r.json.paging && r.json.paging.cursors && r.json.paging.cursors.after;
        if (!r.json.paging || !r.json.paging.next || !after) break;
        query = { ...query, after: String(after) };
    }
    return { ok: true, templates: out };
}

module.exports = { classify, getPhoneNumber, sendTemplate, submitTemplate, listTemplates, TIMEOUT_MS };
