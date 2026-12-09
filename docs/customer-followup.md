# Customer Follow-up: design (Phase 2)

Status: **design only, waiting for owner approval. No code written.**
Base: `main` (worktrees `cf-be`, `cf-fe`, branch `feature/customer-followup`). Nothing committed.
Date: 2026-11-30.

Owner decisions this design follows:

1. Build the shared messaging layer once and keep it minimal: consent store (per restaurant and phone, append-only), hashed suppression list with STOP, message outbox/log, provider interface with a mock and a wa.me link mode. Follow-up is its first user. No stamps, no automations.
2. Customer list: CRM users first, plus a staff "add customer by phone" entry with a "customer agreed" tick that records the staff member. Reservation phones and order-only guests come later.
3. Do not depend on `feature/signup-phone-otp`. Use `User.mobileVerified` when the field exists, work without it.
4. Birthday and anniversary are month and day only, captured per restaurant with consent. `User.dob` and `User.anniversary` are never read.
5. Offers are a new non-monetary model. Coupons are untouched. Each send creates a unique code per (offer, customer). Staff can look a code up without consuming it, then mark it redeemed. One use per customer.
6. Small fixes included: birthday and anniversary in the CRM detail view, visits count only paid non-cancelled orders, phones masked in the CRM list and export unless the user has permission.
7. Consent is checked at send time. STOP always wins. wa.me mode still requires consent.

---

## 1. What is and is not in scope

**Built by this module**

- A "Customer Follow-up" admin area: customers list, offers, send log, counter redemption, settings.
- Consent capture at four points: signup, profile, takeaway checkout, staff entry.
- Offers with per-customer codes and counter redemption.
- Sending in two modes: **wa.me link** (owner taps, message prefilled) and **mock** (logs only, used for tests and demos).
- Plan gating, staff permissions, quotas and caps, audit entries.

**Not integrated (stated plainly)**

- **No real WhatsApp Business sending.** No Meta account, no template approval, no webhook receiver, no delivery receipts.
- **No real SMS sending and no DLT registration** (entity, sender ID, template IDs, consent templates). The existing `sendOtpSms` is not reused: it is OTP-only, `twilio` is not installed, and the MSG91 path ignores the HTTP status.
- **No inbound STOP from a real channel.** STOP is recorded by the customer's own toggle or by staff. The code path that a real inbound webhook would call exists and is tested through the mock's `simulateInbound`.
- **No delivery status in wa.me mode.** Opening a link is not proof that a message was sent. The log says "link opened" and the owner can mark "sent" by hand.
- No guest-only or reservation-only phone lists, no stamps or loyalty members, no automations, no birthday auto-send. Those come later.

## 2. Relationship to the Loyalty & Marketing design

`loyalty-marketing.md` (on branch `feature/loyalty-marketing`, unapproved) designed a messaging layer inside its Slice 3. This module builds that layer first and smaller.

| Loyalty & Marketing item | Here |
|---|---|
| `ConsentEvent`, `ConsentState`, `Suppression` | **Reused as designed.** Built here in Slice 1. Loyalty's "minimal consent store" in its Slice 1 is replaced by this one. |
| `MessageTemplate`, `MessageOutbox`, `MessageUsage` | **Reused** with the same names and rules (unique dedupe key, masked log, 90-day TTL, atomic quota). Simplified: no automation fields. |
| Provider interface and mock provider | **Reused as designed.** Adds the `whatsapp_link` mode and `NOT_INTEGRATED` placeholders. |
| Quiet hours, caps, quota (`limits.messagesPerMonth`) | **Reused**, same numbers. |
| `LoyaltyMember` (phone-keyed, per restaurant) | **Overlaps** with `FollowupContact` below. Do not build both. When Loyalty Slice 1 starts, it should adopt `FollowupContact` (add stamp fields to it, or rename it). Loyalty doc needs a note, not changed now. |
| Stamps, rewards, automations, slow-hour offers, segments | **Not built.** Untouched. |
| Feature key `loyaltyMarketing` | Stays for Loyalty. Follow-up uses its own key `customerFollowup`. |
| The existing `Campaign` model and `campaigns` key | Not reused (bonus-points settings only). |

New here, not in the Loyalty design: `FollowupContact`, `FollowupOffer`, `FollowupVoucher`, `FollowupConfig`, the counter redemption flow, the wa.me mode, per-restaurant birthday/anniversary month-day.

## 3. Data model (all additive)

Rules for every model below (enforced by `strictTenant_schema_models`): required, indexed `restaurant` ref; `tenantScopePlugin`; **no** field-level `unique`; every unique index is compound and starts with `restaurant`.

Phone handling: `normalizeMobile` gives a 10-digit number. `phoneKey` = `+91` + 10 digits. `phoneHash` = HMAC-SHA256 of `phoneKey` with `FOLLOWUP_PHONE_HASH_SECRET` (dev falls back to `JWT_SECRET`, as `hashOtp` does; production requires it, declared in `config/index.js`). Only `FollowupContact` stores the readable number. Everything else stores `phoneHash` and a masked display (`+91 ******1234`).

