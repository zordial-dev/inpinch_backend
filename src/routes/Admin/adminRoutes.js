const express = require('express');
const router = express.Router();
const adminController = require('../../controllers/Admin/adminController');
const adminPanelController = require('../../controllers/Admin/adminPanelController');
const couponController = require('../../controllers/Admin/couponController');
const { authenticateAdminToken, requireSuperAdmin } = require('../../middleware/adminAuth');
const { validateRequest } = require('../../middleware/validate');
const { createCouponSchema, updateCouponSchema } = require('../../schemas/couponSchema');

// ── Public Auth Endpoints ─────────────────────────────────────────────
router.post('/login', adminPanelController.login);
router.post('/refresh', adminPanelController.refreshToken);

// ── All Admin Panel Routes Below Require Admin Authentication ─────────
router.use(authenticateAdminToken);

router.get('/me', adminPanelController.getMe);
router.post('/logout', adminPanelController.logout);
router.get('/dashboard', adminPanelController.getDashboardData);


// ── Societies ────────────────────────────────────────────────────────
router.get('/societies', adminPanelController.listSocieties);
router.post('/societies', adminPanelController.registerSociety);
router.get('/societies/:id', adminPanelController.getSocietyById);
router.put('/societies/:id', adminPanelController.updateSociety);
router.delete('/societies/:id', adminPanelController.deleteSociety);
router.patch('/societies/:id/status', adminPanelController.updateSocietyStatus);
router.post('/societies/:id/status', adminPanelController.updateSocietyStatus);
router.get('/societies/:id/vendors', adminPanelController.getSocietyVendors);

// ── Vendors ──────────────────────────────────────────────────────────
router.get('/vendors', adminPanelController.listVendors);
router.get(['/vendors/hold/list', '/vendors/hold'], adminPanelController.listOnHoldVendors);
router.post('/vendors', adminPanelController.createVendor);
router.post('/vendors/bulk-action', adminPanelController.bulkVendorAction);
router.get('/vendors/:id', adminPanelController.getVendorById);
router.get(['/vendors/:id/reapplication-changes', '/vendors/:id/changes', '/requests/:id/reapplication-changes'], adminPanelController.getVendorReapplicationChanges);
router.put('/vendors/:id', adminPanelController.updateVendor);
router.patch('/vendors/:id', adminPanelController.updateVendor);
router.post('/vendors/:id/block', adminPanelController.blockVendor);
router.post(['/vendors/:id/unblock', '/vendors/:id/unban'], adminPanelController.unbanVendor);
router.delete(['/vendors/:id/block', '/vendors/:id/ban'], adminPanelController.unbanVendor);
router.get(['/vendors/:id/strike', '/vendors/:id/strikes'], adminPanelController.getVendorStrikesAdmin);
router.post('/vendors/:id/strike', adminPanelController.strikeVendor);
router.delete('/vendors/:id/strike', adminPanelController.unstrikeVendor);
router.post('/vendors/:id/unstrike', adminPanelController.unstrikeVendor);
router.patch('/vendors/:id/status', adminPanelController.updateVendorStatus);
router.post('/vendors/:id/status', adminPanelController.updateVendorStatus);
router.get('/vendors/:id/payments', adminPanelController.getVendorPayments);
router.get('/requests', adminPanelController.listPendingVendors);
router.post('/requests/:id/approve', adminPanelController.approveVendor);
router.post('/requests/:id/reject', adminPanelController.rejectVendor);
router.post('/requests/:id/hold', adminPanelController.holdVendor);
router.post('/requests/:id/block', adminPanelController.blockVendor);
router.post(['/requests/:id/unblock', '/requests/:id/unban'], adminPanelController.unbanVendor);

// ── Users & People Directory ──────────────────────────────────────────
router.get('/users', adminPanelController.listUsers);
router.get('/users/analytics', adminPanelController.getUserAnalytics);
router.get('/users/strikes', adminPanelController.listAllUserStrikesAdmin);
router.get('/users/:id', adminPanelController.getUserById);
router.put('/users/:id', adminPanelController.updateUserAdmin);
router.patch('/users/:id', adminPanelController.updateUserAdmin);
router.get('/users/:id/orders', adminPanelController.getUserOrdersAdmin);
router.get('/users/:id/payments', adminPanelController.getUserPaymentsAdmin);
router.get('/users/:id/timeline', adminPanelController.getUserTimelineAdmin);
router.get('/users/:id/addresses', adminPanelController.getUserAddressesAdmin);
router.get('/users/:id/notifications', adminPanelController.getUserNotificationsAdmin);
router.get('/users/:id/audit-logs', adminPanelController.getUserAuditLogsAdmin);
router.get('/users/:id/strike', adminPanelController.getUserStrikesAdmin);
router.get('/users/:id/strikes', adminPanelController.getUserStrikesAdmin);
router.post('/users/:id/flag', adminPanelController.flagUser);
router.delete('/users/:id/flag', adminPanelController.unflagUser);
router.post('/users/:id/strike', adminPanelController.strikeUser);
router.delete('/users/:id/strike', adminPanelController.unstrikeUser);
router.post('/users/:id/unstrike', adminPanelController.unstrikeUser);
router.post('/users/:id/block', adminPanelController.blockUser);
router.post('/users/:id/unblock', adminPanelController.unblockUser);
router.put('/users/:id/status', adminPanelController.updateUserStatus);
router.patch('/users/:id/status', adminPanelController.updateUserStatus);
router.post('/users/:id/reset-password', adminPanelController.resetUserPassword);
router.delete('/users/:id', adminPanelController.deleteUser);

