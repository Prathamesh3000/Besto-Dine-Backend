/**
 * Customer Follow-up slice 4: the restaurant's own WhatsApp connection (GET/PUT/POST verify/DELETE /whatsapp),
 * template registration with Meta (submit / sync / edit resets) and the mode gate. The Graph API is an
 * in-process fake (helpers/fakeGraph.js); nothing here reaches a real service.
 */
const { useIntegrationApp } = require('./helpers/harness');
const { seedTenant, createUser } = require('./helpers/seed');
const kit = require('./helpers/followupWaKit');

const { req_, fake, WABA, PHONE_ID, TOKEN, APP_SECRET, CREDS, connect, approve, asOwner } = kit;
const WhatsappConnection = req_('models/whatsappConnection');
const MessageTemplate = req_('models/messageTemplate');
const FollowupConfig = req_('models/followupConfig');
const TenantAudit = req_('models/tenantAudit');
const logger = req_('utils/logger');

const ctx = useIntegrationApp();
const as = (u) => ctx.api.as({ token: kit.tokenFor(u) });
let A; let B; let sub; let noPerm;
const everything = async () => JSON.stringify([await TenantAudit.collection.find({}).toArray(), logger.__records]);

beforeAll(async () => {
    await fake.start();
    A = await seedTenant({ label: 'waA' });
    B = await seedTenant({ label: 'waB' });
    for (const t of [A, B]) await kit.enable(t);
    const staff = (name, permissions) => createUser({ name, email: `${name}.${Math.random().toString(36).slice(2, 8)}@staff.test`, role: 'manager', restaurant: A.restaurant._id, branch: null, permissions });
    sub = await staff('subadmin', { followup: true });
    noPerm = await staff('noperm', { crm: true });
});
afterAll(() => fake.stop());
beforeEach(async () => {
    fake.reset();
    await WhatsappConnection.deleteMany({});
    await MessageTemplate.deleteMany({});
    await FollowupConfig.deleteMany({});
});

describe('GET /followup/whatsapp', () => {
    test('nothing connected: configured true, connection and webhook null', async () => {
        const r = await as(A.users.admin).get('/followup/whatsapp');
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ success: true, configured: true, connection: null, webhook: null });
    });
    test('a manager with the followup permission can read it (never a secret); without it 403', async () => {
        await connect(ctx, A);
        const r = await as(sub).get('/followup/whatsapp');
        expect(r.status).toBe(200);
        expect(r.body.connection.tokenLast4).toBe('1234');
        expect((await as(noPerm).get('/followup/whatsapp')).status).toBe(403);
        expect([400, 401]).toContain((await ctx.api.anon().get('/followup/whatsapp')).status);
    });
});