### 3.1 `FollowupContact` (one per restaurant and phone)
- `restaurant`, `phoneKey`, `phoneHash`, `name`, `user` (optional link to the global customer), `source` (`crm`, `staff`, `checkout`, `signup`, `profile`).
- `birthdayMonth`, `birthdayDay`, `anniversaryMonth`, `anniversaryDay` (all optional integers; no year is ever stored).
- Unique `{restaurant, phoneKey}`; index `{restaurant, phoneHash}`.
- Created when consent is first granted, or by the staff "add customer" entry. CRM customers with no contact row are still listed (joined by phone).
- On consent withdrawal the four date fields are cleared.

### 3.2 `ConsentEvent` (append-only)
- `restaurant`, `phoneHash`, `channel` (`whatsapp` | `sms`), `action` (`granted` | `withdrawn`), `source` (`signup` | `profile` | `takeaway_checkout` | `staff_entry` | `stop_reply` | `staff_removed`), `textVersion`, `text`, `user` (optional), `enteredBy` (staff user, required when source is `staff_entry` or `staff_removed`), `ip`, `userAgent`, `at`.
- No updates or deletes through the API. Index `{restaurant, phoneHash, at}`.
- `text` is the canonical wording for `textVersion`, stored from the **server's** version table. The client sends only the version id; an unknown version is rejected.

### 3.3 `ConsentState` (current state, derived)
- `restaurant`, `phoneHash`, `channel`, `status` (`granted` | `withdrawn`), `lastEvent`, `since`.
- Unique `{restaurant, phoneHash, channel}`. Written in the same operation as the event.

### 3.4 `Suppression`
- `restaurant`, `phoneHash`, `reason` (`stop` | `withdrawn` | `complaint` | `admin`), `at`, `source`.
- Unique `{restaurant, phoneHash}`. Never expires.
- **STOP always wins:** while a suppression row exists, nothing is queued or opened, whatever `ConsentState` says.
- Lifting it needs a new **customer-originated** grant (`signup`, `profile`, `takeaway_checkout`). A `staff_entry` grant cannot lift it, and the UI says "customer opted out, they must opt in themselves".

### 3.5 `FollowupOffer`
- `restaurant`, `title`, `description`, `occasion` (`birthday` | `anniversary` | `general` | `winback`), `validFrom`, `validTo` (calendar dates, evaluated in `Restaurant.timezone`, valid through the end of `validTo`), `terms` { `minGuests`, `daysOfWeek[]` (0-6, empty = every day), `note` }, `status` (`draft` | `active` | `paused` | `archived`), `createdBy`.
- Examples it must express: free sweet dish for couples on a date or anniversary (min guests 2); free birthday decoration for group birthdays (min guests 6).
- `paused` and `archived` offers cannot be redeemed.

### 3.6 `FollowupVoucher` (the per-customer code)
- `restaurant`, `offer`, `contact`, `phoneHash`, `code`, `status` (`issued` | `redeemed` | `expired` | `void`), `issuedAt`, `redeemedAt`, `redeemedBy`, `guests`, `billRef` (free text, optional), `billAmount` (optional).
- Unique `{restaurant, offer, phoneHash}`: **one code per (offer, customer), which is also the one-use rule and the send idempotency key.**
- Unique `{restaurant, code}`. Code: 8 characters from the ambiguity-free 32-letter alphabet already in `utils/totp.js` (no I, O, 0, 1), shown as `XXXX-XXXX`, from `crypto.randomInt`. Collision: retry on E11000.
- No link to the coupon system. Staff may type the bill reference and amount for reporting.

### 3.7 `MessageTemplate`
- `restaurant`, `key`, `channel`, `language`, `body`, `category` (`marketing`), `providerTemplateId` and `providerStatus` (empty until a real provider exists), `isDefault`.
- Allowed placeholders, nothing else: `{name}`, `{offer}`, `{code}`, `{valid_till}`, `{restaurant}`. A template with any other placeholder is rejected on save.
- A default template per channel is built into code. A restaurant can edit its copy. The body must include `{code}` and a "Reply STOP to opt out" line (the editor refuses to save without it).
- Unique `{restaurant, key, channel, language}`.

### 3.8 `MessageOutbox` (the send log)
- `restaurant`, `offer`, `voucher`, `contact`, `phoneHash`, `phoneMasked`, `channel` (`whatsapp_link` | `mock` | `whatsapp` | `sms`), `template`, `status`, `skipReason`, `attempts`, `nextAttemptAt`, `claimedUntil`, `providerMessageId`, `costUnits`, `createdBy`, `openedAt`, `sentAt`, `createdAt`.
- `status`: `pending`, `claimed`, `ready` (wa.me, waiting for the owner), `opened`, `sent`, `delivered`, `failed`, `cancelled`, `skipped`.
- `dedupeKey` = `offer:{offerId}:{phoneHash}`. Unique `{restaurant, dedupeKey}`.
- **No phone number and no message body is stored.** The number is read from `FollowupContact` at send time, the body is rendered at send time.
- TTL: terminal rows expire 90 days after `createdAt` (`expireAfterSeconds`, same pattern as `webhookDelivery`).
- Indexes: `{restaurant, status, nextAttemptAt}`, `{restaurant, offer, createdAt}`.

