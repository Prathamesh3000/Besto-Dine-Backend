const express = require('express');
const router = express.Router();
const c = require('../controllers/followupErasureController');
const { protect, adminExclusive } = require('../middlewares/authMiddleware');
const { attachTenant } = require('../middlewares/tenantContext');
const { featureGate } = require('../middlewares/featureGate');

// Erase one contact's personal data (slice 3). Tenant owner only, like POST /vouchers/:id/void.
router.delete('/contacts/:key', protect, adminExclusive, attachTenant, featureGate('customerFollowup'), c.eraseContact);

module.exports = router;
