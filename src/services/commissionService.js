'use strict';

const { query, withTransaction } = require('../models/db');
const { isVendorBankDetailsValid } = require('./paymentEligibilityService');

/**
 * Platform Commission & Auditable Settlement Ledger Service
 *
 * Confirmed Business Rules:
 * - Default platform commission rate: 5.00% (configurable via platform_config / env).
 * - Commission base: Net item subtotal after coupon discount = MAX(0, subtotal_amount - discount_amount),
 *   excluding delivery charges and product/service GST.
 * - Product/service GST and GST on Zordial's platform commission are stored strictly separately;
 *   government taxes are never counted as Zordial revenue.
 * - Decimal-safe integer paise arithmetic (Math.round(amount * 100)).
 * - Idempotent calculation per order_id (safe against Cashfree webhook retries).
 * - Does NOT trigger actual Cashfree payouts until Cashfree Easy Split onboarding & approval.
 */

const DEFAULT_PLATFORM_FEE_ENABLED = false;
const DEFAULT_COMMISSION_RATE = 5.00;
const DEFAULT_COMMISSION_GST_RATE = 0.00;
const DEFAULT_CASHFREE_FEE_RATE = 0.00;

function toPaise(rupees) {
  const num = Number(rupees || 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100);
}

function toRupees(paise) {
  return Math.round(Number(paise || 0)) / 100;
}

class CommissionService {
  /**
   * Loads configurable commission & tax rates from platform_config.
   * When platform_fee_enabled is false, active platform_commission_rate and commission_gst_rate
   * evaluate to 0.00 while preserving configured_platform_commission_rate (e.g. 5.00%) for future activation.
   */
  async getCommissionConfig(execQuery = query) {
    let dbRow = null;
    try {
      const res = await execQuery(
        `SELECT platform_fee_enabled, platform_commission_rate, commission_gst_rate, cashfree_fee_rate
         FROM platform_config
         LIMIT 1`
      );
      dbRow = res.rows?.[0] || null;
    } catch (_) {}

    const envEnabledRaw = process.env.PLATFORM_FEE_ENABLED;
    const envEnabled = envEnabledRaw !== undefined
      ? ['true', '1', 'yes', 'on'].includes(String(envEnabledRaw).trim().toLowerCase())
      : null;

    const platformFeeEnabled = (dbRow?.platform_fee_enabled !== null && dbRow?.platform_fee_enabled !== undefined)
      ? Boolean(dbRow.platform_fee_enabled)
      : (envEnabled !== null ? envEnabled : DEFAULT_PLATFORM_FEE_ENABLED);

    const envComm = process.env.PLATFORM_COMMISSION_RATE !== undefined ? Number(process.env.PLATFORM_COMMISSION_RATE) : null;
    const envCommGst = process.env.COMMISSION_GST_RATE !== undefined ? Number(process.env.COMMISSION_GST_RATE) : null;
    const envCfFee = process.env.CASHFREE_FEE_RATE !== undefined ? Number(process.env.CASHFREE_FEE_RATE) : null;

    const commissionRate = (dbRow?.platform_commission_rate !== null && dbRow?.platform_commission_rate !== undefined)
      ? Number(dbRow.platform_commission_rate)
      : (Number.isFinite(envComm) ? envComm : DEFAULT_COMMISSION_RATE);

    const commissionGstRate = (dbRow?.commission_gst_rate !== null && dbRow?.commission_gst_rate !== undefined)
      ? Number(dbRow.commission_gst_rate)
      : (Number.isFinite(envCommGst) ? envCommGst : DEFAULT_COMMISSION_GST_RATE);

    const cashfreeFeeRate = (dbRow?.cashfree_fee_rate !== null && dbRow?.cashfree_fee_rate !== undefined)
      ? Number(dbRow.cashfree_fee_rate)
      : (Number.isFinite(envCfFee) ? envCfFee : DEFAULT_CASHFREE_FEE_RATE);

    const configuredRate = Math.max(0, Math.min(100, Number(commissionRate.toFixed(2))));
    const configuredGstRate = Math.max(0, Math.min(28, Number(commissionGstRate.toFixed(2))));

    return {
      platform_fee_enabled: platformFeeEnabled,
      configured_platform_commission_rate: configuredRate,
      configured_commission_gst_rate: configuredGstRate,
      platform_commission_rate: platformFeeEnabled ? configuredRate : 0.00,
      commission_gst_rate: platformFeeEnabled ? configuredGstRate : 0.00,
      cashfree_fee_rate: Math.max(0, Math.min(20, Number(cashfreeFeeRate.toFixed(2))))
    };
  }