### 3.9 `MessageUsage` (quota and caps)
- `restaurant`, `period` (`YYYY-MM`) and `day` (`YYYY-MM-DD` in the restaurant timezone) counters: `monthSent`, `daySent`, `limit` snapshot.
- Unique `{restaurant, period, day}`. Reserved with an atomic `$inc` guarded by the cap, released on permanent failure.
- Per-contact counters (max 1 marketing message per contact per day, 4 per month, across all offers) are counted from the outbox.

### 3.10 `FollowupConfig` (one per restaurant)
- `mode` (`whatsapp_link` default | `mock`), `quietStart` 09:00 and `quietEnd` 21:00 (can only be narrowed, never widened beyond 09:00 to 21:00), `dailyCap` (default 200), `perContactPerDay` 1, `perContactPerMonth` 4, `defaultChannel`.

### 3.11 Changes to existing schemas
- `SubscriptionPlan.FEATURE_KEYS`: add `customerFollowup`. `SubscriptionPlan.limits`: add `messagesPerMonth` (default 0).
- `staffDefaults`: add `followup` and `followupUnmask` permissions.
- `Order`: no change. Consent given at checkout is recorded as a `ConsentEvent`, not stored on the order.
- `TenantAudit.ACTIONS`: add `followup.offer_created`, `followup.send_batch`, `followup.voucher_redeemed`, `followup.consent_staff_entry`, `followup.consent_removed`, `followup.phone_unmasked_export`.
- User, Coupon, Campaign: no change.

## 4. Safety rules

Every rule has a test. Gates are checked **when queuing** and again **when sending** (worker tick, or the moment the owner taps "open" in wa.me mode).

1. **Opted in only.** The customers page lists everyone with a phone, shows consent status, and **blocks** the send action for anyone without `ConsentState.granted`. The server refuses them even if the client sends their id. wa.me mode is not an exception.
2. **STOP always wins.** Suppression is checked before consent. Staff cannot lift it (3.4).
3. **Quiet hours.** Marketing messages only between `quietStart` and `quietEnd` in `Restaurant.timezone` (new helper built on `safeTz`; none exists today). A queued row outside the window is rescheduled to the next window, not failed. In wa.me mode, "open" is refused outside the window with the next allowed time shown. (Owner may prefer a warning only; see decisions.)
4. **One send per (offer, customer).** Database-level: the voucher unique index and the outbox `dedupeKey`. Two parallel send requests produce one voucher and one outbox row; the second reports `already_sent`. (The existing webhook dedupe is check-then-create and is not race-proof, so it is not copied.)
5. **Caps and quota.** Per contact: 1 per day, 4 per month. Per restaurant: `dailyCap`. Per plan: `limits.messagesPerMonth` on provider channels (`mock`, and later `whatsapp` or `sms`). wa.me opens count toward the daily cap but not the monthly quota, because they cost the platform nothing. When a cap or quota is reached the remaining rows are `skipped` with a reason and the UI says how many.
6. **Skip tenants that should not send.** Restaurant status `suspended` or `cancelled`, trial `locked` or `read_only` (`utils/trialLock`), or `customerFollowup` missing from the plan (`hasFeature`): rows are `skipped` and the page shows a locked state. The HTTP middleware already blocks writes; the worker and the wa.me "open" call check again because they can run outside a normal request.
7. **Tenant isolation.** Models carry the plugin. Every id from a request body (`contactIds`, `offerId`, `templateId`, voucher id) is checked with `refOwned` or `refsOwned`, returning 400 on false. The worker scans inside `runAsSystem`, then handles each row in `runAsTenant`, and every update filter includes `restaurant`. Voucher codes are unique per restaurant, so another restaurant's code is "not found".
8. **No phone numbers in logs.** The outbox and API logs carry `phoneMasked` only. `logger` calls in this module never receive a phone, name or message body. The CRM export and list mask phones unless the user has `followupUnmask` or is an admin. Unmasked access to the export is audit-logged.
9. **Retention.** Outbox terminal rows: 90 days. `ConsentEvent`: kept (it is the evidence); the retention period needs legal review (decision D7). `Suppression`: kept. `FollowupContact`: deleted on a customer erasure request, which is a later slice.
10. **Code lookups are rate limited.** A per-user limiter on lookup and redeem, plus a lockout after repeated misses, so codes cannot be guessed.
11. **Birthday data.** Stored only on `FollowupContact`, only with consent, month and day only, cleared on withdrawal. `User.dob` and `User.anniversary` are not read anywhere in this module.
12. **No real messages.** The only providers are `whatsapp_link` (nothing is sent by the platform) and `mock` (log only, no network). A real provider name resolves to `NOT_INTEGRATED` and fails permanently.

## 5. Provider interface

