const express = require('express');
const router = express.Router();
const c = require('../controllers/followupAutomationController');
const { protect, adminOnly, checkPermission } = require('../middlewares/authMiddleware');
const { attachTenant } = require('../middlewares/tenantContext');
const { featureGate } = require('../middlewares/featureGate');

// Automations (Slice 4). Same chain as the other follow-up routes; edits, previews and run-now all need the `followup` permission.
const chain = [protect, adminOnly, attachTenant, featureGate('customerFollowup'), checkPermission('followup')];

router.get('/automations', ...chain, c.list);
router.get('/automations/log', ...chain, c.log);
router.post('/automations/run-now', ...chain, c.runNow);
router.put('/automations/:type', ...chain, c.update);
router.post('/automations/:type/preview', ...chain, c.preview);

module.exports = router;
