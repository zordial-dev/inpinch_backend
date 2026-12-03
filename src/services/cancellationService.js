'use strict';

const { query, withTransaction } = require('../models/db');
const cashfreeService = require('./cashfreeService');
const { commissionService, toPaise, toRupees } = require('./commissionService');
const { couponService } = require('./couponService');

const PREPAID_FREE_WINDOW_SECONDS = 10;
const COD_CHARGE_PERCENTAGE = 50;
const COD_MILESTONE_STAGES = new Set(['ACCEPTED', 'IN_PROGRESS', 'PREPARING', 'OUT_FOR_DELIVERY']);

const CANCELLATION_STATUS = {
  CANCELLATION_REQUESTED: 'CANCELLATION_REQUESTED',
  CANCELLED: 'CANCELLED',
  REFUND_PENDING: 'REFUND_PENDING',
  REFUND_PROCESSING: 'REFUND_PROCESSING',
  REFUND_COMPLETED: 'REFUND_COMPLETED',
  REFUND_FAILED: 'REFUND_FAILED',
  CANCELLATION_CHARGE_PENDING: 'CANCELLATION_CHARGE_PENDING',
  CANCELLATION_CHARGE_COLLECTED: 'CANCELLATION_CHARGE_COLLECTED'
};

class CancellationService {
  /**
   * Computes authoritative backend cancellation policy (prepaid refund or COD charge).
   * Never trusts any frontend-supplied refund or charge amounts.
   */
  async evaluateCancellationPolicy(order, { initiatedBy = 'CUSTOMER', now = new Date(), exec = query } = {}) {
    const paymentMethod = String(order.payment_method || 'COD').toUpperCase().trim();
    const paymentStatus = String(order.payment_status || 'PENDING').toUpperCase().trim();
    const currentStage = String(order.status || 'PLACED').toUpperCase().trim();

    const isPrepaid = (paymentMethod === 'CASHFREE' || paymentMethod === 'ONLINE')
      && (['PAID', 'SUCCESS', 'REFUND_IN_PROGRESS', 'REFUND_COMPLETED', 'REFUND_FAILED'].includes(paymentStatus)
        || Boolean(order.paid_at)
        || Boolean(order.cashfree_payment_id));

    const totalAmountPaise = toPaise(order.total_amount || 0);

    if (isPrepaid) {
      const startRef = order.paid_at || order.created_at || now;
      const startTimeMs = new Date(startRef).getTime();
      const elapsedSeconds = Number.isFinite(startTimeMs)
        ? Math.max(0, Math.round(((now.getTime() - startTimeMs) / 1000) * 100) / 100)
        : 0;
      const withinFreeWindow = elapsedSeconds <= PREPAID_FREE_WINDOW_SECONDS;

      let commissionDeductedPaise = 0;
      let commissionRate = 0;

      if (!withinFreeWindow) {
        const cfg = await commissionService.getCommissionConfig(exec);
        commissionRate = Number(cfg.platform_commission_rate ?? 5.00);
        const subtotalPaise = order.subtotal_amount !== null && order.subtotal_amount !== undefined
          ? toPaise(order.subtotal_amount)
          : Math.max(0, totalAmountPaise - toPaise(order.delivery_charge || 0) + toPaise(order.discount_amount || 0));
        const discountPaise = toPaise(order.discount_amount || 0);
        const commissionableBasePaise = Math.max(0, subtotalPaise - discountPaise);
        commissionDeductedPaise = Math.round((commissionableBasePaise * commissionRate) / 100);
        // Never deduct more commission than the prepaid amount itself
        commissionDeductedPaise = Math.min(totalAmountPaise, commissionDeductedPaise);
      }

      const refundPaise = Math.max(0, totalAmountPaise - commissionDeductedPaise);

      return {
        policy_type: 'PREPAID',
        payment_method: paymentMethod,
        cancellation_stage: currentStage,
        within_free_window: withinFreeWindow,
        elapsed_seconds: elapsedSeconds,
        prepaid_amount: toRupees(totalAmountPaise),
        commission_rate: commissionRate,
        commission_deducted: toRupees(commissionDeductedPaise),
        refund_amount: toRupees(refundPaise),
        applies_cancellation_charge: false,
        cancellation_charge_percentage: 0,
        cancellation_charge_amount: 0.00,
        message: withinFreeWindow
          ? 'Prepaid order cancelled within 10 seconds: 100% refund with zero platform commission deduction.'
          : `Prepaid order cancelled after 10 seconds: ₹${toRupees(commissionDeductedPaise)} (${commissionRate}%) platform commission deducted; ₹${toRupees(refundPaise)} eligible for refund.`
      };
    }

    // COD / non-prepaid policy
    const isCustomerCancel = String(initiatedBy || 'CUSTOMER').toUpperCase() === 'CUSTOMER';
    const afterMilestone = COD_MILESTONE_STAGES.has(currentStage);
    const appliesCharge = isCustomerCancel && afterMilestone && totalAmountPaise > 0;
    const chargePaise = appliesCharge
      ? Math.round((totalAmountPaise * COD_CHARGE_PERCENTAGE) / 100)
      : 0;

    return {
      policy_type: 'COD',
      payment_method: paymentMethod,
      cancellation_stage: currentStage,
      within_free_window: !afterMilestone,
      elapsed_seconds: null,
      prepaid_amount: 0.00,
      commission_rate: 0,
      commission_deducted: 0.00,
      refund_amount: 0.00,
      applies_cancellation_charge: appliesCharge,
      cancellation_charge_percentage: appliesCharge ? COD_CHARGE_PERCENTAGE : 0,
      cancellation_charge_amount: toRupees(chargePaise),
      message: appliesCharge
        ? `COD order cancelled after ${currentStage} milestone: 50% cancellation charge (₹${toRupees(chargePaise)}) will be added to your next order.`
        : 'COD order cancelled before processing milestone: no cancellation charge applies.'
    };
  }