describe('PUT /followup/whatsapp', () => {
    test('saves after verifying with Meta; shape per contract; webhook url + verify token', async () => {
        const r = await connect(ctx, A);
        expect(r.status).toBe(200);
        expect(r.body.configured).toBe(true);
        expect(r.body.connection).toEqual({
            phoneNumberId: PHONE_ID, wabaId: WABA, displayPhoneNumber: '+91 99999 00000', verifiedName: 'Cafe Verified', qualityRating: 'GREEN',
            status: 'connected', statusMessage: '', lastCheckedAt: expect.any(String), tokenLast4: '1234', appSecretSet: true,
        });
        expect(r.body.webhook.url).toMatch(new RegExp(`/api/v1/webhooks/whatsapp/${A.restaurant._id}-[0-9a-f]{64}$`));
        expect(r.body.webhook.verifyToken).toMatch(/^[0-9a-f]{32}$/);
        // the fake saw the token as a bearer and asked for the fields
        const call = fake.state.requests.find((q) => q.path.endsWith(`/${PHONE_ID}`));
        expect(call).toMatchObject({ token: TOKEN, query: { fields: 'display_phone_number,verified_name,quality_rating' } });
    });

    test('secrets are encrypted at rest and appear in no response, audit row or log record', async () => {
        const r = await connect(ctx, A);
        const raw = await WhatsappConnection.collection.findOne({ restaurant: A.restaurant._id });
        expect(raw.accessTokenEnc.startsWith('v1.')).toBe(true);
        expect(raw.appSecretEnc.startsWith('v1.')).toBe(true);
        const all = await everything() + JSON.stringify(r.body) + JSON.stringify((await as(A.users.admin).get('/followup/whatsapp')).body)
            + JSON.stringify((await as(A.users.admin).post('/followup/whatsapp/verify')).body);
        expect(all).not.toContain(TOKEN);
        expect(all).not.toContain(APP_SECRET);
        expect(all).not.toMatch(/accessTokenEnc|appSecretEnc/);
        // not selected by default either
        const doc = await WhatsappConnection.findOne({ restaurant: A.restaurant._id }).lean();
        expect(doc.accessTokenEnc).toBeUndefined();
        expect(doc.appSecretEnc).toBeUndefined();
        expect(doc.hookToken).toBeUndefined();
    });

    test('owner only: sub-admin, no-permission manager, staff and anonymous are refused and nothing is stored', async () => {
        expect((await as(sub).put('/followup/whatsapp').send(CREDS)).status).toBe(403);
        expect((await as(noPerm).put('/followup/whatsapp').send(CREDS)).status).toBe(403);
        expect((await as(A.users.waiter).put('/followup/whatsapp').send(CREDS)).status).toBe(403);
        expect([400, 401]).toContain((await ctx.api.anon().put('/followup/whatsapp').send(CREDS)).status);
        expect((await as(sub).post('/followup/whatsapp/verify').send({})).status).toBe(403);
        expect((await as(sub).delete('/followup/whatsapp')).status).toBe(403);
        expect(await WhatsappConnection.countDocuments({})).toBe(0);
        expect(fake.state.requests).toHaveLength(0);
    });

    test('bad ids 400 WHATSAPP_INVALID; missing token on first save 400; nothing stored, Meta not called', async () => {
        for (const over of [{ phoneNumberId: 'abc' }, { phoneNumberId: '' }, { wabaId: '12' }, { wabaId: { $ne: 1 } }, { accessToken: '' }, { accessToken: 'has space' }, { accessToken: 5 }]) {
            const r = await connect(ctx, A, over);
            expect([JSON.stringify(over), r.status, r.body.code]).toEqual([JSON.stringify(over), 400, 'WHATSAPP_INVALID']);
        }
        expect(await WhatsappConnection.countDocuments({})).toBe(0);
        expect(fake.state.requests).toHaveLength(0);
    });

    test('Meta rejects the token: 422 WHATSAPP_AUTH_FAILED, nothing saved when it did not exist before', async () => {
        const r = await connect(ctx, A, { accessToken: 'bad-token-0000' });
        expect(r.status).toBe(422);
        expect(r.body.code).toBe('WHATSAPP_AUTH_FAILED');
        expect(JSON.stringify(r.body)).not.toContain('bad-token-0000');
        expect(await WhatsappConnection.countDocuments({})).toBe(0);
    });

    test('Meta rejects a new token on an existing connection: 422, and the working connection is left untouched', async () => {
        await connect(ctx, A);
        const before = await WhatsappConnection.findOne({ restaurant: A.restaurant._id }).lean();
        const r = await connect(ctx, A, { accessToken: 'bad-token-0000' });
        expect(r.status).toBe(422);
        const g = (await as(A.users.admin).get('/followup/whatsapp')).body.connection;
        expect(g).toMatchObject({ status: 'connected', tokenLast4: '1234', phoneNumberId: PHONE_ID });
        const after = await WhatsappConnection.findOne({ restaurant: A.restaurant._id }).lean();
        expect(String(after.updatedAt)).toBe(String(before.updatedAt));
    });

    test('unknown phone number id: 400 WHATSAPP_INVALID from Meta, nothing saved', async () => {
        const r = await connect(ctx, A, { phoneNumberId: '77777777' });
        expect(r.status).toBe(400);
        expect(r.body.code).toBe('WHATSAPP_INVALID');
        expect(await WhatsappConnection.countDocuments({})).toBe(0);
    });

    test('blank token and secret on update keep the stored ones; the token used is the stored one; hook token is stable', async () => {
        const first = await connect(ctx, A);
        fake.reset();
        const r = await asOwner(ctx, A).put('/followup/whatsapp').send({ phoneNumberId: PHONE_ID, wabaId: WABA, accessToken: '', appSecret: '' });
        expect(r.status).toBe(200);
        expect(r.body.connection).toMatchObject({ tokenLast4: '1234', appSecretSet: true, status: 'connected' });
        expect(fake.state.requests[0].token).toBe(TOKEN);
        expect(r.body.webhook.url).toBe(first.body.webhook.url);
        // a new token replaces it
        const r2 = await connect(ctx, A, { accessToken: 'good-token-WXYZ9876', appSecret: '' });
        expect(r2.body.connection.tokenLast4).toBe('9876');
        expect(r2.body.connection.appSecretSet).toBe(true);
    });

    test('changing the business account id resets the template registrations', async () => {
        await connect(ctx, A);
        await approve(ctx, A, ['offer']);
        expect((await MessageTemplate.findOne({ restaurant: A.restaurant._id, key: 'offer' })).metaStatus).toBe('approved');
        await connect(ctx, A, { wabaId: '5550009999' });
        expect((await MessageTemplate.findOne({ restaurant: A.restaurant._id, key: 'offer' })).metaStatus).toBe('none');
    });

    describe('changing the WhatsApp number', () => {
        const NEW_ID = '1055559999';
        test('a new number in the SAME business account: updated, templates stay approved, mode stays automatic, hook url unchanged', async () => {
            const first = await connect(ctx, A);
            await approve(ctx, A, ['offer', 'reminder']);
            await FollowupConfig.updateOne({ restaurant: A.restaurant._id, key: 'main' }, { $set: { mode: 'whatsapp' } }, { upsert: true });
            const r = await connect(ctx, A, { phoneNumberId: NEW_ID });
            expect(r.status).toBe(200);
            expect(r.body.connection.phoneNumberId).toBe(NEW_ID);
            expect(r.body.change).toEqual({ numberChanged: true, accountChanged: false, templatesReset: false, modeReset: false });
            expect(r.body.webhook.url).toBe(first.body.webhook.url);
            expect((await MessageTemplate.findOne({ restaurant: A.restaurant._id, key: 'offer' })).metaStatus).toBe('approved');
            expect((await FollowupConfig.findOne({ restaurant: A.restaurant._id, key: 'main' })).mode).toBe('whatsapp');
            expect(fake.state.requests.some((q) => q.path.endsWith('/' + NEW_ID) && q.token === TOKEN)).toBe(true);
        });

        test('a new number that Meta does not know: 400, and the old number keeps working', async () => {
            await connect(ctx, A);
            const r = await connect(ctx, A, { phoneNumberId: '77777777' });
            expect(r.status).toBe(400);
            const g = (await as(A.users.admin).get('/followup/whatsapp')).body.connection;
            expect(g).toMatchObject({ phoneNumberId: PHONE_ID, status: 'connected' });
        });

        test('a different business account: templates go back to not submitted and automatic sending is switched to WhatsApp links', async () => {
            await connect(ctx, A);
            await approve(ctx, A, ['offer', 'reminder']);
            await FollowupConfig.updateOne({ restaurant: A.restaurant._id, key: 'main' }, { $set: { mode: 'whatsapp' } }, { upsert: true });
            const r = await connect(ctx, A, { phoneNumberId: NEW_ID, wabaId: '5550009999' });
            expect(r.status).toBe(200);
            expect(r.body.change).toEqual({ numberChanged: true, accountChanged: true, templatesReset: true, modeReset: true });
            expect((await MessageTemplate.findOne({ restaurant: A.restaurant._id, key: 'offer' })).metaStatus).toBe('none');
            expect((await FollowupConfig.findOne({ restaurant: A.restaurant._id, key: 'main' })).mode).toBe('whatsapp_link');
        });

        test('only the owner can change it; the audit row says the number was changed and holds no secret', async () => {
            await connect(ctx, A);
            expect((await as(sub).put('/followup/whatsapp').send({ ...CREDS, phoneNumberId: NEW_ID })).status).toBe(403);
            await TenantAudit.deleteMany({ action: 'followup.whatsapp_changed' });
            await connect(ctx, A, { phoneNumberId: NEW_ID });
            await new Promise((r) => setTimeout(r, 150));
            const rows = await TenantAudit.find({ action: 'followup.whatsapp_changed', restaurant: A.restaurant._id }).lean();
            expect(rows.some((x) => /Changed the WhatsApp number/.test(x.summary))).toBe(true);
            expect(JSON.stringify(rows)).not.toContain(TOKEN);
        });

        test('a first-time connect reports no change', async () => {
            const r = await connect(ctx, A);
            expect(r.body.change).toEqual({ numberChanged: false, accountChanged: false, templatesReset: false, modeReset: false });
        });

        test('another restaurant keeps its own number', async () => {
            await connect(ctx, A); await connect(ctx, B);
            await connect(ctx, A, { phoneNumberId: NEW_ID });
            expect((await as(B.users.admin).get('/followup/whatsapp')).body.connection.phoneNumberId).toBe(PHONE_ID);
        });
    });

    test('the connection is per restaurant: B never sees A\'s', async () => {
        await connect(ctx, A);
        const b = await as(B.users.admin).get('/followup/whatsapp');
        expect(b.body.connection).toBeNull();
        expect(await WhatsappConnection.countDocuments({ restaurant: B.restaurant._id })).toBe(0);
        // both restaurants can hold the same ids
        expect((await connect(ctx, B)).status).toBe(200);
        expect(await WhatsappConnection.countDocuments({})).toBe(2);
    });

    test('an audit row records the change without any secret', async () => {
        await TenantAudit.deleteMany({ action: 'followup.whatsapp_changed' });
        await connect(ctx, A);
        await new Promise((r) => setTimeout(r, 150));
        const rows = await TenantAudit.find({ action: 'followup.whatsapp_changed', restaurant: A.restaurant._id }).lean();
        expect(rows.length).toBeGreaterThan(0);
        expect(JSON.stringify(rows)).not.toContain(TOKEN);
    });
});