  /**
   * Updates configurable commission rates / enablement flag in platform_config (Super Admin only).
   */
  async updateCommissionConfig({ platform_fee_enabled, platform_commission_rate, commission_gst_rate, cashfree_fee_rate } = {}) {
    const current = await this.getCommissionConfig();
    const nextEnabled = platform_fee_enabled !== undefined ? Boolean(platform_fee_enabled) : current.platform_fee_enabled;
    const nextComm = platform_commission_rate !== undefined ? Number(platform_commission_rate) : current.configured_platform_commission_rate;
    const nextGst = commission_gst_rate !== undefined ? Number(commission_gst_rate) : current.configured_commission_gst_rate;
    const nextCf = cashfree_fee_rate !== undefined ? Number(cashfree_fee_rate) : current.cashfree_fee_rate;

    if (!Number.isFinite(nextComm) || nextComm < 0 || nextComm > 100) {
      throw new Error('platform_commission_rate must be between 0 and 100.');
    }
    if (!Number.isFinite(nextGst) || nextGst < 0 || nextGst > 28) {
      throw new Error('commission_gst_rate must be between 0 and 28.');
    }
    if (!Number.isFinite(nextCf) || nextCf < 0 || nextCf > 20) {
      throw new Error('cashfree_fee_rate must be between 0 and 20.');
    }

    await query(
      `UPDATE platform_config
       SET platform_fee_enabled = ?,
           platform_commission_rate = ?,
           commission_gst_rate = ?,
           cashfree_fee_rate = ?,
           updated_at = CURRENT_TIMESTAMP`,
      [nextEnabled, nextComm, nextGst, nextCf]
    );

    return this.getCommissionConfig();
  }

  /**
   * Computes customer-facing checkout Bill Summary using authoritative backend commission config.
   * Formula:
   *   net_item_subtotal = MAX(0, item_subtotal - coupon_discount)
   *   platform_fee_amount = net_item_subtotal * platform_fee_percentage / 100
   *   total_payable = net_item_subtotal + platform_fee_amount + delivery_charge + applicable_gst + outstanding_cancellation_charge
   */
  async calculateCheckoutBreakdown({
    itemSubtotal = 0,
    couponDiscount = 0,
    deliveryCharge = 0,
    applicableGst = 0,
    outstandingCancellationCharge = 0,
    exec = query
  } = {}) {
    const cfg = await this.getCommissionConfig(exec);
    const feeRate = Number(cfg.platform_commission_rate ?? DEFAULT_COMMISSION_RATE);

    const subtotalPaise = Math.max(0, toPaise(itemSubtotal));
    const discountPaise = Math.min(subtotalPaise, Math.max(0, toPaise(couponDiscount)));
    const netSubtotalPaise = Math.max(0, subtotalPaise - discountPaise);
    const platformFeePaise = Math.round((netSubtotalPaise * feeRate) / 100);
    const deliveryPaise = Math.max(0, toPaise(deliveryCharge));
    const gstPaise = Math.max(0, toPaise(applicableGst));
    const cancelChargePaise = Math.max(0, toPaise(outstandingCancellationCharge));

    const newOrderPayablePaise = netSubtotalPaise + platformFeePaise + deliveryPaise + gstPaise;
    const totalPayablePaise = newOrderPayablePaise + cancelChargePaise;

    return {
      item_subtotal: toRupees(subtotalPaise),
      coupon_discount: toRupees(discountPaise),
      net_item_subtotal: toRupees(netSubtotalPaise),
      platform_fee_enabled: cfg.platform_fee_enabled,
      platform_fee_percentage: Number(feeRate.toFixed(2)),
      platform_fee_amount: toRupees(platformFeePaise),
      delivery_charge: toRupees(deliveryPaise),
      delivery_charge_label: deliveryPaise === 0 ? 'FREE' : `₹${toRupees(deliveryPaise)}`,
      applicable_gst: toRupees(gstPaise),
      outstanding_cancellation_charge: toRupees(cancelChargePaise),
      new_order_payable: toRupees(newOrderPayablePaise),
      total_payable: toRupees(totalPayablePaise)
    };
  }