  /**
   * Preview cancellation impact before customer confirms.
   */
  async previewCancellation({ orderId, initiatedBy = 'CUSTOMER' }) {
    const oRes = await query(`SELECT * FROM orders WHERE order_id = ?`, [String(orderId)]);
    if (!oRes.rows || oRes.rows.length === 0) return null;
    const order = oRes.rows[0];
    const policy = await this.evaluateCancellationPolicy(order, { initiatedBy });
    return {
      order_id: String(order.order_id),
      order_status: order.status,
      payment_status: order.payment_status,
      cancellation_status: order.cancellation_status || null,
      ...policy
    };
  }

  /**
   * Fetches outstanding (uncollected) COD cancellation charges for a customer.
   */
  async getOutstandingCancellationCharges({ userId = null, customerPhone = null, exec = query, forUpdate = false } = {}) {
    const cleanDigits = String(customerPhone || '').replace(/\D/g, '');
    const last10 = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;
    const lockClause = forUpdate ? ' FOR UPDATE' : '';

    const conds = [];
    const params = [];
    if (userId) {
      conds.push(`customer_id = ?`);
      params.push(String(userId));
    }
    if (last10) {
      conds.push(`(customer_phone = ? OR customer_phone LIKE ?)`);
      params.push(String(customerPhone), `%${last10}`);
    }
    if (conds.length === 0) {
      return { charges: [], total_outstanding_charge: 0.00 };
    }

    const res = await exec(
      `SELECT *
       FROM cancellation_charge_ledger
       WHERE status = 'CANCELLATION_CHARGE_PENDING'
         AND (next_order_id IS NULL OR next_order_id = '')
         AND (${conds.join(' OR ')})
       ORDER BY created_at ASC${lockClause}`,
      params
    );

    const charges = res.rows || [];
    const totalPaise = charges.reduce((sum, c) => sum + toPaise(c.charge_amount || 0), 0);
    return {
      charges,
      total_outstanding_charge: toRupees(totalPaise)
    };
  }

  /**
   * Locks and attaches outstanding COD cancellation charges to a newly created order inside a DB transaction.
   */
  async attachChargesToNewOrderTx(txQuery, { orderId, userId = null, customerPhone = null }) {
    const { charges, total_outstanding_charge } = await this.getOutstandingCancellationCharges({
      userId,
      customerPhone,
      exec: txQuery,
      forUpdate: true
    });

    if (!charges.length) {
      return { charge_ids: [], total_outstanding_charge: 0.00, charges: [] };
    }

    const chargeIds = charges.map(c => Number(c.charge_id));
    for (const cId of chargeIds) {
      await txQuery(
        `UPDATE cancellation_charge_ledger
         SET next_order_id = ?, updated_at = CURRENT_TIMESTAMP
         WHERE charge_id = ? AND status = 'CANCELLATION_CHARGE_PENDING'`,
        [String(orderId), cId]
      );
    }

    return {
      charge_ids: chargeIds,
      total_outstanding_charge,
      charges
    };
  }

