const express = require('express');
const router = express.Router();
const c = require('../controllers/followupRedeemController');
const { protect, adminOnly, adminExclusive, checkPermission } = require('../middlewares/authMiddleware');
const { attachTenant } = require('../middlewares/tenantContext');
const { featureGate } = require('../middlewares/featureGate');

// Voucher lookup, redeem, redemption list (counter redemption). Same chain as the other follow-up routes,
// except that lookup and redeem are also open to waiters and captains the owner has granted `followupRedeem`.
const chain = [protect, adminOnly, attachTenant, featureGate('customerFollowup'), checkPermission('followup')];

/**
 * Counter access: admin always; manager with `followup` (the whole module) or `followupRedeem`;
 * waiter and captain only with the explicit `followupRedeem` flag. Every other role is refused.
 */
const redeemAccess = (req, res, next) => {
    const u = req.user;
    const perms = (u && u.permissions) || {};
    const ok = u && (
        u.role === 'admin'
        || (u.role === 'manager' && (perms.followup === true || perms.followupRedeem === true))
        || (['waiter', 'captain'].includes(u.role) && perms.followupRedeem === true)
    );
    if (ok) return next();
    return res.status(403).json({ success: false, message: 'Access denied. Missing permission: followupRedeem' });
};
const counterChain = [protect, attachTenant, featureGate('customerFollowup'), redeemAccess];

router.post('/vouchers/lookup', ...counterChain, c.lookup);
router.post('/vouchers/:id/redeem', ...counterChain, c.redeem);
router.get('/vouchers', ...chain, c.list);
// Owner only: undo a redemption (reason required). The same code becomes redeemable again.
router.post('/vouchers/:id/void', protect, adminExclusive, attachTenant, featureGate('customerFollowup'), c.voidRedemption);

module.exports = router;
