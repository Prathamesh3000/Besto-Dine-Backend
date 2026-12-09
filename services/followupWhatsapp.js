'use strict';

/**
 * A restaurant's OWN WhatsApp Business Cloud API connection (Customer Follow-up, slice 4).
 * Credentials are encrypted at rest (utils/followupCrypto.js) and never returned or logged: the API shows
 * `tokenLast4` only. Every query carries a literal `restaurant` key and runs inside the caller's tenant scope.
 *
 *   getConnection(rid)                 -> lean doc without secrets, or null
 *   credentialsFor(rid)                -> { phoneNumberId, wabaId, accessToken, appSecret } | null  (decrypted, server only)
 *   connectionJson(conn, req)          -> the API shape (see docs / contract)
 *   saveConnection(rid, body, userId)  -> verifies against Graph, then stores
 *   verifyConnection(rid)              -> re-checks and stores the result
 *   removeConnection(rid)              -> wipes the secrets, mode back to wa.me
 *   readiness(rid, keys)               -> { ready, missing: [plain words] }
 *   submitTemplate / syncTemplates     -> Meta template registration
 *   resolveHook(token)                 -> the connection (with secrets) for the public webhook
 */
const crypto = require('crypto');
const WhatsappConnection = require('../models/whatsappConnection');
const MessageTemplate = require('../models/messageTemplate');
const FollowupConfig = require('../models/followupConfig');
const config = require('../config');
const crypt = require('../utils/followupCrypto');
const graph = require('../utils/whatsappGraph');
const { FollowupError } = require('../utils/followupPhone');
const { DEFAULT_TEMPLATES, toPositional } = require('../utils/followupTemplates');

const ID_RE = /^[0-9]{5,30}$/;
const err = (code, message, status = 400, extra) => { const e = new FollowupError(code, message, status); if (extra) e.extra = extra; return e; };
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const SECRET_FIELDS = '+accessTokenEnc +appSecretEnc +hookToken';

/** Example values Meta needs for each variable of a template. */
const EXAMPLES = Object.freeze({ name: 'Asha', offer: 'Free dessert for two', code: 'ABCD-2345', valid_till: '31 Dec 2026', restaurant: 'Your Restaurant', review_link: 'https://g.page/r/example' });

const getConnection = (rid) => WhatsappConnection.findOne({ restaurant: rid, key: 'main' }).lean();
const getConnectionWithSecrets = (rid) => WhatsappConnection.findOne({ restaurant: rid, key: 'main' }).select(SECRET_FIELDS).lean();

/** Decrypted credentials, or null when there is no connection / it cannot be read. Never throws. */
async function credentialsFor(rid) {
    try {
        const c = await getConnectionWithSecrets(rid);
        if (!c || !c.accessTokenEnc) return null;
        return {
            phoneNumberId: c.phoneNumberId, wabaId: c.wabaId, accessToken: crypt.decrypt(c.accessTokenEnc),
            appSecret: c.appSecretEnc ? crypt.decrypt(c.appSecretEnc) : '',
        };
    } catch (_e) {
        return null;
    }
}

const verifyTokenFor = (hookToken) => sha(`${hookToken}:verify`).slice(0, 32);

function publicBase(req) {
    if (config.followup.publicApiUrl) return config.followup.publicApiUrl;
    if (config.backendUrl) return config.backendUrl;
    return req ? `${req.protocol}://${req.get('host')}` : '';
}

/** The GET /whatsapp response body. `conn` needs the hookToken (select it) to include the webhook block. */
function connectionJson(conn, req) {
    const configured = crypt.isConfigured();
    if (!conn) return { success: true, configured, connection: null, webhook: null };
    return {
        success: true, configured,
        connection: {
            phoneNumberId: conn.phoneNumberId, wabaId: conn.wabaId, displayPhoneNumber: conn.displayPhoneNumber || '',
            verifiedName: conn.verifiedName || '', qualityRating: conn.qualityRating || '', status: conn.status,
            statusMessage: conn.statusMessage || '', lastCheckedAt: conn.lastCheckedAt || null,
            tokenLast4: conn.tokenLast4 || '', appSecretSet: !!conn.appSecretSet,
        },
        webhook: conn.hookToken ? { url: `${publicBase(req)}/api/v1/webhooks/whatsapp/${conn.hookToken}`, verifyToken: verifyTokenFor(conn.hookToken) } : null,
    };
}

