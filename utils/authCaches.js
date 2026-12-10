/**
 * The two reads that happen on EVERY authenticated request:
 *   - userCache        who is the caller        (middlewares/authMiddleware)
 *   - restaurantCache  which tenant are they in (middlewares/tenantContext)
 *
 * Both are Redis read-through caches (utils/modelCache + utils/redisCache),
 * active only when REDIS_URL is set. Writes invalidate them from the models'
 * Mongoose hooks, so a password change, "log out everywhere", deactivation,
 * role/permission change, plan change or tenant suspension takes effect on
 * the next request, not after the TTL. The TTL (seconds) is only the backstop
 * for writes that bypass Mongoose:
 *
 *   REDIS_CACHE_USER_TTL_S        default 20
 *   REDIS_CACHE_RESTAURANT_TTL_S  default 30
 *
 * Models are required lazily because the models attach these caches' hook
 * plugins while they are being defined.
 */
'use strict';

const { createModelCache } = require('./modelCache');

const userCache = createModelCache({
    name: 'user',
    model: () => require('../models/user'),
    select: '-password',                 // identical to the query this replaces
    hydrateProjection: { password: 0 },
    ttlEnv: 'REDIS_CACHE_USER_TTL_S',
    defaultTtlS: 20,
});

const restaurantCache = createModelCache({
    name: 'restaurant',
    model: () => require('../models/restaurant'),
    ttlEnv: 'REDIS_CACHE_RESTAURANT_TTL_S',
    defaultTtlS: 30,
});

module.exports = { userCache, restaurantCache };
