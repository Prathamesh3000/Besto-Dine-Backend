/**
 * Customer Follow-up slice 4: the public WhatsApp webhook /api/v1/webhooks/whatsapp/:hookToken. Meta's GET
 * verification, the X-Hub-Signature-256 check on the raw body, status progression (sent -> delivered -> read
 * never backwards, failed stores the code), inbound STOP words, idempotency and tenant isolation.
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant } = require('./helpers/seed');
const kit = require('./helpers/followupWaKit');

const { req_, fake, queue, row, run, setLimit, postHook, statusBody, inboundBody, sign, MessageOutbox, MessageUsage } = kit;
const FollowupVoucher = req_('models/followupVoucher');
const MessageTemplate = req_('models/messageTemplate');
const WhatsappConnection = req_('models/whatsappConnection');
const Suppression = req_('models/suppression');
const PlatformSuppression = req_('models/platformSuppression');
const FollowupConfig = req_('models/followupConfig');
const logger = req_('utils/logger');
const { phoneHash, toPhoneKey } = req_('utils/followupPhone');

const ctx = useIntegrationApp();
const api = (u) => ctx.api.as({ token: kit.tokenFor(u) });
let A; let B; let tokA; let tokB;
const B_CREDS = { phoneNumberId: '2000300040', wabaId: '6660002222', accessToken: 'good-token-BBBB0001', appSecret: 'b-secret' };
const clean = async () => {
    await MessageOutbox.deleteMany({}); await MessageUsage.deleteMany({}); await FollowupVoucher.deleteMany({});
    await Suppression.deleteMany({}); await PlatformSuppression.deleteMany({});
};
/** Send one message from `t` to a fresh customer through the worker; returns { id, wamid, customer }. */
async function sentMessage(t, offerOver = {}) {
    const offer = await kit.makeOffer(t, offerOver);
    const customer = await kit.grantCustomer(t);
    const [id] = await queue(api, t, offer, [customer]);
    await run(t);
    const r = await row(id);
    return { id, wamid: r.providerMessageId, customer, offer };
}
const st = (id, status, extra = {}) => ({ id, status, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: '910000000000', ...extra });

beforeAll(async () => {
    await fake.start();
    A = await seedTenant({ label: 'whA' });
    B = await seedTenant({ label: 'whB' });
    for (const t of [A, B]) { await kit.enable(t); await setLimit(t, 1000); }
});
afterAll(() => fake.stop());
beforeEach(async () => {
    kit.setClock(kit.at('12:00'));
    fake.reset();
    await clean();
    await WhatsappConnection.deleteMany({});
    await MessageTemplate.deleteMany({});
    await FollowupConfig.deleteMany({});
    await kit.goLive(ctx, A);
    await kit.goLive(ctx, B, B_CREDS);
    tokA = await kit.hookTokenOf(ctx, A);
    tokB = await kit.hookTokenOf(ctx, B);
});
afterEach(() => { kit.restoreClock(); jest.restoreAllMocks(); });

describe('GET verification', () => {
    const get = (token, q) => ctx.api.anon().get(`/webhooks/whatsapp/${token}`).query(q);
    test('the right verify token echoes the challenge as plain text', async () => {
        const g = (await api(A.users.admin).get('/followup/whatsapp')).body.webhook;
        const r = await get(tokA, { 'hub.mode': 'subscribe', 'hub.verify_token': g.verifyToken, 'hub.challenge': '1158201444' });
        expect(r.status).toBe(200);
        expect(r.text).toBe('1158201444');
        expect(r.headers['content-type']).toMatch(/text\/plain/);
    });
    test('wrong or missing verify token or mode: 403; unknown or malformed token: 404', async () => {
        const g = (await api(A.users.admin).get('/followup/whatsapp')).body.webhook;
        expect((await get(tokA, { 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '1' })).status).toBe(403);
        expect((await get(tokA, { 'hub.mode': 'subscribe', 'hub.challenge': '1' })).status).toBe(403);
        expect((await get(tokA, { 'hub.mode': 'unsubscribe', 'hub.verify_token': g.verifyToken, 'hub.challenge': '1' })).status).toBe(403);
        // restaurant B's verify token does not open A's hook
        const gb = (await api(B.users.admin).get('/followup/whatsapp')).body.webhook;
        expect((await get(tokA, { 'hub.mode': 'subscribe', 'hub.verify_token': gb.verifyToken, 'hub.challenge': '1' })).status).toBe(403);
        expect((await get('garbage', {})).status).toBe(404);
        expect((await get(`${A.restaurant._id}-${'0'.repeat(64)}`, {})).status).toBe(404);
    });
});