/** Load for the API: secrets are read only to derive appSecretSet, tokenLast4 and the webhook url. */
async function loadForJson(rid) {
    const c = await getConnectionWithSecrets(rid);
    if (!c) return null;
    const { accessTokenEnc: _token, appSecretEnc, ...rest } = c;
    return { ...rest, appSecretSet: !!appSecretEnc };
}

const NEEDS_KEY = () => { if (!crypt.isConfigured()) throw err('FOLLOWUP_NOT_CONFIGURED', 'WhatsApp connections are not configured on this server', 503); };

const GRAPH_STATUS = { WHATSAPP_AUTH_FAILED: 422, WHATSAPP_INVALID: 400, WHATSAPP_RATE_LIMITED: 429 };
const graphError = (r) => err(r.code === 'WHATSAPP_NETWORK' || r.retryable ? 'WHATSAPP_UNAVAILABLE' : r.code, r.message, GRAPH_STATUS[r.code] || (r.retryable ? 502 : 422));

/** Validate the PUT body. Returns the clean ids and the optional new secrets. */
function parseConnectionInput(body, existing) {
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const bad = (m) => { throw err('WHATSAPP_INVALID', m, 400); };
    const id = (k, label) => {
        const v = typeof b[k] === 'string' || typeof b[k] === 'number' ? String(b[k]).trim() : '';
        if (!ID_RE.test(v)) bad(`${label} must be the number shown in your Meta WhatsApp settings (digits only)`);
        return v;
    };
    const out = { phoneNumberId: id('phoneNumberId', 'Phone number ID'), wabaId: id('wabaId', 'WhatsApp Business Account ID') };
    const secret = (k, label, max) => {
        if (b[k] === undefined || b[k] === null || b[k] === '') return '';
        if (typeof b[k] !== 'string') bad(`${label} must be text`);
        const v = b[k].trim();
        if (!v) return '';
        if (v.length > max || /\s/.test(v)) bad(`${label} looks wrong`);
        return v;
    };
    out.accessToken = secret('accessToken', 'Access token', 1000);
    out.appSecret = secret('appSecret', 'App secret', 200);
    if (!out.accessToken && !(existing && existing.accessTokenEnc)) bad('The access token is required');
    return out;
}

const randomHook = (rid) => `${String(rid)}-${crypto.randomBytes(32).toString('hex')}`;