  /**
   * Pure decimal-safe monetary breakdown calculation in integer paise.
   * Commission base = MAX(0, subtotal - discount), excluding delivery & product GST.
   */
  calculateCommissionBreakdown({
    subtotalAmount = 0,
    productGstAmount = 0,
    deliveryCharge = 0,
    discountAmount = 0,
    customerPaidAmount = null,
    commissionRate = DEFAULT_COMMISSION_RATE,
    commissionGstRate = DEFAULT_COMMISSION_GST_RATE,
    cashfreeFeeRate = DEFAULT_CASHFREE_FEE_RATE,
    otherDeductionsAmount = 0
  } = {}) {
    const subtotalPaise = Math.max(0, toPaise(subtotalAmount));
    const productGstPaise = Math.max(0, toPaise(productGstAmount));
    const deliveryPaise = Math.max(0, toPaise(deliveryCharge));
    const discountPaise = Math.max(0, toPaise(discountAmount));
    const otherDeductionsPaise = Math.max(0, toPaise(otherDeductionsAmount));

    const computedPaidPaise = customerPaidAmount !== null && customerPaidAmount !== undefined
      ? Math.max(0, toPaise(customerPaidAmount))
      : Math.max(0, subtotalPaise + productGstPaise + deliveryPaise - discountPaise);

    const commissionableBasePaise = Math.max(0, subtotalPaise - discountPaise);
    const commissionPaise = Math.round((commissionableBasePaise * Number(commissionRate)) / 100);
    const commissionGstPaise = Math.round((commissionPaise * Number(commissionGstRate)) / 100);
    const cashfreeFeePaise = Math.round((computedPaidPaise * Number(cashfreeFeeRate)) / 100);

    // Merchant payable excludes platform commission, commission GST, Cashfree processing fee, other deductions, and government product GST
    const merchantPayablePaise = Math.max(
      0,
      computedPaidPaise - productGstPaise - commissionPaise - commissionGstPaise - cashfreeFeePaise - otherDeductionsPaise
    );

    return {
      order_subtotal: toRupees(subtotalPaise),
      product_gst_amount: toRupees(productGstPaise),
      delivery_charge: toRupees(deliveryPaise),
      discount_amount: toRupees(discountPaise),
      commissionable_base_amount: toRupees(commissionableBasePaise),
      customer_paid_amount: toRupees(computedPaidPaise),
      platform_commission_rate: Number(Number(commissionRate).toFixed(2)),
      platform_commission_amount: toRupees(commissionPaise),
      commission_gst_rate: Number(Number(commissionGstRate).toFixed(2)),
      commission_gst_amount: toRupees(commissionGstPaise),
      cashfree_fee_amount: toRupees(cashfreeFeePaise),
      other_deductions_amount: toRupees(otherDeductionsPaise),
      merchant_payable_amount: toRupees(merchantPayablePaise)
    };
  }

  /**
   * Evaluates whether an order's merchant payout is eligible for settlement.
   * Requires: verified merchant bank account + order paid + order fulfilled (or online paid & accepted/delivered).
   */
  evaluateSettlementEligibility({ order, vendor }) {
    const orderStatus = String(order?.status || '').toUpperCase();
    const payStatus = String(order?.payment_status || '').toUpperCase();
    const isPaid = ['PAID', 'SUCCESS'].includes(payStatus);
    const isFulfilled = ['DELIVERED', 'COMPLETED', 'COMPLETE'].includes(orderStatus);
    const isCancelledOrFailed = ['CANCELLED', 'CANCELED', 'REJECTED'].includes(orderStatus)
      || ['FAILED', 'REFUNDED', 'REFUND_COMPLETED'].includes(payStatus);

    if (isCancelledOrFailed) {
      return {
        payout_eligible: false,
        settlement_status: 'REVERSED',
        eligibility_reason: `Order is ${orderStatus || payStatus}; commission/settlement reversed or ineligible.`
      };
    }

    const bankVerified = vendor
      && String(vendor.bank_verification_status || '').toUpperCase() === 'VERIFIED'
      && isVendorBankDetailsValid(vendor);

    if (!bankVerified) {
      return {
        payout_eligible: false,
        settlement_status: 'BLOCKED_UNVERIFIED_BANK',
        eligibility_reason: vendor?.bank_verification_status === 'NOT_PROVIDED'
          ? 'Merchant bank details are required before settlement.'
          : 'Merchant bank account is not verified yet.'
      };
    }

    if (!isPaid) {
      return {
        payout_eligible: false,
        settlement_status: 'PENDING_ELIGIBILITY',
        eligibility_reason: 'Awaiting confirmed customer payment.'
      };
    }

    if (!isFulfilled) {
      return {
        payout_eligible: false,
        settlement_status: 'PENDING_ELIGIBILITY',
        eligibility_reason: 'Awaiting order delivery/completion before settlement release.'
      };
    }

    return {
      payout_eligible: true,
      settlement_status: 'READY_FOR_SETTLEMENT',
      eligibility_reason: 'Order is paid, fulfilled, and merchant bank account is verified. Ready for Cashfree settlement once Easy Split is enabled.'
    };
  }