describe('POST signature', () => {
    test('unknown token 404 (also for a real restaurant id with a guessed secret part)', async () => {
        const body = statusBody([]);
        expect((await postHook(ctx, 'nonsense', body)).status).toBe(404);
        expect((await postHook(ctx, `${A.restaurant._id}-${'a'.repeat(64)}`, body)).status).toBe(404);
        expect((await postHook(ctx, `${'b'.repeat(24)}-${'a'.repeat(64)}`, body)).status).toBe(404);
    });
    test('bad, missing, malformed or wrong-secret signature: 401 and nothing changes', async () => {
        const m = await sentMessage(A);
        const body = statusBody([st(m.wamid, 'delivered')]);
        const raw = JSON.stringify(body);
        for (const signature of [null, 'sha256=deadbeef', 'sha1=abc', `sha256=${'0'.repeat(64)}`, sign(raw, 'wrong-secret'), sign(`${raw} `)]) {
            const r = await postHook(ctx, tokA, body, { signature, raw });
            expect([signature, r.status]).toEqual([signature, 401]);
        }
        // B's secret over A's body is not accepted by A's hook
        expect((await postHook(ctx, tokA, body, { secret: B_CREDS.appSecret })).status).toBe(401);
        expect((await row(m.id)).status).toBe('sent');
    });
    test('a connection without an app secret cannot be updated by anyone (401)', async () => {
        await WhatsappConnection.updateOne({ restaurant: A.restaurant._id }, { $set: { appSecretEnc: '' } });
        expect((await postHook(ctx, tokA, statusBody([]))).status).toBe(401);
    });
    test('a good signature with a malformed body is 200 and ignored', async () => {
        for (const raw of ['not json', '', '[]', 'null', '{"entry": "x"}', '{"entry":[{"changes":[null,{"value":5}]}]}']) {
            const r = await postHook(ctx, tokA, null, { raw });
            expect([raw, r.status]).toEqual([raw, 200]);
        }
    });
    test('the signature is over the exact bytes: reformatted JSON with the original signature fails', async () => {
        const body = statusBody([]);
        const compact = JSON.stringify(body);
        const pretty = JSON.stringify(body, null, 2);
        expect((await postHook(ctx, tokA, body, { raw: pretty, signature: sign(compact) })).status).toBe(401);
        expect((await postHook(ctx, tokA, body, { raw: pretty, signature: sign(pretty) })).status).toBe(200);
    });
});