describe('POST /followup/whatsapp/verify and DELETE', () => {
    test('verify re-checks and refreshes; a revoked token turns the status to error', async () => {
        await connect(ctx, A);
        let r = await asOwner(ctx, A).post('/followup/whatsapp/verify').send({});
        expect(r.status).toBe(200);
        expect(r.body.connection.status).toBe('connected');
        // simulate the token being revoked on Meta: re-save the stored secret with a rejected value directly
        const { encrypt } = req_('utils/followupCrypto');
        await WhatsappConnection.updateOne({ restaurant: A.restaurant._id }, { $set: { accessTokenEnc: encrypt('bad-revoked-token') } });
        r = await asOwner(ctx, A).post('/followup/whatsapp/verify').send({});
        expect(r.status).toBe(200);
        expect(r.body.connection).toMatchObject({ status: 'error' });
        expect(r.body.connection.statusMessage).toMatch(/rejected/i);
    });
    test('verify with no connection is 404', async () => {
        expect((await asOwner(ctx, A).post('/followup/whatsapp/verify').send({})).status).toBe(404);
    });
    test('DELETE wipes the document and puts real-sending mode back to whatsapp_link; mock mode is left alone', async () => {
        await kit.goLive(ctx, A);
        expect((await as(A.users.admin).get('/followup/config')).body.config.mode).toBe('whatsapp');
        const r = await asOwner(ctx, A).delete('/followup/whatsapp');
        expect(r.status).toBe(200);
        expect(r.body.connection).toBeNull();
        expect(await WhatsappConnection.collection.countDocuments({ restaurant: A.restaurant._id })).toBe(0);
        expect((await as(A.users.admin).get('/followup/config')).body.config.mode).toBe('whatsapp_link');
        await FollowupConfig.updateOne({ restaurant: A.restaurant._id }, { $set: { mode: 'mock' } });
        await connect(ctx, A);
        await asOwner(ctx, A).delete('/followup/whatsapp');
        expect((await as(A.users.admin).get('/followup/config')).body.config.mode).toBe('mock');
    });
    test('DELETE of B does not touch A', async () => {
        await connect(ctx, A); await connect(ctx, B);
        await asOwner(ctx, B).delete('/followup/whatsapp');
        expect(await WhatsappConnection.countDocuments({ restaurant: A.restaurant._id })).toBe(1);
    });
});

