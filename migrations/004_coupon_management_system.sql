-- Migration 004: Complete Coupon Management System for Customer Checkout & Subscriptions
-- Safe, idempotent, non-destructive PostgreSQL schema migration.

-- 1. Extend coupons table with minimum order, max discount cap, per-user limits, active toggle & scope
ALTER TABLE coupons ALTER COLUMN coupon_code TYPE VARCHAR(50);
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS min_order_amount DECIMAL(10,2) DEFAULT 0.00;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS max_discount DECIMAL(10,2) DEFAULT NULL;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS per_user_limit INT DEFAULT 1;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS applicable_to VARCHAR(30) DEFAULT 'ALL';
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS description TEXT DEFAULT '';
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS created_by VARCHAR(100) DEFAULT 'super_admin';
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;

-- Ensure case-insensitive uniqueness on normalized coupon codes
CREATE UNIQUE INDEX IF NOT EXISTS idx_coupons_code_upper_unique ON coupons (UPPER(TRIM(coupon_code)));
CREATE INDEX IF NOT EXISTS idx_coupons_is_active ON coupons (is_active);
CREATE INDEX IF NOT EXISTS idx_coupons_applicable_to ON coupons (UPPER(applicable_to));

-- Scope seeded subscription-only campaigns cleanly without touching their usage/status
UPDATE coupons
SET applicable_to = 'SUBSCRIPTION'
WHERE UPPER(coupon_code) IN ('DIWALI300', 'DIWALIFEST')
  AND (applicable_to IS NULL OR applicable_to = 'ALL');

-- 2. Extend coupon_redemptions table to track both Customer Order redemptions and Vendor Subscription redemptions
ALTER TABLE coupon_redemptions ALTER COLUMN vendor_id DROP NOT NULL;
ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS coupon_id BIGINT REFERENCES coupons(id) ON DELETE CASCADE;
ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS user_id VARCHAR(100);
ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS customer_phone VARCHAR(50);
ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS order_id VARCHAR(100) REFERENCES orders(order_id) ON DELETE SET NULL;
ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS original_amount DECIMAL(10,2);
ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS final_amount DECIMAL(10,2);
ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS redemption_type VARCHAR(30) DEFAULT 'SUBSCRIPTION';
ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS status VARCHAR(30) DEFAULT 'APPLIED';

-- Replace vendor-wide unique constraint with scoped partial unique indexes
ALTER TABLE coupon_redemptions DROP CONSTRAINT IF EXISTS uq_coupon_vendor;
CREATE UNIQUE INDEX IF NOT EXISTS uq_coupon_vendor_subscription
  ON coupon_redemptions (coupon_code, vendor_id)
  WHERE order_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_coupon_order_redemption
  ON coupon_redemptions (coupon_code, order_id)
  WHERE order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon_id ON coupon_redemptions (coupon_id);
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_user_id ON coupon_redemptions (UPPER(coupon_code), user_id);
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_phone ON coupon_redemptions (UPPER(coupon_code), customer_phone);
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_order_id ON coupon_redemptions (order_id);

-- Backfill coupon_id on any existing redemption rows where null
UPDATE coupon_redemptions cr
SET coupon_id = c.id
FROM coupons c
WHERE cr.coupon_id IS NULL
  AND UPPER(TRIM(cr.coupon_code)) = UPPER(TRIM(c.coupon_code));

-- 3. Extend orders table to record coupon and breakdown amounts
ALTER TABLE orders ADD COLUMN IF NOT EXISTS subtotal_amount DECIMAL(10,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_charge DECIMAL(10,2) DEFAULT 0.00;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_id BIGINT REFERENCES coupons(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_code VARCHAR(50);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_amount DECIMAL(10,2) DEFAULT 0.00;
CREATE INDEX IF NOT EXISTS idx_orders_coupon_code ON orders (UPPER(coupon_code));
