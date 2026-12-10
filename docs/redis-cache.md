# Redis cache (user + restaurant)

Every authenticated request used to read two documents from MongoDB before
doing any real work: the **user** (`middlewares/authMiddleware.js`) and the
**restaurant** (`middlewares/tenantContext.js`). With `REDIS_URL` set, both are
served from Redis instead, shared by every backend instance.

Off by default. It turns on with `REDIS_URL` (the same switch as shared rate
limits and the Socket.IO adapter) and can be turned off on its own with
`REDIS_CACHE_DISABLED=true`.

## Files

| File | Role |
|---|---|
| `utils/redisCache.js` | Generic read-through cache: `remember`, `invalidate`, `invalidatePrefix`, timeouts, circuit breaker, single-flight, stale-write guard, `stats()` |
| `utils/modelCache.js` | `findById` cache for a Mongoose model + the Mongoose plugin that invalidates it on every write |
| `utils/authCaches.js` | `userCache` (20 s) and `restaurantCache` (30 s) |
| `models/user.js`, `models/restaurant.js` | attach the invalidation plugin |

## Rules it follows

1. **MongoDB is the truth.** A miss, an error, a timeout, a dead Redis or a
   corrupt entry all fall back to the normal query. A request never fails
   because of Redis.
2. **Never stale after an app write.** Any write through Mongoose
   (`save`, `updateOne`, `findOneAndUpdate`, `updateMany`, `deleteOne`, …)
   drops the cached copy before the write returns. So password change,
   "log out everywhere", deactivation, role change, plan change, tenant
   suspension and tenant deletion apply on the next request.
3. **Backstop TTL.** Writes that bypass Mongoose (`Model.collection.*`, the
   mongo shell, a script using the raw driver) cannot be seen; the entry
   expires after the TTL. Keep scripts on Mongoose models, or flush the cache
   (below) after running them.
4. **No secrets.** The cached document has exactly the fields a normal
   `findById` returns: the password hash and every `select: false` field
   (2FA secret, recovery hashes, private CRM notes) are not stored.
5. **`null` is never cached**, so "not found" cannot outlive creation.
6. **A read that started before a write cannot store its old value** (in the
   same process). A write made by *another* instance during a read can leave
   the old value for at most the TTL.

## Failure behaviour

Commands fail fast (no offline queue) with a per-call deadline
(`REDIS_CACHE_TIMEOUT_MS`, default 150 ms). Three consecutive failures open a
circuit breaker for 5 s during which Redis is skipped entirely. When Redis
returns, caching resumes by itself.

## Operating it

* **Local**: `REDIS_URL=redis://127.0.0.1:6379` in `.env`, restart the backend.
  (On this machine Memurai already listens on 6379.)
* **Look at it**: `redis-cli --scan --pattern 'bd:cache:*' | head`;
  `redis-cli GET bd:cache:user:<id>`; `redis-cli TTL bd:cache:user:<id>`.
* **Flush it** (safe at any time, the next requests just reload):
  `redis-cli --scan --pattern 'bd:cache:*' | xargs redis-cli del`.
* **Turn it off without a deploy**: set `REDIS_CACHE_DISABLED=true`, restart.
* **Shared Redis between environments** (local + live, or staging + live):
  give each its own `REDIS_CACHE_PREFIX`, or better its own Redis. Two
  environments that share a MongoDB must share the cache too, or one will
  serve data the other just changed.
* **Production Redis** must be private (VPC / allow-listed) and password
  protected: the entries hold user profile data (name, email, mobile, role).
* Memory: one user ≈ 1–2 KB, one restaurant ≈ 3–5 KB, each for 20–30 s. Even
  tens of thousands of active users fit in a few tens of MB.
  Use `maxmemory-policy allkeys-lru` (or `volatile-lru`; every entry has a TTL).
* Counters (`redisCache.stats()`): hits, misses, sets, invalidations, flushes,
  errors, timeouts, bypassed, staleSetsSkipped, coalesced, corrupt.

## Adding another cached model

```js
// utils/authCaches.js
const menuCache = createModelCache({ name: 'x', model: () => require('../models/x'), ttlEnv: 'REDIS_CACHE_X_TTL_S', defaultTtlS: 30 });
// models/x.js, before mongoose.model():
xSchema.plugin(require('../utils/authCaches').xCache.plugin);
// reads:   const doc = await xCache.getById(id);
```
Do NOT cache money, order state or anything that must be exact.

## Tests

* `__tests__/redisCache.test.js` – unit (fake Redis): TTL, types, single-flight,
  stale-write guard, outage / hang / breaker.
* `__tests__/integration/redisAuthCache.test.js` – whole app: used, never stale
  after each kind of write, no secrets, tenant isolation, cache on == off,
  Redis trouble.
* `__tests__/integration/redisCacheReal.test.js` – the same against a real
  Redis (`TEST_REAL_REDIS_URL=redis://127.0.0.1:6379`).
* Any integration suite can be run with the cache on:
  `TEST_FAKE_REDIS_CACHE=1 node tools/run-suite.js <dir> <suite>`.


## Customer menu bundle (GET /public/menu-bootstrap)

The page every QR scan loads. The finished JSON response is cached per
(slug, branch, kiosk, limit): key `menu:<slug>:<branchId or empty>:<0|1>:<limit>`
(full key `bd:cache:menu:...`), TTL `REDIS_CACHE_MENU_TTL_S` (default 30 s).
Code: `utils/menuBundleCache.js`, wiring in `controllers/publicMenuBootstrapController.js`.