describe('production without FOLLOWUP_CREDENTIALS_KEY', () => {
    test('GET says configured:false; PUT / verify / DELETE answer 503 FOLLOWUP_NOT_CONFIGURED and store nothing', async () => {
        const saved = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        try {
            const g = await as(A.users.admin).get('/followup/whatsapp');
            expect(g.body).toMatchObject({ configured: false, connection: null });
            for (const r of [await asOwner(ctx, A).put('/followup/whatsapp').send(CREDS), await asOwner(ctx, A).post('/followup/whatsapp/verify').send({}), await asOwner(ctx, A).delete('/followup/whatsapp')]) {
                expect([r.status, r.body.code]).toEqual([503, 'FOLLOWUP_NOT_CONFIGURED']);
            }
        } finally { process.env.NODE_ENV = saved; }
        expect(await WhatsappConnection.countDocuments({})).toBe(0);
        expect(fake.state.requests).toHaveLength(0);
    });
});

describe('templates: submit, sync, edit resets', () => {
    const tpl = async (t, key) => (await as(t.users.admin).get('/followup/templates')).body.templates.find((x) => x.key === key);

    test('GET /templates carries meta; defaults are none with the bd_<key>_v1 name', async () => {
        expect((await tpl(A, 'offer')).meta).toEqual({ metaName: 'bd_offer_v1', language: 'en', metaStatus: 'none', metaReason: '' });
        expect((await tpl(A, 'reminder')).meta.metaName).toBe('bd_reminder_v1');
    });

    test('submit needs a connection (409), then sends positional text, examples and MARKETING to Meta', async () => {
        let r = await as(A.users.admin).post('/followup/templates/offer/submit').send({});
        expect([r.status, r.body.code]).toEqual([409, 'WHATSAPP_NOT_CONNECTED']);
        await connect(ctx, A);
        r = await as(A.users.admin).post('/followup/templates/offer/submit').send({});
        expect(r.status).toBe(200);
        expect(r.body.template.meta).toMatchObject({ metaName: 'bd_offer_v1', metaStatus: 'pending', language: 'en' });
        const sent = fake.state.requests.find((q) => q.method === 'POST' && q.path.endsWith('/message_templates'));
        expect(sent.path).toContain(`/${WABA}/`);
        expect(sent.body).toMatchObject({ name: 'bd_offer_v1', language: 'en', category: 'MARKETING' });
        const comp = sent.body.components[0];
        expect(comp.type).toBe('BODY');
        expect(comp.text).toBe('Hi {{1}}! {{2}} has a treat for you: {{3}}. Show code {{4}} at the counter before {{5}}. Reply STOP to opt out.');
        expect(comp.example.body_text[0]).toHaveLength(5);
        expect(comp.example.body_text[0][0]).toBe('Asha');
        // submitting again while pending is refused
        r = await as(A.users.admin).post('/followup/templates/offer/submit').send({});
        expect([r.status, r.body.code]).toEqual([409, 'TEMPLATE_ALREADY_SUBMITTED']);
        expect((await as(A.users.admin).post('/followup/templates/nope/submit').send({})).status).toBe(404);
    });

    test('a manager with the followup permission may submit; without it 403; B cannot reach A\'s templates', async () => {
        await connect(ctx, A);
        expect((await as(sub).post('/followup/templates/offer/submit').send({})).status).toBe(200);
        expect((await as(noPerm).post('/followup/templates/reminder/submit').send({})).status).toBe(403);
        expect((await tpl(B, 'offer')).meta.metaStatus).toBe('none');
        // B is not connected: its submit is refused and never reaches Meta with A's credentials
        fake.reset();
        expect((await as(B.users.admin).post('/followup/templates/offer/submit').send({})).status).toBe(409);
        expect(fake.state.requests).toHaveLength(0);
    });

    test('sync refreshes statuses and the rejection reason from Meta', async () => {
        await connect(ctx, A);
        await asOwner(ctx, A).post('/followup/templates/offer/submit').send({});
        await asOwner(ctx, A).post('/followup/templates/reminder/submit').send({});
        fake.setTemplateStatus(WABA, 'bd_offer_v1', 'APPROVED');
        fake.setTemplateStatus(WABA, 'bd_reminder_v1', 'REJECTED', 'INVALID_FORMAT');
        const r = await asOwner(ctx, A).post('/followup/templates/sync').send({});
        expect(r.status).toBe(200);
        const by = Object.fromEntries(r.body.templates.map((t) => [t.key, t.meta]));
        expect(by.offer.metaStatus).toBe('approved');
        expect(by.reminder).toMatchObject({ metaStatus: 'rejected', metaReason: 'INVALID_FORMAT' });
        // a rejected template can be submitted again, under a new version name
        const again = await asOwner(ctx, A).post('/followup/templates/reminder/submit').send({});
        expect(again.status).toBe(200);
        expect(again.body.template.meta).toMatchObject({ metaName: 'bd_reminder_v2', metaStatus: 'pending', metaReason: '' });
    });

    test('editing the text of an approved template resets it to none under a new version name; same text keeps it', async () => {
        await connect(ctx, A);
        await approve(ctx, A, ['offer']);
        expect((await tpl(A, 'offer')).meta.metaStatus).toBe('approved');
        const same = await as(A.users.admin).put('/followup/templates/offer').send({ body: (await tpl(A, 'offer')).body });
        expect(same.body.template.meta.metaStatus).toBe('approved');
        const edited = await as(A.users.admin).put('/followup/templates/offer').send({ body: 'Hello {name}! Code {code} at {restaurant}. Reply STOP to opt out.' });
        expect(edited.status).toBe(200);
        expect(edited.body.template.meta).toMatchObject({ metaStatus: 'none', metaName: 'bd_offer_v2', metaReason: '' });
        // the raw row lost the Meta id
        expect((await MessageTemplate.findOne({ restaurant: A.restaurant._id, key: 'offer' })).metaId).toBe('');
        // reset to default also unregisters it
        await approve(ctx, A, ['offer']);
        const reset = await as(A.users.admin).delete('/followup/templates/offer');
        expect(reset.body.template).toMatchObject({ isDefault: true, meta: { metaStatus: 'none', metaName: 'bd_offer_v3' } });
    });

    test('templates accept {review_link}', async () => {
        const r = await as(A.users.admin).put('/followup/templates/offer').send({ body: 'Hi {name}, code {code}. Review us: {review_link}. Reply STOP to opt out.' });
        expect(r.status).toBe(200);
        expect(r.body.template.placeholders).toContain('review_link');
    });
});

