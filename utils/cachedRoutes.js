/**
 * Which GET handlers are served through the Redis response cache
 * (utils/responseCache.js) and exactly which request inputs they accept while
 * cached. Anything outside these rules (free-text search, id lists, unknown
 * parameters) bypasses the cache and behaves exactly as before.
 *
 * Customer lists: menu, combos, categories — never for staff callers.
 * Public pages: restaurant directory, profile, branches, landing page.
 */
'use strict';

const { cacheResponse, customerListKey, publicKey, rules } = require('./responseCache');

const { isInt, isId, isBranchWord, isBool, isWord } = rules;
const isAuto = (v) => v === 'auto';
const isSlugWord = (v) => /^[a-z0-9-]{1,60}$/.test(v);

const BRANCH = { branch: isBranchWord, branchScope: isAuto };

const MENU_LIST = {
    page: isInt, limit: isInt, status: isWord, type: isWord, sort: isWord, isHealthy: isBool,
    category: (v) => isId(v) || isWord(v), ...BRANCH,
};
const COMBO_LIST = { page: isInt, limit: isInt, status: isWord, type: isWord, sort: isWord, ...BRANCH };
const CATEGORY_LIST = { status: isWord, kiosk: isBool, withCount: isBool, ...BRANCH };

const cachedMenuList = (h) => cacheResponse(h, { key: (req) => customerListKey('menu-list', req, MENU_LIST) });
const cachedComboList = (h) => cacheResponse(h, { key: (req) => customerListKey('combo-list', req, COMBO_LIST) });
const cachedCategoryList = (h) => cacheResponse(h, { key: (req) => customerListKey('category-list', req, CATEGORY_LIST) });

// /public/restaurants — legacy full list, or the directory shape with an empty q and/or limit.
// A non-empty q is a free-text search: never cached.
const cachedRestaurantDirectory = (h) => cacheResponse(h, {
    key: (req) => publicKey('directory', req, { limit: isInt, q: (v) => v === '' }),
});
const cachedRestaurantProfile = (h) => cacheResponse(h, {
    key: (req) => publicKey('profile', req, {}, String(req.params.slug || '').toLowerCase().trim()),
});
// Answers 200 with an empty list for an unknown slug: store only when the tenant exists.
const cachedRestaurantBranches = (h) => cacheResponse(h, {
    key: (req) => publicKey('branches', req, {}, String(req.params.slug || '').toLowerCase().trim()),
    when: (body) => !!body.brand,
});
const cachedRestaurantLanding = (h) => cacheResponse(h, {
    key: (req) => publicKey('landing', req, { branch: isSlugWord }, String(req.params.slug || '').toLowerCase().trim()),
});

module.exports = {
    cachedMenuList, cachedComboList, cachedCategoryList,
    cachedRestaurantDirectory, cachedRestaurantProfile, cachedRestaurantBranches, cachedRestaurantLanding,
};