```
MessagingProvider {
  name, channels, capabilities { needsTemplateApproval, maxPerSecond }
  send({ to, channel, template, variables, idempotencyKey, meta })
      -> { ok, status, providerMessageId, retryable, errorCode, costUnits }   // never throws
  submitTemplate(template)      -> { ok, providerTemplateId, status }
  getTemplateStatus(id)         -> { status }
  verifyInbound(request)        -> { ok, from, text } | { ok: false }
}
```

- Registry: `utils/messaging/index.js`, chosen by `FollowupConfig.mode`, default `whatsapp_link`.
- **`mock`:** logs one JSON line per send with the phone masked, auto-approves templates, honours the idempotency key, fails retryably for numbers ending `0000` and permanently for `0001`, `simulateInbound('STOP', phone)` calls the shared STOP handler. No network code.
- **`whatsapp_link`:** `send` is not called. The outbox row becomes `ready`. `POST /followup/outbox/:id/open` re-checks every gate, renders the template, returns `https://wa.me/<digits>?text=<encoded>` and sets `opened`. The owner taps it in their own WhatsApp. "Mark sent" is manual.
- **`whatsapp`, `sms`:** placeholders that return `{ ok: false, retryable: false, errorCode: 'NOT_INTEGRATED' }`. What the real adapters will need (not built): Meta business verification and approved templates (marketing category), per-message cost recording, delivery and inbound webhooks with signature checks; for SMS in India, TRAI DLT entity, sender ID and per-template registration, DND handling, and a decision on whether the platform or each restaurant owns the DLT entity.
- Retry (worker only, for the future real providers): backoff 1m, 5m, 30m, 2h, 6h, max 5 attempts, permanent failure releases the quota unit. `scheduleJob('followup-outbox', 30s)`, disabled by `FOLLOWUP_OUTBOX_DISABLED`, claim with a 2-minute lease as `webhookService.processDueDeliveries` does.

## 6. Where consent is captured

All four write a `ConsentEvent` and `ConsentState` through one service function, `followupConsent.record(...)`. The checkbox is **unticked by default** and states the restaurant name, the channel and "Reply STOP to opt out". The restaurant comes from the active restaurant slug header for customer requests.

| Point | UI | API | Source |
|---|---|---|---|
| Signup | Unticked checkbox on step 2 of `Login.jsx`, below the terms checkbox. Not required. | `POST /auth/register` gains optional `followupConsent: true` and `followupConsentVersion`. Recorded after the user is created, for the restaurant in the slug header. | `signup` |
| Profile | New "Offers from this restaurant" section in `EditProfile.jsx`: toggle plus optional birthday and anniversary (month and day pickers). | `GET/PUT /followup/me` (customer token + slug header) | `profile` |
| Takeaway checkout | Unticked checkbox beside the phone field in `ContactPhoneSection.jsx`. | `POST /orders` body gains optional `followupConsent: true`; `orderCreateService` records it after the order commits, never failing the order if recording fails (error code logged). Valid only when the phone is a valid Indian mobile. | `takeaway_checkout` |
| Staff entry | "Customer agreed to receive offers" checkbox in `AddTakeawayOrderModal.jsx` and in the new **Add customer** modal on the Follow-up page. | `POST /followup/contacts` (and the order payload for the modal) | `staff_entry`, with `enteredBy` = staff user |

Notes:
- A guest ticking the checkbox at checkout creates a `FollowupContact` and appears in the list. This slightly widens "guests later". It can be dropped by recording the event only (decision D3).
- The Google "add mobile" step has no consent tick until `feature/signup-phone-otp` lands. One small follow-up then.
- The privacy page text must mention WhatsApp and SMS offers, and the processors. Wording needs your or legal's review.

## 7. API (all under `/api/v1/followup`)

Admin chain: `protect, adminOnly, attachTenant, featureGate('customerFollowup'), checkPermission('followup')`. Every new route needs a row in `roleMatrix` `EXPECTED`.

| Method and path | Purpose |
|---|---|
| `GET /customers` | Server-side search, filter and paging. Query: `search`, `filter` (`optedIn`, `birthdayThisMonth`, `anniversaryThisMonth`, `lapsed`, `vip`), `lapsedDays`, `page`, `limit`, `sort`. Returns name, masked phone, last visit, visits, total spend, tag, birthday and anniversary (month, day), consent status. Join key: `phoneKey`. |
| `GET /customers/:key` | Detail: consent history, vouchers, sends. `:key` is the `phoneHash`. |
| `POST /contacts` | Staff add by phone: name, phone, `agreed`, optional birthday and anniversary. Records `staff_entry`. |
| `PUT /contacts/:key` | Edit birthday and anniversary (needs granted consent). |
| `POST /contacts/:key/consent` | `action: 'withdrawn'` (staff "customer asked to stop", also writes a suppression) or `'granted'` (staff entry, refused if suppressed). |
| `GET/POST /offers`, `PUT /offers/:id`, `POST /offers/:id/pause`, `/archive` | Offer CRUD. |
| `GET /offers/:id/stats` | Sent, opened, redeemed counts. |
| `GET /templates`, `PUT /templates/:id`, `POST /templates/preview` | Template list, edit, render with sample values. |
| `POST /offers/:id/send` | Body: `contactKeys[]` or `{ allMatching: true, filter }` (max 2000), `channel`. `?preview=true` returns counts by outcome (`eligible`, `no_consent`, `suppressed`, `already_sent`, `capped`, `outside_hours`, `no_phone`) and creates nothing. Otherwise creates voucher + outbox per eligible contact in one idempotent step. |
| `GET /outbox` | Send log, filter by offer, status, date. |
| `POST /outbox/:id/open`, `/mark-sent`, `/cancel` | wa.me flow. |
| `GET /vouchers`, `POST /vouchers/lookup`, `POST /vouchers/:id/redeem`, `/void` | Lookup never consumes. Redeem takes `guests`, optional `billRef`, `billAmount`, checks the gates in 8 below, marks redeemed with one atomic update. |
| `GET/PUT /config`, `GET /usage` | Mode, quiet hours, caps, quota use. |

