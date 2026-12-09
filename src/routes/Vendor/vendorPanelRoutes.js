const express = require('express');
const router = express.Router();
const path = require('path');
const multer = require('multer');
const vendorPanelController = require('../../controllers/Vendor/vendorPanelController');
const vendorAuthController = require('../../controllers/Vendor/vendorAuthController');
const serviceController = require('../../controllers/Vendor/serviceController');
const { authenticateToken, requireVendor, requireVendorOwner, verifyMerchantToken } = require('../../middleware/auth');
const { validateRequest } = require('../../middleware/validate');
const { addItemSchema, updateSettingsSchema } = require('../../schemas/vendorSchema');
const { createItemSchema, updateItemSchema, updateItemStockSchema } = require('../../schemas/itemSchema');
const { createServiceSchema: addServiceSchema, updateServiceSchema } = require('../../schemas/serviceSchema');
const { updateCoverageSchema } = require('../../schemas/vendorSchema');

// Allowed MIME types
const ALLOWED_MIME_TYPES = [
    'image/jpeg', 'image/jpg', 'image/png', 'image/webp',
    'image/gif', 'image/heic', 'image/heif', 'image/bmp', 'image/tiff',
];

const EXT_TO_MIME = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.png': 'image/png', '.webp': 'image/webp',
    '.gif': 'image/gif', '.heic': 'image/heic',
    '.heif': 'image/heif', '.bmp': 'image/bmp', '.tiff': 'image/tiff',
};