describe('PUT /followup/config mode whatsapp', () => {
    const put = (t, body) => as(t.users.admin).put('/followup/config').send(body);

    test('not connected and nothing approved: 409 WHATSAPP_NOT_READY with plain-words reasons', async () => {
        const r = await put(A, { mode: 'whatsapp' });
        expect(r.status).toBe(409);
        expect(r.body).toMatchObject({ success: false, code: 'WHATSAPP_NOT_READY' });
        expect(r.body.missing).toEqual(expect.arrayContaining(['WhatsApp is not connected']));
        expect(r.body.missing.some((m) => /"offer" message is not approved/.test(m))).toBe(true);
        expect(r.body.missing.some((m) => /"reminder" message is not approved/.test(m))).toBe(true);
        expect((await as(A.users.admin).get('/followup/config')).body.config.mode).toBe('whatsapp_link');
    });

    test('connected but only offer approved: reminder is still missing; pending says waiting for Meta', async () => {
        await connect(ctx, A);
        await approve(ctx, A, ['offer']);
        await asOwner(ctx, A).post('/followup/templates/reminder/submit').send({});
        const r = await put(A, { mode: 'whatsapp' });
        expect(r.status).toBe(409);
        expect(r.body.missing).toHaveLength(1);
        expect(r.body.missing[0]).toMatch(/"reminder".*waiting for Meta/);
    });

    test('connection in error blocks it; everything ready accepts it and the mode sticks', async () => {
        await connect(ctx, A);
        await approve(ctx, A);
        await WhatsappConnection.updateOne({ restaurant: A.restaurant._id }, { $set: { status: 'error' } });
        let r = await put(A, { mode: 'whatsapp' });
        expect(r.status).toBe(409);
        expect(r.body.missing[0]).toMatch(/needs attention/);
        await WhatsappConnection.updateOne({ restaurant: A.restaurant._id }, { $set: { status: 'connected' } });
        r = await put(A, { mode: 'whatsapp' });
        expect(r.status).toBe(200);
        expect(r.body.config.mode).toBe('whatsapp');
        // other modes and partial updates keep working
        expect((await put(A, { dailyCap: 50 })).body.config).toMatchObject({ mode: 'whatsapp', dailyCap: 50 });
        expect((await put(A, { mode: 'whatsapp_link' })).body.config.mode).toBe('whatsapp_link');
    });

    test('another restaurant\'s approvals never make this one ready', async () => {
        await connect(ctx, B);
        await approve(ctx, B);
        const r = await put(A, { mode: 'whatsapp' });
        expect(r.status).toBe(409);
        expect(r.body.missing).toContain('WhatsApp is not connected');
    });
});