describe('status progression', () => {
    test('sent -> delivered -> read, never backwards; duplicates are harmless; providerStatusAt is set', async () => {
        const m = await sentMessage(A);
        let r = await postHook(ctx, tokA, statusBody([st(m.wamid, 'sent')]));
        expect(r.status).toBe(200);
        expect((await row(m.id)).status).toBe('sent');
        await postHook(ctx, tokA, statusBody([st(m.wamid, 'delivered', { timestamp: '1900000000' })]));
        let x = await row(m.id);
        expect(x.status).toBe('delivered');
        expect(new Date(x.providerStatusAt).getTime()).toBe(1900000000 * 1000);
        await postHook(ctx, tokA, statusBody([st(m.wamid, 'read')]));
        expect((await row(m.id)).status).toBe('read');
        const at = (await row(m.id)).providerStatusAt;
        // late / duplicate deliveries do not move it back or change the stamp
        await postHook(ctx, tokA, statusBody([st(m.wamid, 'delivered'), st(m.wamid, 'sent'), st(m.wamid, 'read'), st(m.wamid, 'failed')]));
        x = await row(m.id);
        expect(x.status).toBe('read');
        expect(x.providerStatusAt.getTime()).toBe(at.getTime());
    });
    test('read may arrive before delivered', async () => {
        const m = await sentMessage(A);
        await postHook(ctx, tokA, statusBody([st(m.wamid, 'read')]));
        expect((await row(m.id)).status).toBe('read');
        await postHook(ctx, tokA, statusBody([st(m.wamid, 'delivered')]));
        expect((await row(m.id)).status).toBe('read');
    });
    test('failed stores the Meta code and only applies to a row that is merely sent', async () => {
        const m = await sentMessage(A);
        await postHook(ctx, tokA, statusBody([st(m.wamid, 'failed', { errors: [{ code: 131026, title: 'x' }] })]));
        expect(await row(m.id)).toMatchObject({ status: 'failed', errorCode: 'META_131026' });
        const m2 = await sentMessage(A);
        await postHook(ctx, tokA, statusBody([st(m2.wamid, 'delivered')]));
        await postHook(ctx, tokA, statusBody([st(m2.wamid, 'failed', { errors: [{ code: 1 }] })]));
        expect((await row(m2.id)).status).toBe('delivered');
    });
    test('several statuses in one delivery; unknown ids are ignored with 200 and no write', async () => {
        const m1 = await sentMessage(A); const m2 = await sentMessage(A);
        const before = await MessageOutbox.find({}).lean();
        const r = await postHook(ctx, tokA, statusBody([st('wamid.UNKNOWN', 'delivered'), st(m1.wamid, 'delivered'), st(m2.wamid, 'read'), { status: 'delivered' }, { id: 5, status: 'delivered' }, null]));
        expect(r.status).toBe(200);
        expect((await row(m1.id)).status).toBe('delivered');
        expect((await row(m2.id)).status).toBe('read');
        const after = await MessageOutbox.find({}).lean();
        expect(after).toHaveLength(before.length);
    });
    test('a payload for another phone number id is ignored', async () => {
        const m = await sentMessage(A);
        await postHook(ctx, tokA, statusBody([st(m.wamid, 'delivered')], '999999999'));
        expect((await row(m.id)).status).toBe('sent');
    });
    test('wa.me and mock rows with the same provider id are never touched', async () => {
        const m = await sentMessage(A);
        await MessageOutbox.updateOne({ _id: m.id }, { $set: { channel: 'mock' } });
        await postHook(ctx, tokA, statusBody([st(m.wamid, 'delivered')]));
        expect((await row(m.id)).status).toBe('sent');
    });
    test('no token, secret, signature or phone number is logged', async () => {
        const m = await sentMessage(A);
        await postHook(ctx, tokA, statusBody([st(m.wamid, 'delivered')]));
        await postHook(ctx, tokA, statusBody([]), { signature: 'sha256=bad' });
        const logs = JSON.stringify(logger.__records);
        for (const secret of [kit.TOKEN, kit.APP_SECRET, tokA, m.customer.phone]) expect(logs).not.toContain(secret);
    });
});

describe('tenant isolation', () => {
    test('A\'s hook token never touches B\'s rows, even with B\'s message id', async () => {
        const ma = await sentMessage(A);
        const mb = await sentMessage(B);
        await postHook(ctx, tokA, statusBody([st(mb.wamid, 'read')]));
        expect((await row(mb.id)).status).toBe('sent');
        await postHook(ctx, tokB, statusBody([st(mb.wamid, 'read')], B_CREDS.phoneNumberId), { secret: B_CREDS.appSecret });
        expect((await row(mb.id)).status).toBe('read');
        expect((await row(ma.id)).status).toBe('sent');
        // the same wamid string used by both restaurants only moves the matching one
        await MessageOutbox.updateOne({ _id: mb.id }, { $set: { providerMessageId: ma.wamid, status: 'sent' } });
        await postHook(ctx, tokA, statusBody([st(ma.wamid, 'delivered')]));
        expect((await row(ma.id)).status).toBe('delivered');
        expect((await row(mb.id)).status).toBe('sent');
    });
    test('B\'s signature secret does not validate A\'s hook and vice versa', async () => {
        expect((await postHook(ctx, tokB, statusBody([]), { secret: kit.APP_SECRET })).status).toBe(401);
        expect((await postHook(ctx, tokB, statusBody([]), { secret: B_CREDS.appSecret })).status).toBe(200);
    });
});

