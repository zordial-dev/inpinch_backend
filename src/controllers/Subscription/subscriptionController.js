const subscriptionService = require('../../services/subscriptionService');

/**
 * Subscription & Coupon Controller
 * Handles configurable plans, status & lifecycle, Cashfree payment sessions,
 * generic upgrade quotes & checkout, and payment verification.
 */
class SubscriptionController {

  /**
   * GET /api/subscriptions/plans (also /api/plans)
   * Returns active subscription plans (single active ₹2/month plan).
   */
  async getPlans(req, res) {
    try {
      const vendorId = req.query.vendor_id || req.query.vendorId || req.user?.vendor_id || req.user?.id;
      const plans = await subscriptionService.getPlans(vendorId);
      return res.status(200).json({
        success: true,
        message: 'Active subscription plans fetched successfully.',
        data: plans,
        plans: plans
      });
    } catch (err) {
      console.error('Error fetching subscription plans:', err);
      return res.status(500).json({ success: false, error: err.message || 'Failed to fetch subscription plans' });
    }
  }

  /**
   * GET /api/subscriptions/coupons
   */
  async getCoupons(req, res) {
    try {
      const vendorId = req.query.vendor_id || req.query.vendorId || req.params.vendorId || req.user?.vendor_id || req.user?.id;
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          error: 'vendor_id is required in query params (?vendor_id=...) or path params (/:vendorId)'
        });
      }

      const coupons = await subscriptionService.getVendorCoupons(vendorId);
      return res.status(200).json({
        success: true,
        total: coupons.length,
        vendor_id: Number(vendorId),
        data: coupons,
        coupons: coupons
      });
    } catch (err) {
      console.error('Error fetching vendor coupons:', err);
      return res.status(500).json({ success: false, error: err.message || 'Failed to fetch coupons' });
    }
  }

  /**
   * POST /api/subscriptions/apply-coupon
   */
  async applyCoupon(req, res) {
    try {
      const vendorId = req.body.vendor_id || req.body.vendorId || req.user?.vendor_id || req.user?.id;
      const couponCode = req.body.coupon_code || req.body.couponCode || req.body.code;
      const planId = req.body.plan_id || req.body.planId;

      if (!couponCode) {
        return res.status(400).json({ success: false, error: 'coupon_code is required' });
      }

      const result = await subscriptionService.applyCoupon({
        vendorId,
        couponCode,
        planId
      });

      return res.status(200).json({
        success: true,
        message: result.message,
        data: result
      });
    } catch (err) {
      return res.status(400).json({
        success: false,
        error: err.message || 'Failed to apply coupon'
      });
    }
  }

  /**
   * POST /api/subscriptions/subscribe (Alias to createPaymentSession)
   */
  async subscribe(req, res) {
    return this.createPaymentSession(req, res);
  }

  /**
   * POST /api/subscriptions/renew (Alias to createPaymentSession)
   */
  async renew(req, res) {
    return this.createPaymentSession(req, res);
  }

  /**
   * POST /api/subscriptions/create-payment-session
   */
  async createPaymentSession(req, res) {
    try {
      const vendorId = req.body.vendor_id || req.body.vendorId || req.params.vendorId || req.user?.vendor_id || req.user?.id;
      const planId = req.body.plan_id || req.body.planId;
      const couponCode = req.body.coupon_code || req.body.couponCode || req.body.code;
      const returnUrl = req.body.return_url || req.body.returnUrl;
      const notifyUrl = req.body.notify_url || req.body.notifyUrl;

      if (!vendorId) {
        return res.status(400).json({ success: false, error: 'vendor_id is required' });
      }

      const session = await subscriptionService.createSubscriptionPaymentSession({
        vendorId,
        planId,
        couponCode,
        returnUrl,
        notifyUrl,
        options: {
          idempotencyKey: req.body.idempotency_key || req.body.idempotencyKey || req.headers?.['idempotency-key'],
          env: req.body.env,
          app_id: req.body.app_id,
          secret_key: req.body.secret_key
        }
      });

      return res.status(200).json(session);
    } catch (err) {
      console.error('Error creating subscription payment session:', err);
      return res.status(400).json({
        success: false,
        error: err.message || 'Failed to create subscription payment session'
      });
    }
  }

  /**
   * POST /api/subscriptions/verify-payment
   * Verifies Cashfree payment for either subscription purchase or plan upgrade.
   */
  async verifyPayment(req, res) {
    try {
      const orderId = req.body.order_id || req.body.orderId || req.body.cashfree_order_id;
      const vendorId = req.body.vendor_id || req.body.vendorId || req.params.vendorId || req.user?.vendor_id || req.user?.id;
      const transactionId = req.body.transaction_id || req.body.transactionId || req.body.cashfree_payment_id;
      const couponCode = req.body.coupon_code || req.body.couponCode;
      const planId = req.body.plan_id || req.body.planId;

      if (!orderId) {
        return res.status(400).json({ success: false, error: 'order_id is required for payment verification' });
      }

      // Check whether this is an upgrade payment (SUB_UPG_ prefix)
      if (orderId.startsWith('SUB_UPG_')) {
        const upgResult = await subscriptionService.verifyAndActivateUpgrade({
          orderId,
          transactionId,
          options: {
            env: req.body.env,
            app_id: req.body.app_id,
            secret_key: req.body.secret_key
          }
        });

        if (!upgResult.success || !upgResult.verified) {
          return res.status(400).json(upgResult);
        }
        return res.status(200).json(upgResult);
      }

      // Standard subscription payment
      const result = await subscriptionService.verifyAndActivatePayment({
        orderId,
        vendorId,
        couponCode,
        planId,
        transactionId,
        options: {
          idempotencyKey: req.body.idempotency_key || req.body.idempotencyKey || req.headers?.['idempotency-key'],
          env: req.body.env,
          app_id: req.body.app_id,
          secret_key: req.body.secret_key
        }
      });

      if (!result.success || !result.verified) {
        return res.status(400).json(result);
      }

      return res.status(200).json(result);
    } catch (err) {
      console.error('Error verifying subscription payment:', err);
      return res.status(400).json({
        success: false,
        error: err.message || 'Failed to verify subscription payment'
      });
    }
  }

  /**
   * GET /api/subscriptions/upgrade-quote
   * Generic quote calculation: accepts ?to_plan_id=...
   */
  async getUpgradeQuote(req, res) {
    try {
      const vendorId = req.query.vendor_id || req.query.vendorId || req.user?.vendor_id || req.user?.id;
      const toPlanId = req.query.to_plan_id || req.query.toPlanId || req.body?.to_plan_id;

      if (!vendorId) {
        return res.status(400).json({ success: false, error: 'vendor_id is required' });
      }
      if (!toPlanId) {
        return res.status(400).json({ success: false, error: 'to_plan_id is required' });
      }

      const quote = await subscriptionService.calculateUpgradeQuote({
        vendorId,
        toPlanId
      });

      return res.status(200).json({
        success: true,
        data: quote,
        ...quote
      });
    } catch (err) {
      return res.status(400).json({
        success: false,
        error: err.message || 'Failed to calculate upgrade quote'
      });
    }
  }

  /**
   * POST /api/subscriptions/upgrade
   * Initiates generic plan upgrade.
   */
  async upgrade(req, res) {
    try {
      const vendorId = req.body.vendor_id || req.body.vendorId || req.user?.vendor_id || req.user?.id;
      const toPlanId = req.body.to_plan_id || req.body.toPlanId;
      const idempotencyKey = req.body.idempotency_key || req.body.idempotencyKey || req.headers['x-idempotency-key'];
      const returnUrl = req.body.return_url || req.body.returnUrl;
      const notifyUrl = req.body.notify_url || req.body.notifyUrl;

      if (!vendorId) {
        return res.status(400).json({ success: false, error: 'vendor_id is required' });
      }
      if (!toPlanId) {
        return res.status(400).json({ success: false, error: 'to_plan_id is required' });
      }

      const result = await subscriptionService.requestUpgrade({
        vendorId,
        toPlanId,
        idempotencyKey,
        returnUrl,
        notifyUrl,
        options: {
          idempotencyKey: req.body.idempotency_key || req.body.idempotencyKey || req.headers?.['idempotency-key'],
          env: req.body.env,
          app_id: req.body.app_id,
          secret_key: req.body.secret_key
        }
      });

      return res.status(200).json(result);
    } catch (err) {
      console.error('Error requesting subscription upgrade:', err);
      return res.status(400).json({
        success: false,
        error: err.message || 'Failed to process subscription upgrade'
      });
    }
  }

  /**
   * GET /api/subscriptions/current (and /api/subscriptions/status/:vendorId)
   */
  async getVendorSubscriptionStatus(req, res) {
    try {
      const vendorId = req.params.vendorId || req.query.vendor_id || req.query.vendorId || req.user?.vendor_id || req.user?.id;
      if (!vendorId) {
        return res.status(400).json({ success: false, error: 'vendor_id is required' });
      }

      const statusData = await subscriptionService.getVendorSubscriptionStatus(vendorId);
      return res.status(200).json({
        success: true,
        data: statusData,
        ...statusData
      });
    } catch (err) {
      console.error('Error fetching subscription status:', err);
      return res.status(500).json({ success: false, error: err.message || 'Failed to fetch subscription status' });
    }
  }

  /**
   * GET /api/subscriptions/:vendorId/product-allowance (and /api/vendorPanel/:vendorId/product-allowance)
   */
  async getProductAllowance(req, res) {
    try {
      const rawVendorId = req.params.vendorId || req.query.vendor_id || req.query.vendorId || req.user?.vendor_id || req.user?.id;
      if (!rawVendorId) {
        return res.status(400).json({ success: false, error: 'vendor_id is required' });
      }

      let numericVendorId = Number(rawVendorId);
      if (!numericVendorId || isNaN(numericVendorId)) {
        const { query } = require('../../models/db');
        const vRes = await query(`SELECT vendor_id FROM vendors WHERE public_id = ? LIMIT 1`, [String(rawVendorId)]);
        numericVendorId = vRes.rows?.[0]?.vendor_id ? Number(vRes.rows[0].vendor_id) : null;
      }
      if (!numericVendorId) {
        return res.status(404).json({ success: false, error: `Merchant "${rawVendorId}" not found.` });
      }

      const allowance = await subscriptionService.getProductAllowance(numericVendorId);
      return res.status(200).json({
        success: true,
        data: allowance,
        ...allowance
      });
    } catch (err) {
      console.error('Error fetching product allowance:', err);
      return res.status(500).json({ success: false, error: err.message || 'Failed to fetch product allowance' });
    }
  }

  /**
   * POST /api/subscriptions/coupons/generate (Super Admin)
   */
  async generateCoupon(req, res) {
    try {
      const body = req.body || {};
      const discountVal = body.discount_value !== undefined ? body.discount_value
        : (body.discount !== undefined ? body.discount : body.value);
      const discountType = body.discount_type || body.type || 'flat';

      if (discountVal === undefined || discountVal === null || discountVal === '') {
        return res.status(400).json({ success: false, error: 'discount amount or percentage is required' });
      }

      const coupon = await subscriptionService.createCoupon({
        ...body,
        vendor_id: body.vendor_id,
        coupon_code: body.coupon_code !== undefined ? body.coupon_code : (body.code !== undefined ? body.code : body.name),
        discount: discountVal,
        discount_value: discountVal,
        type: discountType,
        discount_type: discountType,
        start_date: body.start_date || body.valid_from,
        end_date: body.end_date || body.expiry_date || body.valid_until,
        usage_limit: body.usage_limit !== undefined ? body.usage_limit : body.total_usage_limit
      });

      return res.status(201).json({
        success: true,
        message: `Coupon "${coupon.coupon_code}" created successfully!`,
        data: coupon,
        coupon: coupon
      });
    } catch (err) {
      console.error('Error generating coupon:', err);
      const status = err.statusCode || 400;
      return res.status(status).json({ success: false, error: err.message || 'Failed to generate coupon', error_code: err.errorCode });
    }
  }

  /**
   * POST /api/subscriptions/trigger-reminders
   */
  async triggerReminders(req, res) {
    try {
      const report = await subscriptionService.checkAndSendReminders();
      return res.status(200).json({
        success: true,
        message: 'Subscription expiry reminder check completed successfully.',
        report
      });
    } catch (err) {
      console.error('Error running subscription reminders:', err);
      return res.status(500).json({ success: false, error: err.message || 'Failed to run subscription reminders' });
    }
  }

  /**
   * DELETE /api/subscriptions/:subscriptionId
   * DELETE /api/subscriptions/vendor/:vendorId
   * Admin / merchant deletion of subscription with automatic coupon redemption cleanup.
   */
  async deleteSubscription(req, res) {
    try {
      const subscriptionId = req.params.subscriptionId || req.params.id || req.body?.subscription_id || req.query?.subscription_id;
      const vendorId = req.params.vendorId || req.body?.vendor_id || req.query?.vendor_id || req.user?.vendor_id || req.user?.id;
      const couponCode = req.body?.coupon_code || req.query?.coupon_code;

      if (!subscriptionId && !vendorId) {
        return res.status(400).json({
          success: false,
          error: 'subscriptionId or vendorId is required to delete subscription'
        });
      }

      const result = await subscriptionService.deleteSubscription({
        subscriptionId,
        vendorId,
        couponCode
      });

      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      console.error('Error deleting subscription:', err);
      return res.status(500).json({
        success: false,
        error: err.message || 'Failed to delete subscription'
      });
    }
  }

  /**
   * POST /api/subscriptions/:subscriptionId/cancel (Alias to deleteSubscription)
   */
  async cancelSubscription(req, res) {
    return this.deleteSubscription(req, res);
  }
}

module.exports = new SubscriptionController();