  /**
   * Atomically and idempotently records 5% commission and ledger breakdown for an eligible order.
   * Safe against Cashfree webhook retries (unique constraint + FOR UPDATE).
   */
  async recordOrderCommission(orderId, { txQuery = null, forceRecalculateEligibility = false } = {}) {
    if (!orderId) return null;

    const run = async (exec) => {
      const ordRes = await exec(
        `SELECT o.*, v.account_number, v.bank_account_number, v.ifsc_code,
                v.bank_verification_status, v.payout_status, v.cashfree_vendor_id
         FROM orders o
         LEFT JOIN vendors v ON o.vendor_id = v.vendor_id
         WHERE o.order_id = ?
         FOR UPDATE OF o`,
        [String(orderId)]
      );

      if (!ordRes.rows || ordRes.rows.length === 0) return null;
      const ord = ordRes.rows[0];

      const orderStatus = String(ord.status || '').toUpperCase();
      const payStatus = String(ord.payment_status || '').toUpperCase();
      const paymentMethod = String(ord.payment_method || 'COD').toUpperCase();

      // Never calculate commission for failed, unpaid COD (unless delivered/paid), cancelled, or refunded orders
      if (['CANCELLED', 'CANCELED', 'REJECTED'].includes(orderStatus) || ['FAILED', 'REFUNDED', 'REFUND_COMPLETED'].includes(payStatus)) {
        return { skipped: true, reason: `Ineligible order state (${orderStatus}/${payStatus})` };
      }

      const isPaid = ['PAID', 'SUCCESS'].includes(payStatus);
      const isCodDelivered = paymentMethod === 'COD' && ['DELIVERED', 'COMPLETED', 'COMPLETE'].includes(orderStatus);
      if (!isPaid && !isCodDelivered) {
        return { skipped: true, reason: `Order payment not yet confirmed (${paymentMethod}/${payStatus})` };
      }

      // Idempotency check: if ledger row already exists, do NOT duplicate or re-charge commission!
      const existingLedger = await exec(
        `SELECT * FROM order_commission_ledger WHERE order_id = ? LIMIT 1`,
        [String(orderId)]
      );
      if (existingLedger.rows && existingLedger.rows.length > 0) {
        const existing = existingLedger.rows[0];
        if (forceRecalculateEligibility && !['REVERSED', 'SETTLED', 'DISPUTED'].includes(existing.settlement_status)) {
          const elig = this.evaluateSettlementEligibility({ order: ord, vendor: ord });
          if (elig.settlement_status !== existing.settlement_status || elig.payout_eligible !== existing.payout_eligible) {
            const upd = await exec(
              `UPDATE order_commission_ledger
               SET payout_eligible = ?, settlement_status = ?, eligibility_reason = ?, updated_at = CURRENT_TIMESTAMP
               WHERE order_id = ?
               RETURNING *`,
              [elig.payout_eligible, elig.settlement_status, elig.eligibility_reason, String(orderId)]
            );
            return upd.rows?.[0] || existing;
          }
        }
        return { ...existing, idempotent_hit: true };
      }

      const cfg = await this.getCommissionConfig(exec);
      const deliveryCharge = Number(ord.delivery_charge || 0);
      const discountAmount = Number(ord.discount_amount || 0);
      const productGstAmount = Number(ord.product_gst_amount || 0);
      const totalPaid = Number(ord.total_amount || 0);
      const subtotalAmount = (ord.subtotal_amount !== null && ord.subtotal_amount !== undefined)
        ? Number(ord.subtotal_amount)
        : Math.max(0, Math.round((totalPaid - deliveryCharge - productGstAmount + discountAmount) * 100) / 100);

      const breakdown = this.calculateCommissionBreakdown({
        subtotalAmount,
        productGstAmount,
        deliveryCharge,
        discountAmount,
        customerPaidAmount: totalPaid,
        commissionRate: cfg.platform_commission_rate,
        commissionGstRate: cfg.commission_gst_rate,
        cashfreeFeeRate: paymentMethod === 'CASHFREE' ? cfg.cashfree_fee_rate : 0,
        otherDeductionsAmount: Number(ord.other_deductions_amount || 0) + Number(ord.cancellation_charge_applied || 0)
      });

      const elig = this.evaluateSettlementEligibility({ order: ord, vendor: ord });

      const insertRes = await exec(
        `INSERT INTO order_commission_ledger (
           order_id, vendor_id, payment_method,
           order_subtotal, product_gst_amount, delivery_charge, discount_amount,
           commissionable_base_amount, customer_paid_amount,
           platform_commission_rate, platform_commission_amount,
           commission_gst_rate, commission_gst_amount,
           cashfree_fee_amount, other_deductions_amount, merchant_payable_amount,
           settlement_status, payout_eligible, eligibility_reason,
           calculated_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT (order_id) DO NOTHING
         RETURNING *`,
        [
          String(orderId),
          ord.vendor_id ? Number(ord.vendor_id) : null,
          paymentMethod,
          breakdown.order_subtotal,
          breakdown.product_gst_amount,
          breakdown.delivery_charge,
          breakdown.discount_amount,
          breakdown.commissionable_base_amount,
          breakdown.customer_paid_amount,
          breakdown.platform_commission_rate,
          breakdown.platform_commission_amount,
          breakdown.commission_gst_rate,
          breakdown.commission_gst_amount,
          breakdown.cashfree_fee_amount,
          breakdown.other_deductions_amount,
          breakdown.merchant_payable_amount,
          elig.settlement_status,
          elig.payout_eligible,
          elig.eligibility_reason
        ]
      );

      // Update orders breakdown columns (preserving total_amount, subtotal_amount, discount_amount, delivery_charge)
      await exec(
        `UPDATE orders
         SET product_gst_amount = COALESCE(product_gst_amount, ?),
             platform_commission_rate = ?,
             platform_commission_amount = ?,
             commission_gst_rate = ?,
             commission_gst_amount = ?,
             cashfree_fee_amount = ?,
             other_deductions_amount = ?,
             merchant_payable_amount = ?
         WHERE order_id = ?`,
        [
          breakdown.product_gst_amount,
          breakdown.platform_commission_rate,
          breakdown.platform_commission_amount,
          breakdown.commission_gst_rate,
          breakdown.commission_gst_amount,
          breakdown.cashfree_fee_amount,
          breakdown.other_deductions_amount,
          breakdown.merchant_payable_amount,
          String(orderId)
        ]
      );

      return insertRes.rows?.[0] || { order_id: String(orderId), ...breakdown, ...elig };
    };

    return txQuery ? run(txQuery) : withTransaction(run);
  }

