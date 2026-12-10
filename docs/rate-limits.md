# Rate limits

All limiters are built with `utils/rateLimitStore.makeLimiter`: counters live in
Redis when `REDIS_URL` is set (one budget across all backend instances, keys
`rl:<name>:*`), in memory otherwise. If Redis fails the limiter falls back to
per-instance memory counters; it never turns limiting off and never hangs a request.

| Limiter | Counts | Key | Default |
|---|---|---|---|
| api (app.js) | every request, before auth | IP | 600 / min (`API_IP_RATE_LIMIT`) |
| api-identity (utils/identityLimiter.js) | every request, AFTER auth | logged-in user id, or verified table-scan session | 300 / min user (`API_USER_RATE_LIMIT`), 120 / min guest (`API_GUEST_RATE_LIMIT`); anonymous callers are not counted here |
| auth-login / auth-login-ip | failed logins only | IP + hash(email) / IP | 300 / 1000 per 15 min |
| auth (register, send-otp, verify-otp, change-password) | failed requests only | IP | 50 per 15 min |
| auth-otp-send | EVERY send-otp, successes included | IP | 60 per 15 min (`OTP_SEND_IP_LIMIT`) |
| auth-register-ip | EVERY register, successes included | IP | 30 per 15 min (`REGISTER_IP_LIMIT`) |
| order-create, payments, wallet, tips, public signup, ... | see each route | actor / IP | per route |

Why two layers on the API: a venue's staff, tablets and guest Wi-Fi share one IP,
so a per-IP number alone either blocks real venues or protects nothing. The IP
ceiling is high (an abuse backstop); the real fairness is per verified identity.
Identities come only from a verified token (req.user, or a scan token whose
signature is checked); a forged header grants no identity and no way round the IP
ceiling.

Why send-otp / register count successes: each successful send is an SMS that costs
money, and each successful register creates an account. The per-number caps
(3 / 5 min, 10 / day, see docs/redis-cache.md) are in the controller.

Tests: `__tests__/authLimiters.test.js` (unit), `__tests__/orderCreateLimiter.test.js`,
`__tests__/integration/rateLimitReal.test.js` (real limiters through the whole app,
9 tests; the other integration suites mock limiters away unless a suite sets
`TEST_REAL_RATE_LIMIT=1` first), and `__tests__/integration/rateLimitRedisReal.test.js`
(two limiter instances sharing one real Redis; needs `TEST_REAL_REDIS_URL`).
