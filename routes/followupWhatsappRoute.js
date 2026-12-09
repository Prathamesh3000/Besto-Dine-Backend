const express = require('express');
const router = express.Router();
const c = require('../controllers/followupWhatsappController');
const { protect, adminOnly, adminExclusive, checkPermission } = require('../middlewares/authMiddleware');
const { attachTenant } = require('../middlewares/tenantContext');
const { featureGate } = require('../middlewares/featureGate');

// The restaurant's own WhatsApp Business connection. Reads follow the normal follow-up chain; changing the
// connection is owner-only (adminExclusive). The public webhook lives in followupWhatsappWebhookRoute.
const chain = [protect, adminOnly, attachTenant, featureGate('customerFollowup'), checkPermission('followup')];

router.get('/whatsapp', ...chain, c.getWhatsapp);
router.put('/whatsapp', ...chain, adminExclusive, c.putWhatsapp);
router.post('/whatsapp/verify', ...chain, adminExclusive, c.verifyWhatsapp);
router.delete('/whatsapp', ...chain, adminExclusive, c.deleteWhatsapp);

router.post('/templates/sync', ...chain, c.syncTemplates);
router.post('/templates/:key/submit', ...chain, c.submitTemplate);

module.exports = router;
