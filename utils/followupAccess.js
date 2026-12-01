'use strict';

/**
 * Who may see full customer phone numbers (owner decision D1): the tenant owner, and staff holding the
 * explicit `followupUnmask` permission ("View full phone numbers"). Everyone else, including other
 * admins and managers, sees masked numbers. The function only answers the question; callers must also
 * audit-log every unmasked response and export ('followup.phone_unmasked', 'followup.export').
 */
function canViewFullPhone(user) {
    if (!user) return false;
    if (user.isTenantOwner === true) return true;
    return !!(user.permissions && user.permissions.followupUnmask === true);
}

module.exports = { canViewFullPhone };