  /**
   * Marks attached COD cancellation charges as collected once the next order payment succeeds.
   * Idempotent: never collects the same charge twice.
   */
  async markChargesCollectedTx(txQuery, { orderId }) {
    if (!orderId) return { collected_count: 0, collected_amount: 0.00 };

    const res = await txQuery(
      `SELECT * FROM cancellation_charge_ledger
       WHERE next_order_id = ? AND status = 'CANCELLATION_CHARGE_PENDING'
       FOR UPDATE`,
      [String(orderId)]
    );
    const pending = res.rows || [];
    if (pending.length === 0) {
      return { collected_count: 0, collected_amount: 0.00 };
    }

    let totalPaise = 0;
    for (const row of pending) {
      totalPaise += toPaise(row.charge_amount || 0);
      await txQuery(
        `UPDATE cancellation_charge_ledger
         SET status = 'CANCELLATION_CHARGE_COLLECTED',
             collected_at = COALESCE(collected_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE charge_id = ?`,
        [row.charge_id]
      );
      await txQuery(
        `UPDATE orders
         SET cancellation_status = 'CANCELLATION_CHARGE_COLLECTED'
         WHERE order_id = ?`,
        [String(row.original_order_id)]
      ).catch(() => {});
    }

    return {
      collected_count: pending.length,
      collected_amount: toRupees(totalPaise)
    };
  }

  /**
   * Releases attached uncollected charges back to CANCELLATION_CHARGE_PENDING if the next order fails or is cancelled.
   */
  async releaseChargesOnOrderFailureOrCancelTx(txQuery, { orderId }) {
    if (!orderId) return { released_count: 0 };
    const res = await txQuery(
      `UPDATE cancellation_charge_ledger
       SET next_order_id = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE next_order_id = ? AND status = 'CANCELLATION_CHARGE_PENDING'
       RETURNING charge_id`,
      [String(orderId)]
    );
    return { released_count: (res.rows || []).length };
  }

