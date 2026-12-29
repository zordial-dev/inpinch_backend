const express = require('express');
const router = express.Router();
const societiesController = require('../../controllers/Storefront/societiesController');
const adminPanelController = require('../../controllers/Admin/adminPanelController');
const { authenticateAdminToken, requirePower } = require('../../middleware/adminAuth');

// 3.1 List Societies (Route admin dashboard to adminPanelController; all storefront/merchant/customer requests use deduplicated getAllSocieties)
router.get('/', (req, res, next) => {
    if (req.headers['x-platform-client'] === 'admin_dashboard') {
        return adminPanelController.listSocieties(req, res, next);
    }
    return societiesController.getAllSocieties(req, res, next);
});

// 3.2 Register New Society
router.post('/', (req, res, next) => {
    if (req.body.secretary_name || req.body.secretary_mobile) {
        return societiesController.createSociety(req, res, next);
    }
    return adminPanelController.registerSociety(req, res, next);
});

// 3.3 Update Society Details
router.put('/:societyId', authenticateAdminToken, requirePower('SOCIETIES'), adminPanelController.updateSociety);

// Society Approval & Status Update Endpoints (Admin Only)
router.post('/:societyId/approve', authenticateAdminToken, requirePower('SOCIETIES'), societiesController.approveSociety);
router.put('/:societyId/approve', authenticateAdminToken, requirePower('SOCIETIES'), societiesController.approveSociety);
router.post('/:id/approve', authenticateAdminToken, requirePower('SOCIETIES'), societiesController.approveSociety);
router.put('/:id/approve', authenticateAdminToken, requirePower('SOCIETIES'), societiesController.approveSociety);

// 3.4 Update Society Status (Approve / Block / Unblock - Admin Only)
router.post('/:societyId/status', authenticateAdminToken, requirePower('SOCIETIES'), adminPanelController.updateSocietyStatus);
router.put('/:societyId/status', authenticateAdminToken, requirePower('SOCIETIES'), adminPanelController.updateSocietyStatus);

// 3.5 Get Society Onboarded Merchants (Active Vendors)
router.get('/:id/vendors', societiesController.getSocietyVendors);

// A2. Get Society Details by ID
router.get('/:id', societiesController.getSocietyById);

module.exports = router;