  /**
   * Handles full refund, partial refund, cancellation, or dispute on an order's commission ledger.
   */
  async handleOrderRefundOrDispute(orderId, { refundAmount = null, isFullRefund = true, isDispute = false, reason = null, txQuery = null } = {}) {
    if (!orderId) return null;

    const run = async (exec) => {
      const ledgerRes = await exec(
        `SELECT * FROM order_commission_ledger WHERE order_id = ? FOR UPDATE`,
        [String(orderId)]
      );
      if (!ledgerRes.rows || ledgerRes.rows.length === 0) return null;

      const ledger = ledgerRes.rows[0];
      if (isDispute) {
        const upd = await exec(
          `UPDATE order_commission_ledger
           SET settlement_status = 'DISPUTED',
               payout_eligible = FALSE,
               eligibility_reason = COALESCE(?, 'Payment disputed; payout frozen pending resolution.'),
               disputed_at = COALESCE(disputed_at, CURRENT_TIMESTAMP),
               updated_at = CURRENT_TIMESTAMP
           WHERE order_id = ?
           RETURNING *`,
          [reason, String(orderId)]
        );
        return upd.rows?.[0] || ledger;
      }

      const paidPaise = toPaise(ledger.customer_paid_amount);
      const reqRefundPaise = refundAmount !== null && refundAmount !== undefined
        ? Math.min(paidPaise, Math.max(0, toPaise(refundAmount)))
        : paidPaise;
      const actualFullRefund = isFullRefund || paidPaise === 0 || reqRefundPaise >= paidPaise;

      if (actualFullRefund) {
        const upd = await exec(
          `UPDATE order_commission_ledger
           SET settlement_status = 'REVERSED',
               payout_eligible = FALSE,
               refunded_amount = ?,
               platform_commission_amount = 0.00,
               commission_gst_amount = 0.00,
               merchant_payable_amount = 0.00,
               eligibility_reason = COALESCE(?, 'Order refunded/cancelled; platform commission and merchant payable reversed.'),
               reversed_at = COALESCE(reversed_at, CURRENT_TIMESTAMP),
               updated_at = CURRENT_TIMESTAMP
           WHERE order_id = ?
           RETURNING *`,
          [toRupees(reqRefundPaise), reason, String(orderId)]
        );
        await exec(
          `UPDATE orders
           SET platform_commission_amount = 0.00,
               commission_gst_amount = 0.00,
               merchant_payable_amount = 0.00
           WHERE order_id = ?`,
          [String(orderId)]
        );
        return upd.rows?.[0] || ledger;
      }

      // Partial refund: proportionally scale remaining net base & commission
      const remainingRatio = Math.max(0, (paidPaise - reqRefundPaise) / Math.max(1, paidPaise));
      const remainingBase = toRupees(Math.round(toPaise(ledger.commissionable_base_amount) * remainingRatio));
      const remainingPaid = toRupees(paidPaise - reqRefundPaise);
      const commPaise = Math.round((toPaise(remainingBase) * Number(ledger.platform_commission_rate)) / 100);
      const commGstPaise = Math.round((commPaise * Number(ledger.commission_gst_rate)) / 100);
      const cfFeePaise = toPaise(ledger.cashfree_fee_amount);
      const otherDedPaise = toPaise(ledger.other_deductions_amount);
      const prodGstPaise = Math.round(toPaise(ledger.product_gst_amount) * remainingRatio);
      const merchantPayablePaise = Math.max(0, (paidPaise - reqRefundPaise) - prodGstPaise - commPaise - commGstPaise - cfFeePaise - otherDedPaise);

      const upd = await exec(
        `UPDATE order_commission_ledger
         SET settlement_status = 'PARTIALLY_REFUNDED',
             refunded_amount = ?,
             commissionable_base_amount = ?,
             platform_commission_amount = ?,
             commission_gst_amount = ?,
             merchant_payable_amount = ?,
             eligibility_reason = COALESCE(?, 'Partial refund processed; commission and merchant payable adjusted.'),
             updated_at = CURRENT_TIMESTAMP
         WHERE order_id = ?
         RETURNING *`,
        [
          toRupees(reqRefundPaise),
          remainingBase,
          toRupees(commPaise),
          toRupees(commGstPaise),
          toRupees(merchantPayablePaise),
          reason,
          String(orderId)
        ]
      );
      await exec(
        `UPDATE orders
         SET platform_commission_amount = ?,
             commission_gst_amount = ?,
             merchant_payable_amount = ?
         WHERE order_id = ?`,
        [toRupees(commPaise), toRupees(commGstPaise), toRupees(merchantPayablePaise), String(orderId)]
      );
      return upd.rows?.[0] || ledger;
    };

    return txQuery ? run(txQuery) : withTransaction(run);
  }