// ── Subscriptions ────────────────────────────────────────────────────
router.get('/subscriptions', adminPanelController.listSubscriptions);
router.get('/subscriptions/stats', adminPanelController.getFinancialStats);
router.post('/subscriptions/:subscriptionId/send-expiry-reminder', requireSuperAdmin, adminPanelController.sendSubscriptionExpiryReminder);
router.get('/subscriptions/:subscriptionId/expiry-reminders', requireSuperAdmin, adminPanelController.listSubscriptionExpiryReminders);
router.post('/subscriptions/renew', adminPanelController.renewSubscription);
router.post('/subscriptions/:id/renew', adminPanelController.renewSubscription);
router.post('/subscriptions/cancel', adminPanelController.cancelSubscription);
router.get('/subscriptions/:id/invoice', adminPanelController.getInvoicePreview);

// ── Orders & Payments ────────────────────────────────────────────────
router.get('/orders', adminPanelController.listOrdersAdmin);
router.get('/orders/:id', adminPanelController.getOrderByIdAdmin);
router.post('/orders/:id/flag-audit', adminPanelController.flagOrderAudit);
router.get('/payments/transactions', adminPanelController.getPaymentTransactions);
router.post('/payments/refund', adminPanelController.processRefund);

// ── Promotions & Coupons (Super Admin Only) ──────────────────────────
router.get('/coupons/redemptions', requireSuperAdmin, couponController.listRedemptions);
router.get('/coupons', requireSuperAdmin, couponController.listCoupons);
router.post('/coupons', requireSuperAdmin, validateRequest(createCouponSchema), couponController.createCoupon);
router.get('/coupons/:id', requireSuperAdmin, couponController.getCouponById);
router.get('/coupons/:id/redemptions', requireSuperAdmin, couponController.listRedemptions);
router.put('/coupons/:id', requireSuperAdmin, validateRequest(updateCouponSchema), couponController.updateCoupon);
router.patch('/coupons/:id', requireSuperAdmin, validateRequest(updateCouponSchema), couponController.updateCoupon);
router.patch('/coupons/:id/status', requireSuperAdmin, couponController.updateCouponStatus);
router.post('/coupons/:id/status', requireSuperAdmin, couponController.updateCouponStatus);
router.post('/coupons/:id/activate', requireSuperAdmin, couponController.updateCouponStatus);
router.post('/coupons/:id/deactivate', requireSuperAdmin, couponController.updateCouponStatus);
router.post('/coupons/:id/toggle-status', requireSuperAdmin, couponController.updateCouponStatus);
router.delete('/coupons/:id', requireSuperAdmin, couponController.deleteCoupon);

router.get('/promotions', requireSuperAdmin, adminPanelController.listPromotions);
router.post('/promotions', requireSuperAdmin, validateRequest(createCouponSchema), adminPanelController.createPromotion);
router.put('/promotions/:id', requireSuperAdmin, validateRequest(updateCouponSchema), adminPanelController.updatePromotion);
router.delete('/promotions/:id', requireSuperAdmin, adminPanelController.deletePromotion);

// ── Sub-Admins ───────────────────────────────────────────────────────
router.get(['/sub-admins', '/subadmins'], adminPanelController.listSubAdmins);
router.post(['/sub-admins', '/subadmins'], adminPanelController.createSubAdmin);
router.put(['/sub-admins/:id', '/subadmins/:id'], adminPanelController.updateSubAdminPowers);
router.put(['/sub-admins/:id/powers', '/subadmins/:id/powers'], adminPanelController.updateSubAdminPowers);
router.post(['/sub-admins/:id/toggle-status', '/subadmins/:id/toggle-status'], adminPanelController.toggleSubAdminStatus);
router.delete(['/sub-admins/:id', '/subadmins/:id'], adminPanelController.deleteSubAdmin);

// ── Support Desk ─────────────────────────────────────────────────────
router.get('/support/tickets', adminPanelController.listSupportTickets);
router.get('/support/tickets/overdue', adminPanelController.getOverdueTickets);
router.get('/support/tickets/sla-summary', adminPanelController.getSlaSummary);
router.get('/support/analytics', adminPanelController.getSupportAnalytics);
router.get('/support/sla', adminPanelController.getSlaConfig);
router.put('/support/sla', adminPanelController.updateSlaConfig);
router.get('/support/tags', adminPanelController.getTags);
router.post('/support/tags', adminPanelController.createTag);
router.delete('/support/tags/:tagId', adminPanelController.deleteTag);

