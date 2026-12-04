const { couponService, CouponError } = require('../../services/couponService');
const { query } = require('../../models/db');
const { sendStandardResponse, sendStandardError } = require('../../utils/response');
const subAdminsController = require('./subAdminsController');

function safeAuditLog(payload) {
  try {
    if (typeof subAdminsController.recordInternalAuditLog === 'function') {
      Promise.resolve(subAdminsController.recordInternalAuditLog(payload)).catch(() => {});
    }
  } catch (_) {}
}

function handleCouponError(res, err, fallbackMessage = 'Coupon operation failed') {
  if (err instanceof CouponError) {
    return sendStandardError(res, err.statusCode, err.message, err.errorCode, err.details);
  }
  console.error('[CouponController Error]:', err);
  return sendStandardError(res, 500, err.message || fallbackMessage, 'INTERNAL_SERVER_ERROR');
}

class CouponController {
  /**
   * POST /api/admin/coupons (Super Admin Only)
   */
  async createCoupon(req, res) {
    try {
      const coupon = await couponService.createCoupon(req.body, req.user);

      safeAuditLog({
        user_email: req.user?.email,
        user_name: req.user?.name,
        user_role: req.user?.role,
        module: 'COUPONS',
        action_type: 'CREATE',
        summary: `Created coupon ${coupon.coupon_code}`,
        details: `Created ${coupon.discount_type} coupon ${coupon.coupon_code} (${coupon.discount_value}) valid ${coupon.start_date} to ${coupon.end_date}`,
        entity_id: String(coupon.id),
        page_path: '/admin/coupons'
      });

      return sendStandardResponse(res, 201, coupon, `Coupon "${coupon.coupon_code}" created successfully.`);
    } catch (err) {
      return handleCouponError(res, err, 'Failed to create coupon');
    }
  }

  /**
   * GET /api/admin/coupons (Super Admin Only)
   */
  async listCoupons(req, res) {
    try {
      const result = await couponService.listCoupons(req.query);
      return sendStandardResponse(
        res,
        200,
        result.coupons,
        'Coupons fetched successfully.',
        result.pagination
      );
    } catch (err) {
      return handleCouponError(res, err, 'Failed to list coupons');
    }
  }

  /**
   * GET /api/admin/coupons/:id (Super Admin Only)
   */
  async getCouponById(req, res) {
    try {
      const coupon = await couponService.getCouponDetails(req.params.id);
      return sendStandardResponse(res, 200, coupon, 'Coupon details retrieved successfully.');
    } catch (err) {
      return handleCouponError(res, err, 'Failed to fetch coupon details');
    }
  }

  /**
   * PUT / PATCH /api/admin/coupons/:id (Super Admin Only)
   */
  async updateCoupon(req, res) {
    try {
      const coupon = await couponService.updateCoupon(req.params.id, req.body);

      safeAuditLog({
        user_email: req.user?.email,
        user_name: req.user?.name,
        user_role: req.user?.role,
        module: 'COUPONS',
        action_type: 'UPDATE',
        summary: `Updated coupon ${coupon.coupon_code}`,
        details: `Updated coupon #${coupon.id} (${coupon.coupon_code})`,
        entity_id: String(coupon.id),
        page_path: '/admin/coupons'
      });

      return sendStandardResponse(res, 200, coupon, `Coupon "${coupon.coupon_code}" updated successfully.`);
    } catch (err) {
      return handleCouponError(res, err, 'Failed to update coupon');
    }
  }

  /**
   * PATCH / POST /api/admin/coupons/:id/status | activate | deactivate | toggle-status (Super Admin Only)
   */
  async updateCouponStatus(req, res) {
    try {
      let targetActive = null;
      const url = String(req.originalUrl || req.path || '').toLowerCase();
      if (url.endsWith('/activate')) {
        targetActive = true;
      } else if (url.endsWith('/deactivate')) {
        targetActive = false;
      } else if (req.body && req.body.is_active !== undefined) {
        targetActive = Boolean(req.body.is_active === true || req.body.is_active === 'true' || req.body.is_active === 1 || req.body.is_active === '1');
      } else if (req.body && req.body.status !== undefined) {
        const st = String(req.body.status).trim().toUpperCase();
        if (['ACTIVE', 'ENABLED', 'ACTIVATE'].includes(st)) targetActive = true;
        else if (['INACTIVE', 'DISABLED', 'DEACTIVATE'].includes(st)) targetActive = false;
      }

      const coupon = await couponService.setCouponActiveStatus(req.params.id, targetActive);

      safeAuditLog({
        user_email: req.user?.email,
        user_name: req.user?.name,
        user_role: req.user?.role,
        module: 'COUPONS',
        action_type: 'STATUS_CHANGE',
        summary: `${coupon.is_active ? 'Activated' : 'Deactivated'} coupon ${coupon.coupon_code}`,
        details: `Coupon ${coupon.coupon_code} is_active=${coupon.is_active}`,
        entity_id: String(coupon.id),
        page_path: '/admin/coupons'
      });

      return sendStandardResponse(
        res,
        200,
        coupon,
        `Coupon "${coupon.coupon_code}" ${coupon.is_active ? 'activated' : 'deactivated'} successfully.`
      );
    } catch (err) {
      return handleCouponError(res, err, 'Failed to update coupon status');
    }
  }

  /**
   * DELETE /api/admin/coupons/:id (Super Admin Only)
   */
  async deleteCoupon(req, res) {
    try {
      const result = await couponService.deleteCoupon(req.params.id);

      safeAuditLog({
        user_email: req.user?.email,
        user_name: req.user?.name,
        user_role: req.user?.role,
        module: 'COUPONS',
        action_type: 'DELETE',
        summary: `Deleted coupon ${result.coupon_code}`,
        details: `Deleted unused coupon #${result.id} (${result.coupon_code})`,
        entity_id: String(result.id),
        page_path: '/admin/coupons'
      });

      return sendStandardResponse(res, 200, result, `Coupon "${result.coupon_code}" deleted successfully.`);
    } catch (err) {
      return handleCouponError(res, err, 'Failed to delete coupon');
    }
  }