- **Stored:** only complete 200 responses, as plain JSON (byte-for-byte what a
  miss returns). 404 / 403 / partial (`_errors`) bundles and a made-up branch
  id are never stored (no key pollution).
- **Invalidation:** `menuBundleCache.plugin` on MenuItem, Combo, Category,
  Promotion, Coupon, Settings, Branch and Restaurant flushes every `menu:*`
  entry on any Mongoose write (save, update*, findOneAnd*, delete*, insertMany,
  bulkWrite), so an admin edit shows on the next customer load. One tenant's
  edit flushes all tenants' menu entries: deliberate (rare writes, one-round-trip
  rebuild, no slug-to-id index to go stale).
- **Writes that do NOT flush** (they cannot change the bundle): MenuItem
  `orderCount`, Coupon `usageCount`, Settings outside general / taxes /
  operatingHours / reservation (printer heartbeat, wallet, notifications). The
  order counter's `bulkWrite` is wrapped in `skipInvalidation()`. Any NEW hot
  write to these models must do the same, or it empties the cache on every call.
- **Not seen:** writes that bypass Mongoose, and time-driven changes (an item's
  weekday schedule, a promotion's start/end); the TTL bounds both.
- **Browsers** still keep the response for 60 s (existing Cache-Control), so an
  edit can take up to a minute to reach an already-open customer page.
- **Test:** `npm run test:integration -- redisMenuCache` (26 tests).


## Customer lists and public pages

Same cache, same invalidation, whole GET responses. Code: `utils/responseCache.js`
(the wrapper), `utils/cachedRoutes.js` (which handlers, which query parameters),
wired in `routes/menuRoute.js`, `comboRoute.js`, `categoryRoute.js`, `publicRoute.js`.

| Endpoint | Key (under `bd:cache:menu:~`) | Notes |
|---|---|---|
| GET /menu | `menu-list:<tenant>:<branch>:<auth 0/1>:<query>` | customers only |
| GET /combos | `combo-list:...` | customers only |
| GET /categories | `category-list:...` | customers only |
| GET /public/restaurants | `directory:<>:<query>` | no `q` text |
| GET /public/restaurants/:slug | `profile:<slug>:` | |
| GET /public/restaurants/:slug/branches | `branches:<slug>:` | unknown slug not stored |
| GET /public/restaurants/:slug/landing | `landing:<slug>:<branch>` | |

- **Staff are never served from it**: `isStaffCaller` bypasses, so dashboards show
  fresh, unfiltered data (drafts, archived) and never fill the customer entries.
- **Only a closed set of query parameters is cached** (page, limit, category, status,
  type, sort, isHealthy, branch, branchScope, kiosk, withCount; short, plain
  strings). Free-text `search`, `ids`, `q`, unknown parameters, over-long values,
  unknown slugs and unknown branches BYPASS the cache, so a caller cannot fill Redis.
- **Keys carry everything that changes the answer**: tenant, the customer's active
  branch (X-Branch-Id), and whether an Authorization header was sent (it flips
  Cache-Control to no-store). A hit replays the stored Cache-Control / Vary headers.
- **Invalidation**: they live under `menu:`, so the `menuBundleCache.plugin` hooks
  (menu item, combo, category, promotion, coupon, settings, branch, restaurant)
  clear them with the customer menu bundle. Settings changes that matter: general,
  taxes, operatingHours, reservation, delivery, landingPage.
- **Lifetime** `REDIS_CACHE_MENU_TTL_S` (default 30 s); it also bounds time-driven
  answers ("open now", availability windows) and the bestseller order (orderCount
  bumps deliberately do not flush).
- **Adding another endpoint**: add a rule set and a `cachedX` wrapper in
  `utils/cachedRoutes.js`; make sure every model its answer reads has the plugin
  (or the TTL is the only freshness), and never cache anything staff-specific or
  per-user.
- **Test:** `npm run test:integration -- redisResponseCache` (22 tests).


## OTP daily send counter (atomic counter, not a cache)

POST /auth/send-otp caps sends per mobile per UTC day (`OTP_DAILY_SEND_CAP`, default 10).
The count is an atomic Redis counter (`redisCache.incrWithExpiry`):

- key `bd:ctr:otp-send:<UTC day>:<HMAC-SHA256 of the mobile>`, so no phone number is
  stored in Redis; it expires at the end of the UTC day (+1 h). Counters use their own
  prefix (`REDIS_COUNTER_PREFIX`, default `bd:ctr:`), so flushing the cache
  (`bd:cache:*`) never resets one.
- `incrWithExpiry` returns `null` when Redis cannot be used (off, not ready, error,
  timeout, breaker open). The controller then uses the old MongoDB counter
  (`OtpSendCounter`), so the cap is enforced either way. Never treat null as 0.
- Trade-off: the two counters are separate. A Redis restart (or an outage mid-day)
  can reset or split the day's count, so the worst case is about 2x the cap in one
  day; the 3-sends-per-5-minutes limit and the 5-guesses-per-code limit are
  unchanged and are the real brute-force defence.
- NOT moved on purpose: the per-account login lockout (`utils/loginAttempts.js`).
  It is a security control that must survive a Redis restart, and it costs one
  indexed lookup per login, so Redis would add risk for no measurable gain.
- **Test:** `npm run test:integration -- redisOtpCounter` (11 tests) and the
  `incrWithExpiry` block in `__tests__/redisCache.test.js`.