describe('inbound STOP', () => {
    const qOne = async (t, over) => {
        const offer = await kit.makeOffer(t);
        const c = await kit.grantCustomer(t, over);
        const [id] = await queue(api, t, offer, [c]);
        return { id, c, offer };
    };
    test('STOP cancels that customer\'s queued rows in that restaurant and suppresses them (platform scope by default)', async () => {
        const one = await qOne(A);
        const other = await qOne(A);
        const inB = await qOne(B, { phone: one.c.phone });
        const r = await postHook(ctx, tokA, inboundBody(`91${one.c.phone}`, ' stop '));
        expect(r.status).toBe(200);
        expect(await row(one.id)).toMatchObject({ status: 'cancelled', skipReason: 'STOP_RECEIVED' });
        expect((await row(other.id)).status).toBe('pending');
        // default scope is platform: the hash is suppressed everywhere, B's row for the same number is skipped at send time
        expect(await PlatformSuppression.countDocuments({ phoneHash: phoneHash(toPhoneKey(one.c.phone)) })).toBe(1);
        await run(B);
        expect(await row(inB.id)).toMatchObject({ status: 'skipped', skipReason: 'SUPPRESSED' });
        fake.state.sent.length = 0;
        await run(A);
        expect(fake.state.sent.map((s) => s.to)).toEqual([`91${other.c.phone}`]);
    });
    test('with restaurant-scoped STOP only this restaurant suppresses; B\'s row for the same number still sends', async () => {
        process.env.FOLLOWUP_STOP_REPLY_SCOPE = 'restaurant';
        try {
            const one = await qOne(A);
            const inB = await qOne(B, { phone: one.c.phone });
            await postHook(ctx, tokA, inboundBody(`91${one.c.phone}`, 'STOP'));
            expect((await row(one.id)).status).toBe('cancelled');
            expect(await Suppression.countDocuments({ restaurant: A.restaurant._id })).toBe(1);
            expect(await Suppression.countDocuments({ restaurant: B.restaurant._id })).toBe(0);
            await run(B);
            expect((await row(inB.id)).status).toBe('sent');
        } finally { delete process.env.FOLLOWUP_STOP_REPLY_SCOPE; }
    });
    test('other words, non-text messages, unknown or non-Indian numbers do nothing; every STOP word works', async () => {
        const one = await qOne(A);
        for (const text of ['hello', 'please do not stop', 'STOP ME', '']) await postHook(ctx, tokA, inboundBody(`91${one.c.phone}`, text));
        const img = inboundBody(`91${one.c.phone}`, 'STOP');
        img.entry[0].changes[0].value.messages[0].type = 'image';
        expect((await postHook(ctx, tokA, img)).status).toBe(200);
        expect((await postHook(ctx, tokA, inboundBody('14155550100', 'STOP'))).status).toBe(200);
        expect((await row(one.id)).status).toBe('pending');
        for (const w of ['Stop', 'STOPALL', 'unsubscribe', 'cancel', 'end', 'quit', 'S T O P']) {
            const x = await qOne(A);
            await postHook(ctx, tokA, inboundBody(`91${x.c.phone}`, w));
            expect([w, (await row(x.id)).status]).toEqual([w, 'cancelled']);
        }
    });
    test('a forged STOP without a valid signature changes nothing', async () => {
        const one = await qOne(A);
        const r = await postHook(ctx, tokA, inboundBody(`91${one.c.phone}`, 'STOP'), { signature: null });
        expect(r.status).toBe(401);
        expect((await row(one.id)).status).toBe('pending');
        expect(await PlatformSuppression.countDocuments({})).toBe(0);
    });
    test('duplicate STOP deliveries are harmless', async () => {
        const one = await qOne(A);
        const body = inboundBody(`91${one.c.phone}`, 'STOP');
        expect((await postHook(ctx, tokA, body)).status).toBe(200);
        expect((await postHook(ctx, tokA, body)).status).toBe(200);
        expect((await row(one.id)).status).toBe('cancelled');
        expect(await PlatformSuppression.countDocuments({})).toBe(1);
    });
});

describe('after disconnecting', () => {
    test('the old hook token is gone (404); a reconnect creates a different one', async () => {
        await api(A.users.admin).delete('/followup/whatsapp');
        expect((await postHook(ctx, tokA, statusBody([]))).status).toBe(404);
        await kit.connect(ctx, A);
        const fresh = await kit.hookTokenOf(ctx, A);
        expect(fresh).not.toBe(tokA);
        expect((await postHook(ctx, tokA, statusBody([]))).status).toBe(404);
        expect((await postHook(ctx, fresh, statusBody([]))).status).toBe(200);
    });
});