  /**
   * GET /api/admin/coupons/redemptions & GET /api/admin/coupons/:id/redemptions (Super Admin Only)
   */
  async listRedemptions(req, res) {
    try {
      const filters = { ...req.query };
      if (req.params.id) {
        if (/^\d+$/.test(String(req.params.id))) filters.coupon_id = req.params.id;
        else filters.coupon_code = req.params.id;
      }
      const result = await couponService.listRedemptions(filters);
      return sendStandardResponse(
        res,
        200,
        result.redemptions,
        'Coupon redemptions fetched successfully.',
        result.pagination
      );
    } catch (err) {
      return handleCouponError(res, err, 'Failed to fetch coupon redemptions');
    }
  }

  /**
   * POST /api/coupons/validate & POST /api/orders/validate-coupon (Customer Checkout Preview)
   */
  async validateOrderCoupon(req, res) {
    try {
      const body = req.body || {};
      const couponCode = body.coupon_code || body.code || body.couponCode || body.promo_code;
      const vendorId = body.vendor_id || body.merchant_id || body.vendorId || null;
      const userId = req.user?.user_id || req.user?.id || body.user_id || body.userId || null;
      const customerPhone = req.user?.phone || body.customer_phone || body.phone || null;
      let orderAmount = body.order_amount !== undefined ? Number(body.order_amount)
        : (body.subtotal !== undefined ? Number(body.subtotal)
          : (body.amount !== undefined ? Number(body.amount) : null));
      let deliveryCharge = body.delivery_charge !== undefined ? Number(body.delivery_charge) : 0;

      // If items array is provided instead of (or alongside) order_amount, compute authoritative subtotal from DB
      const items = body.items || body.order_items;
      if ((orderAmount === null || Number.isNaN(orderAmount)) && Array.isArray(items) && items.length > 0) {
        let computedSubtotal = 0;
        let resolvedVendorId = vendorId;
        for (const item of items) {
          const itemId = item.item_id || item.itemId || item.id;
          const qty = Number(item.quantity || item.qty || 1);
          if (!itemId || Number.isNaN(qty) || qty <= 0) {
            return sendStandardError(res, 400, 'Each item must have a valid item_id and positive quantity.', 'INVALID_CART_ITEM');
          }
          const dbItemRes = await query(
            `SELECT item_id, vendor_id, price FROM items WHERE item_id = ? LIMIT 1`,
            [itemId]
          );
          if (!dbItemRes.rows || dbItemRes.rows.length === 0) {
            return sendStandardError(res, 400, `Item #${itemId} not found in store catalog.`, 'ITEM_NOT_FOUND');
          }
          const dbItem = dbItemRes.rows[0];
          if (!resolvedVendorId) resolvedVendorId = dbItem.vendor_id;
          computedSubtotal += Number(dbItem.price || 0) * qty;
        }
        orderAmount = Math.round(computedSubtotal * 100) / 100;

        if (resolvedVendorId && body.delivery_charge === undefined) {
          const vRes = await query(`SELECT delivery_charge FROM vendors WHERE vendor_id = ? LIMIT 1`, [resolvedVendorId]).catch(() => ({ rows: [] }));
          if (vRes.rows?.[0]?.delivery_charge !== undefined && vRes.rows[0].delivery_charge !== null) {
            deliveryCharge = Math.max(0, Number(vRes.rows[0].delivery_charge) || 0);
          }
        }
      }

      if (orderAmount === null || Number.isNaN(orderAmount) || orderAmount <= 0) {
        return sendStandardError(res, 400, 'order_amount (or valid items array) greater than 0 is required.', 'INVALID_ORDER_AMOUNT');
      }

      const validation = await couponService.validateCouponForOrder({
        couponCode,
        orderAmount,
        deliveryCharge,
        userId,
        customerPhone,
        vendorId
      });

      const { commissionService } = require('../../services/commissionService');
      const checkoutBreakdown = await commissionService.calculateCheckoutBreakdown({
        itemSubtotal: orderAmount,
        couponDiscount: validation.discount_amount,
        deliveryCharge,
        applicableGst: 0,
        outstandingCancellationCharge: 0
      });

      return sendStandardResponse(res, 200, {
        ...validation,
        ...checkoutBreakdown,
        final_payable_amount: checkoutBreakdown.total_payable
      }, validation.message);
    } catch (err) {
      return handleCouponError(res, err, 'Failed to validate coupon');
    }
  }

  /**
   * GET /api/coupons/available & GET /api/orders/coupons (Customer Available Coupons)
   */
  async listAvailableCustomerCoupons(req, res) {
    try {
      const vendorId = req.query.vendor_id || req.query.merchant_id || req.query.vendorId || null;
      const orderAmount = req.query.order_amount || req.query.subtotal || req.query.amount || null;
      const userId = req.user?.user_id || req.user?.id || req.query.user_id || null;
      const customerPhone = req.user?.phone || req.query.customer_phone || req.query.phone || null;

      const coupons = await couponService.listAvailableOrderCoupons({
        vendorId,
        orderAmount,
        userId,
        customerPhone
      });

      return sendStandardResponse(res, 200, coupons, 'Available order coupons fetched successfully.');
    } catch (err) {
      return handleCouponError(res, err, 'Failed to fetch available coupons');
    }
  }
}

module.exports = new CouponController();