Customer routes (`protect`, customer role, slug header): `GET/PUT /followup/me`.

**Redemption checks (server, in order):** tenant owns the voucher; offer active; today within `validFrom` to `validTo` in restaurant timezone; weekday allowed; `guests >= terms.minGuests`; voucher status `issued`; then atomic `findOneAndUpdate({_id, status:'issued'})`. Error codes: `VOUCHER_NOT_FOUND`, `OFFER_INACTIVE`, `OFFER_EXPIRED`, `OFFER_NOT_STARTED`, `WRONG_DAY`, `MIN_GUESTS`, `ALREADY_REDEEMED`.

**CRM changes (existing endpoints):**
- `visitCount` and `lastVisit` count only paid, non-cancelled orders, using the same filter as `totalSpent`. `lastVisit` becomes an ISO date string.
- `phone` is masked unless the user is an admin role or has `followupUnmask`. The XLSX export follows the same rule (the export is client-side from the list, so it exports the masked value). Response keys unchanged, plus `phoneMasked: boolean`.
- Detail view shows birthday and anniversary from `FollowupContact` (month and day) or "Not shared", instead of the hard-coded "N/A".

## 8. Admin screens

New nav item "Customer Follow-up" (`permission: 'followup'`, `feature: 'customerFollowup'`), route `/admin/followup`, page gated with `RequireFeature`. Five tabs:

1. **Customers.** Table: name, masked phone, last visit, visits, total spend, birthday, anniversary, consent badge (Opted in, Not asked, Opted out). Search, filter chips (opted in, birthday this month, anniversary this month, lapsed N days, VIP), row checkboxes, "select all matching". Opted-out and not-asked rows show a lock icon and cannot be sent to. Actions: Add customer, Send offer (opens the send drawer), Unmask (if permitted).
2. **Offers.** List with status and counts; create/edit modal (title, description, occasion, dates, minimum guests, days, note); pause and archive.
3. **Send.** The drawer: choose offer, channel, template (with live preview using a sample customer), dry-run counts by outcome, confirm. In wa.me mode the result is a queue: one row per customer with an **Open WhatsApp** button, then **Mark sent**.
4. **Log and redemptions.** Send log (who masked, when, channel, status, reason), offer stats (sent, opened, redeemed), redeemed list.
5. **Redeem.** Type or paste a code, see offer, customer first name, masked phone, validity and terms, enter guests, press Redeem. Lookup does not consume.

Settings sub-tab: mode, quiet hours, caps, templates, usage this month.

Later slice: a waiter-app page for redeeming at the counter (the Waiter app is the staff app; no separate mobile-waiter app exists in these repos).

Customer-facing: signup checkbox, profile "Offers from this restaurant" section, takeaway checkbox, staff modal checkbox. Reuse `ConfirmModal`, `SkeletonRows`, `ToggleSwitch`, `SubmitButton`, `FormField`, react-query like `CRMDashboard`. API group `followupAPI` in `utils/api.js` (pattern: `incentiveAPI`).

## 9. Plan gating and permissions

- Feature key `customerFollowup` in `FEATURE_KEYS`, `planLineup` (`ALL_OFF` false, **Gold and Premium true**), `FEATURE_LABELS` (backend and frontend), `moduleAccess.MODULE_KEYS`. Existing tenants need a back-fill script like `applyPlanLineup2026.js` (written, not run).
- Plan limit `limits.messagesPerMonth` (default 0; Gold 0, Premium to be set). With 0, only wa.me and mock modes work; provider channels are blocked until a real provider exists, so nothing is sold that is not built.
- Permissions: `followup` (all of the module) and `followupUnmask` (see full phones). Admin passes both by design (`checkPermission`); managers get neither by default. `followupUnmask` is `adminOnly` in the staff modal, like `incentives`. The permission lists are duplicated in the backend (`staffDefaults.js`) and frontend (`AddStaffModal.jsx`); both must be edited.

## 10. Tests that will break or need changes

Existing tests (found by reading, not run):