  /**
   * Fetches order financial & commission breakdown.
   */
  async getOrderCommissionBreakdown(orderId) {
    const ledgerRes = await query(
      `SELECT l.*, v.store_name, v.vendor_name, v.bank_verification_status, v.payout_status,
              o.status as order_status, o.payment_status
       FROM order_commission_ledger l
       LEFT JOIN vendors v ON l.vendor_id = v.vendor_id
       LEFT JOIN orders o ON l.order_id = o.order_id
       WHERE l.order_id = ?
       LIMIT 1`,
      [String(orderId)]
    );
    if (ledgerRes.rows && ledgerRes.rows.length > 0) {
      return ledgerRes.rows[0];
    }

    // Fallback: compute preview breakdown from order row without creating ledger entry for unpaid/ineligible orders
    const ordRes = await query(
      `SELECT o.*, v.store_name, v.vendor_name, v.bank_verification_status, v.payout_status
       FROM orders o
       LEFT JOIN vendors v ON o.vendor_id = v.vendor_id
       WHERE o.order_id = ?
       LIMIT 1`,
      [String(orderId)]
    );
    if (!ordRes.rows || ordRes.rows.length === 0) return null;
    const ord = ordRes.rows[0];
    const cfg = await this.getCommissionConfig();
    const deliveryCharge = Number(ord.delivery_charge || 0);
    const discountAmount = Number(ord.discount_amount || 0);
    const productGstAmount = Number(ord.product_gst_amount || 0);
    const totalPaid = Number(ord.total_amount || 0);
    const subtotalAmount = (ord.subtotal_amount !== null && ord.subtotal_amount !== undefined)
      ? Number(ord.subtotal_amount)
      : Math.max(0, totalPaid - deliveryCharge - productGstAmount + discountAmount);

    const preview = this.calculateCommissionBreakdown({
      subtotalAmount,
      productGstAmount,
      deliveryCharge,
      discountAmount,
      customerPaidAmount: totalPaid,
      commissionRate: cfg.platform_commission_rate,
      commissionGstRate: cfg.commission_gst_rate,
      cashfreeFeeRate: String(ord.payment_method || '').toUpperCase() === 'CASHFREE' ? cfg.cashfree_fee_rate : 0
    });

    return {
      order_id: ord.order_id,
      vendor_id: ord.vendor_id ? Number(ord.vendor_id) : null,
      store_name: ord.store_name || null,
      payment_method: ord.payment_method || 'COD',
      order_status: ord.status,
      payment_status: ord.payment_status,
      bank_verification_status: ord.bank_verification_status || 'NOT_PROVIDED',
      payout_status: ord.payout_status || 'BANK_DETAILS_REQUIRED',
      ledger_recorded: false,
      settlement_status: 'PREVIEW_NOT_SETTLED',
      payout_eligible: false,
      ...preview
    };
  }

