const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const { featureGate } = require('../middlewares/featureGate');
const c = require('../controllers/followupMyOffersController');

// Customer side (slice 3): the tenant comes from the X-Restaurant-Slug header, like GET /followup/me.
router.get('/my-offers', auth.protect, featureGate('customerFollowup'), c.myOffers);

module.exports = router;