| Area | Test | Why |
|---|---|---|
| Plans | `featureAccess.test.js` "every plan sets every module explicitly" (~188) and the per-tier on-keys test (~198-215) | New key in every plan and in the tier lists. |
| Plans | `featureGateBilling.test.js` public plan shape (~375-423) | Breaks only if `messagesPerMonth` is added to the public plan limits. Keep it internal. |
| Plans | `superadminOps.test.js:407` | Public output must not leak `messagesPerMonth` (same intent as `apiRateLimit`). |
| Frontend plans | `misc.test.js:297-303` (labels match backend), `IncentivesModule.test.jsx`, `PlanFormModal.trialTier.test.jsx:35`, `PlanFormModal.cyclePrices.test.jsx` | New label, module key, and the plan editor payload if it sends the new limit. |
| Routes | `roleMatrix.test.js` inventory tests (~602-650) | Every `/followup` route needs an `EXPECTED` row. Voucher and consent routes with customer auth need their own rows. |
| OpenAPI | `openapiSpec.test.js` and `docs/openapi/internal.json` | Regenerate; unparsed routes land in `stats.skipped` and fail. |
| CRM | `reportsExports.test.js:483-545` (exact `LIST_KEYS`, `visitCount`, spend, detail history) | Added `phoneMasked`, visit rule, detail fields. |
| CRM | `strictTenant_people_marketing.test.js:89-125`, `heldOrderAudit.test.js:111-115`, `tenantIsolation.test.js:233` | Visit rule excludes held and unpaid orders. |
| Tenancy | `strictTenant_schema_models.test.js` and its static audit, `strictTenant_schema_unique.test.js:105-139` | Nine new models; compound uniques; fixture generator may need to learn the new ref names (`offer`, `voucher`, `contact`). |
| Tenancy | `REVIEWED_EXEMPT_FILES` in the static audit | Any `AUDIT-EXEMPT` in the worker file must be listed. |
| Auth | `authFlows.test.js:98-160` register and `947-1005` profile | Additive; new tests for the consent flag. |
| Orders | order create suites | Additive; one new test for `followupConsent` not failing an order. |
| Frontend | `Login.test.jsx` register block, `AddTakeawayOrderModal.test.jsx`, Cart tests | Additive checkbox; add tests. |

