const express = require('express');
const router = express.Router();
const c = require('../controllers/followupDueController');
const { protect, adminOnly, checkPermission } = require('../middlewares/authMiddleware');
const { attachTenant } = require('../middlewares/tenantContext');
const { featureGate } = require('../middlewares/featureGate');

// Due-this-week list and the masked CSV export (slice 3). Same chain as the other follow-up admin routes.
// Mounted BEFORE followupCustomersRoute so '/customers/export' is not read as '/customers/:key'.
const chain = [protect, adminOnly, attachTenant, featureGate('customerFollowup'), checkPermission('followup')];

router.get('/due', ...chain, c.dueList);
router.get('/customers/export', ...chain, c.exportCsv);

module.exports = router;
