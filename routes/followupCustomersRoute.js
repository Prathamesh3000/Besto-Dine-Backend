const express = require('express');
const router = express.Router();
const c = require('../controllers/followupCustomersController');
const { protect, adminOnly, checkPermission } = require('../middlewares/authMiddleware');
const { attachTenant } = require('../middlewares/tenantContext');
const { featureGate } = require('../middlewares/featureGate');

// Customers list and detail, staff contact entry, export audit. Same chain as the CRM routes:
// `featureGate` is the plan gate, `checkPermission('followup')` the per-staff flag.
const chain = [protect, adminOnly, attachTenant, featureGate('customerFollowup'), checkPermission('followup')];

router.get('/customers', ...chain, c.listCustomers);
router.get('/customers/:key', ...chain, c.getCustomer);
router.post('/contacts', ...chain, c.addContact);
router.put('/contacts/:key', ...chain, c.updateContact);
router.post('/contacts/:key/consent', ...chain, c.setConsent);
router.post('/audit/export', ...chain, c.auditExport);

module.exports = router;