New tests (Phase 3, each fails before and passes after):
opted-out and never-asked customers are never queued, even if their id is sent; STOP respected, including after a staff grant; staff grant cannot lift a STOP; one voucher and one outbox row per (offer, customer) even under parallel requests; tenant isolation (other tenant's contact, offer, template, voucher and code); expired, not-started, paused and wrong-day offers cannot be redeemed; minimum guests enforced; a code can be redeemed once; lookup does not consume; monthly quota and daily cap stop sending and report skips; quiet hours reschedule; suspended, cancelled and trial-locked tenants skip; outbox and logs contain no phone or body; consent text comes from the server's version table; withdrawal clears birthday and anniversary; `User.dob` never used; wa.me "open" re-checks consent; CRM visit rule, masking and export.

Commands: backend unit `npx jest <file> --forceExit`; integration `npx jest --config jest.integration.config.js --runInBand <file>` through `tools\run-suite.js` (one at a time); `npm run audit:tenant`; frontend `npx vitest run <file>`.

## 11. Phased plan and effort

Effort is one developer; the slices can be built by parallel agents in separate worktrees, with suites run one at a time.

**Slice 1: smallest useful release (about 4 weeks).** List, consent, offers, wa.me send, send log, counter redemption.
- 1a (1.5 wk): plan key, permissions, config var, `FollowupContact`/`ConsentEvent`/`ConsentState`/`Suppression`, consent service, four capture points, CRM small fixes (visits, masking, birthday and anniversary in detail), customers endpoint and Customers tab.
- 1b (1.5 wk): `FollowupOffer`, `FollowupVoucher`, templates, `MessageOutbox`, `FollowupConfig`, send preview and send with all gates, wa.me open and mark-sent, Offers, Send and Log tabs.
- 1c (1 wk): lookup and redeem, Redeem tab, offer stats, roleMatrix, OpenAPI, full test pass, browser check on a throwaway stack.

**Slice 2 (about 1.5 weeks):** async worker and mock provider, `MessageUsage`, monthly quota and usage view, retries, plan limit in the plan editor, `simulateInbound` STOP.

**Slice 3 (about 1 week):** waiter-app redeem page, "due this week" list for birthdays and anniversaries, customer-side "my offers", masked export from the Follow-up page, erasure tool for a contact.

**Slice 4 (separate project, 2-3 weeks plus external approvals):** real WhatsApp (BSP or Cloud API) and SMS-DLT adapters, delivery and inbound webhooks, template submission. Not started, not designed in detail here.

## 12. Decisions (approved 2026-11-30)

- **D1.** Full phone numbers only for the tenant owner and for staff with the explicit `followupUnmask` permission ("View full phone numbers"). Everyone else, including other admins and managers, sees masked numbers. Every unmasked response and every export is audit-logged (`followup.phone_unmasked`, `followup.export`).
- **D2.** wa.me "open" is blocked outside 09:00-21:00 in `Restaurant.timezone`, and the response says when it opens again. (Slice 1b.)
- **D3.** Guests who tick consent at takeaway checkout are listed. The checkbox is separate, unticked, and not implied by the order-call phone.
- **D4.** A STOP reply is platform-wide (shared sender number). A withdrawal in the profile applies to that restaurant only. Both scopes are config (`FOLLOWUP_STOP_REPLY_SCOPE`, `FOLLOWUP_PROFILE_WITHDRAWAL_SCOPE`, `FOLLOWUP_GRANT_LIFTS_PLATFORM_STOP`) so they can change after legal review.
- **D5.** wa.me sends count toward the daily cap, not the monthly quota; the count is recorded. (Slice 1b.)
- **D6.** `FOLLOWUP_PHONE_HASH_SECRET` is declared in config only; this work does not set or generate it. See `docs/followup-deploy-notes.md`: changing it breaks every stored hash. Production has no fallback and answers 503 `FOLLOWUP_NOT_CONFIGURED` until it is set.
- **D7.** Retention after withdrawal is config (`FOLLOWUP_CONSENT_RETENTION_DAYS`, default 1095, 0 = keep). Enforced by the erasure slice, not yet by any job. Suppression hashes are kept indefinitely.
- **D8.** Gold and Premium get `customerFollowup`. Premium `limits.messagesPerMonth` is 1,000; Silver and Gold 0.
- **D9.** Up to two reminders per voucher. A reminder reuses the same code, has its own send key (offer, customer, reminder number), and never creates a second code. (Slice 1b.)

## 13. Slice 1a status

Built: plan key and permissions, consent store (events, state, suppression, platform suppression, contacts), the four capture points (signup, profile, takeaway checkout, staff entry), CRM fixes (visits need a paid, non-cancelled order; masked phones; birthday and anniversary in detail), customers list and detail, staff add/consent endpoints, export audit. Not built (1b and later): offers, vouchers, templates, outbox, wa.me, quiet hours, quotas, redemption.

## 14. Slice 1b and 1c status (as built)

**Sending (wa.me link mode only).** The platform sends nothing. The owner opens a prefilled wa.me link in their own WhatsApp, presses send, then marks the message "sent" by hand. The UI therefore says **Queued, Opened, Marked sent, Redeemed** and never "delivered".

- Offers list counts: `{ queued, opened, markedSent, redeemed }`. Stats: `{ vouchersIssued, queued, opened, markedSent, reminders, redeemed, skipped, cancelled }`.
- Send and remind outcomes: `eligible, not_found, no_consent, suppressed, already_sent, capped, offer_inactive` (reminders also `no_voucher, voucher_closed, not_sent_yet, max_reminders`). The earlier `no_phone` outcome was removed: customers without a phone are never loaded and `FollowupContact.phoneKey` is required, so it could not occur.
- **Re-queue** (`POST /followup/outbox/:id/requeue`): an explicit owner action that returns a CANCELLED message to the queue with the same row, same voucher, same code and same dedupe key. Consent, STOP, offer state and voucher state are re-checked at that moment. It does not touch the reminder counter and does not use the daily or per-customer caps (those are checked when the link is opened). Audit action `followup.requeue`.
- **Redemption** (`POST /followup/vouchers/lookup`, `POST /followup/vouchers/:id/redeem`, `GET /followup/vouchers`): lookup never consumes a code and shows the offer, terms, valid dates, the customer's first name and a state (`redeemable, redeemed, expired, not_started, offer_paused, offer_archived, offer_draft, wrong_day, void`). Redeem needs guests (at least the offer's minimum) and an optional table or bill note (120 characters), and records who redeemed and when. The write is one atomic update on `status: 'issued'`, so only one of two staff redeeming at once wins and the other gets `ALREADY_REDEEMED`. Redemption does not need marketing consent. Audit action `followup.voucher_redeemed` (ids and counts only).
- **Lookup rate limit** (counted at three scopes, always inside one restaurant, stored in `FollowupLookupGuard` with a TTL): per staff user 30 lookups a minute and 8 misses; per caller IP (stored as a hash, never the raw address) 60 and 24; restaurant-wide 120 and 60. Misses are counted over 10 minutes; reaching a scope's miss limit locks that scope for 15 minutes (429 `LOOKUP_RATE_LIMITED` with `retryAfterSeconds`), even for a valid code. The IP and restaurant limits are higher because several staff share the till's wifi. Unknown and other-tenant codes both return the same 404.
- **Counter access**: lookup and redeem are open to admins, to managers with `followup` or `followupRedeem`, and to waiters and captains the owner has granted the per-staff permission `followupRedeem` (off by default). The same rate limit and audit apply. Listing redemptions still needs `followup`.
- **Void redemption** (`POST /followup/vouchers/:id/void`, tenant owner only, `reason` 3 to 200 characters required): one atomic write moves a redeemed voucher back to `issued`; the same voucher, code and unique key are reused (no second voucher is ever created, so one use per customer still holds). The undone redemption is kept in `redemptionHistory`, `redemptionsVoided` counts the voids, audit action `followup.redemption_voided`. Void and redeem race safely: only one acts on a given redemption.

