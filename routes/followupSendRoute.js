const express = require('express');
const router = express.Router();
const c = require('../controllers/followupSendController');
const w = require('../controllers/followupWorkerController');
const { protect, adminOnly, checkPermission } = require('../middlewares/authMiddleware');
const { attachTenant } = require('../middlewares/tenantContext');
const { featureGate } = require('../middlewares/featureGate');

// Send / remind (queue), outbox (wa.me queue and log). Same chain as the other follow-up routes.
// POST /offers, /offers/:id (CRUD), /templates, /config and GET /usage live in followupOffersRoute.
const chain = [protect, adminOnly, attachTenant, featureGate('customerFollowup'), checkPermission('followup')];

router.post('/offers/:id/send', ...chain, c.sendOffer);
router.post('/offers/:id/remind', ...chain, c.remindOffer);
router.get('/outbox', ...chain, c.listOutbox);
router.post('/outbox/run-now', ...chain, w.runNow);          // mock mode only
router.post('/mock/inbound', ...chain, w.mockInbound);       // mock mode, never in production
router.post('/outbox/:id/open', ...chain, c.openMessage);
router.post('/outbox/:id/mark-sent', ...chain, c.markSent);
router.post('/outbox/:id/cancel', ...chain, c.cancelMessage);
router.post('/outbox/:id/requeue', ...chain, c.requeueMessage);

module.exports = router;
