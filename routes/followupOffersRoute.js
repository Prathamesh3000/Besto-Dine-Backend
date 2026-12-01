const express = require('express');
const router = express.Router();
const c = require('../controllers/followupOffersController');
const { protect, adminOnly, checkPermission } = require('../middlewares/authMiddleware');
const { attachTenant } = require('../middlewares/tenantContext');
const { featureGate } = require('../middlewares/featureGate');

// Offers, templates, config, usage. Same admin chain as the customers routes.
const chain = [protect, adminOnly, attachTenant, featureGate('customerFollowup'), checkPermission('followup')];

router.get('/offers', ...chain, c.listOffers);
router.post('/offers', ...chain, c.createOffer);
router.get('/offers/:id', ...chain, c.getOffer);
router.put('/offers/:id', ...chain, c.updateOffer);
router.post('/offers/:id/activate', ...chain, c.activateOffer);
router.post('/offers/:id/pause', ...chain, c.pauseOffer);
router.post('/offers/:id/archive', ...chain, c.archiveOffer);
router.get('/offers/:id/stats', ...chain, c.offerStats);

router.get('/templates', ...chain, c.listTemplates);
router.post('/templates/preview', ...chain, c.previewTemplate);
router.put('/templates/:key', ...chain, c.saveTemplate);
router.delete('/templates/:key', ...chain, c.resetTemplate);

router.get('/config', ...chain, c.getConfig);
router.put('/config', ...chain, c.updateConfig);
router.get('/usage', ...chain, c.getUsage);

module.exports = router;
