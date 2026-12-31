const express = require('express');
const router = express.Router();
const usersController = require('../../controllers/User/usersController');
const userFeaturesController = require('../../controllers/User/userFeaturesController');
const otpController = require('../../controllers/otpController');

const { authenticateToken, requireUser, requireUserOwner } = require('../../middleware/auth');
const { validateRequest } = require('../../middleware/validate');
const { registerUserSchema, updateProfileSchema } = require('../../schemas/userSchema');
const { resetPasswordSchema } = require('../../schemas/authSchema');
const ratingController = require('../../controllers/Rating/ratingController');

// Middleware: force role='user' on user-scoped OTP routes so the guard always checks only the users table
function injectUserRole(req, res, next) {
  if (!req.body) req.body = {};
  req.body.role = 'user';
  next();
}

// Dedicated Mobile OTP Routes
router.post(['/send-mobile-otp', '/mobile/send-otp', '/mobile/send'], injectUserRole, otpController.sendMobileOtp);
router.post(['/verify-mobile-otp', '/mobile/verify-otp', '/mobile/verify'], injectUserRole, otpController.verifyMobileOtp);

// Dedicated Email OTP Routes
router.post(['/email/send-otp', '/email/send'], injectUserRole, otpController.sendEmailOtp);
router.post(['/email/verify-otp', '/email/verify'], injectUserRole, otpController.verifyEmailOtp);

// Universal / Legacy OTP Routes
router.post('/send-otp', usersController.sendOtp);
router.post('/verify-otp', usersController.verifyOtp);

// B0.2 Check if User or Vendor Account Exists
router.post(['/check-account', '/check-exists', '/check-user', '/check-phone'], usersController.checkAccountExists);

// B1. Resident User Login
router.post('/login', usersController.loginUser);

// B2. Resident User Registration
router.post('/register', validateRequest(registerUserSchema), usersController.registerUser);

// B2.05 Customer Password Reset & Change Password
router.post('/reset-password', validateRequest(resetPasswordSchema), usersController.resetUserPassword);
router.put(['/password', '/change-password'], authenticateToken, requireUser, usersController.updateUserPassword);
router.patch(['/password', '/change-password'], authenticateToken, requireUser, usersController.updateUserPassword);
router.post(['/password', '/change-password'], authenticateToken, requireUser, usersController.updateUserPassword);
router.put(['/:userId/password', '/:userId/change-password'], authenticateToken, requireUserOwner, usersController.updateUserPassword);
router.patch(['/:userId/password', '/:userId/change-password'], authenticateToken, requireUserOwner, usersController.updateUserPassword);
router.post(['/:userId/password', '/:userId/change-password'], authenticateToken, requireUserOwner, usersController.updateUserPassword);

// B2.1 Fetch Logged-In Resident User Profile & Status Check (User Only)
router.get('/status', authenticateToken, requireUser, usersController.getUserStatus);
router.get('/status/:userId', authenticateToken, requireUserOwner, usersController.getUserStatus);
router.get('/:userId/status', authenticateToken, requireUserOwner, usersController.getUserStatus);
router.get('/profile', authenticateToken, requireUser, usersController.getUserProfile);
router.get('/me', authenticateToken, requireUser, usersController.getUserProfile);
router.get('/strikes', authenticateToken, requireUser, usersController.getUserStrikes);
router.get('/strikes/:userId', authenticateToken, requireUserOwner, usersController.getUserStrikes);
router.get('/:userId/strikes', authenticateToken, requireUserOwner, usersController.getUserStrikes);

// B2.1 Update Resident User Profile & Address (User Only)
router.put('/profile', authenticateToken, requireUser, validateRequest(updateProfileSchema), usersController.updateUserProfile);
router.patch('/profile', authenticateToken, requireUser, validateRequest(updateProfileSchema), usersController.updateUserProfile);
router.put('/address', authenticateToken, requireUser, validateRequest(updateProfileSchema), usersController.updateUserProfile);
router.post('/address', authenticateToken, requireUser, validateRequest(updateProfileSchema), usersController.updateUserProfile);
router.put('/me', authenticateToken, requireUser, validateRequest(updateProfileSchema), usersController.updateUserProfile);
router.put('/:userId', authenticateToken, requireUserOwner, validateRequest(updateProfileSchema), usersController.updateUserProfile);
router.put('/:userId/address', authenticateToken, requireUserOwner, validateRequest(updateProfileSchema), usersController.updateUserProfile);

// B2.2 Delete Resident User Account (User Only)
router.delete('/profile', authenticateToken, requireUser, usersController.deleteAccount);
router.delete('/me', authenticateToken, requireUser, usersController.deleteAccount);
router.delete('/delete', authenticateToken, requireUser, usersController.deleteAccount);
router.delete('/account', authenticateToken, requireUser, usersController.deleteAccount);
router.post('/delete-account', authenticateToken, requireUser, usersController.deleteAccount);
router.post('/delete', authenticateToken, requireUser, usersController.deleteAccount);
router.delete('/:userId', authenticateToken, requireUserOwner, usersController.deleteAccount);

const enquiryController = require('../../controllers/Vendor/enquiryController');
const supportController = require('../../controllers/Support/supportController');

// B3. Fetch Resident User Orders (User Owner Only)
router.get('/:userId/orders', authenticateToken, requireUserOwner, usersController.getUserOrders);

// B3.1 Fetch Resident User Reviews (with vendor reply)
router.get('/my-reviews', authenticateToken, requireUser, ratingController.getMyReviews);
router.get('/:userId/reviews', authenticateToken, requireUserOwner, ratingController.getMyReviews);
router.get('/reviews', authenticateToken, requireUser, ratingController.getMyReviews);
router.put(['/reviews/:ratingId', '/ratings/:ratingId'], authenticateToken, requireUser, ratingController.editReview);
router.patch(['/reviews/:ratingId', '/ratings/:ratingId'], authenticateToken, requireUser, ratingController.editReview);
router.delete(['/reviews/:ratingId', '/ratings/:ratingId'], authenticateToken, requireUser, ratingController.deleteUserReview);

// B4. Fetch Resident User Service Enquiries (User Owner Only)
router.get('/:userId/enquiries', authenticateToken, requireUserOwner, enquiryController.getUserEnquiries);

// B5. Resident User Support Tickets (user-app)
router.post('/tickets', authenticateToken, requireUser, supportController.createCustomerTicket);
router.get('/tickets', authenticateToken, requireUser, supportController.getUserTickets);
router.post(['/tickets/:ticketId/reply', '/tickets/:id/reply'], authenticateToken, requireUser, supportController.userReplyToTicket);

// B6. Customer Favorites & Recently Viewed (user-app)
router.post('/favorites', authenticateToken, requireUser, userFeaturesController.addFavorite);
router.get('/favorites/check', authenticateToken, requireUser, userFeaturesController.checkFavorite);
router.get('/favorites', authenticateToken, requireUser, userFeaturesController.listFavorites);
router.delete('/favorites/:favoriteId', authenticateToken, requireUser, userFeaturesController.removeFavorite);
router.delete('/favorites', authenticateToken, requireUser, userFeaturesController.removeFavorite);

router.post('/recently-viewed', authenticateToken, requireUser, userFeaturesController.trackRecentlyViewed);
router.get('/recently-viewed', authenticateToken, requireUser, userFeaturesController.listRecentlyViewed);

module.exports = router;