  /**
   * Fetches merchant settlement summary & per-order ledger entries (no real payouts triggered).
   */
  async getMerchantSettlementDetails(vendorId) {
    const vId = Number(vendorId);
    const vRes = await query(
      `SELECT vendor_id, store_name, vendor_name, account_holder_name, bank_name,
              account_number, ifsc_code, bank_verification_status, payout_status, cashfree_vendor_id
       FROM vendors
       WHERE vendor_id = ? OR public_id = ?
       LIMIT 1`,
      [isNaN(vId) ? -1 : vId, String(vendorId)]
    );
    if (!vRes.rows || vRes.rows.length === 0) return null;
    const vendor = vRes.rows[0];
    const actualVendorId = Number(vendor.vendor_id);

    const summaryRes = await query(
      `SELECT
         COUNT(*) as total_orders,
         COALESCE(SUM(customer_paid_amount), 0) as total_customer_paid,
         COALESCE(SUM(platform_commission_amount), 0) as total_platform_commission,
         COALESCE(SUM(commission_gst_amount), 0) as total_commission_gst,
         COALESCE(SUM(cashfree_fee_amount), 0) as total_cashfree_fees,
         COALESCE(SUM(CASE WHEN settlement_status = 'READY_FOR_SETTLEMENT' THEN merchant_payable_amount ELSE 0 END), 0) as ready_for_settlement_amount,
         COALESCE(SUM(CASE WHEN settlement_status = 'BLOCKED_UNVERIFIED_BANK' THEN merchant_payable_amount ELSE 0 END), 0) as blocked_unverified_bank_amount,
         COALESCE(SUM(CASE WHEN settlement_status = 'PENDING_ELIGIBILITY' THEN merchant_payable_amount ELSE 0 END), 0) as pending_eligibility_amount,
         COALESCE(SUM(CASE WHEN settlement_status = 'SETTLED' THEN merchant_payable_amount ELSE 0 END), 0) as settled_amount
       FROM order_commission_ledger
       WHERE vendor_id = ?`,
      [actualVendorId]
    );

    const rowsRes = await query(
      `SELECT * FROM order_commission_ledger
       WHERE vendor_id = ?
       ORDER BY created_at DESC
       LIMIT 100`,
      [actualVendorId]
    );

    const { maskAccountNumber } = require('./paymentEligibilityService');
    const summary = summaryRes.rows[0] || {};
    return {
      vendor_id: actualVendorId,
      store_name: vendor.store_name,
      bank_verification_status: vendor.bank_verification_status || 'NOT_PROVIDED',
      payout_status: vendor.payout_status || 'BANK_DETAILS_REQUIRED',
      cashfree_vendor_id: vendor.cashfree_vendor_id || null,
      masked_account_number: maskAccountNumber(vendor.account_number),
      ifsc_code: vendor.ifsc_code || null,
      cashfree_easy_split_enabled: false,
      summary: {
        total_orders: parseInt(summary.total_orders || 0, 10),
        total_customer_paid: Number(summary.total_customer_paid || 0),
        total_platform_commission: Number(summary.total_platform_commission || 0),
        total_commission_gst: Number(summary.total_commission_gst || 0),
        total_cashfree_fees: Number(summary.total_cashfree_fees || 0),
        ready_for_settlement_amount: Number(summary.ready_for_settlement_amount || 0),
        blocked_unverified_bank_amount: Number(summary.blocked_unverified_bank_amount || 0),
        pending_eligibility_amount: Number(summary.pending_eligibility_amount || 0),
        settled_amount: Number(summary.settled_amount || 0)
      },
      ledger: rowsRes.rows || []
    };
  }

