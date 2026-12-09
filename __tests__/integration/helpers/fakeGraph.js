/**
 * In-process fake of the WhatsApp Business Cloud (Graph) API, for the Slice 4 suites. Never talks to the real
 * graph.facebook.com: start() listens on 127.0.0.1 and points config.followup.whatsappApiBase at it.
 *
 * Tokens: one starting with 'bad' is rejected (401, code 190). The phone number id '77777777' is unknown
 * (400, code 100). A recipient number's last four digits pick the send outcome:
 *   0001 invalid number (131026, permanent)   0002 rate limit (429 / 130429, retryable)
 *   0003 HTTP 500 (retryable)                 0004 template not approved (132001, permanent)
 *   0005 token expired (401 / 190)            anything else: accepted with a fresh wamid
 */
const http = require('http');
const path = require('path');

const BACKEND = path.join(__dirname, '..', '..', '..');
const config = require(path.join(BACKEND, 'config'));

const PORT = 47831; // matches FOLLOWUP_WHATSAPP_API_BASE in helpers/env.js
let server = null;
let n = 0;
let wn = 0;
const state = { requests: [], templates: new Map(), sent: [] };

const reset = () => { state.requests.length = 0; state.templates.clear(); state.sent.length = 0; n = 0; wn = 0; };
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const gerr = (res, status, code, extra = {}) => json(res, status, { error: { message: 'fake error', type: 'OAuthException', code, ...extra } });

function handle(req, res, raw) {
    const url = new URL(req.url, 'http://x');
    const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const body = raw ? JSON.parse(raw) : null;
    state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), token, body });
    if (token.startsWith('bad')) return gerr(res, 401, 190);
    const parts = url.pathname.split('/').filter(Boolean).filter((p) => !/^v[0-9]/.test(p));
    if (req.method === 'GET' && parts.length === 1) {
        if (parts[0] === '77777777') return gerr(res, 400, 100);
        return json(res, 200, { id: parts[0], display_phone_number: '+91 99999 00000', verified_name: 'Cafe Verified', quality_rating: 'GREEN' });
    }
    if (req.method === 'POST' && parts[1] === 'messages') {
        const to = String(body.to);
        const tail = to.slice(-4);
        state.sent.push({ phoneNumberId: parts[0], to, body, token });
        if (tail === '0001') return gerr(res, 400, 131026);
        if (tail === '0002') return gerr(res, 429, 130429);
        if (tail === '0003') return json(res, 500, { error: { code: 2, message: 'boom' } });
        if (tail === '0004') return gerr(res, 400, 132001);
        if (tail === '0005') return gerr(res, 401, 190);
        wn += 1;
        return json(res, 200, { messaging_product: 'whatsapp', contacts: [{ wa_id: to }], messages: [{ id: `wamid.FAKE${wn}` }] });
    }
    if (req.method === 'POST' && parts[1] === 'message_templates') {
        const key = `${parts[0]}:${body.name}`;
        if (state.templates.has(key)) return gerr(res, 400, 100, { error_subcode: 2388024 });
        n += 1;
        state.templates.set(key, { id: `tpl_${n}`, name: body.name, language: body.language, status: 'PENDING', components: body.components, category: body.category });
        return json(res, 200, { id: `tpl_${n}`, status: 'PENDING', category: body.category });
    }
    if (req.method === 'GET' && parts[1] === 'message_templates') {
        const data = [...state.templates.entries()].filter(([k]) => k.startsWith(`${parts[0]}:`)).map(([, t]) => ({
            name: t.name, language: t.language, status: t.status, id: t.id, ...(t.reason ? { rejected_reason: t.reason } : {}),
        }));
        return json(res, 200, { data });
    }
    return gerr(res, 404, 100);
}

async function start() {
    // safety: the app must be pointed at this local fake, never at the real Graph API
    if (!config.followup.whatsappApiBase.startsWith(`http://127.0.0.1:${PORT}/`)) throw new Error('FOLLOWUP_WHATSAPP_API_BASE is not a local fake');
    server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => { try { handle(req, res, Buffer.concat(chunks).toString('utf8')); } catch (e) { json(res, 500, { error: { message: e.message } }); } });
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(PORT, '127.0.0.1', resolve); });
    reset();
}

async function stop() {
    if (server) await new Promise((r) => server.close(r));
    server = null;
}

/** Set a template's status on the fake (as Meta would after its review). */
function setTemplateStatus(wabaId, name, status, reason) {
    const t = state.templates.get(`${wabaId}:${name}`);
    if (t) { t.status = status; t.reason = reason; }
}

module.exports = { PORT, start, stop, reset, state, setTemplateStatus };