  /**
   * Executes full backend cancellation, refund / COD charge creation, stock & coupon restoration,
   * and commission ledger updates inside a transaction-safe flow.
   */
  async processOrderCancellation({ orderId, reason = 'Cancelled by customer', initiatedBy = 'CUSTOMER', now = new Date() }) {
    const cleanReason = String(reason || 'Cancelled by customer').trim();
    const actor = String(initiatedBy || 'CUSTOMER').toUpperCase();

    // Step 1: Lock order & determine policy atomically
    const prep = await withTransaction(async (txQuery) => {
      const oRes = await txQuery(`SELECT * FROM orders WHERE order_id = ? FOR UPDATE`, [String(orderId)]);
      if (!oRes.rows || oRes.rows.length === 0) {
        return { notFound: true };
      }

      const order = oRes.rows[0];
      const statusUpper = String(order.status || '').toUpperCase();

      if (['COMPLETED', 'COMPLETE', 'DELIVERED', 'FULFILLED', 'DONE'].includes(statusUpper)) {
        return { errorStatus: 400, error: 'Cannot cancel an order that has already been delivered or completed', order };
      }

      const isAlreadyCancelled = ['CANCELLED', 'CANCELED', 'REJECTED', 'DECLINED'].includes(statusUpper);
      const policy = await this.evaluateCancellationPolicy(order, { initiatedBy: actor, now, exec: txQuery });

      // Check existing refund transactions to prevent duplicate refunds
      const existingRefundRes = await txQuery(
        `SELECT * FROM order_refund_transactions WHERE order_id = ? ORDER BY created_at DESC LIMIT 1`,
        [String(orderId)]
      );
      const existingRefund = existingRefundRes.rows?.[0] || null;

      if (isAlreadyCancelled) {
        // Only allow retry if prepaid refund previously failed
        const canRetryFailedRefund = policy.policy_type === 'PREPAID'
          && existingRefund
          && existingRefund.refund_status === CANCELLATION_STATUS.REFUND_FAILED;

        if (!canRetryFailedRefund) {
          return {
            alreadyCancelled: true,
            order,
            policy,
            existingRefund
          };
        }
      }

      // Transition order to CANCELLED + CANCELLATION_REQUESTED (or REFUND_PENDING for prepaid)
      const initialCancelStatus = policy.policy_type === 'PREPAID'
        ? (policy.refund_amount > 0 ? CANCELLATION_STATUS.REFUND_PENDING : CANCELLATION_STATUS.CANCELLED)
        : (policy.applies_cancellation_charge ? CANCELLATION_STATUS.CANCELLATION_CHARGE_PENDING : CANCELLATION_STATUS.CANCELLED);

      if (!isAlreadyCancelled) {
        await txQuery(
          `UPDATE orders
           SET status = 'CANCELLED',
               cancellation_status = ?,
               cancelled_at = COALESCE(cancelled_at, CURRENT_TIMESTAMP),
               cancelled_by = COALESCE(cancelled_by, ?),
               cancel_reason = COALESCE(cancel_reason, ?),
               payment_status = CASE WHEN ? = 'COD' AND payment_status = 'PENDING' THEN 'CANCELLED' ELSE payment_status END
           WHERE order_id = ?`,
          [initialCancelStatus, actor, cleanReason, policy.policy_type, String(orderId)]
        );

        // Release any uncollected previous COD cancellation charges carried on this cancelled order
        await this.releaseChargesOnOrderFailureOrCancelTx(txQuery, { orderId });

        // Restore item stock
        const itemsRes = await txQuery(`SELECT item_id, quantity FROM order_details WHERE order_id = ?`, [String(orderId)]);
        for (const ci of (itemsRes.rows || [])) {
          if (!ci.item_id || !ci.quantity) continue;
          await txQuery(
            `UPDATE items SET stock = stock + ?, in_stock = TRUE WHERE item_id = ?`,
            [Number(ci.quantity), Number(ci.item_id)]
          ).catch(() => {});
        }

        // Reverse coupon redemption if any
        await couponService.reverseCouponRedemptionForOrder(orderId, txQuery).catch(() => {});

        // COD cancellation charge recording (idempotent via UNIQUE(original_order_id))
        let chargeRecord = null;
        if (policy.policy_type === 'COD' && policy.applies_cancellation_charge) {
          const insCharge = await txQuery(
            `INSERT INTO cancellation_charge_ledger (
               customer_id, customer_phone, original_order_id, original_order_amount,
               cancellation_reason, cancellation_stage, charge_percentage, charge_amount,
               status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'CANCELLATION_CHARGE_PENDING', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
             ON CONFLICT (original_order_id) DO NOTHING
             RETURNING *`,
            [
              String(order.user_id || order.customer_phone || 'UNKNOWN'),
              order.customer_phone || null,
              String(orderId),
              Number(order.total_amount || 0),
              cleanReason,
              policy.cancellation_stage,
              policy.cancellation_charge_percentage,
              policy.cancellation_charge_amount
            ]
          );
          chargeRecord = insCharge.rows?.[0] || null;
        }

        return {
          proceedRefund: policy.policy_type === 'PREPAID' && policy.refund_amount > 0,
          order,
          policy,
          chargeRecord,
          cancellationStatus: initialCancelStatus
        };
      }

      return {
        proceedRefund: true,
        isRetry: true,
        order,
        policy,
        cancellationStatus: CANCELLATION_STATUS.REFUND_PENDING
      };
    });

    if (prep.notFound) return { notFound: true };
    if (prep.errorStatus) return { errorStatus: prep.errorStatus, error: prep.error, order: prep.order };
    if (prep.alreadyCancelled) {
      return {
        alreadyCancelled: true,
        order: prep.order,
        policy: prep.policy,
        refund: prep.existingRefund,
        cancellation_status: prep.order.cancellation_status || CANCELLATION_STATUS.CANCELLED
      };
    }

    // COD or zero-refund prepaid completed cleanly in Step 1
    if (!prep.proceedRefund) {
      return {
        success: true,
        order: prep.order,
        policy: prep.policy,
        charge_record: prep.chargeRecord || null,
        cancellation_status: prep.cancellationStatus,
        refund: null
      };
    }

    // Step 2: Process Prepaid Cashfree Refund safely outside DB row lock, then record atomically
    const order = prep.order;
    const policy = prep.policy;
    const cfOrderId = order.cashfree_order_id || order.order_id;
    const refundId = `REF_${order.order_id}_${Date.now()}`;

    await query(
      `UPDATE orders SET cancellation_status = 'REFUND_PROCESSING' WHERE order_id = ?`,
      [String(orderId)]
    ).catch(() => {});

    const refundResult = await cashfreeService.createRefund(cfOrderId, policy.refund_amount, refundId, cleanReason);

    const rawRefundStatus = String(refundResult.refund_status || '').toUpperCase();
    const isCompleted = Boolean(refundResult.success) && (rawRefundStatus === 'SUCCESS' || rawRefundStatus === 'COMPLETED');
    const finalRefundStatus = !refundResult.success
      ? CANCELLATION_STATUS.REFUND_FAILED
      : (isCompleted ? CANCELLATION_STATUS.REFUND_COMPLETED : CANCELLATION_STATUS.REFUND_PROCESSING);
    const finalPaymentStatus = !refundResult.success
      ? 'REFUND_FAILED'
      : (isCompleted ? 'REFUND_COMPLETED' : 'REFUND_IN_PROGRESS');
    const orderRefundStatus = !refundResult.success
      ? 'FAILED'
      : (isCompleted ? 'COMPLETED' : 'IN_PROGRESS');

    const txRecord = await withTransaction(async (txQuery) => {
      const refTxRes = await txQuery(
        `INSERT INTO order_refund_transactions (
           order_id, refund_id, cf_refund_id, payment_method,
           prepaid_amount, commission_deducted, refund_amount,
           within_free_window, elapsed_seconds, refund_status,
           failure_reason, initiated_by, gateway_response, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         RETURNING *`,
        [
          String(orderId),
          refundResult.refund_id || refundId,
          refundResult.cf_refund_id || null,
          policy.payment_method,
          policy.prepaid_amount,
          policy.commission_deducted,
          policy.refund_amount,
          policy.within_free_window,
          policy.elapsed_seconds,
          finalRefundStatus,
          refundResult.success ? null : (refundResult.error || 'Cashfree refund failed'),
          actor,
          JSON.stringify(refundResult)
        ]
      );

      await txQuery(
        `UPDATE orders
         SET payment_status = ?,
             cancellation_status = ?,
             refund_id = COALESCE(?, refund_id),
             refund_amount = ?,
             refund_status = ?,
             refunded_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE refunded_at END
         WHERE order_id = ?`,
        [
          finalPaymentStatus,
          finalRefundStatus,
          refundResult.refund_id || null,
          policy.refund_amount,
          orderRefundStatus,
          Boolean(refundResult.success),
          String(orderId)
        ]
      );

      await txQuery(
        `UPDATE payments
         SET payment_status = ?,
             refund_id = COALESCE(?, refund_id),
             refund_amount = ?,
             refunded_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE refunded_at END
         WHERE order_id = ? OR cashfree_order_id = ?`,
        [finalPaymentStatus, refundResult.refund_id || null, policy.refund_amount, Boolean(refundResult.success), String(orderId), String(cfOrderId)]
      ).catch(() => {});

      // Update commission ledger without ever deducting commission twice
      if (refundResult.success) {
        if (policy.within_free_window) {
          await commissionService.handleOrderRefundOrDispute(orderId, {
            refundAmount: policy.refund_amount,
            isFullRefund: true,
            reason: 'Prepaid cancellation within 10-second free window',
            txQuery
          }).catch(() => {});
        } else {
          // After 10 seconds: retain 5% platform commission; reverse merchant payable
          await txQuery(
            `UPDATE order_commission_ledger
             SET settlement_status = 'COMMISSION_RETAINED_ON_CANCEL',
                 payout_eligible = FALSE,
                 refunded_amount = ?,
                 platform_commission_amount = ?,
                 merchant_payable_amount = 0.00,
                 eligibility_reason = 'Prepaid order cancelled after 10s; 5% platform commission retained and remainder refunded to customer.',
                 updated_at = CURRENT_TIMESTAMP
             WHERE order_id = ?`,
            [policy.refund_amount, policy.commission_deducted, String(orderId)]
          ).catch(() => {});
          await txQuery(
            `UPDATE orders
             SET platform_commission_amount = ?,
                 merchant_payable_amount = 0.00
             WHERE order_id = ?`,
            [policy.commission_deducted, String(orderId)]
          ).catch(() => {});
        }
      }

      return refTxRes.rows?.[0] || null;
    });

    return {
      success: Boolean(refundResult.success),
      order,
      policy,
      cancellation_status: finalRefundStatus,
      refund: {
        refund_initiated: Boolean(refundResult.success),
        refund_id: refundResult.refund_id || refundId,
        cf_refund_id: refundResult.cf_refund_id || null,
        prepaid_amount: policy.prepaid_amount,
        commission_deducted: policy.commission_deducted,
        refund_amount: policy.refund_amount,
        within_free_window: policy.within_free_window,
        elapsed_seconds: policy.elapsed_seconds,
        refund_status: orderRefundStatus,
        cancellation_status: finalRefundStatus,
        is_refund_in_progress: finalRefundStatus === CANCELLATION_STATUS.REFUND_PROCESSING,
        error: refundResult.success ? null : (refundResult.error || 'Refund failed')
      },
      refund_transaction: txRecord
    };
  }
}

const cancellationService = new CancellationService();

module.exports = {
  CancellationService,
  cancellationService,
  CANCELLATION_STATUS,
  PREPAID_FREE_WINDOW_SECONDS,
  COD_CHARGE_PERCENTAGE,
  COD_MILESTONE_STAGES
};
