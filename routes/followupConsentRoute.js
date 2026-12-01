const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const ctrl = require('../controllers/followupConsentController');

// Consent text (public), GET/PUT /me (customer). Staff contacts are added by the CRM slice below.
router.get('/consent-text', ctrl.getConsentText);
router.get('/me', auth.protect, ctrl.getMe);
router.put('/me', auth.protect, ctrl.putMe);

module.exports = router;