router.patch(['/support/tickets/:ticketId/reset-sla', '/support/tickets/:id/reset-sla'], adminPanelController.resetOrExtendSla);
router.post(['/support/tickets/:ticketId/reset-sla', '/support/tickets/:id/reset-sla'], adminPanelController.resetOrExtendSla);
router.get(['/support/tickets/:ticketId', '/support/tickets/:id'], adminPanelController.getTicketById);
router.get(['/support/tickets/:ticketId/messages', '/support/tickets/:id/messages'], adminPanelController.getTicketMessages);
router.post(['/support/tickets/:ticketId/reply', '/support/tickets/:id/reply'], adminPanelController.replyToTicket);
router.post(['/support/tickets/:ticketId/messages', '/support/tickets/:id/messages'], adminPanelController.replyToTicket);
router.post(['/support/tickets/:ticketId/escalate', '/support/tickets/:id/escalate'], adminPanelController.escalateTicket);
router.post(['/support/tickets/:ticketId/deescalate', '/support/tickets/:id/deescalate'], adminPanelController.deescalateTicket);
router.post(['/support/tickets/:ticketId/followers', '/support/tickets/:id/followers'], adminPanelController.addTicketFollower);
router.post(['/support/tickets/:ticketId/merge', '/support/tickets/:id/merge'], adminPanelController.mergeTickets);
router.post(['/support/tickets/:ticketId/unmerge', '/support/tickets/:id/unmerge'], adminPanelController.unmergeTickets);
router.put(['/support/tickets/:ticketId/status', '/support/tickets/:id/status'], adminPanelController.updateTicketStatus);
router.post(['/support/tickets/:ticketId/attachments', '/support/tickets/:id/attachments'], adminPanelController.uploadAttachment);
router.post(['/system/reset-database', '/clean-data', '/reset-database'], adminPanelController.resetDatabase);




// ── Executive Reports & Exports ───────────────────────────────────────
router.get('/reports/telemetry', adminPanelController.getExecutiveReports);
router.get('/reports/executive', adminPanelController.getExecutiveReports);
router.get('/reports/export', adminPanelController.exportReportData);
router.post('/reports/export', adminPanelController.exportReportData);

// ── Real-Time Notifications ──────────────────────────────────────────
router.get('/notifications', adminPanelController.listNotifications);
router.get('/notifications/history', adminPanelController.listNotifications);
router.post('/notifications/broadcast', adminPanelController.broadcastNotification);
router.patch('/notifications/read-all', adminPanelController.markAllNotificationsRead);
router.post('/notifications/read-all', adminPanelController.markAllNotificationsRead);

// ── Audit Logs ───────────────────────────────────────────────────────
router.get('/audit-logs', adminPanelController.listAuditLogs);
router.get('/audit-logs/:id', adminPanelController.listAuditLogs);
router.post('/audit-logs/export', adminPanelController.exportReportData);

// ── Platform Settings & Configuration ────────────────────────────────
router.get('/settings', adminPanelController.getPlatformConfig);
router.put('/settings', adminPanelController.updateBrandingConfig);
router.put('/settings/profile', adminPanelController.updateAdminProfile);
router.post('/settings/change-password', adminPanelController.changeAdminPassword);
router.put('/settings/email', adminPanelController.updateSettingsSection);
router.get('/settings/email/status', adminPanelController.checkEmailStatus);
router.post('/settings/email/send-test', adminPanelController.sendTestEmail);
router.put('/settings/tax', adminPanelController.updateSettingsSection);
router.get(['/settings/subscription-plans', '/subscription-plans'], adminPanelController.getSubscriptionPlansAdmin);
router.put(['/settings/subscription-plans', '/subscription-plans'], adminPanelController.updateSettingsSection);
router.put('/settings/system', adminPanelController.updateSettingsSection);
router.put('/settings/notifications', adminPanelController.updateSettingsSection);
router.put('/settings/branding', adminPanelController.updateSettingsSection);
router.get('/config', adminPanelController.getPlatformConfig);
router.put('/config', adminPanelController.updateBrandingConfig);
router.post('/config', adminPanelController.updateBrandingConfig);

// ── Platform Commission, Settlement & Merchant Bank Verification ─────────────
router.patch('/vendors/:vendorId/verify-bank', adminPanelController.verifyVendorBankDetails);
router.put('/vendors/:vendorId/verify-bank', adminPanelController.verifyVendorBankDetails);
router.get('/orders/:orderId/commission-breakdown', adminPanelController.getOrderCommissionBreakdownAdmin);
router.get('/merchants/:vendorId/settlements', adminPanelController.getMerchantSettlementDetailsAdmin);
router.get('/vendors/:vendorId/settlements', adminPanelController.getMerchantSettlementDetailsAdmin);
router.get('/commission/report', adminPanelController.getPlatformCommissionReportAdmin);
router.get('/commission/config', adminPanelController.getCommissionConfigAdmin);
router.put('/commission/config', adminPanelController.updateCommissionConfigAdmin);

module.exports = router;
