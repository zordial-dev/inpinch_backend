const { query, withTransaction } = require('../models/db');
const { generateUniqueCouponCode } = require('../utils/couponGenerator');
const memoryCache = require('../utils/cache');
const { sendRenewalEmail, sendSubscriptionExpiryEmail } = require('../config/email');
const cashfreeService = require('./cashfreeService');

/**
 * Subscription Service
 * Configurable multi-plan subscription engine, precise unused-credit upgrade arithmetic (in integer paise),
 * server-side Cashfree PG verification, and independent admin approval management.
 */
class SubscriptionService {

  /**
   * Formats a Date object to YYYY-MM-DD in Asia/Kolkata timezone.
   */
  getTodayIST() {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    return formatter.format(now); // "YYYY-MM-DD"
  }

  formatDateIST(val) {
    if (!val) return null;
    if (val instanceof Date) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(val);
    }
    const str = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
      return str.slice(0, 10);
    }
    const parsed = new Date(str);
    if (!isNaN(parsed.getTime())) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(parsed);
    }
    return null;
  }

  /**
   * Calculates difference in integer days between target date string and today (or referenceDateStr) in IST.
   */
  calculateDaysLeft(endDateStr, referenceDateStr = null) {
    const endStr = this.formatDateIST(endDateStr);
    if (!endStr) return -999;
    const todayStr = referenceDateStr || this.getTodayIST();
    const targetDate = new Date(endStr + 'T00:00:00+05:30');
    const todayDate = new Date(todayStr + 'T00:00:00+05:30');
    const diffMs = targetDate.getTime() - todayDate.getTime();
    return Math.round(diffMs / (1000 * 60 * 60 * 24));
  }

  /**
   * Computes the true subscription status at the current time (or referenceDateStr in IST),
   * never trusting a stale DB 'ACTIVE' status once end_date has passed.
   */
  computeEffectiveSubscriptionStatus(sub, referenceDateStr = null) {
    if (!sub) return 'EXPIRED';
    const rawStatus = String(sub.sub_status || sub.status || '').trim().toUpperCase();
    if (rawStatus === 'CANCELLED' || sub.cancelled_at) {
      return 'CANCELLED';
    }
    const daysLeft = this.calculateDaysLeft(sub.end_date, referenceDateStr);
    if (daysLeft < 0 || rawStatus === 'EXPIRED') {
      return 'EXPIRED';
    }
    return rawStatus === 'ACTIVE' || rawStatus === '' ? 'ACTIVE' : rawStatus;
  }

  /**
   * 1. GET AVAILABLE PLANS
   * Dynamically queries all active plans from database without hardcoded promotional auto-discounts.
   */
  async getPlans(vendorId = null) {
    const res = await query(
      `SELECT plan_id, plan_code, name, description, price, duration_days, billing_cycle,
              COALESCE(billing_interval, billing_cycle) as billing_interval,
              max_products, is_unlimited_products, can_view_customer_leads,
              features, is_active, sort_order
       FROM plans 
       WHERE is_active = TRUE 
       ORDER BY sort_order ASC, price ASC, plan_id ASC`
    );

    let rows = (res.rows && res.rows.length > 0) ? res.rows : [{
      plan_id: 1,
      plan_code: 'MONTHLY_TEST_2',
      name: 'Growth',
      description: '1 Month Growth Merchant Plan (More than 20 products / Unlimited catalog)',
      price: 499.00,
      duration_days: 30,
      billing_cycle: 'MONTHLY',
      billing_interval: 'MONTHLY',
      max_products: null,
      is_unlimited_products: true,
      features: [
        'Storefront visible on InPinch user portal',
        'Unlimited products (more than 20 products)',
        'Customers can view and buy products from your store',
        'Vendor panel dashboard & catalog management',
        'Real-time resident order notifications',
        'Priority merchant support'
      ],
      is_active: true
    }];

    let activeSubQuoteContext = null;
    if (vendorId && !isNaN(Number(vendorId))) {
      const vIdNum = Number(vendorId);
      const activeSubRes = await query(
        `SELECT s.*, p.price as plan_table_price
         FROM subscriptions s
         LEFT JOIN plans p ON s.plan_id = p.plan_id
         WHERE s.vendor_id = ?
           AND UPPER(s.status) = 'ACTIVE'
           AND s.cancelled_at IS NULL
         ORDER BY s.end_date DESC, s.subscription_id DESC
         LIMIT 1`,
        [vIdNum]
      ).catch(() => ({ rows: [] }));
      if (activeSubRes.rows && activeSubRes.rows.length > 0) {
        const activeSub = activeSubRes.rows[0];
        if (this.calculateDaysLeft(activeSub.end_date) >= 0) {
          activeSubQuoteContext = activeSub;
        }
      }
    }

    const mappedPlans = [];
    for (const p of rows) {
      const basePlanPrice = Number(p.original_price !== undefined && p.original_price !== null ? p.original_price : p.price);
      const isUnlimited = Boolean(p.is_unlimited_products);
      const maxProducts = p.max_products !== null && p.max_products !== undefined ? Number(p.max_products) : null;

      let upgradeInfo = {
        is_current_plan: false,
        is_upgrade_eligible: false,
        is_downgrade: false,
        unused_credit_amount: 0,
        payable_amount: basePlanPrice,
        upgrade_quote: null
      };

      if (activeSubQuoteContext) {
        const currentPrice = Number(activeSubQuoteContext.original_price || activeSubQuoteContext.plan_table_price || activeSubQuoteContext.final_price || 0);
        const isCurrent = Number(activeSubQuoteContext.plan_id) === Number(p.plan_id);
        if (isCurrent) {
          upgradeInfo.is_current_plan = true;
        } else if (Math.round(basePlanPrice * 100) > Math.round(currentPrice * 100)) {
          try {
            const quote = await this.calculateUpgradeQuote({ vendorId: Number(vendorId), toPlanId: Number(p.plan_id) });
            upgradeInfo = {
              is_current_plan: false,
              is_upgrade_eligible: true,
              is_downgrade: false,
              unused_credit_amount: quote.calculation.eligible_unused_credit,
              payable_amount: quote.calculation.payable_amount,
              upgrade_quote: quote
            };
          } catch (_) {}
        } else {
          upgradeInfo.is_downgrade = true;
        }
      }

      mappedPlans.push({
        ...p,
        plan_id: Number(p.plan_id),
        price: basePlanPrice,
        ...upgradeInfo,
        original_price: basePlanPrice,
        final_price: upgradeInfo.is_upgrade_eligible ? upgradeInfo.payable_amount : basePlanPrice,
        discount_amount: upgradeInfo.is_upgrade_eligible ? upgradeInfo.unused_credit_amount : 0.00,
        auto_applied_coupon: null,
        campaign: null,
        duration_days: Number(p.duration_days),
        billing_interval: String(p.billing_interval || p.billing_cycle || 'MONTHLY').toUpperCase(),
        max_products: maxProducts,
        is_unlimited_products: isUnlimited,
        can_view_customer_leads: Boolean(p.can_view_customer_leads),
        product_limit_label: isUnlimited
          ? 'Unlimited products'
          : (maxProducts !== null ? `Up to ${maxProducts} products` : 'Configured per plan')
      });
    }
    return mappedPlans;
  }

  /**
   * Helper to retrieve a single active plan by plan_id or plan_code.
   */
  async getPlan(planIdOrCode) {
    let row = null;
    if (!planIdOrCode) {
      // Default to first active plan in database
      const defaultRes = await query(`SELECT * FROM plans WHERE is_active = TRUE ORDER BY sort_order ASC, plan_id ASC LIMIT 1`);
      row = defaultRes.rows?.[0] || null;
    } else {
      const isNumeric = !isNaN(Number(planIdOrCode));
      const sql = isNumeric
        ? `SELECT * FROM plans WHERE plan_id = ? LIMIT 1`
        : `SELECT * FROM plans WHERE UPPER(plan_code) = UPPER(?) LIMIT 1`;
      const res = await query(sql, [isNumeric ? Number(planIdOrCode) : String(planIdOrCode)]);
      row = res.rows?.[0] || null;
    }

    if (row) {
      const resolvedPrice = Number(row.original_price !== undefined && row.original_price !== null ? row.original_price : row.price);
      row.original_price = resolvedPrice;
      row.display_price = resolvedPrice;
    }
    return row;
  }

  /**
   * 2. GET UNUSED ACTIVE COUPONS FOR A VENDOR
   */
  async getVendorCoupons(vendorId) {
    const vId = Number(vendorId);
    if (!vId || isNaN(vId)) {
      throw new Error('Valid vendor_id is required');
    }

    const today = this.getTodayIST();

    const sql = `
      SELECT id, coupon_code, vendor_id, discount, type, min_order_amount, max_discount,
             TO_CHAR(start_date, 'YYYY-MM-DD') as start_date, 
             TO_CHAR(end_date, 'YYYY-MM-DD') as end_date, 
             usage_limit, per_user_limit, COALESCE(times_used, 0) as times_used, status, is_active, applicable_to, description, created_at
      FROM coupons
      WHERE (vendor_id = ? OR vendor_id IS NULL)
        AND LOWER(status) = 'unused'
        AND COALESCE(is_active, TRUE) = TRUE
        AND UPPER(COALESCE(applicable_to, 'ALL')) IN ('ALL', 'SUBSCRIPTION')
        AND UPPER(TRIM(coupon_code)) <> 'DIWALIFEST'
        AND (usage_limit IS NULL OR COALESCE(times_used, 0) < usage_limit)
        AND start_date <= ?::date
        AND end_date >= ?::date
      ORDER BY id DESC
    `;

    const res = await query(sql, [vId, today, today]);
    let list = res.rows || [];

    // Exclude coupons already redeemed by this vendor (per-vendor redemption check)
    const redeemedRes = await query(
      `SELECT UPPER(TRIM(coupon_code)) as coupon_code FROM coupon_redemptions WHERE vendor_id = ? AND COALESCE(status, 'APPLIED') = 'APPLIED'`,
      [vId]
    ).catch(() => ({ rows: [] }));
    const redeemedCodes = new Set((redeemedRes.rows || []).map(r => r.coupon_code));
    list = list.filter(c => !redeemedCodes.has(String(c.coupon_code).trim().toUpperCase()));

    return list.map(c => {
      const codeUpper = String(c.coupon_code).toUpperCase();
      if (codeUpper === 'DIWALI300') {
        return {
          ...c,
          name: 'Diwali 100% Off Promotion',
          description: '1 month subscription completely FREE (Limited to 30 merchants)',
          auto_apply: false,
          is_free: true,
          eligible_plan: 'Monthly'
        };
      }
      return c;
    });
  }

  /**
   * 3. APPLY / VALIDATE COUPON
   */
  async applyCoupon({ vendorId, couponCode, planId }) {
    if (!couponCode) {
      throw new Error('coupon_code is required');
    }
    const cleanCode = String(couponCode).trim().toUpperCase();
    const vId = vendorId ? Number(vendorId) : null;
    const today = this.getTodayIST();

    if (cleanCode === 'DIWALIFEST') {
      throw new Error('Coupon "DIWALIFEST" has been discontinued and is no longer active.');
    }

    const plan = await this.getPlan(planId);
    if (!plan) {
      throw new Error('Active subscription plan not found');
    }
    const basePrice = Number(plan.price);

    const couponRes = await query(
      `SELECT * FROM coupons WHERE UPPER(coupon_code) = ? LIMIT 1`,
      [cleanCode]
    );

    if (!couponRes.rows || couponRes.rows.length === 0) {
      throw new Error(`Coupon "${cleanCode}" is invalid.`);
    }

    const coupon = couponRes.rows[0];

    if (coupon.is_active === false) {
      throw new Error(`Coupon "${cleanCode}" is currently inactive.`);
    }

    if (coupon.applicable_to && !['ALL', 'SUBSCRIPTION'].includes(String(coupon.applicable_to).toUpperCase())) {
      throw new Error(`Coupon "${cleanCode}" is not valid for merchant subscriptions.`);
    }

    const timesUsed = Number(coupon.times_used || 0);
    const usageLimit = coupon.usage_limit !== null && coupon.usage_limit !== undefined ? Number(coupon.usage_limit) : null;

    if (String(coupon.status).toLowerCase() === 'used' || (usageLimit !== null && timesUsed >= usageLimit)) {
      throw new Error(`Coupon "${cleanCode}" has reached its maximum usage limit.`);
    }

    if (coupon.vendor_id && vId && Number(coupon.vendor_id) !== vId) {
      throw new Error(`Coupon "${cleanCode}" is not valid for this vendor account.`);
    }

    // Specific business validations for DIWALI300 Campaign
    if (cleanCode === 'DIWALI300') {
      const isMonthly = Number(plan.duration_days) <= 31 && String(plan.billing_cycle || '').toUpperCase() !== 'YEARLY';
      if (!isMonthly) {
        throw new Error('DIWALI300 promotional campaign is only valid on the Monthly subscription plan.');
      }
      if (vId) {
        const redeemedCheck = await query(
          `SELECT id FROM coupon_redemptions WHERE UPPER(coupon_code) = 'DIWALI300' AND vendor_id = ? LIMIT 1`,
          [vId]
        ).catch(() => ({ rows: [] }));
        if (redeemedCheck.rows && redeemedCheck.rows.length > 0) {
          throw new Error('You have already redeemed the DIWALI300 promotional campaign once.');
        }
      }
    } else if (vId) {
      const perUserLimit = coupon.per_user_limit !== null && coupon.per_user_limit !== undefined ? Number(coupon.per_user_limit) : 1;
      const redeemedCheck = await query(
        `SELECT id FROM coupon_redemptions WHERE vendor_id = ? AND UPPER(coupon_code) = UPPER(?) AND COALESCE(status, 'APPLIED') = 'APPLIED'`,
        [vId, cleanCode]
      ).catch(() => ({ rows: [] }));
      if ((redeemedCheck.rows?.length || 0) >= perUserLimit) {
        throw new Error(`Coupon "${cleanCode}" has already been redeemed on this vendor account.`);
      }
    }

    const couponStartDate = coupon.start_date instanceof Date ? coupon.start_date.toISOString().split('T')[0] : String(coupon.start_date).split('T')[0];
    const couponEndDate = coupon.end_date instanceof Date ? coupon.end_date.toISOString().split('T')[0] : String(coupon.end_date).split('T')[0];

    if (today < couponStartDate) {
      throw new Error(`Coupon "${cleanCode}" is not active yet (starts on ${couponStartDate}).`);
    }
    if (today > couponEndDate) {
      throw new Error(`Coupon "${cleanCode}" expired on ${couponEndDate}.`);
    }

    const effectiveBasePrice = Number(plan.original_price !== undefined && plan.original_price !== null ? plan.original_price : basePrice);

    const rawDiscount = parseFloat(coupon.discount);
    let discountAmount = 0.00;

    if (cleanCode === 'DIWALI300' || (String(coupon.type).toLowerCase() === 'percentage' && rawDiscount >= 100)) {
      discountAmount = effectiveBasePrice;
    } else if (String(coupon.type).toLowerCase() === 'percentage') {
      discountAmount = (effectiveBasePrice * rawDiscount) / 100.0;
      if (coupon.max_discount !== null && coupon.max_discount !== undefined && Number(coupon.max_discount) > 0) {
        discountAmount = Math.min(discountAmount, Number(coupon.max_discount));
      }
    } else {
      discountAmount = rawDiscount;
    }

    discountAmount = Math.min(discountAmount, effectiveBasePrice);
    discountAmount = Math.round(discountAmount * 100) / 100;
    const finalPrice = Math.max(0, Math.round((effectiveBasePrice - discountAmount) * 100) / 100);
    const isFree = finalPrice === 0 || cleanCode === 'DIWALI300';

    let messageText = `Coupon "${cleanCode}" applied successfully! You saved ₹${discountAmount.toFixed(2)}.`;
    if (isFree) {
      messageText = `Promotional offer "${cleanCode}" applied! Subscription is 100% FREE.`;
    }

    return {
      valid: true,
      coupon_id: coupon.id,
      coupon_code: coupon.coupon_code,
      discount_type: coupon.type,
      discount_value: rawDiscount,
      original_price: effectiveBasePrice,
      discount_amount: discountAmount,
      final_price: finalPrice,
      is_free: isFree,
      auto_applied: false,
      plan_id: plan.plan_id,
      plan_name: plan.name,
      duration_days: plan.duration_days || 30,
      billing_interval: plan.billing_interval || plan.billing_cycle || 'MONTHLY',
      start_date: couponStartDate,
      end_date: couponEndDate,
      usage_limit: usageLimit,
      times_used: timesUsed,
      remaining_uses: usageLimit !== null ? Math.max(0, usageLimit - timesUsed) : null,
      message: messageText
    };
  }

  /**
   * 3b. CREATE COUPON (Admin / Subscription Support - POST /api/subscriptions/coupons/generate)
   */
  async createCoupon(payload = {}) {
    const { couponService } = require('./couponService');
    const today = this.getTodayIST();
    const defaultEndObj = new Date(today + 'T00:00:00Z');
    defaultEndObj.setUTCFullYear(defaultEndObj.getUTCFullYear() + 1);
    const defaultEnd = defaultEndObj.toISOString().slice(0, 10);

    const rawCode = payload.coupon_code !== undefined ? payload.coupon_code
      : (payload.code !== undefined ? payload.code : payload.name);

    // On /api/subscriptions/coupons/generate, leaving coupon_code blank/null/omitted auto-generates a unique code
    const finalCode = (rawCode !== undefined && rawCode !== null && String(rawCode).trim() !== '')
      ? String(rawCode).trim()
      : await generateUniqueCouponCode('PINCH');

    return couponService.createCoupon({
      ...payload,
      coupon_code: finalCode,
      discount_type: payload.discount_type || payload.type || 'flat',
      discount_value: payload.discount_value !== undefined ? payload.discount_value : (payload.discount !== undefined ? payload.discount : payload.value),
      start_date: payload.start_date || today,
      end_date: payload.end_date || payload.expiry_date || payload.valid_until || defaultEnd,
      usage_limit: payload.usage_limit !== undefined ? payload.usage_limit : (payload.total_usage_limit !== undefined ? payload.total_usage_limit : 1),
      applicable_to: payload.applicable_to || 'ALL'
    });
  }

  /**
   * 4. CREATE SUBSCRIPTION REAL PAYMENT SESSION (Cashfree PG)
   * Resolves plan price dynamically from database. No hardcoded DIWALIFEST auto-application.
   */
  async createSubscriptionPaymentSession({ vendorId, planId, couponCode, returnUrl, notifyUrl, options = {} }) {
    const vId = Number(vendorId);
    if (!vId || isNaN(vId)) {
      throw new Error('Valid vendor_id is required');
    }

    const vendorRes = await query(`SELECT vendor_id, vendor_name, store_name, email, phone_number, vendor_type, status FROM vendors WHERE vendor_id = ?`, [vId]);
    if (!vendorRes.rows || vendorRes.rows.length === 0) {
      throw new Error(`Vendor #${vId} not found.`);
    }
    const vendor = vendorRes.rows[0];

    // Fetch plan details dynamically
    const plan = await this.getPlan(planId);
    if (!plan) {
      throw new Error('Subscription plan not found or currently inactive');
    }

    // If vendor already has an active subscription on a lower-priced plan, automatically route through prorated upgrade
    const activeSubCheck = await query(
      `SELECT s.*, p.price as plan_table_price
       FROM subscriptions s
       LEFT JOIN plans p ON s.plan_id = p.plan_id
       WHERE s.vendor_id = ?
         AND UPPER(s.status) = 'ACTIVE'
         AND s.cancelled_at IS NULL
       ORDER BY s.end_date DESC, s.subscription_id DESC
       LIMIT 1`,
      [vId]
    ).catch(() => ({ rows: [] }));

    if (activeSubCheck.rows && activeSubCheck.rows.length > 0) {
      const currentSub = activeSubCheck.rows[0];
      if (this.calculateDaysLeft(currentSub.end_date) >= 0) {
        const currentPricePaise = Math.round(Number(currentSub.original_price || currentSub.plan_table_price || currentSub.final_price || 0) * 100);
        const targetPricePaise = Math.round(Number(plan.price || 0) * 100);
        if (targetPricePaise > currentPricePaise) {
          return await this.requestUpgrade({
            vendorId: vId,
            toPlanId: plan.plan_id,
            idempotencyKey: options?.idempotencyKey,
            returnUrl,
            notifyUrl,
            options
          });
        }
      }
    }

    let basePrice = Number(plan.original_price !== undefined && plan.original_price !== null ? plan.original_price : plan.price);
    let discountAmount = 0.00;
    let appliedCoupon = null;

    const effectiveCouponCode = couponCode && String(couponCode).trim() !== ''
      ? String(couponCode).trim().toUpperCase()
      : null;

    if (effectiveCouponCode) {
      const couponCheck = await this.applyCoupon({ vendorId: vId, couponCode: effectiveCouponCode, planId: plan.plan_id });
      discountAmount = couponCheck.discount_amount;
      appliedCoupon = couponCheck;
      basePrice = couponCheck.original_price;
    }

    const finalPrice = Math.max(0, Math.round((basePrice - discountAmount) * 100) / 100);

    // If 100% discount / free promo, bypass external PG and activate immediately
    if (finalPrice === 0 || appliedCoupon?.is_free) {
      return await this.activateZeroPaymentSubscription({
        vendorId: vId,
        plan,
        coupon: appliedCoupon,
        notes: `100% Free Subscription for ${vendor.store_name} [${plan.name}] (Coupon: ${appliedCoupon?.coupon_code || 'FREE'})`
      });
    }

    // Call Cashfree PG to create checkout session
    const session = await cashfreeService.createSubscriptionPaymentSession({
      vendor_id: vId,
      store_name: vendor.store_name,
      vendor_name: vendor.vendor_name,
      amount: finalPrice,
      plan_id: plan.plan_id,
      coupon_code: appliedCoupon ? appliedCoupon.coupon_code : null,
      email: vendor.email,
      phone_number: vendor.phone_number,
      return_url: returnUrl,
      notify_url: notifyUrl
    }, options);

    if (!session || !session.success || !session.payment_session_id) {
      throw new Error(session?.error || 'Failed to generate Cashfree payment session for subscription');
    }

    // Record PENDING payment audit log in payments table
    await query(
      `INSERT INTO payments (
         order_id, vendor_id, amount, currency, payment_status,
         payment_method, payment_gateway, cashfree_order_id,
         customer_name, customer_phone, customer_email, notes, created_at
       ) VALUES (?, ?, ?, 'INR', 'PENDING', 'CASHFREE', 'CASHFREE', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
      [
        session.order_id,
        vId,
        finalPrice,
        session.cf_order_id || session.order_id,
        vendor.vendor_name || vendor.store_name,
        vendor.phone_number,
        vendor.email,
        `Subscription Payment for ${vendor.store_name} [${plan.name}]${appliedCoupon ? ' (Coupon: ' + appliedCoupon.coupon_code + ')' : ''}`
      ]
    ).catch(err => console.warn('Could not pre-insert payment audit log:', err.message));

    return {
      success: true,
      mode: session.mode,
      payment_session_id: session.payment_session_id,
      order_id: session.order_id,
      cf_order_id: session.cf_order_id,
      order_amount: finalPrice,
      order_currency: 'INR',
      original_price: basePrice,
      discount_amount: discountAmount,
      final_price: finalPrice,
      coupon_applied: appliedCoupon ? appliedCoupon.coupon_code : null,
      campaign: null,
      payment_url: session.payment_url,
      environment: session.mode === 'live' ? 'PRODUCTION' : 'SANDBOX',
      vendor_id: vId,
      store_name: vendor.store_name,
      plan_id: plan.plan_id,
      plan_name: plan.name,
      billing_interval: plan.billing_interval || plan.billing_cycle || 'MONTHLY',
      cashfree: session
    };
  }

  /**
   * 4.1 SECURE ZERO-PAYMENT SUBSCRIPTION ACTIVATION
   * Activated when a 100% discount promo campaign (e.g., DIWALI300) is applied.
   * Bypasses external PG, executes atomic DB-level limits, prevents duplicate merchant redemptions,
   * creates an ACTIVE 30-day subscription, and records an audit log.
   */
  async activateZeroPaymentSubscription({ vendorId, plan, coupon, notes }) {
    const vId = Number(vendorId);
    const cleanCode = String(coupon?.coupon_code || 'DIWALI300').toUpperCase();

    const vendorRes = await query(
      `SELECT vendor_id, vendor_name, store_name, email, phone_number, status FROM vendors WHERE vendor_id = ?`,
      [vId]
    );
    if (!vendorRes.rows || vendorRes.rows.length === 0) {
      throw new Error(`Vendor #${vId} not found.`);
    }
    const vendor = vendorRes.rows[0];

    const basePrice = Number(plan.price);
    const todayStr = this.getTodayIST();

    // Enforce single use per merchant
    const alreadyRedeemed = await query(
      `SELECT id FROM coupon_redemptions WHERE UPPER(coupon_code) = ? AND vendor_id = ? LIMIT 1`,
      [cleanCode, vId]
    ).catch(() => ({ rows: [] }));

    if (alreadyRedeemed.rows && alreadyRedeemed.rows.length > 0) {
      throw new Error(`You have already redeemed the ${cleanCode} promotional campaign once.`);
    }

    const existingActiveSubRes = await query(
      `SELECT subscription_id, TO_CHAR(end_date, 'YYYY-MM-DD') as end_date, status 
       FROM subscriptions 
       WHERE vendor_id = ? AND UPPER(status) = 'ACTIVE' 
       ORDER BY subscription_id DESC LIMIT 1`,
      [vId]
    );

    let startDateStr = todayStr;
    const activeSub = existingActiveSubRes.rows && existingActiveSubRes.rows[0];
    if (activeSub && activeSub.end_date && activeSub.end_date >= todayStr) {
      startDateStr = activeSub.end_date;
    }

    const durationDays = Number(plan.duration_days || 30);
    const startDateObj = new Date(startDateStr + 'T00:00:00+05:30');
    const endDateObj = new Date(startDateObj);
    endDateObj.setDate(endDateObj.getDate() + durationDays);
    const endDateStr = endDateObj.toISOString().split('T')[0];

    const billingInterval = String(plan.billing_interval || plan.billing_cycle || 'MONTHLY').toUpperCase();
    const uniqueOrderId = `${cleanCode}_${vId}_${Date.now()}`;
    const uniqueTxnId = `FREE_${cleanCode}_${Date.now()}`;

    return await withTransaction(async (txQuery) => {
      // 1. Atomically increment usage limit on coupons table. Fails if inactive or times_used >= usage_limit!
      const couponUpdate = await txQuery(
        `UPDATE coupons 
         SET times_used = COALESCE(times_used, 0) + 1,
             status = CASE WHEN usage_limit IS NOT NULL AND COALESCE(times_used, 0) + 1 >= usage_limit THEN 'used' ELSE 'unused' END,
             updated_at = CURRENT_TIMESTAMP
         WHERE UPPER(coupon_code) = ?
           AND COALESCE(is_active, TRUE) = TRUE
           AND (usage_limit IS NULL OR COALESCE(times_used, 0) < usage_limit)
         RETURNING *`,
        [cleanCode]
      );

      if (!couponUpdate.rows || couponUpdate.rows.length === 0) {
        throw new Error(`Coupon "${cleanCode}" is inactive or has reached its maximum redemption limit.`);
      }

      // 2. Insert subscription record with status 'ACTIVE'
      const subRes = await txQuery(
        `INSERT INTO subscriptions (
           vendor_id, plan_id, plan_name, start_date, end_date, 
           original_price, discount_amount, final_price, coupon_code, 
           payment_method, transaction_id, cashfree_order_id, cashfree_payment_id,
           billing_interval, status, reminders_sent, created_at, updated_at
         ) VALUES (?, ?, ?, ?::date, ?::date, ?, ?, 0.00, ?, 'ZERO_PAYMENT_PROMO', ?, ?, ?, ?, 'ACTIVE', '[]'::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         RETURNING *`,
        [
          vId,
          plan.plan_id,
          plan.name,
          startDateStr,
          endDateStr,
          basePrice,
          basePrice,
          cleanCode,
          uniqueTxnId,
          uniqueOrderId,
          uniqueTxnId,
          billingInterval
        ]
      );

      const newSubscription = subRes.rows[0];

      // 3. Insert into coupon_redemptions table (strictly unique per merchant)
      await txQuery(
        `INSERT INTO coupon_redemptions (coupon_code, vendor_id, subscription_id, discount_amount, redeemed_at)
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        [cleanCode, vId, newSubscription.subscription_id, basePrice]
      );

      // 4. Insert into payments ledger
      await txQuery(
        `INSERT INTO payments (
           order_id, vendor_id, amount, currency, payment_status,
           payment_method, payment_gateway, cashfree_order_id,
           customer_name, customer_phone, customer_email, notes, created_at
         ) VALUES (?, ?, 0.00, 'INR', 'SUCCESS', 'PROMO_CODE', 'INTERNAL', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        [
          uniqueOrderId,
          vId,
          uniqueOrderId,
          vendor.vendor_name || vendor.store_name,
          vendor.phone_number,
          vendor.email,
          notes || `100% Free 1-Month Subscription via ${cleanCode} Campaign`
        ]
      );

      return {
        success: true,
        is_free: true,
        zero_payment: true,
        activated: true,
        message: `Congratulations! The ${cleanCode} promotional offer has been applied. Your 1-month subscription is now active for FREE!`,
        order_id: uniqueOrderId,
        original_price: basePrice,
        discount_amount: basePrice,
        final_price: 0.00,
        coupon_applied: cleanCode,
        subscription: {
          subscription_id: Number(newSubscription.subscription_id),
          vendor_id: vId,
          store_name: vendor.store_name,
          plan_id: plan.plan_id,
          plan_name: plan.name,
          start_date: startDateStr,
          end_date: endDateStr,
          duration_days: durationDays,
          billing_interval: billingInterval,
          status: 'ACTIVE',
          coupon_code: cleanCode,
          is_free: true
        }
      };
    });
  }

  /**
   * 5. VERIFY AND ACTIVATE SUBSCRIPTION REAL PAYMENT (Cashfree PG)
   * Enforces server-side payment verification, idempotency protection against duplicate calls,
   * activates subscription for plan.duration_days, but STRICTLY preserves merchant approval status.
   */
  async verifyAndActivatePayment({ orderId, vendorId, couponCode, planId, transactionId, options = {} }) {
    if (!orderId) {
      throw new Error('order_id is required for payment verification');
    }

    // Resolve vendorId
    let vId = vendorId ? Number(vendorId) : null;
    if (!vId && orderId.startsWith('SUB_')) {
      const parts = orderId.split('_');
      if (parts.length >= 3 && !isNaN(Number(parts[parts.length - 1]))) {
        vId = Number(parts[parts.length - 1]);
      }
    }

    if (!vId) {
      const pCheck = await query(`SELECT vendor_id FROM payments WHERE order_id = ? OR cashfree_order_id = ? LIMIT 1`, [orderId, orderId]);
      if (pCheck.rows.length > 0 && pCheck.rows[0].vendor_id) {
        vId = Number(pCheck.rows[0].vendor_id);
      }
    }

    if (!vId || isNaN(vId)) {
      throw new Error('Unable to resolve vendor_id for subscription payment verification');
    }

    // 1. Idempotency Check: Did this payment order ALREADY activate a subscription?
    const existingSubCheck = await query(
      `SELECT s.*, v.store_name, v.status as vendor_status 
       FROM subscriptions s 
       JOIN vendors v ON s.vendor_id = v.vendor_id 
       WHERE (s.cashfree_order_id = ? OR s.transaction_id = ? OR s.transaction_id LIKE ?)
         AND UPPER(COALESCE(s.status, '')) = 'ACTIVE'
       ORDER BY s.subscription_id DESC LIMIT 1`,
      [orderId, orderId, `%${orderId}%`]
    );

    if (existingSubCheck.rows && existingSubCheck.rows.length > 0) {
      const existingSub = existingSubCheck.rows[0];
      return {
        success: true,
        verified: true,
        already_processed: true,
        message: `Subscription is already active until ${existingSub.end_date instanceof Date ? existingSub.end_date.toISOString().split('T')[0] : existingSub.end_date}.`,
        subscription_id: existingSub.subscription_id,
        vendor_id: vId,
        store_name: existingSub.store_name,
        plan_name: existingSub.plan_name,
        start_date: existingSub.start_date,
        end_date: existingSub.end_date,
        billing_interval: existingSub.billing_interval || 'MONTHLY',
        payment_method: existingSub.payment_method || 'CASHFREE',
        transaction_id: existingSub.transaction_id,
        status: existingSub.status,
        merchant_status: existingSub.vendor_status,
        shop_visible_on_portal: existingSub.vendor_status === 'ACTIVE' && existingSub.status === 'ACTIVE'
      };
    }

    // 2. Query Cashfree PG to verify real payment status server-side
    const verification = await cashfreeService.verifyPaymentStatus(orderId, transactionId, options);

    if (!verification.success || !verification.verified) {
      // Record failed payment in payments ledger
      await query(
        `UPDATE payments SET payment_status = 'FAILED', updated_at = CURRENT_TIMESTAMP WHERE order_id = ? OR cashfree_order_id = ?`,
        [orderId, orderId]
      ).catch(() => {});

      return {
        success: false,
        verified: false,
        payment_status: verification.payment_status || 'FAILED',
        order_id: orderId,
        error: verification.error || 'Payment has not been completed or was declined by Cashfree'
      };
    }

    const verifiedPaymentId = verification.cf_payment_id || transactionId || `CF_PAY_${Date.now()}`;
    const verifiedAmount = Number(verification.payment_amount || 0);

    // 3. Resolve vendor and plan
    const vendorRes = await query(`SELECT vendor_id, vendor_name, store_name, email, phone_number, status FROM vendors WHERE vendor_id = ?`, [vId]);
    if (!vendorRes.rows || vendorRes.rows.length === 0) {
      throw new Error(`Vendor ${vId} not found.`);
    }
    const vendor = vendorRes.rows[0];

    const plan = await this.getPlan(planId);
    if (!plan) {
      throw new Error('Active plan not found');
    }

    // 4. Resolve coupon code
    let activeCouponCode = couponCode;
    if (!activeCouponCode) {
      const payMeta = await query(`SELECT notes FROM payments WHERE order_id = ? OR cashfree_order_id = ? LIMIT 1`, [orderId, orderId]);
      if (payMeta.rows?.[0]?.notes && payMeta.rows[0].notes.includes('Coupon: ')) {
        const match = payMeta.rows[0].notes.match(/Coupon:\s*([A-Za-z0-9]+)/);
        if (match && match[1]) activeCouponCode = match[1];
      }
    }

    // 5. Compute subscription dates based on plan.duration_days
    const todayStr = this.getTodayIST();

    const existingActiveSubRes = await query(
      `SELECT subscription_id, TO_CHAR(end_date, 'YYYY-MM-DD') as end_date, status 
       FROM subscriptions 
       WHERE vendor_id = ? AND UPPER(status) = 'ACTIVE' 
       ORDER BY subscription_id DESC LIMIT 1`,
      [vId]
    );

    let startDateStr = todayStr;
    const activeSub = existingActiveSubRes.rows && existingActiveSubRes.rows[0];
    if (activeSub && activeSub.end_date && activeSub.end_date >= todayStr) {
      startDateStr = activeSub.end_date;
    }

    const durationDays = Number(plan.duration_days || 30);
    const startDateObj = new Date(startDateStr + 'T00:00:00+05:30');
    const endDateObj = new Date(startDateObj);
    endDateObj.setDate(endDateObj.getDate() + durationDays);
    const endDateStr = endDateObj.toISOString().split('T')[0];

    const billingInterval = String(plan.billing_interval || plan.billing_cycle || 'MONTHLY').toUpperCase();

    return await withTransaction(async (txQuery) => {
      const cleanActiveCoupon = activeCouponCode ? String(activeCouponCode).trim().toUpperCase() : null;
      let appliedCouponRow = null;

      if (cleanActiveCoupon && cleanActiveCoupon !== 'DIWALIFEST') {
        const couponUpd = await txQuery(
          `UPDATE coupons 
           SET times_used = COALESCE(times_used, 0) + 1,
               status = CASE WHEN usage_limit IS NOT NULL AND COALESCE(times_used, 0) + 1 >= usage_limit THEN 'used' ELSE 'unused' END,
               updated_at = CURRENT_TIMESTAMP
           WHERE UPPER(coupon_code) = ?
             AND COALESCE(is_active, TRUE) = TRUE
             AND (vendor_id = ? OR vendor_id IS NULL)
             AND (usage_limit IS NULL OR COALESCE(times_used, 0) < usage_limit)
           RETURNING *`,
          [cleanActiveCoupon, vId]
        ).catch(() => ({ rows: [] }));
        appliedCouponRow = couponUpd.rows?.[0] || null;
      }

      const originalPrice = Number(plan.original_price !== undefined && plan.original_price !== null ? plan.original_price : plan.price);
      const discountAmount = Math.max(0, Math.round((originalPrice - verifiedAmount) * 100) / 100);
      const finalPrice = verifiedAmount;

      const finalTxnIdentifier = `${verifiedPaymentId}_${orderId}`.slice(0, 100);

      // Insert subscription record
      const subRes = await txQuery(
        `INSERT INTO subscriptions (
           vendor_id, plan_id, plan_name, start_date, end_date, 
           original_price, discount_amount, final_price, coupon_code, 
           payment_method, transaction_id, cashfree_order_id, cashfree_payment_id,
           billing_interval, status, reminders_sent, created_at, updated_at
         ) VALUES (?, ?, ?, ?::date, ?::date, ?, ?, ?, ?, 'CASHFREE', ?, ?, ?, ?, 'ACTIVE', '[]'::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         RETURNING *`,
        [
          vId,
          plan.plan_id,
          plan.name,
          startDateStr,
          endDateStr,
          originalPrice,
          discountAmount,
          finalPrice,
          cleanActiveCoupon || null,
          finalTxnIdentifier,
          orderId,
          verifiedPaymentId,
          billingInterval
        ]
      );

      const newSub = subRes.rows[0];

      if (cleanActiveCoupon && appliedCouponRow) {
        await txQuery(
          `INSERT INTO coupon_redemptions (coupon_id, coupon_code, vendor_id, subscription_id, original_amount, discount_amount, final_amount, redemption_type, status, redeemed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'SUBSCRIPTION', 'APPLIED', CURRENT_TIMESTAMP)`,
          [appliedCouponRow.id, cleanActiveCoupon, vId, newSub.subscription_id, originalPrice, discountAmount, finalPrice]
        ).catch(() => {});
      }

      // CRITICAL SAFEGUARD: Keep merchant admin approval status separate from payment activation!
      // Do NOT mutate vendors.status here. If vendor.status is PENDING, it remains PENDING awaiting admin approval.

      // Update payments ledger
      await txQuery(
        `UPDATE payments 
         SET payment_status = 'SUCCESS',
             payment_method = 'CASHFREE',
             payment_gateway = 'CASHFREE',
             cashfree_payment_id = ?,
             amount = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE order_id = ? OR cashfree_order_id = ?`,
        [verifiedPaymentId, verifiedAmount, orderId, orderId]
      );

      try {
        if (vendor.email && !vendor.email.includes('@vendor.inpinch') && !vendor.email.includes('@vendor.digilocal')) {
          sendRenewalEmail(vendor.email, vendor.vendor_name, vendor.store_name, endDateStr, verifiedAmount, verifiedPaymentId);
        }
      } catch (mailErr) {
        console.warn('[SubscriptionService] Confirmation email warning:', mailErr.message);
      }

      memoryCache.clear();

      return {
        success: true,
        verified: true,
        message: `Subscription successfully activated until ${endDateStr}!`,
        subscription_id: newSub.subscription_id,
        vendor_id: vId,
        store_name: vendor.store_name,
        plan_name: plan.name,
        start_date: startDateStr,
        end_date: endDateStr,
        billing_interval: billingInterval,
        original_price: originalPrice,
        discount_amount: discountAmount,
        final_price: finalPrice,
        coupon_applied: cleanActiveCoupon || null,
        payment_method: 'CASHFREE',
        transaction_id: verifiedPaymentId,
        cashfree_order_id: orderId,
        status: 'ACTIVE',
        merchant_status: vendor.status,
        shop_visible_on_portal: vendor.status === 'ACTIVE'
      };
    });
  }

  /**
   * 6. GENERIC UPGRADE QUOTE CALCULATION
   * Computes precise unused credit in integer paise based on remaining billing time.
   * Enforces that upgrade is only allowed to a higher-priced plan.
   */
  async calculateUpgradeQuote({ vendorId, toPlanId, nowMs = undefined } = {}) {
    const vId = Number(vendorId);
    if (!vId || isNaN(vId)) {
      throw new Error('Valid vendor_id is required');
    }
    const targetPlanId = Number(toPlanId);
    if (!targetPlanId || isNaN(targetPlanId)) {
      throw new Error('Valid to_plan_id is required');
    }

    const toPlan = await this.getPlan(targetPlanId);
    if (!toPlan) {
      throw new Error(`Target plan #${targetPlanId} not found.`);
    }
    if (!toPlan.is_active) {
      throw new Error(`Target plan "${toPlan.name}" is currently inactive.`);
    }

    // Fetch latest active non-cancelled subscription
    const subRes = await query(
      `SELECT s.*, p.price as plan_table_price, p.duration_days as plan_duration, p.billing_cycle, p.billing_interval
       FROM subscriptions s
       LEFT JOIN plans p ON s.plan_id = p.plan_id
       WHERE s.vendor_id = ?
         AND UPPER(s.status) = 'ACTIVE'
         AND s.cancelled_at IS NULL
       ORDER BY s.end_date DESC, s.subscription_id DESC LIMIT 1`,
      [vId]
    );

    if (!subRes.rows || subRes.rows.length === 0) {
      throw new Error('No active subscription found to upgrade. Please purchase a subscription first.');
    }

    const currentSub = subRes.rows[0];
    const nowTs = nowMs !== undefined ? Number(nowMs) : Date.now();
    const refDateIST = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date(nowTs));
    const daysLeft = this.calculateDaysLeft(currentSub.end_date, refDateIST);

    if (daysLeft < 0) {
      throw new Error('Current subscription has expired. Upgrades are only permitted on active subscriptions.');
    }

    const currentPriceRupees = Number(currentSub.original_price || currentSub.plan_table_price || currentSub.final_price || 0);
    const newPriceRupees = Number(toPlan.price || 0);

    const currentPricePaise = Math.round(currentPriceRupees * 100);
    const newPricePaise = Math.round(newPriceRupees * 100);

    // Rule: Reject downgrades and same-price plan selections
    if (newPricePaise <= currentPricePaise) {
      throw new Error(`Upgrades are only permitted to a higher-priced plan. Current plan: ₹${currentPriceRupees.toFixed(2)}, Target plan: ₹${newPriceRupees.toFixed(2)}.`);
    }

    // Time calculations in consistent IST (+05:30) date boundaries
    const startStr = this.formatDateIST(currentSub.start_date);
    const endStr = this.formatDateIST(currentSub.end_date);
    const startTs = new Date(`${startStr}T00:00:00+05:30`).getTime();
    const endTs = new Date(`${endStr}T00:00:00+05:30`).getTime();

    const totalDurationSec = Math.max(1, Math.floor((endTs - startTs) / 1000));
    const remainingSec = Math.max(0, Math.min(totalDurationSec, Math.floor((endTs - nowTs) / 1000)));

    // Base unused credit on verified amount paid
    const paidAmountRupees = Number(currentSub.final_price !== undefined && currentSub.final_price !== null ? currentSub.final_price : currentPriceRupees);
    const paidPaise = Math.round(paidAmountRupees * 100);

    let unusedCreditPaise = 0;
    if (nowTs <= startTs) {
      unusedCreditPaise = paidPaise; // 100% unused
    } else if (remainingSec <= 0) {
      unusedCreditPaise = 0;
    } else {
      // Documented Rounding Rule: Math.floor on integer paise so credit never exceeds mathematical entitlement
      unusedCreditPaise = Math.floor((paidPaise * remainingSec) / totalDurationSec);
    }

    const eligibleCreditPaise = Math.min(unusedCreditPaise, newPricePaise);
    const payablePaise = Math.max(0, newPricePaise - eligibleCreditPaise);

    const unusedCreditRupees = Number((unusedCreditPaise / 100).toFixed(2));
    const eligibleCreditRupees = Number((eligibleCreditPaise / 100).toFixed(2));
    const payableRupees = Number((payablePaise / 100).toFixed(2));

    return {
      vendor_id: vId,
      current_subscription_id: Number(currentSub.subscription_id),
      from_plan: {
        plan_id: currentSub.plan_id ? Number(currentSub.plan_id) : null,
        plan_name: currentSub.plan_name,
        price: currentPriceRupees,
        amount_paid: paidAmountRupees,
        start_date: startStr,
        end_date: endStr,
        days_left: daysLeft,
        billing_interval: currentSub.billing_interval || 'MONTHLY'
      },
      to_plan: {
        plan_id: Number(toPlan.plan_id),
        plan_code: toPlan.plan_code,
        name: toPlan.name,
        price: newPriceRupees,
        duration_days: Number(toPlan.duration_days),
        billing_cycle: toPlan.billing_cycle,
        billing_interval: toPlan.billing_interval || toPlan.billing_cycle || 'MONTHLY'
      },
      calculation: {
        total_duration_seconds: totalDurationSec,
        remaining_seconds: remainingSec,
        unused_ratio: Number((remainingSec / totalDurationSec).toFixed(4)),
        unused_credit_amount: unusedCreditRupees,
        eligible_unused_credit: eligibleCreditRupees,
        payable_amount: payableRupees,
        payable_paise: payablePaise,
        currency: 'INR'
      }
    };
  }

  /**
   * 7. REQUEST PLAN UPGRADE
   * If payable_amount > 0: Creates Cashfree payment session for exact payable amount.
   * If payable_amount == 0: Activates immediately in transaction.
   * Uses row-level lock and idempotency key to prevent concurrent upgrade requests.
   */
  async requestUpgrade({ vendorId, toPlanId, idempotencyKey, returnUrl, notifyUrl, options = {} }) {
    const vId = Number(vendorId);
    if (!vId || isNaN(vId)) {
      throw new Error('Valid vendor_id is required');
    }

    const cleanKey = String(idempotencyKey || `UPG_IDEM_${vId}_${toPlanId}_${Date.now()}`).trim();

    // Idempotency check
    const existingUpgrade = await query(
      `SELECT * FROM subscription_upgrades WHERE idempotency_key = ?`,
      [cleanKey]
    );
    if (existingUpgrade.rows && existingUpgrade.rows.length > 0) {
      const upg = existingUpgrade.rows[0];
      return {
        success: true,
        already_exists: true,
        status: upg.status,
        upgrade_id: upg.upgrade_id,
        payable_amount: Number(upg.payable_amount),
        cashfree_order_id: upg.cashfree_order_id
      };
    }

    const quote = await this.calculateUpgradeQuote({ vendorId: vId, toPlanId });
    const { calculation, from_plan, to_plan, current_subscription_id } = quote;
    const payableAmount = calculation.payable_amount;

    // Handle zero payable upgrade (100% covered by unused credit)
    if (payableAmount <= 0) {
      return await withTransaction(async (txQuery) => {
        const lockRes = await txQuery(
          `SELECT subscription_id, status FROM subscriptions WHERE subscription_id = ? FOR UPDATE`,
          [current_subscription_id]
        );
        if (!lockRes.rows || lockRes.rows.length === 0 || lockRes.rows[0].status !== 'ACTIVE') {
          throw new Error('Subscription state has changed. Upgrade aborted.');
        }

        const todayStr = this.getTodayIST();
        const durationDays = Number(to_plan.duration_days || 30);
        const startDateObj = new Date(todayStr + 'T00:00:00+05:30');
        const endDateObj = new Date(startDateObj);
        endDateObj.setDate(endDateObj.getDate() + durationDays);
        const endDateStr = endDateObj.toISOString().split('T')[0];

        // Apply upgraded plan with fresh billing cycle starting now
        await txQuery(
          `UPDATE subscriptions 
           SET plan_id = ?, plan_name = ?, start_date = ?::date, end_date = ?::date,
               original_price = ?, discount_amount = ?, final_price = 0.00,
               billing_interval = ?, updated_at = CURRENT_TIMESTAMP
           WHERE subscription_id = ?`,
          [
            to_plan.plan_id,
            to_plan.name,
            todayStr,
            endDateStr,
            to_plan.price,
            calculation.eligible_unused_credit,
            to_plan.billing_interval,
            current_subscription_id
          ]
        );

        // Record upgrade audit record
        const upgRes = await txQuery(
          `INSERT INTO subscription_upgrades (
             vendor_id, subscription_id, from_plan_id, to_plan_id,
             old_plan_price, new_plan_price, unused_credit_amount,
             payable_amount, status, idempotency_key, created_at, activated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 0.00, 'SUCCESS', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
           RETURNING *`,
          [
            vId,
            current_subscription_id,
            from_plan.plan_id,
            to_plan.plan_id,
            from_plan.price,
            to_plan.price,
            calculation.eligible_unused_credit,
            cleanKey
          ]
        );

        memoryCache.clear();

        return {
          success: true,
          status: 'SUCCESS',
          zero_payable: true,
          message: `Upgraded to "${to_plan.name}" successfully! Credit of ₹${calculation.eligible_unused_credit.toFixed(2)} applied.`,
          upgrade_id: upgRes.rows[0]?.upgrade_id,
          vendor_id: vId,
          new_plan: to_plan,
          start_date: todayStr,
          end_date: endDateStr,
          credit_applied: calculation.eligible_unused_credit,
          amount_charged: 0.00
        };
      });
    }

    // Payable amount > 0: Create Cashfree checkout session
    const cfOrderId = `SUB_UPG_${Date.now()}_${vId}`;
    const vendorRes = await query(`SELECT vendor_name, store_name, email, phone_number FROM vendors WHERE vendor_id = ?`, [vId]);
    const vendor = vendorRes.rows[0] || {};

    const session = await cashfreeService.createPaymentSession({
      order_id: cfOrderId,
      order_amount: payableAmount,
      order_currency: 'INR',
      order_note: `InPinch Subscription Upgrade to ${to_plan.name} (Credit: ₹${calculation.eligible_unused_credit})`,
      customer_details: {
        customer_id: String(vId),
        customer_name: vendor.vendor_name || vendor.store_name || 'Merchant Owner',
        customer_email: vendor.email || 'vendor@inpinch.com',
        customer_phone: vendor.phone_number || '9876543210'
      },
      order_meta: {
        return_url: returnUrl || `${(process.env.PUBLIC_API_URL || 'https://services.inpinch.com').replace('http://', 'https://')}/vendor/subscription/verify?order_id={order_id}`,
        notify_url: notifyUrl || `${(process.env.PUBLIC_API_URL || 'https://services.inpinch.com').replace('http://', 'https://')}/api/payments/cashfree/webhook`,
        payment_methods: 'cc,dc,upi,nb,app,paylater'
      },
      order_tags: {
        order_type: 'VENDOR_SUBSCRIPTION_UPGRADE',
        vendor_id: String(vId),
        subscription_id: String(current_subscription_id),
        from_plan_id: String(from_plan.plan_id),
        to_plan_id: String(to_plan.plan_id),
        idempotency_key: cleanKey,
        credit_amount: String(calculation.eligible_unused_credit),
        payable_amount: String(payableAmount)
      }
    }, options);

    if (!session || !session.success || !session.payment_session_id) {
      throw new Error(session?.error || 'Failed to create Cashfree payment session for upgrade');
    }

    // Record PENDING upgrade audit entry
    await query(
      `INSERT INTO subscription_upgrades (
         vendor_id, subscription_id, from_plan_id, to_plan_id,
         old_plan_price, new_plan_price, unused_credit_amount,
         payable_amount, cashfree_order_id, status, idempotency_key, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, CURRENT_TIMESTAMP)`,
      [
        vId,
        current_subscription_id,
        from_plan.plan_id,
        to_plan.plan_id,
        from_plan.price,
        to_plan.price,
        calculation.eligible_unused_credit,
        payableAmount,
        session.order_id,
        cleanKey
      ]
    );

    return {
      success: true,
      status: 'PENDING_PAYMENT',
      payment_session_id: session.payment_session_id,
      order_id: session.order_id,
      cf_order_id: session.cf_order_id,
      payable_amount: payableAmount,
      credit_applied: calculation.eligible_unused_credit,
      payment_url: session.payment_url,
      quote
    };
  }

  /**
   * 8. VERIFY AND ACTIVATE UPGRADE PAYMENT
   */
  async verifyAndActivateUpgrade({ orderId, transactionId, options = {} }) {
    if (!orderId) {
      throw new Error('order_id is required for upgrade verification');
    }

    const upgRes = await query(
      `SELECT u.*, p_to.name as to_plan_name, p_to.duration_days as to_duration, 
              COALESCE(p_to.billing_interval, p_to.billing_cycle) as to_interval
       FROM subscription_upgrades u
       LEFT JOIN plans p_to ON u.to_plan_id = p_to.plan_id
       WHERE u.cashfree_order_id = ?`,
      [orderId]
    );

    if (!upgRes.rows || upgRes.rows.length === 0) {
      throw new Error(`Upgrade record for order #${orderId} not found`);
    }

    const upgradeRecord = upgRes.rows[0];

    // Idempotency check
    if (upgradeRecord.status === 'SUCCESS') {
      return {
        success: true,
        verified: true,
        already_processed: true,
        message: 'Upgrade has already been activated.',
        upgrade_id: upgradeRecord.upgrade_id,
        vendor_id: upgradeRecord.vendor_id
      };
    }

    // Verify Cashfree PG status
    const verification = await cashfreeService.verifyPaymentStatus(orderId, transactionId, options);
    if (!verification.success || !verification.verified) {
      await query(
        `UPDATE subscription_upgrades SET status = 'FAILED' WHERE upgrade_id = ?`,
        [upgradeRecord.upgrade_id]
      ).catch(() => {});

      return {
        success: false,
        verified: false,
        payment_status: verification.payment_status || 'FAILED',
        error: verification.error || 'Upgrade payment verification failed'
      };
    }

    const verifiedPaymentId = verification.cf_payment_id || transactionId || `CF_PAY_${Date.now()}`;
    const verifiedAmount = Number(verification.payment_amount || upgradeRecord.payable_amount);

    return await withTransaction(async (txQuery) => {
      const lockUpgRes = await txQuery(
        `SELECT status FROM subscription_upgrades WHERE upgrade_id = ? FOR UPDATE`,
        [upgradeRecord.upgrade_id]
      );
      if (lockUpgRes.rows && lockUpgRes.rows[0]?.status === 'SUCCESS') {
        return {
          success: true,
          verified: true,
          already_processed: true,
          message: 'Upgrade has already been activated.',
          upgrade_id: upgradeRecord.upgrade_id,
          vendor_id: upgradeRecord.vendor_id
        };
      }

      const subRes = await txQuery(
        `SELECT * FROM subscriptions WHERE subscription_id = ? FOR UPDATE`,
        [upgradeRecord.subscription_id]
      );
      if (!subRes.rows || subRes.rows.length === 0) {
        throw new Error('Subscription not found during activation');
      }

      const todayStr = this.getTodayIST();
      const durationDays = Number(upgradeRecord.to_duration || 30);
      const startDateObj = new Date(todayStr + 'T00:00:00+05:30');
      const endDateObj = new Date(startDateObj);
      endDateObj.setDate(endDateObj.getDate() + durationDays);
      const endDateStr = endDateObj.toISOString().split('T')[0];

      // Update active subscription with new plan
      await txQuery(
        `UPDATE subscriptions
         SET plan_id = ?, plan_name = ?, start_date = ?::date, end_date = ?::date,
             original_price = ?, discount_amount = ?, final_price = ?,
             billing_interval = ?, cashfree_order_id = ?, cashfree_payment_id = ?,
             status = 'ACTIVE', reminders_sent = '[]'::jsonb,
             updated_at = CURRENT_TIMESTAMP
         WHERE subscription_id = ?`,
        [
          upgradeRecord.to_plan_id,
          upgradeRecord.to_plan_name,
          todayStr,
          endDateStr,
          upgradeRecord.new_plan_price,
          upgradeRecord.unused_credit_amount,
          verifiedAmount,
          upgradeRecord.to_interval || 'MONTHLY',
          orderId,
          verifiedPaymentId,
          upgradeRecord.subscription_id
        ]
      );

      // Mark upgrade SUCCESS
      await txQuery(
        `UPDATE subscription_upgrades
         SET status = 'SUCCESS', cashfree_payment_id = ?, activated_at = CURRENT_TIMESTAMP
         WHERE upgrade_id = ?`,
        [verifiedPaymentId, upgradeRecord.upgrade_id]
      );

      // Record payment in payments ledger
      await txQuery(
        `INSERT INTO payments (
           order_id, vendor_id, amount, currency, payment_status,
           payment_method, payment_gateway, cashfree_order_id, cashfree_payment_id,
           notes, created_at
         ) VALUES (?, ?, ?, 'INR', 'SUCCESS', 'CASHFREE', 'CASHFREE', ?, ?, ?, CURRENT_TIMESTAMP)`,
        [
          orderId,
          upgradeRecord.vendor_id,
          verifiedAmount,
          orderId,
          verifiedPaymentId,
          `Subscription Upgrade to ${upgradeRecord.to_plan_name} (Credit: ₹${upgradeRecord.unused_credit_amount})`
        ]
      ).catch(() => {});

      memoryCache.clear();

      return {
        success: true,
        verified: true,
        message: `Subscription successfully upgraded to "${upgradeRecord.to_plan_name}"!`,
        upgrade_id: upgradeRecord.upgrade_id,
        vendor_id: upgradeRecord.vendor_id,
        new_plan_id: upgradeRecord.to_plan_id,
        plan_name: upgradeRecord.to_plan_name,
        start_date: todayStr,
        end_date: endDateStr,
        credit_applied: Number(upgradeRecord.unused_credit_amount),
        amount_paid: verifiedAmount,
        transaction_id: verifiedPaymentId,
        status: 'ACTIVE'
      };
    });
  }

  /**
   * 9. VENDOR PANEL SUBSCRIPTION STATUS
   * Provides current subscription, lifecycle status, billing interval, and renewal/expiry details.
   */
  async getVendorSubscriptionStatus(vendorId) {
    const vId = Number(vendorId);
    if (!vId || isNaN(vId)) {
      throw new Error('Valid vendor_id is required');
    }

    const vendorRes = await query(
      `SELECT vendor_id, vendor_name, store_name, email, phone_number, status, vendor_type FROM vendors WHERE vendor_id = ?`,
      [vId]
    );
    if (!vendorRes.rows || vendorRes.rows.length === 0) {
      throw new Error(`Vendor ${vId} not found.`);
    }
    const vendor = vendorRes.rows[0];
    const isService = String(vendor.vendor_type || '').toLowerCase() === 'service';

    const subRes = await query(
      `SELECT s.subscription_id, s.plan_id, s.plan_name, 
              TO_CHAR(s.start_date, 'YYYY-MM-DD') as start_date, 
              TO_CHAR(s.end_date, 'YYYY-MM-DD') as end_date, 
              s.original_price, s.discount_amount, s.final_price, 
              s.coupon_code, s.payment_method, s.transaction_id,
              s.cashfree_order_id, s.cashfree_payment_id,
              COALESCE(s.billing_interval, p.billing_interval, 'MONTHLY') as billing_interval,
              s.status, s.reminders_sent, s.created_at,
              p.plan_code, p.duration_days, p.price as plan_price,
              p.max_products, p.is_unlimited_products
       FROM subscriptions s
       LEFT JOIN plans p ON s.plan_id = p.plan_id
       WHERE s.vendor_id = ?
       ORDER BY CASE WHEN UPPER(s.status) = 'ACTIVE' THEN 1 ELSE 2 END, s.end_date DESC, s.subscription_id DESC LIMIT 1`,
      [vId]
    );

    const subscription = (subRes.rows && subRes.rows[0]) || null;
    const todayStr = this.getTodayIST();
    const activePlans = await this.getPlans().catch(() => []);
    const activeMonthlyPlan = activePlans[0] || null;
    const currentMonthlyPrice = Number(activeMonthlyPlan?.price || subscription?.plan_price || 499);
    const priceLabel = Number.isInteger(currentMonthlyPrice) ? String(currentMonthlyPrice) : currentMonthlyPrice.toFixed(2);

    if (!subscription) {
      return {
        vendor_id: vId,
        store_name: vendor.store_name,
        has_subscription: false,
        has_active_subscription: false,
        is_order_eligible: false,
        can_receive_orders: false,
        is_enquiry_eligible: false,
        can_receive_enquiries: false,
        status: 'NONE',
        start_date: null,
        end_date: null,
        billing_interval: 'MONTHLY',
        current_plan_price: currentMonthlyPrice,
        days_left: 0,
        is_expired: true,
        is_expiring_soon: false,
        merchant_status: vendor.status,
        shop_visible_on_portal: true,
        show_expiry_popup: true,
        popup_type: 'NO_SUBSCRIPTION',
        popup_title: `Subscription Required to ${isService ? 'Accept Enquiries' : 'Accept Orders'}`,
        popup_message: `Subscribe to InPinch merchant plan for ₹${priceLabel}/month to start receiving ${isService ? 'service enquiries' : 'orders'} from local customers.`,
        action_text: `Subscribe for ₹${priceLabel}/mo`
      };
    }

    const subStatus = String(subscription.status || 'NONE').toUpperCase();
    const daysLeft = this.calculateDaysLeft(subscription.end_date);
    const isExpired = daysLeft < 0 || subStatus === 'EXPIRED';
    const isSubActive = subStatus === 'ACTIVE' && !isExpired;
    const isExpiringSoon = isSubActive && daysLeft >= 0 && daysLeft <= 7;
    const canReceiveOrders = isSubActive && String(vendor.status).toUpperCase() === 'ACTIVE';

    let showExpiryPopup = false;
    let popupType = 'NONE';
    let popupTitle = '';
    let popupMessage = '';
    let actionText = 'Renew Subscription';

    if (isExpired) {
      showExpiryPopup = true;
      popupType = 'EXPIRED';
      popupTitle = 'Subscription Expired';
      popupMessage = `Your InPinch subscription for "${vendor.store_name}" has expired on ${subscription.end_date}. Renew for ₹${priceLabel}/month to keep receiving orders from customers.`;
      actionText = `Renew for ₹${priceLabel}/mo`;
    } else if (subStatus === 'PENDING' || !isSubActive) {
      showExpiryPopup = true;
      popupType = 'NO_SUBSCRIPTION';
      popupTitle = `Subscription Required to ${isService ? 'Accept Enquiries' : 'Accept Orders'}`;
      popupMessage = `Complete your InPinch subscription for ₹${priceLabel}/month to start receiving ${isService ? 'customer enquiries' : 'customer orders'}.`;
      actionText = `Subscribe for ₹${priceLabel}/mo`;
    } else if (daysLeft === 0) {
      showExpiryPopup = true;
      popupType = 'EXPIRING_TODAY';
      popupTitle = 'Subscription Expires Today!';
      popupMessage = `Your InPinch subscription for "${vendor.store_name}" expires TODAY. Renew immediately for ₹${priceLabel} to ensure uninterrupted ordering.`;
      actionText = 'Renew Today';
    } else if (daysLeft <= 3) {
      showExpiryPopup = true;
      popupType = 'EXPIRING_CRITICAL';
      popupTitle = `Subscription Expiring in ${daysLeft} Day${daysLeft === 1 ? '' : 's'}`;
      popupMessage = `Your InPinch subscription for "${vendor.store_name}" will expire on ${subscription.end_date}. Renew for ₹${priceLabel}/month to keep receiving customer orders.`;
      actionText = `Renew for ₹${priceLabel}/mo`;
    }

    const allowance = await this.getProductAllowance(vId).catch(() => null);

    return {
      vendor_id: vId,
      store_name: vendor.store_name,
      has_subscription: isSubActive,
      has_active_subscription: isSubActive,
      is_order_eligible: canReceiveOrders,
      can_receive_orders: canReceiveOrders,
      is_enquiry_eligible: canReceiveOrders,
      can_receive_enquiries: canReceiveOrders,
      subscription_id: Number(subscription.subscription_id),
      plan_id: subscription.plan_id ? Number(subscription.plan_id) : null,
      plan_code: subscription.plan_code || null,
      plan_name: subscription.plan_name || 'Monthly Merchant Plan',
      billing_interval: String(subscription.billing_interval || 'MONTHLY').toUpperCase(),
      max_products: subscription.max_products !== null && subscription.max_products !== undefined ? Number(subscription.max_products) : null,
      is_unlimited_products: Boolean(subscription.is_unlimited_products),
      product_allowance: allowance,
      status: isExpired ? 'EXPIRED' : (isSubActive ? 'ACTIVE' : subscription.status),
      start_date: subscription.start_date,
      end_date: subscription.end_date,
      days_left: Math.max(0, daysLeft),
      raw_days_left: daysLeft,
      is_expired: isExpired,
      is_expiring_soon: isExpiringSoon,
      amount_paid: Number(subscription.final_price || 0),
      original_price: Number(subscription.original_price || 0),
      payment_method: subscription.payment_method || 'CASHFREE',
      payment_reference: subscription.cashfree_payment_id || subscription.transaction_id || null,
      cashfree_order_id: subscription.cashfree_order_id,
      merchant_status: vendor.status,
      shop_visible_on_portal: true,
      show_expiry_popup: showExpiryPopup,
      popup_type: popupType,
      popup_title: popupTitle,
      popup_message: popupMessage,
      action_text: actionText
    };
  }

  /**
   * 9b. PRODUCT ALLOWANCE & ENTITLEMENT CHECK
   * Computes current product count, plan limit, remaining allowance, and upgrade option.
   * When txQuery is provided inside a transaction, locks the vendor row FOR UPDATE to prevent concurrent bypass.
   */
  async getProductAllowance(vendorId, txQuery = null) {
    const exec = txQuery || query;
    const vId = Number(vendorId);
    if (!vId || isNaN(vId)) {
      throw new Error('Valid vendor_id is required');
    }

    if (txQuery) {
      await exec(`SELECT vendor_id FROM vendors WHERE vendor_id = ? FOR UPDATE`, [vId]);
    }

    const subRes = await exec(
      `SELECT s.subscription_id, s.plan_id, s.plan_name, s.status,
              TO_CHAR(s.end_date, 'YYYY-MM-DD') as end_date,
              s.original_price,
              p.plan_code, p.name as plan_table_name, p.price as plan_price,
              p.max_products, p.is_unlimited_products, p.duration_days,
              COALESCE(p.billing_interval, p.billing_cycle, s.billing_interval, 'MONTHLY') as billing_interval
       FROM subscriptions s
       LEFT JOIN plans p ON s.plan_id = p.plan_id
       WHERE s.vendor_id = ?
       ORDER BY CASE WHEN UPPER(s.status) = 'ACTIVE' THEN 1 ELSE 2 END, s.end_date DESC, s.subscription_id DESC LIMIT 1`,
      [vId]
    );

    const countRes = await exec(`SELECT COUNT(*) AS total FROM items WHERE vendor_id = ?`, [vId]);
    const currentProducts = parseInt(countRes.rows?.[0]?.total || 0, 10);

    const subscription = (subRes.rows && subRes.rows[0]) || null;

    // Unsubscribed merchants can still add/manage products up to the Basic cap (20 products),
    // but cannot receive orders until they subscribe.
    const DEFAULT_UNSUBSCRIBED_PRODUCT_LIMIT = 20;

    if (!subscription) {
      const limit = DEFAULT_UNSUBSCRIBED_PRODUCT_LIMIT;
      const allowed = currentProducts < limit;
      let upgradePlan = null;
      if (!allowed) {
        const upgRes = await exec(
          `SELECT plan_id, plan_code, name, description, price, duration_days,
                  COALESCE(billing_interval, billing_cycle, 'MONTHLY') as billing_interval,
                  max_products, is_unlimited_products
           FROM plans
           WHERE is_active = TRUE AND (is_unlimited_products = TRUE OR max_products > ?)
           ORDER BY price ASC, plan_id ASC LIMIT 1`,
          [limit]
        );
        if (upgRes.rows?.[0]) {
          const up = upgRes.rows[0];
          upgradePlan = {
            plan_id: Number(up.plan_id),
            plan_code: up.plan_code,
            name: up.name,
            description: up.description,
            price: Number(up.price),
            duration_days: Number(up.duration_days),
            billing_interval: String(up.billing_interval || 'MONTHLY').toUpperCase(),
            max_products: up.max_products !== null && up.max_products !== undefined ? Number(up.max_products) : null,
            is_unlimited_products: Boolean(up.is_unlimited_products)
          };
        }
      }
      return {
        vendor_id: vId,
        allowed,
        reason: allowed ? 'OK' : 'PRODUCT_LIMIT_REACHED',
        has_active_subscription: false,
        can_receive_orders: false,
        subscription_status: 'NONE',
        plan_id: null,
        plan_code: null,
        plan_name: null,
        plan_price: null,
        max_products: limit,
        is_unlimited_products: false,
        current_products: currentProducts,
        remaining_products: Math.max(0, limit - currentProducts),
        upgrade_required: !allowed,
        upgrade_plan: upgradePlan
      };
    }

    const subStatus = String(subscription.status || 'NONE').toUpperCase();
    const daysLeft = this.calculateDaysLeft(subscription.end_date);
    const isExpired = daysLeft < 0 || subStatus === 'EXPIRED';
    const isActive = subStatus === 'ACTIVE' && !isExpired;

    const isUnlimited = isActive && Boolean(subscription.is_unlimited_products);
    const maxProducts = subscription.max_products !== null && subscription.max_products !== undefined
      ? Number(subscription.max_products)
      : null;

    if (!isActive) {
      const limit = DEFAULT_UNSUBSCRIBED_PRODUCT_LIMIT;
      const allowed = currentProducts < limit;
      let upgradePlan = null;
      if (!allowed) {
        const upgRes = await exec(
          `SELECT plan_id, plan_code, name, description, price, duration_days,
                  COALESCE(billing_interval, billing_cycle, 'MONTHLY') as billing_interval,
                  max_products, is_unlimited_products
           FROM plans
           WHERE is_active = TRUE AND (is_unlimited_products = TRUE OR max_products > ?)
           ORDER BY price ASC, plan_id ASC LIMIT 1`,
          [limit]
        );
        if (upgRes.rows?.[0]) {
          const up = upgRes.rows[0];
          upgradePlan = {
            plan_id: Number(up.plan_id),
            plan_code: up.plan_code,
            name: up.name,
            description: up.description,
            price: Number(up.price),
            duration_days: Number(up.duration_days),
            billing_interval: String(up.billing_interval || 'MONTHLY').toUpperCase(),
            max_products: up.max_products !== null && up.max_products !== undefined ? Number(up.max_products) : null,
            is_unlimited_products: Boolean(up.is_unlimited_products)
          };
        }
      }
      return {
        vendor_id: vId,
        allowed,
        reason: allowed ? 'OK' : 'PRODUCT_LIMIT_REACHED',
        has_active_subscription: false,
        can_receive_orders: false,
        subscription_status: isExpired ? 'EXPIRED' : subStatus,
        plan_id: subscription.plan_id ? Number(subscription.plan_id) : null,
        plan_code: subscription.plan_code || null,
        plan_name: subscription.plan_table_name || subscription.plan_name || null,
        plan_price: Number(subscription.plan_price || subscription.original_price || 0),
        max_products: limit,
        is_unlimited_products: false,
        current_products: currentProducts,
        remaining_products: Math.max(0, limit - currentProducts),
        upgrade_required: !allowed,
        upgrade_plan: upgradePlan
      };
    }

    // Do not assume unlimited unless explicitly configured on the plan
    const effectiveLimit = isUnlimited ? null : (maxProducts !== null ? maxProducts : 20);
    const remainingProducts = effectiveLimit === null ? null : Math.max(0, effectiveLimit - currentProducts);
    const allowed = effectiveLimit === null ? true : currentProducts < effectiveLimit;

    let upgradePlan = null;
    if (!allowed) {
      const currentPrice = Number(subscription.plan_price || subscription.original_price || 0);
      const upgRes = await exec(
        `SELECT plan_id, plan_code, name, description, price, duration_days,
                COALESCE(billing_interval, billing_cycle, 'MONTHLY') as billing_interval,
                max_products, is_unlimited_products
         FROM plans
         WHERE is_active = TRUE
           AND (is_unlimited_products = TRUE OR max_products > ? OR price > ?)
         ORDER BY price ASC, plan_id ASC
         LIMIT 1`,
        [effectiveLimit || 20, currentPrice]
      );
      if (upgRes.rows && upgRes.rows[0]) {
        const up = upgRes.rows[0];
        upgradePlan = {
          plan_id: Number(up.plan_id),
          plan_code: up.plan_code,
          name: up.name,
          description: up.description,
          price: Number(up.price),
          duration_days: Number(up.duration_days),
          billing_interval: String(up.billing_interval || 'MONTHLY').toUpperCase(),
          max_products: up.max_products !== null && up.max_products !== undefined ? Number(up.max_products) : null,
          is_unlimited_products: Boolean(up.is_unlimited_products)
        };
      }
    }

    return {
      vendor_id: vId,
      allowed,
      reason: allowed ? 'OK' : 'PRODUCT_LIMIT_REACHED',
      has_active_subscription: true,
      subscription_status: 'ACTIVE',
      plan_id: subscription.plan_id ? Number(subscription.plan_id) : null,
      plan_code: subscription.plan_code || null,
      plan_name: subscription.plan_table_name || subscription.plan_name || null,
      plan_price: Number(subscription.plan_price || subscription.original_price || 0),
      max_products: effectiveLimit,
      is_unlimited_products: isUnlimited,
      current_products: currentProducts,
      remaining_products: remainingProducts,
      upgrade_required: !allowed,
      upgrade_plan: upgradePlan
    };
  }

  /**
   * Enforces product limit inside a DB transaction; throws structured 403 error if blocked.
   */
  async assertCanAddProduct(vendorId, txQuery) {
    const allowance = await this.getProductAllowance(vendorId, txQuery);
    if (allowance.allowed) {
      return allowance;
    }

    const err = new Error();
    err.statusCode = 403;

    if (allowance.reason === 'SUBSCRIPTION_EXPIRED' || allowance.reason === 'NO_ACTIVE_SUBSCRIPTION') {
      const activePlans = await this.getPlans().catch(() => []);
      const msg = allowance.reason === 'SUBSCRIPTION_EXPIRED'
        ? 'Your subscription has expired. Please renew your Basic (₹399/month) or Growth (₹499/month) plan to add products.'
        : 'An active subscription is required to add products. Please subscribe to Basic (₹399/month) or Growth (₹499/month).';
      err.message = msg;
      err.payload = {
        success: false,
        code: allowance.reason,
        error: msg,
        message: msg,
        subscription_required: true,
        product_allowance: allowance,
        available_plans: activePlans
      };
      throw err;
    }

    const upgradePrice = allowance.upgrade_plan?.price || 499;
    const upgradeName = allowance.upgrade_plan?.name || 'Growth';
    const msg = `Product limit reached for your ${allowance.plan_name || 'Basic'} plan (${allowance.current_products}/${allowance.max_products} products). Upgrade to the ${upgradeName} plan (₹${upgradePrice}/month) to add more than ${allowance.max_products} products.`;
    err.message = msg;
    err.payload = {
      success: false,
      code: 'PRODUCT_LIMIT_REACHED',
      error: msg,
      message: msg,
      upgrade_required: true,
      product_allowance: allowance,
      upgrade_plan: allowance.upgrade_plan
    };
    throw err;
  }

  /**
   * 9c. SERVICE MERCHANT CUSTOMER PROFILE VIEWS / LEADS ELIGIBILITY
   * Verifies merchant is an ACTIVE Service Merchant with an active, non-expired subscription
   * whose plan explicitly grants `can_view_customer_leads = TRUE`.
   */
  async getServiceLeadEligibility(vendorId) {
    const vId = Number(vendorId);
    if (!vId || isNaN(vId)) {
      return {
        vendor_id: null,
        eligible: false,
        reason: 'MERCHANT_NOT_FOUND',
        message: 'Valid vendor_id is required.',
        upgrade_required: false
      };
    }

    const vRes = await query(
      `SELECT vendor_id, vendor_type, status, store_name FROM vendors WHERE vendor_id = ? LIMIT 1`,
      [vId]
    );
    if (!vRes.rows || vRes.rows.length === 0) {
      return {
        vendor_id: vId,
        eligible: false,
        reason: 'MERCHANT_NOT_FOUND',
        message: `Merchant #${vId} not found.`,
        upgrade_required: false
      };
    }

    const vendor = vRes.rows[0];
    if (String(vendor.status || '').toUpperCase() !== 'ACTIVE') {
      return {
        vendor_id: vId,
        eligible: false,
        reason: 'MERCHANT_INACTIVE',
        message: 'Merchant account is not active.',
        upgrade_required: false
      };
    }

    if (String(vendor.vendor_type || '').toLowerCase() !== 'service') {
      return {
        vendor_id: vId,
        eligible: false,
        reason: 'PRODUCT_MERCHANT_NOT_ELIGIBLE',
        message: 'Customer Profile Views / Service Leads is only available for Service Merchants.',
        upgrade_required: false
      };
    }

    const subRes = await query(
      `SELECT s.subscription_id, s.plan_id, s.plan_name, s.status,
              TO_CHAR(s.end_date, 'YYYY-MM-DD') as end_date,
              p.plan_code, p.name as plan_table_name, p.price as plan_price,
              p.can_view_customer_leads
       FROM subscriptions s
       LEFT JOIN plans p ON s.plan_id = p.plan_id
       WHERE s.vendor_id = ?
       ORDER BY CASE WHEN UPPER(s.status) = 'ACTIVE' THEN 1 ELSE 2 END, s.end_date DESC, s.subscription_id DESC
       LIMIT 1`,
      [vId]
    );

    const eligiblePlansRes = await query(
      `SELECT plan_id, plan_code, name, price, duration_days,
              COALESCE(billing_interval, billing_cycle, 'MONTHLY') as billing_interval,
              can_view_customer_leads
       FROM plans
       WHERE is_active = TRUE AND can_view_customer_leads = TRUE
       ORDER BY price ASC, plan_id ASC`
    ).catch(() => ({ rows: [] }));

    const eligiblePlans = (eligiblePlansRes.rows || []).map((p) => ({
      plan_id: Number(p.plan_id),
      plan_code: p.plan_code,
      name: p.name,
      price: Number(p.price),
      duration_days: Number(p.duration_days),
      billing_interval: String(p.billing_interval || 'MONTHLY').toUpperCase(),
      can_view_customer_leads: true
    }));

    const sub = subRes.rows?.[0] || null;
    if (!sub) {
      return {
        vendor_id: vId,
        eligible: false,
        reason: 'SUBSCRIPTION_REQUIRED',
        message: 'An active eligible subscription is required to view customer leads and contact details.',
        has_active_subscription: false,
        can_view_customer_leads: false,
        upgrade_required: true,
        eligible_plans: eligiblePlans
      };
    }

    const subStatus = String(sub.status || 'NONE').toUpperCase();
    const daysLeft = this.calculateDaysLeft(sub.end_date);
    const isExpired = daysLeft < 0 || subStatus === 'EXPIRED';
    const isActive = subStatus === 'ACTIVE' && !isExpired;

    if (!isActive) {
      return {
        vendor_id: vId,
        eligible: false,
        reason: isExpired ? 'SUBSCRIPTION_EXPIRED' : 'SUBSCRIPTION_REQUIRED',
        message: isExpired
          ? 'Your subscription has expired. Renew an eligible plan to access customer leads.'
          : 'An active eligible subscription is required to access customer leads.',
        has_active_subscription: false,
        subscription_status: isExpired ? 'EXPIRED' : subStatus,
        plan_id: sub.plan_id ? Number(sub.plan_id) : null,
        plan_name: sub.plan_table_name || sub.plan_name || null,
        can_view_customer_leads: false,
        upgrade_required: true,
        eligible_plans: eligiblePlans
      };
    }

    if (!Boolean(sub.can_view_customer_leads)) {
      return {
        vendor_id: vId,
        eligible: false,
        reason: 'PLAN_NOT_ELIGIBLE',
        message: `Your current plan (${sub.plan_table_name || sub.plan_name || 'Current'}) does not include Customer Profile Views. Upgrade to an eligible plan.`,
        has_active_subscription: true,
        subscription_status: 'ACTIVE',
        plan_id: sub.plan_id ? Number(sub.plan_id) : null,
        plan_code: sub.plan_code || null,
        plan_name: sub.plan_table_name || sub.plan_name || null,
        can_view_customer_leads: false,
        upgrade_required: true,
        eligible_plans: eligiblePlans
      };
    }

    return {
      vendor_id: vId,
      eligible: true,
      reason: 'OK',
      message: 'Service Merchant is eligible for Customer Profile Views.',
      has_active_subscription: true,
      subscription_status: 'ACTIVE',
      plan_id: sub.plan_id ? Number(sub.plan_id) : null,
      plan_code: sub.plan_code || null,
      plan_name: sub.plan_table_name || sub.plan_name || null,
      can_view_customer_leads: true,
      upgrade_required: false,
      eligible_plans: eligiblePlans
    };
  }

  /**
   * 9d. CENTRALIZED ORDER RECEIVING ELIGIBILITY CHECK
   * Verifies:
   *  1. Merchant exists and account/store status is ACTIVE (not DELETED/SUSPENDED/BLOCKED/PENDING)
   *  2. Merchant has an ACTIVE, non-expired subscription
   */
  async checkOrderReceivingEligibility(vendorId, txQuery = null) {
    const exec = txQuery || query;
    const vId = Number(vendorId);
    if (!vId || isNaN(vId)) {
      return {
        vendor_id: null,
        eligible: false,
        code: 'MERCHANT_SUBSCRIPTION_REQUIRED',
        message: 'This store is currently unable to accept orders.'
      };
    }

    const vRes = await exec(
      `SELECT vendor_id, store_name, status FROM vendors WHERE vendor_id = ? LIMIT 1`,
      [vId]
    );
    if (!vRes.rows || vRes.rows.length === 0) {
      return {
        vendor_id: vId,
        store_name: null,
        eligible: false,
        code: 'MERCHANT_NOT_FOUND',
        message: 'This store is currently unable to accept orders.'
      };
    }

    const vendor = vRes.rows[0];
    if (String(vendor.status || '').toUpperCase() !== 'ACTIVE') {
      return {
        vendor_id: vId,
        store_name: vendor.store_name || 'InPinch Store',
        eligible: false,
        code: 'MERCHANT_SUBSCRIPTION_REQUIRED',
        message: 'This store is currently unable to accept orders.'
      };
    }

    const todayStr = this.getTodayIST();
    const subRes = await exec(
      `SELECT subscription_id, status, TO_CHAR(end_date, 'YYYY-MM-DD') AS end_date
       FROM subscriptions
       WHERE vendor_id = ? AND UPPER(status) = 'ACTIVE' AND end_date >= ?
       ORDER BY end_date DESC, subscription_id DESC
       LIMIT 1`,
      [vId, todayStr]
    );

    if (!subRes.rows || subRes.rows.length === 0) {
      return {
        vendor_id: vId,
        store_name: vendor.store_name || 'InPinch Store',
        eligible: false,
        code: 'MERCHANT_SUBSCRIPTION_REQUIRED',
        message: 'This store is currently unable to accept orders.'
      };
    }

    return {
      vendor_id: vId,
      store_name: vendor.store_name || 'InPinch Store',
      eligible: true,
      code: 'OK',
      message: 'Store is eligible to accept orders.'
    };
  }

  /**
   * Checks order receiving eligibility for each distinct merchant in a cart.
   */
  async checkMultiMerchantOrderEligibility(vendorIds = [], txQuery = null) {
    const uniqueIds = Array.from(
      new Set((vendorIds || []).map((id) => Number(id)).filter((id) => id > 0 && !isNaN(id)))
    );

    const results = await Promise.all(
      uniqueIds.map((id) => this.checkOrderReceivingEligibility(id, txQuery))
    );

    const ineligible_merchants = results
      .filter((r) => !r.eligible)
      .map((r) => ({
        vendor_id: r.vendor_id,
        store_name: r.store_name,
        code: r.code,
        message: r.message
      }));

    return {
      eligible: ineligible_merchants.length === 0,
      eligible_vendor_ids: results.filter((r) => r.eligible).map((r) => r.vendor_id),
      ineligible_merchants
    };
  }

  /**
   * 10. EXPIRY REMINDER DISPATCHER
   */
  async checkAndSendReminders(options = {}) {
    const referenceDateIST = options.referenceDateIST || this.getTodayIST();
    const dispatchEmail = options.sendEmailFn || sendSubscriptionExpiryEmail;
    const dispatchWhatsApp = options.sendWhatsAppFn || ((payload) => {
      const { sendSubscriptionExpiryMerchantWhatsApp } = require('./whatsappService');
      return sendSubscriptionExpiryMerchantWhatsApp(payload);
    });

    const subRes = await query(`
      SELECT s.subscription_id, s.vendor_id, s.plan_id,
             COALESCE(NULLIF(s.plan_name, ''), p.name, 'Monthly Merchant Subscription') as plan_name,
             COALESCE(s.final_price, s.original_price, p.price) as plan_price,
             TO_CHAR(s.start_date, 'YYYY-MM-DD') as start_date,
             TO_CHAR(s.end_date, 'YYYY-MM-DD') as end_date,
             s.status as sub_status, s.cancelled_at, s.reminders_sent,
             v.vendor_name, v.store_name, v.email, v.phone_number, v.status as vendor_status,
             EXISTS (
               SELECT 1 FROM subscriptions s2
               WHERE s2.vendor_id = s.vendor_id
                 AND s2.subscription_id != s.subscription_id
                 AND UPPER(s2.status) = 'ACTIVE'
                 AND s2.cancelled_at IS NULL
                 AND s2.end_date > s.end_date
             ) as has_newer_active_sub
      FROM subscriptions s
      JOIN vendors v ON s.vendor_id = v.vendor_id
      LEFT JOIN plans p ON s.plan_id = p.plan_id
      WHERE UPPER(COALESCE(s.status, '')) IN ('ACTIVE', 'EXPIRED')
        AND s.cancelled_at IS NULL
        AND s.end_date IS NOT NULL
        AND v.deleted_at IS NULL
        AND UPPER(COALESCE(v.status, '')) NOT IN ('DELETED', 'REJECTED', 'SUSPENDED', 'BLOCKED')
        AND NOT (UPPER(COALESCE(s.status, '')) = 'EXPIRED' AND COALESCE(s.reminders_sent, '[]'::jsonb) @> '["EXPIRED"]'::jsonb)
      ORDER BY s.end_date ASC
    `);

    const subscriptions = subRes.rows || [];
    const report = {
      reference_date_ist: referenceDateIST,
      total_checked: subscriptions.length,
      reminders_sent_3d: 0,
      subscriptions_expired: 0,
      suppressed_renewed: 0,
      errors: []
    };

    for (const sub of subscriptions) {
      try {
        const daysLeft = this.calculateDaysLeft(sub.end_date, referenceDateIST);
        const effectiveStatus = this.computeEffectiveSubscriptionStatus(sub, referenceDateIST);
        if (effectiveStatus === 'CANCELLED') continue;

        let sentStages = Array.isArray(sub.reminders_sent)
          ? [...sub.reminders_sent]
          : (typeof sub.reminders_sent === 'string' ? JSON.parse(sub.reminders_sent || '[]') : []);

        const vendorData = {
          vendor_id: sub.vendor_id,
          vendor_name: sub.vendor_name,
          store_name: sub.store_name,
          email: sub.email,
          plan_name: sub.plan_name,
          plan_price: sub.plan_price,
          status: effectiveStatus,
          end_date: sub.end_date
        };

        // Helper to dispatch WhatsApp reminder non-blockingly with atomic stage tracking
        const trySendWhatsAppReminder = (stageKey, statusForTemplate, dynamicNote) => {
          if (!sub.phone_number || sentStages.includes(stageKey)) return;
          dispatchWhatsApp({
            merchantPhone: sub.phone_number,
            vendorName: sub.vendor_name,
            storeName: sub.store_name,
            planName: sub.plan_name,
            status: statusForTemplate,
            endDate: sub.end_date,
            dynamicText: dynamicNote
          }).then(async (waRes) => {
            if (waRes && waRes.success && !waRes.bypassed) {
              await query(
                `UPDATE subscriptions
                 SET reminders_sent = COALESCE(reminders_sent, '[]'::jsonb) || $1::jsonb
                 WHERE subscription_id = $2
                   AND NOT (COALESCE(reminders_sent, '[]'::jsonb) @> $1::jsonb)`,
                [JSON.stringify([stageKey]), sub.subscription_id]
              ).catch(() => {});
            }
          }).catch(waErr => {
            console.error(`❌ [WHATSAPP SUBSCRIPTION REMINDER ERROR] Sub #${sub.subscription_id}:`, waErr.message);
          });
        };

        // 1. Pre-Expiry Reminder: strictly 3 days before expiry while ACTIVE
        if (effectiveStatus === 'ACTIVE' && daysLeft === 3 && !sentStages.includes('3_DAYS')) {
          if (sub.has_newer_active_sub) {
            report.suppressed_renewed++;
            continue;
          }
          const claimRes = await query(
            `UPDATE subscriptions
             SET reminders_sent = COALESCE(reminders_sent, '[]'::jsonb) || '["3_DAYS"]'::jsonb,
                 updated_at = CURRENT_TIMESTAMP
             WHERE subscription_id = $1
               AND NOT (COALESCE(reminders_sent, '[]'::jsonb) @> '["3_DAYS"]'::jsonb)
             RETURNING subscription_id`,
            [sub.subscription_id]
          );
          if (claimRes.rows && claimRes.rows.length > 0) {
            await dispatchEmail({ ...vendorData, status: 'ACTIVE' }, 3);
            report.reminders_sent_3d++;
            trySendWhatsAppReminder('3_DAYS_WA', 'ACTIVE', 'Your subscription expires in 3 days. Please renew to avoid store deactivation.');
          }
        } else if (effectiveStatus === 'EXPIRED' && daysLeft < 0) {
          // 2. Post-Expiry Notification: after expiry date has passed
          if (sub.has_newer_active_sub) {
            if (String(sub.sub_status || '').toUpperCase() === 'ACTIVE') {
              await query(
                `UPDATE subscriptions SET status = 'EXPIRED', updated_at = CURRENT_TIMESTAMP WHERE subscription_id = $1`,
                [sub.subscription_id]
              );
            }
            report.suppressed_renewed++;
            continue;
          }
          if (!sentStages.includes('EXPIRED')) {
            const claimRes = await query(
              `UPDATE subscriptions
               SET status = 'EXPIRED',
                   reminders_sent = COALESCE(reminders_sent, '[]'::jsonb) || '["EXPIRED"]'::jsonb,
                   updated_at = CURRENT_TIMESTAMP
               WHERE subscription_id = $1
                 AND NOT (COALESCE(reminders_sent, '[]'::jsonb) @> '["EXPIRED"]'::jsonb)
               RETURNING subscription_id`,
              [sub.subscription_id]
            );
            if (claimRes.rows && claimRes.rows.length > 0) {
              await dispatchEmail({ ...vendorData, status: 'EXPIRED' }, daysLeft);
              report.subscriptions_expired++;
              trySendWhatsAppReminder('EXPIRED_WA', 'EXPIRED', 'Your subscription has expired. Please renew on your merchant portal to reactivate your store.');
            }
          }
        }
      } catch (err) {
        console.error(`[SubscriptionService] Reminder check failed for sub #${sub.subscription_id}:`, err.message);
        report.errors.push({ subscription_id: sub.subscription_id, error: err.message });
      }
    }

    if (report.subscriptions_expired > 0) {
      memoryCache.clear();
    }

    return report;
  }

  /**
   * 11. DELETE / CANCEL SUBSCRIPTION WITH ATOMIC COUPON REDEMPTION CLEANUP
   * Atomically deletes a subscription, cleans up any associated coupon_redemptions record,
   * decrements coupons.times_used by exactly 1 (preventing negative values),
   * and restores coupon eligibility for the merchant.
   */
  async deleteSubscription({ subscriptionId, vendorId, couponCode } = {}) {
    const subId = subscriptionId ? Number(subscriptionId) : null;
    const vId = vendorId ? Number(vendorId) : null;

    if (!subId && !vId) {
      throw new Error('subscriptionId or vendorId is required to delete a subscription');
    }

    return await withTransaction(async (txQuery) => {
      // 1. Locate the subscription record (with row lock)
      let sub = null;
      if (subId) {
        const subRes = await txQuery(
          `SELECT * FROM subscriptions WHERE subscription_id = ? FOR UPDATE`,
          [subId]
        );
        if (subRes.rows && subRes.rows.length > 0) {
          sub = subRes.rows[0];
        }
      } else if (vId) {
        const subRes = await txQuery(
          `SELECT * FROM subscriptions WHERE vendor_id = ? ORDER BY subscription_id DESC LIMIT 1 FOR UPDATE`,
          [vId]
        );
        if (subRes.rows && subRes.rows.length > 0) {
          sub = subRes.rows[0];
        }
      }

      const actualVendorId = sub ? Number(sub.vendor_id) : vId;
      const actualSubId = sub ? Number(sub.subscription_id) : subId;
      const subCouponCode = (sub?.coupon_code || couponCode || '').trim().toUpperCase();

      // 2. Find any linked coupon_redemptions record
      let redemptions = [];
      if (actualSubId) {
        const rRes = await txQuery(
          `SELECT * FROM coupon_redemptions WHERE subscription_id = ? FOR UPDATE`,
          [actualSubId]
        );
        if (rRes.rows && rRes.rows.length > 0) {
          redemptions = rRes.rows;
        }
      }

      // If not linked by subscription_id:
      // - If sub exists, ONLY check fallback if sub actually had a coupon_code recorded
      // - If sub does NOT exist (already deleted manually), check for orphaned redemptions (subscription_id IS NULL)
      const shouldCheckFallback = redemptions.length === 0 && actualVendorId && (!sub ? true : Boolean(subCouponCode));
      if (shouldCheckFallback) {
        let q = `SELECT * FROM coupon_redemptions WHERE vendor_id = ?`;
        const qParams = [actualVendorId];
        if (subCouponCode) {
          q += ` AND UPPER(coupon_code) = UPPER(?)`;
          qParams.push(subCouponCode);
        }
        if (actualSubId) {
          q += ` AND (subscription_id IS NULL OR subscription_id = ?)`;
          qParams.push(actualSubId);
        } else {
          // If no specific subscription exists/specified, target orphaned redemptions
          // so we never inadvertently touch redemptions attached to other active subscriptions
          q += ` AND subscription_id IS NULL`;
        }
        q += ` FOR UPDATE`;
        const rRes = await txQuery(q, qParams);
        if (rRes.rows && rRes.rows.length > 0) {
          redemptions = rRes.rows;
        }
      }

      // If neither subscription nor redemption was found, return idempotent success
      if (!sub && redemptions.length === 0) {
        return {
          success: true,
          deleted: false,
          message: 'Subscription or redemption not found or already deleted.',
          subscription_id: actualSubId,
          vendor_id: actualVendorId,
          coupon_redemption_deleted: false,
          times_used_decremented: false
        };
      }

      // 3. Delete matching coupon_redemptions records & decrement coupons.times_used
      let redemptionsDeletedCount = 0;
      let timesUsedDecremented = false;

      for (const red of redemptions) {
        const delRes = await txQuery(
          `DELETE FROM coupon_redemptions WHERE id = ?`,
          [red.id]
        );
        if (delRes.rowCount > 0) {
          redemptionsDeletedCount++;
          const cCode = String(red.coupon_code).trim().toUpperCase();

          // Decrement times_used on coupons table by 1 per deleted redemption
          // Prevent times_used from becoming negative using GREATEST(0, times_used - 1)
          const couponUpdateRes = await txQuery(
            `UPDATE coupons 
             SET times_used = GREATEST(0, COALESCE(times_used, 0) - 1),
                 status = CASE WHEN GREATEST(0, COALESCE(times_used, 0) - 1) < usage_limit THEN 'unused' ELSE status END
             WHERE UPPER(coupon_code) = UPPER(?) AND COALESCE(times_used, 0) > 0
             RETURNING id, coupon_code, times_used, usage_limit, status`,
            [cCode]
          );
          if (couponUpdateRes.rows && couponUpdateRes.rows.length > 0) {
            timesUsedDecremented = true;
          }
        }
      }

      // 4. Delete the subscription record from subscriptions table (if it exists)
      let subscriptionDeleted = false;
      if (actualSubId && sub) {
        const delSubRes = await txQuery(
          `DELETE FROM subscriptions WHERE subscription_id = ?`,
          [actualSubId]
        );
        subscriptionDeleted = delSubRes.rowCount > 0;
      }

      // 5. Clear application memory cache
      memoryCache.clear();

      return {
        success: true,
        deleted: subscriptionDeleted || redemptionsDeletedCount > 0,
        subscription_deleted: subscriptionDeleted,
        subscription_id: actualSubId,
        vendor_id: actualVendorId,
        coupon_redemption_deleted: redemptionsDeletedCount > 0,
        redemptions_deleted_count: redemptionsDeletedCount,
        times_used_decremented: timesUsedDecremented,
        coupon_code: subCouponCode || null,
        message: `Subscription ${actualSubId || ''} deleted successfully. ${redemptionsDeletedCount > 0 ? 'Associated coupon redemption removed and usage limit restored.' : ''}`.trim()
      };
    });
  }

  /**
   * 12. MANUAL SUPER ADMIN WHATSAPP EXPIRY REMINDER
   * Validates eligibility (ACTIVE & approaching expiry), strict registered WhatsApp number,
   * prevents accidental duplicates while permitting retries after failed sends,
   * dispatches approved Meta template "inpinch_subscription_expiry" (en_US),
   * and logs the attempt in subscription_reminder_logs without mutating subscription dates/payments.
   */
  async sendManualExpiryReminder({
    subscriptionId,
    adminUser = {},
    idempotencyKey = null,
    customNote = null,
    reminderWindowDays = null,
    options = {}
  } = {}) {
    const {
      sendSubscriptionExpiryMerchantWhatsApp,
      normalizeWhatsAppPhone,
      maskPhone,
      formatExpiryDateDisplay
    } = require('./whatsappService');

    const buildError = (message, statusCode = 400, errorCode = 'REMINDER_ERROR', details = null) => {
      const err = new Error(message);
      err.statusCode = statusCode;
      err.errorCode = errorCode;
      err.details = details;
      return err;
    };

    const subId = Number(subscriptionId);
    if (!subscriptionId || !Number.isInteger(subId) || subId <= 0) {
      throw buildError('Valid numeric subscriptionId is required.', 400, 'INVALID_SUBSCRIPTION_ID');
    }

    const configuredWindow = Number(reminderWindowDays ?? process.env.SUBSCRIPTION_REMINDER_WINDOW_DAYS ?? 7);
    const windowDays = Number.isFinite(configuredWindow) && configuredWindow >= 0 ? configuredWindow : 7;

    const subRes = await query(
      `SELECT s.subscription_id, s.vendor_id, s.plan_id, s.plan_name, s.status,
              TO_CHAR(s.start_date, 'YYYY-MM-DD') as start_date_str,
              TO_CHAR(s.end_date, 'YYYY-MM-DD') as end_date_str,
              s.cancelled_at,
              v.vendor_name, v.owner_name, v.store_name, v.whatsapp_number, v.status as vendor_status,
              p.name as db_plan_name
       FROM subscriptions s
       JOIN vendors v ON s.vendor_id = v.vendor_id
       LEFT JOIN plans p ON s.plan_id = p.plan_id
       WHERE s.subscription_id = ?
       LIMIT 1`,
      [subId]
    );

    if (!subRes.rows || subRes.rows.length === 0) {
      throw buildError(`Subscription #${subId} not found.`, 404, 'SUBSCRIPTION_NOT_FOUND');
    }

    const sub = subRes.rows[0];
    const subStatus = String(sub.status || '').toUpperCase();

    if (subStatus === 'CANCELLED' || sub.cancelled_at) {
      throw buildError(`Subscription #${subId} is cancelled and not eligible for an expiry reminder.`, 400, 'SUBSCRIPTION_CANCELLED');
    }

    const daysLeft = this.calculateDaysLeft(sub.end_date_str);
    if (subStatus === 'EXPIRED' || !sub.end_date_str || daysLeft < 0) {
      throw buildError(`Subscription #${subId} has already expired (${sub.end_date_str || 'unknown'}). Reminders cannot be sent to expired subscriptions.`, 400, 'SUBSCRIPTION_EXPIRED');
    }

    if (subStatus !== 'ACTIVE') {
      throw buildError(`Subscription #${subId} has status "${subStatus}". Expiry reminders can only be sent for ACTIVE subscriptions.`, 400, 'SUBSCRIPTION_INACTIVE');
    }

    if (daysLeft > windowDays) {
      throw buildError(
        `Subscription #${subId} is not approaching expiry (${daysLeft} days remaining; eligible within ${windowDays} days of expiry).`,
        400,
        'SUBSCRIPTION_NOT_ELIGIBLE',
        { days_left: daysLeft, reminder_window_days: windowDays, end_date: sub.end_date_str }
      );
    }

    // Strict check on merchant's registered WhatsApp number
    const rawWa = String(sub.whatsapp_number || '').trim();
    const normalizedPhone = normalizeWhatsAppPhone(rawWa);
    const hasValidWa = Boolean(
      rawWa &&
      normalizedPhone.length >= 10 &&
      normalizedPhone.length <= 15 &&
      !/^0+$/.test(normalizedPhone) &&
      !/^910+$/.test(normalizedPhone)
    );
    if (!hasValidWa) {
      throw buildError(
        `Merchant "${sub.store_name || sub.vendor_id}" does not have a valid registered WhatsApp number.`,
        400,
        'MISSING_WHATSAPP_NUMBER',
        { vendor_id: Number(sub.vendor_id) }
      );
    }

    const TEMPLATE_NAME = 'inpinch_subscription_expiry';
    const TEMPLATE_LANGUAGE = 'en_US';
    const maskedPhone = maskPhone(normalizedPhone);
    const todayIST = this.getTodayIST();
    const cleanIdemKey = idempotencyKey ? String(idempotencyKey).trim().slice(0, 150) : null;
    const adminIdStr = adminUser?.id !== undefined && adminUser?.id !== null ? String(adminUser.id) : null;
    const adminEmailStr = adminUser?.email ? String(adminUser.email) : null;

    // Duplicate prevention & pending audit log inside transaction with row-level lock
    const pendingLog = await withTransaction(async (txQuery) => {
      await txQuery(`SELECT subscription_id FROM subscriptions WHERE subscription_id = ? FOR UPDATE`, [subId]);

      const inFlightRes = await txQuery(
        `SELECT id, created_at FROM subscription_reminder_logs
         WHERE subscription_id = ?
           AND status = 'PENDING'
           AND created_at >= NOW() - INTERVAL '2 minutes'
         ORDER BY id DESC LIMIT 1`,
        [subId]
      );
      if (inFlightRes.rows && inFlightRes.rows.length > 0) {
        throw buildError(
          'An expiry reminder request is already in progress for this subscription.',
          409,
          'DUPLICATE_REMINDER_IN_PROGRESS',
          { existing_log_id: Number(inFlightRes.rows[0].id) }
        );
      }

      if (cleanIdemKey) {
        const idemRes = await txQuery(
          `SELECT id, status, meta_message_id, sent_at FROM subscription_reminder_logs
           WHERE request_idempotency_key = ?
             AND status IN ('SENT', 'DELIVERED', 'READ')
           ORDER BY id DESC LIMIT 1`,
          [cleanIdemKey]
        );
        if (idemRes.rows && idemRes.rows.length > 0) {
          const prev = idemRes.rows[0];
          throw buildError(
            `Duplicate expiry reminder prevented (already sent with message ID ${prev.meta_message_id || prev.id}).`,
            409,
            'DUPLICATE_REMINDER_PREVENTED',
            { existing_log_id: Number(prev.id), meta_message_id: prev.meta_message_id, sent_at: prev.sent_at, status: prev.status }
          );
        }
      }

      const sameDayRes = await txQuery(
        `SELECT id, status, meta_message_id, sent_at FROM subscription_reminder_logs
         WHERE subscription_id = ?
           AND status IN ('SENT', 'DELIVERED', 'READ')
           AND (subscription_end_date IS NULL OR TO_CHAR(subscription_end_date, 'YYYY-MM-DD') = ?)
           AND TO_CHAR(COALESCE(sent_at, created_at) AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') = ?
         ORDER BY id DESC LIMIT 1`,
        [subId, sub.end_date_str, todayIST]
      );
      if (sameDayRes.rows && sameDayRes.rows.length > 0) {
        const prev = sameDayRes.rows[0];
        throw buildError(
          `An expiry reminder was already sent today for subscription #${subId}. Duplicate reminder prevented.`,
          409,
          'DUPLICATE_REMINDER_PREVENTED',
          { existing_log_id: Number(prev.id), meta_message_id: prev.meta_message_id, sent_at: prev.sent_at, status: prev.status }
        );
      }

      const insRes = await txQuery(
        `INSERT INTO subscription_reminder_logs (
           subscription_id, vendor_id, masked_whatsapp_number,
           template_name, template_language, status,
           initiated_by_admin_id, initiated_by_admin_email,
           subscription_end_date, request_idempotency_key,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?::date, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         RETURNING id, created_at`,
        [
          subId,
          Number(sub.vendor_id),
          maskedPhone,
          TEMPLATE_NAME,
          TEMPLATE_LANGUAGE,
          adminIdStr,
          adminEmailStr,
          sub.end_date_str,
          cleanIdemKey
        ]
      );
      return insRes.rows[0];
    });

    const reminderLogId = Number(pendingLog.id);

    // Exact placeholder mapping for Meta approved template "inpinch_subscription_expiry" (en_US):
    // "Hello {{1}}, this is an important update regarding your store {{2}} on InPinch.
    //  Your merchant subscription plan for {{3}} is currently {{4}}.
    //  The scheduled expiry date for your plan is {{5}}.
    //  Please note: {{6}}. Thank you for partnering with InPinch!"
    const merchantName = String(sub.owner_name || sub.vendor_name || 'Merchant').trim();
    const storeName = String(sub.store_name || 'InPinch Store').trim();
    const planName = String(sub.plan_name || sub.db_plan_name || 'Monthly Merchant Plan').trim();
    const statusLabel = 'ACTIVE';
    const expiryDateDisplay = formatExpiryDateDisplay(sub.end_date_str);
    const renewalNote = customNote && String(customNote).trim()
      ? String(customNote).trim()
      : (daysLeft === 0
        ? 'Your subscription expires today. Please renew on your merchant portal to keep your store active'
        : daysLeft === 1
          ? 'Your subscription expires tomorrow. Please renew on your merchant portal to avoid store deactivation'
          : `Your subscription expires in ${daysLeft} days. Please renew on your merchant portal to avoid store deactivation`);

    try {
      const waResult = await sendSubscriptionExpiryMerchantWhatsApp({
        merchantPhone: normalizedPhone,
        vendorName: merchantName,
        storeName,
        planName,
        status: statusLabel,
        endDate: expiryDateDisplay,
        dynamicText: renewalNote,
        options: {
          ...options,
          templateName: TEMPLATE_NAME,
          language: TEMPLATE_LANGUAGE
        }
      });

      if (!waResult || waResult.bypassed || !waResult.success) {
        const bypassReason = waResult?.reason || 'WhatsApp template dispatch was bypassed by configuration.';
        await query(
          `UPDATE subscription_reminder_logs
           SET status = 'FAILED', delivery_status = 'failed', http_status = 503,
               failure_reason = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [bypassReason, reminderLogId]
        ).catch(() => {});

        throw buildError(
          bypassReason,
          503,
          'WHATSAPP_TEMPLATE_DISABLED',
          { reminder_log_id: reminderLogId, template_name: TEMPLATE_NAME, masked_whatsapp_number: maskedPhone }
        );
      }

      const metaMessageId = waResult.messageId || null;
      const deliveryStatus = waResult.messageStatus || 'accepted';
      const httpStatus = Number(waResult.httpStatus || 200);

      const updRes = await query(
        `UPDATE subscription_reminder_logs
         SET status = 'SENT',
             meta_message_id = ?,
             delivery_status = ?,
             http_status = ?,
             failure_reason = NULL,
             sent_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
         RETURNING sent_at`,
        [metaMessageId, deliveryStatus, httpStatus, reminderLogId]
      );

      return {
        success: true,
        reminder_log_id: reminderLogId,
        subscription_id: subId,
        vendor_id: Number(sub.vendor_id),
        store_name: storeName,
        masked_whatsapp_number: maskedPhone,
        template_name: TEMPLATE_NAME,
        template_language: TEMPLATE_LANGUAGE,
        whatsapp_api_status: httpStatus,
        delivery_status: deliveryStatus,
        meta_message_id: metaMessageId,
        status: 'SENT',
        days_left: daysLeft,
        expiry_date: sub.end_date_str,
        sent_at: updRes.rows?.[0]?.sent_at || new Date().toISOString(),
        initiated_by_admin_id: adminIdStr,
        variables: {
          1: merchantName,
          2: storeName,
          3: planName,
          4: statusLabel,
          5: expiryDateDisplay,
          6: renewalNote
        }
      };
    } catch (err) {
      if (err.errorCode === 'WHATSAPP_TEMPLATE_DISABLED') {
        throw err;
      }

      const upstreamStatus = Number(err.details?.upstreamStatus || err.statusCode || 502);
      const failureReason = String(err.details?.fbMessage || err.message || 'Meta WhatsApp API failure').slice(0, 1000);

      await query(
        `UPDATE subscription_reminder_logs
         SET status = 'FAILED',
             delivery_status = 'failed',
             http_status = ?,
             failure_reason = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [upstreamStatus, failureReason, reminderLogId]
      ).catch(() => {});

      throw buildError(
        err.message || 'Failed to send WhatsApp expiry reminder via Meta Cloud API.',
        err.statusCode || 502,
        err.errorCode || 'WHATSAPP_API_FAILURE',
        {
          reminder_log_id: reminderLogId,
          subscription_id: subId,
          vendor_id: Number(sub.vendor_id),
          masked_whatsapp_number: maskedPhone,
          template_name: TEMPLATE_NAME,
          whatsapp_api_status: upstreamStatus,
          retryable: true,
          meta_error: err.details || null
        }
      );
    }
  }

  /**
   * Retrieve expiry reminder attempt history for a subscription.
   */
  async getSubscriptionReminderLogs(subscriptionId) {
    const subId = Number(subscriptionId);
    if (!subscriptionId || !Number.isInteger(subId) || subId <= 0) {
      throw new Error('Valid subscriptionId is required');
    }

    const res = await query(
      `SELECT id, subscription_id, vendor_id, masked_whatsapp_number, template_name, template_language,
              status, meta_message_id, delivery_status, http_status, failure_reason,
              initiated_by_admin_id, initiated_by_admin_email, subscription_end_date,
              sent_at, created_at, updated_at
       FROM subscription_reminder_logs
       WHERE subscription_id = ?
       ORDER BY id DESC`,
      [subId]
    );
    return res.rows || [];
  }
}

module.exports = new SubscriptionService();
