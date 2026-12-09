/**
 * Helpers for the WhatsApp (slice 4) suites: connect a restaurant to the fake Graph API, get its templates
 * approved, switch to real sending, and sign / post webhook bodies.
 */
const crypto = require('crypto');
const kit = require('./followupWorkerKit');
const fake = require('./fakeGraph');

const WABA = '5550001111';
const PHONE_ID = '1000200030';
const TOKEN = 'good-token-ABCD1234';
const APP_SECRET = 'app-secret-xyz';
const CREDS = { phoneNumberId: PHONE_ID, wabaId: WABA, accessToken: TOKEN, appSecret: APP_SECRET };

const asOwner = (ctx, t) => ctx.api.as({ token: kit.tokenFor(t.users.admin) });

const connect = (ctx, t, over = {}) => asOwner(ctx, t).put('/followup/whatsapp').send({ ...CREDS, ...over });

/** Submit the templates, let the fake "Meta" approve them, and sync. */
async function approve(ctx, t, keys = ['offer', 'reminder'], waba = WABA) {
    const api = asOwner(ctx, t);
    for (const k of keys) {
        const r = await api.post(`/followup/templates/${k}/submit`).send({});
        if (r.status !== 200) throw new Error(`submit ${k} failed ${r.status} ${JSON.stringify(r.body)}`);
        fake.setTemplateStatus(waba, r.body.template.meta.metaName, 'APPROVED');
    }
    const s = await api.post('/followup/templates/sync').send({});
    if (s.status !== 200) throw new Error(`sync failed ${s.status}`);
    return s.body.templates;
}

/** Connect, approve offer + reminder and switch the restaurant to real WhatsApp sending. */
async function goLive(ctx, t, over = {}) {
    const c = await connect(ctx, t, over);
    if (c.status !== 200) throw new Error(`connect failed ${c.status} ${JSON.stringify(c.body)}`);
    await approve(ctx, t, ['offer', 'reminder'], over.wabaId || WABA);
    const m = await asOwner(ctx, t).put('/followup/config').send({ mode: 'whatsapp' });
    if (m.status !== 200) throw new Error(`mode failed ${m.status} ${JSON.stringify(m.body)}`);
}

const sign = (raw, secret = APP_SECRET) => `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;

/** POST a webhook body (object) to /webhooks/whatsapp/:token, signed unless `signature` is given (null = none). */
function postHook(ctx, token, body, { signature, secret = APP_SECRET, raw } = {}) {
    const text = raw !== undefined ? raw : JSON.stringify(body);
    let r = ctx.api.anon().post(`/webhooks/whatsapp/${token}`).set('Content-Type', 'application/json');
    const sig = signature === undefined ? sign(text, secret) : signature;
    if (sig) r = r.set('X-Hub-Signature-256', sig);
    return r.send(text);
}

const statusBody = (statuses, phoneNumberId = PHONE_ID) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: WABA, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, statuses } }] }],
});
const inboundBody = (from, text, phoneNumberId = PHONE_ID) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: WABA, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, messages: [{ from, id: 'wamid.IN1', type: 'text', text: { body: text } }] } }] }],
});

/** Read the webhook token from the API (url ends with it). */
const hookTokenOf = async (ctx, t) => {
    const g = await asOwner(ctx, t).get('/followup/whatsapp');
    return g.body.webhook.url.split('/').pop();
};

module.exports = { ...kit, fake, WABA, PHONE_ID, TOKEN, APP_SECRET, CREDS, asOwner, connect, approve, goLive, sign, postHook, statusBody, inboundBody, hookTokenOf };