  /**
   * Fetches platform-wide commission report (Super Admin / Finance).
   */
  async getPlatformCommissionReport({ vendor_id = null, settlement_status = null, start_date = null, end_date = null, limit = 100 } = {}) {
    const conds = [];
    const params = [];

    if (vendor_id) {
      conds.push(`l.vendor_id = ?`);
      params.push(Number(vendor_id));
    }
    if (settlement_status && settlement_status !== 'ALL') {
      conds.push(`UPPER(l.settlement_status) = UPPER(?)`);
      params.push(String(settlement_status).trim());
    }
    if (start_date) {
      conds.push(`l.created_at >= ?::date`);
      params.push(String(start_date).trim());
    }
    if (end_date) {
      conds.push(`l.created_at < (?::date + INTERVAL '1 day')`);
      params.push(String(end_date).trim());
    }

    const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const aggRes = await query(
      `SELECT
         COUNT(*) as total_orders,
         COALESCE(SUM(l.order_subtotal), 0) as total_order_subtotal,
         COALESCE(SUM(l.product_gst_amount), 0) as total_product_gst_collected,
         COALESCE(SUM(l.delivery_charge), 0) as total_delivery_charges,
         COALESCE(SUM(l.discount_amount), 0) as total_discounts,
         COALESCE(SUM(l.commissionable_base_amount), 0) as total_commissionable_base,
         COALESCE(SUM(l.customer_paid_amount), 0) as total_customer_paid,
         COALESCE(SUM(l.platform_commission_amount), 0) as total_zordial_commission_revenue,
         COALESCE(SUM(l.commission_gst_amount), 0) as total_commission_gst,
         COALESCE(SUM(l.cashfree_fee_amount), 0) as total_cashfree_fees,
         COALESCE(SUM(l.merchant_payable_amount), 0) as total_merchant_payable
       FROM order_commission_ledger l
       ${whereSql}`,
      params
    );

    const rowsRes = await query(
      `SELECT l.*, v.store_name, v.bank_verification_status, v.payout_status
       FROM order_commission_ledger l
       LEFT JOIN vendors v ON l.vendor_id = v.vendor_id
       ${whereSql}
       ORDER BY l.created_at DESC
       LIMIT ?`,
      [...params, Math.min(500, Math.max(1, parseInt(limit, 10) || 100))]
    );

    const cfg = await this.getCommissionConfig();
    const s = aggRes.rows?.[0] || {};
    return {
      config: cfg,
      summary: {
        total_orders: parseInt(s.total_orders || 0, 10),
        total_order_subtotal: Number(s.total_order_subtotal || 0),
        total_product_gst_collected: Number(s.total_product_gst_collected || 0),
        total_delivery_charges: Number(s.total_delivery_charges || 0),
        total_discounts: Number(s.total_discounts || 0),
        total_commissionable_base: Number(s.total_commissionable_base || 0),
        total_customer_paid: Number(s.total_customer_paid || 0),
        total_zordial_commission_revenue: Number(s.total_zordial_commission_revenue || 0),
        total_commission_gst: Number(s.total_commission_gst || 0),
        total_cashfree_fees: Number(s.total_cashfree_fees || 0),
        total_merchant_payable: Number(s.total_merchant_payable || 0)
      },
      entries: rowsRes.rows || []
    };
  }
}

module.exports = {
  CommissionService,
  commissionService: new CommissionService(),
  toPaise,
  toRupees
};