## 15. Slice 2 and 3 status (as built)

**Test mode (mock provider) and the worker.** `FollowupConfig.mode` is `whatsapp_link` (default) or `mock`. In mock mode a send or remind queues outbox rows with channel `mock`, status `pending`; a background worker (`services/followupWorker.js`, `scheduleJob('followup-outbox', 30s)`, off with `FOLLOWUP_OUTBOX_DISABLED`) claims due rows atomically with a 2-minute lease, re-checks every gate at send time (consent, STOP, restaurant status, trial lock, plan feature, offer and voucher state, quiet hours -> reschedule, per-contact and daily caps, monthly quota) and calls the provider in `utils/messaging/`. The mock provider sends nothing (no network), logs a masked line, honours the idempotency key, fails retryably for numbers ending 0000 and permanently for 0001. Retries back off 1m, 5m, 30m, 2h (max 5 attempts). `whatsapp` and `sms` are placeholders returning NOT_INTEGRATED. `POST /followup/outbox/run-now` (mock mode only, 409 NOT_MOCK_MODE otherwise) processes the caller's restaurant on demand. `POST /followup/mock/inbound` simulates a customer reply (STOP etc.); refused in production, because a platform-wide STOP from an owner would suppress a number for every restaurant.

**Monthly quota.** `MessageUsage` also counts provider sends per day and per month (`limits.messagesPerMonth` of the plan; 0 = provider channels not included, rows are skipped `QUOTA_NOT_INCLUDED`; used up = `QUOTA_EXHAUSTED`). wa.me opens never count toward the monthly quota (D5). Any non-successful attempt releases its reserved units. `GET /followup/usage` keeps its old keys and adds `mode`, `providerSent`, `today` and `month`.

**Slice 3.** `GET /followup/due?days=` (consented customers whose birthday or anniversary falls in the next N days), `GET /followup/customers/export` (CSV, masked unless the owner or `followupUnmask` asks for `unmask=1`; audited; formula-injection guarded; 5,000-row cap), `DELETE /followup/contacts/:key` (owner only, reason required: deletes the contact and its consent state, cancels queued messages, voids unused codes; hash-only consent events and suppressions are kept so a STOP still holds), `GET /followup/my-offers` (a logged-in customer's own open codes).

Still not built: real WhatsApp Business, SMS and DLT adapters, delivery and inbound webhooks, template submission (Slice 4, needs external accounts and approvals).

## 16. Slice 4 status (as built): your own WhatsApp account and automations

**Own WhatsApp Business Cloud API account (decision: each restaurant connects its own Meta account).** The owner pastes Phone Number ID, WhatsApp Business Account ID, a permanent access token and the app secret under Settings. Secrets are encrypted at rest (AES-256-GCM, key `FOLLOWUP_CREDENTIALS_KEY`), write-only over the API (only the last 4 characters of the token are ever shown) and never logged. `PUT/DELETE /followup/whatsapp` and `POST /followup/whatsapp/verify` are owner-only; `PUT` verifies the credentials against the Graph API. Meta bills the restaurant directly.

**Templates.** WhatsApp only lets a business start a conversation with a Meta-approved template. Each message (offer, reminder, and the five automation messages) can be submitted from Settings (`POST /followup/templates/:key/submit`, category MARKETING, `{name}`-style placeholders mapped to `{{1}}, {{2}}...`) and refreshed with `POST /followup/templates/sync`. Editing an approved template resets it to "not submitted". Mode `whatsapp` (automatic sending from the owner's number) can only be chosen when the connection is connected and every template in use is approved (409 `WHATSAPP_NOT_READY` lists what is missing).

**Sending and receipts.** In mode `whatsapp` the existing worker sends through the owner's connection with all send-time gates (consent, STOP, caps, quiet hours, quota). Meta's webhook (`GET/POST /api/v1/webhooks/whatsapp/:hookToken`, token per restaurant, `X-Hub-Signature-256` checked with the app secret) updates each message: Sent, Delivered, Read, Failed, and handles a customer's STOP reply (suppression plus cancelling queued messages). Delivered/Read exist only for real WhatsApp rows; wa.me and test-mode rows keep their own labels.

**Automations** (`/followup/automations`): birthday, anniversary, inactive customers, offer-code expiry reminder, first-visit thank-you with a Google review link. Each is switched on with its offer and settings; a 15-minute job (`FOLLOWUP_AUTOMATION_DISABLED` turns it off) queues messages exactly like a manual send, with a database-level once-per-customer-per-period guard, consent/STOP/quiet-hours/cap checks, a preview with no side effects, "Run now", and an activity log. In wa.me link mode automations only prepare messages for the owner to open; in test and WhatsApp modes they are sent by the worker.

Not built: SMS and DLT, media/interactive messages, replies other than STOP, Meta Embedded Signup (platform-level onboarding).