function resolveExtension(file) {
    const mimeToExt = {
        'image/jpeg': '.jpg', 'image/jpg': '.jpg',
        'image/png': '.png', 'image/webp': '.webp',
        'image/gif': '.gif', 'image/heic': '.jpg',
        'image/heif': '.jpg', 'image/avif': '.jpg', 'image/bmp': '.bmp', 'image/tiff': '.tiff',
    };
    if (file.mimetype && mimeToExt[file.mimetype.toLowerCase()]) {
        return mimeToExt[file.mimetype.toLowerCase()];
    }
    const extFromName = path.extname(file.originalname || '').toLowerCase();
    if (extFromName === '.avif' || extFromName === '.heic' || extFromName === '.heif') {
        return '.jpg';
    }
    return extFromName || '.jpg';
}

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const uploadDir = path.join(__dirname, '../../../public/uploads');
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
        const ext = resolveExtension(file);
        const unique = `item_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
        cb(null, unique);
    }
});

const fileFilter = (req, file, cb) => {
    const mimeOk = ALLOWED_MIME_TYPES.includes((file.mimetype || '').toLowerCase());
    const ext = path.extname(file.originalname || '').toLowerCase();
    const extOk = !ext || Object.keys(EXT_TO_MIME).includes(ext);

    if (mimeOk || extOk) {
        cb(null, true);
    } else {
        cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', `Only image files are allowed.`));
    }
};

const upload = multer({ storage, fileFilter, limits: { fileSize: 10 * 1024 * 1024 } });

function handleMulterError(err, req, res, next) {
    if (err) {
        if (err instanceof multer.MulterError) {
            return res.status(400).json({ error: err.message, code: err.code });
        }
        return res.status(500).json({ error: 'File upload failed.', details: err.message });
    }
    next();
}

// POST /api/vendorPanel/upload-image & /upload-logo
router.post('/upload-image', upload.any(), handleMulterError, authenticateToken, requireVendor, vendorPanelController.uploadImage);
router.post('/upload-logo', upload.any(), handleMulterError, authenticateToken, requireVendor, vendorPanelController.uploadImage);

// POST/PUT /api/vendorPanel/:vendorId/logo
router.post('/:vendorId/logo', upload.any(), handleMulterError, authenticateToken, requireVendorOwner, vendorPanelController.updateVendorLogo);
router.put('/:vendorId/logo', upload.any(), handleMulterError, authenticateToken, requireVendorOwner, vendorPanelController.updateVendorLogo);

const ratingController = require('../../controllers/Rating/ratingController');

// GET & POST Vendor Ratings and Reviews in vendorPanel
router.get('/ratings', authenticateToken, requireVendor, ratingController.getVendorSelfRatings);
router.get('/reviews', authenticateToken, requireVendor, ratingController.getVendorSelfRatings);
router.get('/:vendorId/ratings', authenticateToken, requireVendorOwner, ratingController.getVendorSelfRatings);
router.get('/:vendorId/reviews', authenticateToken, requireVendorOwner, ratingController.getVendorSelfRatings);
router.get('/:vendorId/ratings/summary', authenticateToken, requireVendorOwner, ratingController.getVendorRatingSummary);
router.post('/:vendorId/ratings', authenticateToken, requireVendorOwner, ratingController.submitRating);
router.post('/:vendorId/reviews', authenticateToken, requireVendorOwner, ratingController.submitRating);
router.post('/ratings/:ratingId/reply', authenticateToken, requireVendor, ratingController.replyToRating);
router.post('/reviews/:ratingId/reply', authenticateToken, requireVendor, ratingController.replyToRating);

// Direct vendor subscription status check (Vendor Only)
const subscriptionController = require('../../controllers/Subscription/subscriptionController');
router.get(['/subscription/status', '/subscription-status'], authenticateToken, requireVendor, (req, res) => {
    req.params.vendorId = String(req.user?.vendor_id || req.user?.id);
    return subscriptionController.getVendorSubscriptionStatus(req, res);
});

// Direct vendor status check (Vendor Only)
router.options('/status', (req, res) => {
  const origin = req.headers.origin || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, X-Platform-Client, X-Request-ID, X-Idempotency-Key');
  return res.sendStatus(204);
});
router.get('/status', verifyMerchantToken, vendorAuthController.getVendorStatus);
router.get('/:vendorId/status', authenticateToken, requireVendorOwner, vendorAuthController.getVendorStatus);

const ordersController = require('../../controllers/User/ordersController');

// GET /api/vendorPanel/orders - Vendor Store Orders (Self lookup for logged-in vendor)
router.get('/orders', authenticateToken, requireVendor, (req, res) => {
    const vid = req.user?.vendor_id || req.user?.id;
    if (!vid) return res.status(401).json({ error: 'Vendor authentication required' });
    req.params.vendorId = String(vid);
    return ordersController.getVendorOrders(req, res);
});

// GET /api/vendorPanel/:vendorId/orders - Vendor Store Orders
router.get('/:vendorId/orders', authenticateToken, requireVendorOwner, ordersController.getVendorOrders);

// PATCH / PUT /api/vendorPanel/orders/:orderId/status & /:vendorId/orders/:orderId/status
router.patch('/orders/:orderId/status', authenticateToken, requireVendor, (req, res) => {
    const vid = req.user?.vendor_id || req.user?.id;
    if (!vid) return res.status(401).json({ error: 'Vendor authentication required' });
    req.params.vendorId = String(vid);
    req.params.id = req.params.orderId;
    return ordersController.updateOrderStatus(req, res);
});
router.put('/orders/:orderId/status', authenticateToken, requireVendor, (req, res) => {
    const vid = req.user?.vendor_id || req.user?.id;
    if (!vid) return res.status(401).json({ error: 'Vendor authentication required' });
    req.params.vendorId = String(vid);
    req.params.id = req.params.orderId;
    return ordersController.updateOrderStatus(req, res);
});
router.patch('/:vendorId/orders/:orderId/status', authenticateToken, requireVendorOwner, (req, res) => {
    req.params.id = req.params.orderId;
    return ordersController.updateOrderStatus(req, res);
});
router.put('/:vendorId/orders/:orderId/status', authenticateToken, requireVendorOwner, (req, res) => {
    req.params.id = req.params.orderId;
    return ordersController.updateOrderStatus(req, res);
});

// GET /api/vendorPanel/:vendorId - Full vendor dashboard data
router.get('/:vendorId', authenticateToken, requireVendorOwner, vendorPanelController.getDashboard);


// GET /api/vendorPanel/:vendorId/purchases & /my-orders - Vendor B2B / B2C orders placed by vendor buying from other vendors
router.get('/:vendorId/purchases', authenticateToken, requireVendorOwner, vendorPanelController.getVendorPurchases);
router.get('/:vendorId/my-orders', authenticateToken, requireVendorOwner, vendorPanelController.getVendorPurchases);
router.get('/:vendorId/orders-made', authenticateToken, requireVendorOwner, vendorPanelController.getVendorPurchases);

// Standalone image upload for mobile app items
router.post(['/items/upload-image', '/products/upload-image', '/:vendorId/items/upload-image', '/:vendorId/products/upload-image'], upload.any(), handleMulterError, authenticateToken, requireVendor, vendorPanelController.uploadItemImage);

// POST /api/vendorPanel/:vendorId/items & /products (Supports multipart/form-data camera/gallery uploads and JSON)
router.post(['/:vendorId/items', '/:vendorId/products'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, validateRequest(addItemSchema), vendorPanelController.addItem);

// PUT/PATCH /api/vendorPanel/:vendorId/items/:itemId & /products/:itemId
router.put(['/:vendorId/items/:itemId', '/:vendorId/products/:itemId'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, validateRequest(updateItemSchema), vendorPanelController.updateItem);
router.patch(['/:vendorId/items/:itemId', '/:vendorId/products/:itemId'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, validateRequest(updateItemSchema), vendorPanelController.updateItem);

// Dedicated Photo / Image endpoints for items & products
router.post(['/:vendorId/items/:itemId/image', '/:vendorId/products/:itemId/image'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, vendorPanelController.updateItemImage);
router.put(['/:vendorId/items/:itemId/image', '/:vendorId/products/:itemId/image'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, vendorPanelController.updateItemImage);
router.patch(['/:vendorId/items/:itemId/image', '/:vendorId/products/:itemId/image'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, vendorPanelController.updateItemImage);
router.post(['/:vendorId/items/:itemId/photo', '/:vendorId/products/:itemId/photo'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, vendorPanelController.updateItemImage);
router.put(['/:vendorId/items/:itemId/photo', '/:vendorId/products/:itemId/photo'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, vendorPanelController.updateItemImage);
router.patch(['/:vendorId/items/:itemId/photo', '/:vendorId/products/:itemId/photo'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, vendorPanelController.updateItemImage);

// Toggle Item Availability Endpoints (Vendor Owner Only)
router.patch(['/items/:itemId/availability', '/products/:itemId/availability', '/:vendorId/items/:itemId/availability', '/:vendorId/products/:itemId/availability'], authenticateToken, requireVendorOwner, vendorPanelController.toggleAvailability);
router.patch(['/:vendorId/items/:itemId/stock', '/:vendorId/products/:itemId/stock', '/items/:itemId/stock', '/products/:itemId/stock'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, validateRequest(updateItemStockSchema), vendorPanelController.updateItemStock);
router.put(['/:vendorId/items/:itemId/stock', '/:vendorId/products/:itemId/stock', '/items/:itemId/stock', '/products/:itemId/stock'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, validateRequest(updateItemStockSchema), vendorPanelController.updateItemStock);
router.put(['/items/:itemId/availability', '/products/:itemId/availability', '/:vendorId/items/:itemId/availability', '/:vendorId/products/:itemId/availability'], authenticateToken, requireVendorOwner, vendorPanelController.toggleAvailability);

// DELETE /api/vendorPanel/:vendorId/items/:itemId & /products/:itemId
router.delete(['/:vendorId/items/:itemId', '/:vendorId/products/:itemId'], authenticateToken, requireVendorOwner, vendorPanelController.deleteItem);

// ── Service Vendor Services Catalog Endpoints ────────────────────
// POST /api/vendorPanel/:vendorId/services (Supports multipart/form-data camera/gallery uploads and JSON)
router.post('/:vendorId/services', upload.any(), handleMulterError, authenticateToken, requireVendorOwner, validateRequest(addServiceSchema), serviceController.addService);
router.get('/:vendorId/services', authenticateToken, requireVendorOwner, serviceController.getVendorServices);
router.get('/:vendorId/services/:serviceId', authenticateToken, requireVendorOwner, serviceController.getServiceById);
router.put('/:vendorId/services/:serviceId', upload.any(), handleMulterError, authenticateToken, requireVendorOwner, validateRequest(updateServiceSchema), serviceController.updateService);
router.patch('/:vendorId/services/:serviceId', upload.any(), handleMulterError, authenticateToken, requireVendorOwner, validateRequest(updateServiceSchema), serviceController.updateService);
router.post(['/:vendorId/services/:serviceId', '/:vendorId/services/:serviceId/edit', '/:vendorId/services/:serviceId/update'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, validateRequest(updateServiceSchema), serviceController.updateService);

// Dedicated Photo / Image endpoints for services
router.post(['/:vendorId/services/:serviceId/image', '/:vendorId/services/:serviceId/photo'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, serviceController.updateServiceImage);
router.put(['/:vendorId/services/:serviceId/image', '/:vendorId/services/:serviceId/photo'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, serviceController.updateServiceImage);
router.patch(['/:vendorId/services/:serviceId/image', '/:vendorId/services/:serviceId/photo'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, serviceController.updateServiceImage);

// Direct / vendor-agnostic service endpoints (Vendor Only)
router.put('/services/:serviceId', upload.any(), handleMulterError, authenticateToken, requireVendor, serviceController.updateService);
router.patch('/services/:serviceId', upload.any(), handleMulterError, authenticateToken, requireVendor, serviceController.updateService);
router.post(['/services/:serviceId', '/services/:serviceId/edit', '/services/:serviceId/update'], upload.any(), handleMulterError, authenticateToken, requireVendor, serviceController.updateService);
router.post(['/services/:serviceId/image', '/services/:serviceId/photo'], upload.any(), handleMulterError, authenticateToken, requireVendor, serviceController.updateServiceImage);
router.put(['/services/:serviceId/image', '/services/:serviceId/photo'], upload.any(), handleMulterError, authenticateToken, requireVendor, serviceController.updateServiceImage);
router.patch(['/services/:serviceId/image', '/services/:serviceId/photo'], upload.any(), handleMulterError, authenticateToken, requireVendor, serviceController.updateServiceImage);

// Service availability and deletion
router.patch('/:vendorId/services/:serviceId/availability', authenticateToken, requireVendorOwner, serviceController.toggleServiceAvailability);
router.put('/:vendorId/services/:serviceId/availability', authenticateToken, requireVendorOwner, serviceController.toggleServiceAvailability);
router.delete('/:vendorId/services/:serviceId', authenticateToken, requireVendorOwner, serviceController.deleteService);

// PUT /api/vendorPanel/payment-details & /:vendorId/payment-details
router.put('/payment-details', authenticateToken, requireVendor, vendorPanelController.updatePaymentDetails);
router.put('/:vendorId/payment-details', authenticateToken, requireVendorOwner, vendorPanelController.updatePaymentDetails);

// Password Management Endpoints
router.put('/:vendorId/password', authenticateToken, requireVendorOwner, vendorAuthController.updateVendorPassword);
router.patch('/:vendorId/password', authenticateToken, requireVendorOwner, vendorAuthController.updateVendorPassword);
router.post('/:vendorId/password', authenticateToken, requireVendorOwner, vendorAuthController.updateVendorPassword);
router.put('/:vendorId/change-password', authenticateToken, requireVendorOwner, vendorAuthController.updateVendorPassword);
router.post('/:vendorId/change-password', authenticateToken, requireVendorOwner, vendorAuthController.updateVendorPassword);
router.put('/password', authenticateToken, requireVendor, vendorAuthController.updateVendorPassword);
router.post('/password', authenticateToken, requireVendor, vendorAuthController.updateVendorPassword);
router.post('/change-password', authenticateToken, requireVendor, vendorAuthController.updateVendorPassword);

// PUT/POST/PATCH /api/vendorPanel/:vendorId/settings, /profile, and /:vendorId directly
router.put(['/:vendorId/settings', '/:vendorId/profile', '/:vendorId'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, validateRequest(updateSettingsSchema), vendorPanelController.updateSettings);
router.post(['/:vendorId/settings', '/:vendorId/profile', '/:vendorId'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, validateRequest(updateSettingsSchema), vendorPanelController.updateSettings);
router.patch(['/:vendorId/settings', '/:vendorId/profile', '/:vendorId'], upload.any(), handleMulterError, authenticateToken, requireVendorOwner, validateRequest(updateSettingsSchema), vendorPanelController.updateSettings);

// Mobile Number Update Through Authenticated Settings Flow
router.post(['/:vendorId/phone/send-otp', '/:vendorId/send-phone-otp'], authenticateToken, requireVendorOwner, vendorPanelController.sendPhoneUpdateOtp);
router.put(['/:vendorId/phone', '/:vendorId/update-phone'], authenticateToken, requireVendorOwner, vendorPanelController.updatePhone);
router.patch(['/:vendorId/phone', '/:vendorId/update-phone'], authenticateToken, requireVendorOwner, vendorPanelController.updatePhone);

// PUT /api/vendorPanel/:vendorId/coverage
router.put('/:vendorId/coverage', authenticateToken, requireVendorOwner, validateRequest(updateCoverageSchema), vendorPanelController.updateVendorCoverage);

// DELETE /api/vendorPanel/:vendorId, /:vendorId/account, or /account - Delete vendor store & account
router.delete(['/:vendorId', '/:vendorId/store', '/:vendorId/account', '/account'], authenticateToken, requireVendorOwner, vendorPanelController.deleteStore);

// Subscription & Coupons Endpoints (Vendor Owner Only)
router.get('/:vendorId/subscription-status', authenticateToken, requireVendorOwner, subscriptionController.getVendorSubscriptionStatus.bind(subscriptionController));
router.get('/:vendorId/coupons', authenticateToken, requireVendorOwner, subscriptionController.getCoupons.bind(subscriptionController));
router.post('/:vendorId/subscribe', authenticateToken, requireVendorOwner, subscriptionController.createPaymentSession.bind(subscriptionController));
router.post('/:vendorId/renew', authenticateToken, requireVendorOwner, subscriptionController.createPaymentSession.bind(subscriptionController));
router.post('/:vendorId/subscription-session', authenticateToken, requireVendorOwner, subscriptionController.createPaymentSession.bind(subscriptionController));
router.post('/:vendorId/create-payment-session', authenticateToken, requireVendorOwner, subscriptionController.createPaymentSession.bind(subscriptionController));
router.post('/:vendorId/verify-subscription', authenticateToken, requireVendorOwner, subscriptionController.verifyPayment.bind(subscriptionController));
router.post('/:vendorId/verify-payment', authenticateToken, requireVendorOwner, subscriptionController.verifyPayment.bind(subscriptionController));

// Merchant Bank Details, Payout Eligibility & Settlements
router.get('/bank-details', authenticateToken, requireVendor, vendorPanelController.getBankDetails);
router.post('/bank-details', authenticateToken, requireVendor, vendorPanelController.saveBankDetails);
router.put('/bank-details', authenticateToken, requireVendor, vendorPanelController.saveBankDetails);
router.get('/:vendorId/bank-details', authenticateToken, requireVendorOwner, vendorPanelController.getBankDetails);
router.post('/:vendorId/bank-details', authenticateToken, requireVendorOwner, vendorPanelController.saveBankDetails);
router.put('/:vendorId/bank-details', authenticateToken, requireVendorOwner, vendorPanelController.saveBankDetails);
router.get('/payout-eligibility', authenticateToken, requireVendor, vendorPanelController.getPayoutEligibility);
router.get('/:vendorId/payout-eligibility', authenticateToken, requireVendorOwner, vendorPanelController.getPayoutEligibility);
router.get('/settlements', authenticateToken, requireVendor, vendorPanelController.getMerchantSettlements);
router.get('/:vendorId/settlements', authenticateToken, requireVendorOwner, vendorPanelController.getMerchantSettlements);

// FCM / Expo Push Device Token Endpoints
router.post('/fcm-token', authenticateToken, requireVendor, vendorPanelController.registerFcmToken);
router.post('/:vendorId/fcm-token', authenticateToken, requireVendorOwner, vendorPanelController.registerFcmToken);
router.delete('/fcm-token', authenticateToken, requireVendor, vendorPanelController.deleteFcmToken);
router.delete('/:vendorId/fcm-token', authenticateToken, requireVendorOwner, vendorPanelController.deleteFcmToken);

const supportController = require('../../controllers/Support/supportController');
const customerViewController = require('../../controllers/Vendor/customerViewController');

// Service Merchant Customer Profile Views, Leads & Notifications
router.get(['/:vendorId/customer-views/eligibility', '/:vendorId/leads/eligibility'], authenticateToken, requireVendorOwner, customerViewController.getLeadEligibility);
router.get(['/:vendorId/customer-views/summary', '/:vendorId/leads/summary'], authenticateToken, requireVendorOwner, customerViewController.getCustomerViewSummary);
router.get(['/:vendorId/customer-views', '/:vendorId/leads'], authenticateToken, requireVendorOwner, customerViewController.listCustomerViews);
router.get(['/:vendorId/customer-views/:viewId', '/:vendorId/leads/:viewId'], authenticateToken, requireVendorOwner, customerViewController.getCustomerViewById);
router.get('/:vendorId/notifications', authenticateToken, requireVendorOwner, customerViewController.listNotifications);
router.patch('/:vendorId/notifications/:notificationId/read', authenticateToken, requireVendorOwner, customerViewController.markNotificationRead);
router.post('/:vendorId/notifications/:notificationId/read', authenticateToken, requireVendorOwner, customerViewController.markNotificationRead);

// Vendor Support Desk Tickets (vendor-portal)
router.post('/tickets', authenticateToken, requireVendor, supportController.createVendorTicket);
router.get('/tickets', authenticateToken, requireVendor, supportController.getVendorTickets);

module.exports = router;