async function saveConnection(rid, body, userId) {
    NEEDS_KEY();
    const existing = await getConnectionWithSecrets(rid);
    const input = parseConnectionInput(body, existing);
    let token = input.accessToken;
    if (!token) {
        try { token = crypt.decrypt(existing.accessTokenEnc); } catch (_e) { throw err('WHATSAPP_INVALID', 'The saved access token cannot be read; enter it again', 400); }
    }
    const checked = await graph.getPhoneNumber({ phoneNumberId: input.phoneNumberId, accessToken: token });
    // Nothing is written when the new details do not check out: the working connection (old number) keeps
    // sending. Only "Check again" (verifyConnection) marks a stored connection as broken.
    if (!checked.ok) throw graphError(checked);
    const set = {
        phoneNumberId: input.phoneNumberId, wabaId: input.wabaId, displayPhoneNumber: checked.displayPhoneNumber,
        verifiedName: checked.verifiedName, qualityRating: checked.qualityRating, status: 'connected', statusMessage: '',
        lastCheckedAt: new Date(), updatedBy: userId || null,
    };
    if (input.accessToken) { set.accessTokenEnc = crypt.encrypt(input.accessToken); set.tokenLast4 = input.accessToken.slice(-4); }
    if (input.appSecret) set.appSecretEnc = crypt.encrypt(input.appSecret);
    await WhatsappConnection.findOneAndUpdate(
        { restaurant: rid, key: 'main' },
        { $set: set, $setOnInsert: { hookToken: randomHook(rid) } },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
    // Changing the number inside the SAME business account keeps every approved template (templates belong to the
    // business account, not the number). A different business account means the old registrations do not apply:
    // templates go back to "not submitted" and automatic sending is switched back to WhatsApp links so messages do
    // not silently stall until the new templates are approved.
    const numberChanged = !!existing && existing.phoneNumberId !== input.phoneNumberId;
    const accountChanged = !!existing && existing.wabaId !== input.wabaId;
    let modeReset = false;
    if (accountChanged) {
        await MessageTemplate.updateMany({ restaurant: rid }, { $set: { metaStatus: 'none', metaId: '', metaReason: '' } });
        const cfg = await FollowupConfig.updateOne({ restaurant: rid, key: 'main', mode: 'whatsapp' }, { $set: { mode: 'whatsapp_link', updatedBy: userId || null } });
        modeReset = !!cfg.modifiedCount;
    }
    return {
        before: existing ? { phoneNumberId: existing.phoneNumberId, wabaId: existing.wabaId, status: existing.status } : null,
        after: { phoneNumberId: set.phoneNumberId, wabaId: set.wabaId, status: 'connected' },
        change: { numberChanged, accountChanged, templatesReset: accountChanged, modeReset },
    };
}

/** Re-check the stored connection against Graph; stores the outcome. Returns the stored status. */
async function verifyConnection(rid) {
    NEEDS_KEY();
    const creds = await credentialsFor(rid);
    const conn = await getConnection(rid);
    if (!conn) throw err('NOT_FOUND', 'WhatsApp is not connected', 404);
    const stamp = { lastCheckedAt: new Date() };
    if (!creds) {
        await WhatsappConnection.updateOne({ restaurant: rid, key: 'main' }, { $set: { ...stamp, status: 'error', statusMessage: 'The saved credentials cannot be read; reconnect WhatsApp' } });
        return 'error';
    }
    const r = await graph.getPhoneNumber({ phoneNumberId: creds.phoneNumberId, accessToken: creds.accessToken });
    if (r.ok) {
        await WhatsappConnection.updateOne({ restaurant: rid, key: 'main' }, { $set: { ...stamp, status: 'connected', statusMessage: '', displayPhoneNumber: r.displayPhoneNumber, verifiedName: r.verifiedName, qualityRating: r.qualityRating } });
        return 'connected';
    }
    // a network blip or a 5xx does not prove the connection broke: keep the status, say what happened
    const hard = r.code === 'WHATSAPP_AUTH_FAILED' || r.code === 'WHATSAPP_INVALID';
    await WhatsappConnection.updateOne({ restaurant: rid, key: 'main' }, { $set: { ...stamp, ...(hard ? { status: 'error' } : {}), statusMessage: r.message } });
    return hard ? 'error' : conn.status;
}

/** Wipe the secrets (the whole document) and put the restaurant back on wa.me links. */
async function removeConnection(rid, userId) {
    const del = await WhatsappConnection.deleteOne({ restaurant: rid, key: 'main' });
    const cfg = await FollowupConfig.updateOne({ restaurant: rid, key: 'main', mode: 'whatsapp' }, { $set: { mode: 'whatsapp_link', updatedBy: userId || null } });
    return { removed: !!del.deletedCount, modeReset: !!cfg.modifiedCount };
}

// ---- templates ----
const metaNameOf = (key, version = 1) => `bd_${key}_v${version}`;
const rowFor = (rid, key) => MessageTemplate.findOne({ restaurant: rid, key, channel: 'whatsapp', language: 'en' }).lean();

/** Template keys whose approval a mode switch (and the worker) depends on. Automations add theirs when present. */
async function usedTemplateKeys(rid) {
    const keys = new Set(['offer', 'reminder']);
    try {
        // eslint-disable-next-line global-require
        const auto = require('./followupAutomation');
        if (auto && typeof auto.enabledTemplateKeys === 'function') for (const k of await auto.enabledTemplateKeys(rid)) keys.add(k);
    } catch (_e) { /* automations not installed: only offer and reminder */ }
    return [...keys];
}

/** { ready, missing } for sending through WhatsApp. `keys` defaults to every template in use. */
async function readiness(rid, keys) {
    const missing = [];
    const conn = await getConnection(rid);
    if (!conn) missing.push('WhatsApp is not connected');
    else if (conn.status !== 'connected') missing.push('The WhatsApp connection needs attention (check the access token)');
    const use = keys || await usedTemplateKeys(rid);
    const rows = await MessageTemplate.find({ restaurant: rid, key: { $in: use }, channel: 'whatsapp', language: 'en' }).lean();
    for (const k of use) {
        const row = rows.find((r) => r.key === k);
        const status = row ? row.metaStatus : 'none';
        if (status !== 'approved') missing.push(`The "${k}" message is not approved by WhatsApp yet${status === 'pending' ? ' (waiting for Meta)' : status === 'rejected' ? ' (rejected)' : status === 'paused' ? ' (paused)' : ' (submit it first)'}`);
    }
    return { ready: missing.length === 0, missing };
}

/** Submit a template's current text to Meta. Returns the stored row. */
async function submitTemplate(rid, key) {
    NEEDS_KEY();
    const creds = await credentialsFor(rid);
    const conn = await getConnection(rid);
    if (!conn || !creds) throw err('WHATSAPP_NOT_CONNECTED', 'Connect WhatsApp first', 409);
    const row = await rowFor(rid, key);
    const status = row ? row.metaStatus : 'none';
    if (status === 'pending' || status === 'approved') throw err('TEMPLATE_ALREADY_SUBMITTED', `This message is already ${status === 'pending' ? 'waiting for Meta' : 'approved'}`, 409);
    const body = row ? row.body : DEFAULT_TEMPLATES[key];
    const version = row ? row.metaVersion || 1 : 1;
    // a rejected / paused registration cannot be re-used under the same name
    const nextVersion = row && (status === 'rejected' || status === 'paused') ? version + 1 : version;
    const name = metaNameOf(key, nextVersion);
    const { text, order } = toPositional(body);
    const r = await graph.submitTemplate({ wabaId: creds.wabaId, accessToken: creds.accessToken, name, language: 'en', body: text, examples: order.map((p) => EXAMPLES[p]) });
    if (!r.ok) throw err(r.code === 'WHATSAPP_AUTH_FAILED' ? 'WHATSAPP_AUTH_FAILED' : 'TEMPLATE_SUBMIT_FAILED', r.code === 'WHATSAPP_AUTH_FAILED' ? r.message : 'Meta did not accept the message. Check the text and try again', r.code === 'WHATSAPP_AUTH_FAILED' ? 422 : 502);
    return MessageTemplate.findOneAndUpdate(
        { restaurant: rid, key, channel: 'whatsapp', language: 'en' },
        { $set: { body, metaName: name, metaVersion: nextVersion, metaStatus: r.metaStatus, metaId: r.metaId, metaReason: '' }, $setOnInsert: { category: 'marketing' } },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    ).lean();
}

/** Refresh every submitted template's status from Meta. Returns the number updated. */
async function syncTemplates(rid) {
    NEEDS_KEY();
    const creds = await credentialsFor(rid);
    if (!creds) throw err('WHATSAPP_NOT_CONNECTED', 'Connect WhatsApp first', 409);
    const r = await graph.listTemplates({ wabaId: creds.wabaId, accessToken: creds.accessToken });
    if (!r.ok) throw err(r.code === 'WHATSAPP_AUTH_FAILED' ? 'WHATSAPP_AUTH_FAILED' : 'WHATSAPP_UNAVAILABLE', r.message, r.code === 'WHATSAPP_AUTH_FAILED' ? 422 : 502);
    const rows = await MessageTemplate.find({ restaurant: rid, channel: 'whatsapp', language: 'en', metaName: { $ne: '' } }).lean();
    let n = 0;
    for (const row of rows) {
        const found = r.templates.find((t) => t.name === row.metaName && (!t.language || t.language.startsWith('en')));
        if (!found) continue;
        if (found.metaStatus === row.metaStatus && found.metaId === row.metaId && found.reason === row.metaReason) continue;
        await MessageTemplate.updateOne({ restaurant: rid, _id: row._id }, { $set: { metaStatus: found.metaStatus, metaId: found.metaId, metaReason: found.reason } });
        n += 1;
    }
    return n;
}

// ---- public webhook ----
/** Split `<restaurantId>-<hex>`; null when it cannot be one of ours. */
function parseHook(token) {
    const m = /^([a-f0-9]{24})-([a-f0-9]{64})$/.exec(String(token || ''));
    return m ? { restaurantId: m[1], token: String(token) } : null;
}

/**
 * The connection (with secrets) a webhook token belongs to, or null. MUST run inside runAsTenant(parseHook(token)
 * .restaurantId): the lookup is tenant-scoped, then the full token is compared in constant time, so a guessed
 * restaurant id alone resolves nothing.
 */
async function resolveHook(token) {
    const p = parseHook(token);
    if (!p) return null;
    const c = await getConnectionWithSecrets(p.restaurantId);
    if (!c || !c.hookToken) return null;
    const a = Buffer.from(c.hookToken); const b = Buffer.from(p.token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return { ...c, restaurantId: p.restaurantId };
}

module.exports = {
    EXAMPLES, getConnection, credentialsFor, connectionJson, loadForJson, saveConnection, verifyConnection, removeConnection,
    readiness, usedTemplateKeys, submitTemplate, syncTemplates, resolveHook, parseHook, verifyTokenFor, metaNameOf,
};
