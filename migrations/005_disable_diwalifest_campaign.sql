-- Migration 005: Disable Legacy DIWALIFEST Promotional Campaign
-- Safe, non-destructive update: preserves all historical coupons, coupon_redemptions,
-- subscriptions, orders, and payments records for auditing.

UPDATE coupons
SET is_active = FALSE,
    updated_at = CURRENT_TIMESTAMP
WHERE UPPER(TRIM(coupon_code)) = 'DIWALIFEST'
  AND COALESCE(is_active, TRUE) = TRUE;
