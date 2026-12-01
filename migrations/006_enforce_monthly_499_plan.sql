-- Migration 006: Enforce ₹499/month as the single active monthly plan,
-- keep legacy ANNUAL_5999 inactive without deleting historical records,
-- fix legacy column defaults (5999.00 -> 499.00),
-- and repair unassociated test subscription rows created with stale 5999.00 defaults.

-- 1. Ensure the active Monthly Merchant Plan is ₹499.00 / 30 days / MONTHLY
UPDATE plans
SET name = 'Monthly Merchant Plan',
    description = '1 Month InPinch Storefront Visibility & Resident Ordering',
    price = 499.00,
    duration_days = 30,
    billing_cycle = 'MONTHLY',
    billing_interval = 'MONTHLY',
    is_active = TRUE,
    sort_order = 1
WHERE plan_code = 'MONTHLY_TEST_2';

-- Insert MONTHLY_TEST_2 if somehow missing on a fresh database
INSERT INTO plans (
    plan_code, name, description, price, duration_days,
    billing_cycle, billing_interval, features, is_active, sort_order
)
SELECT
    'MONTHLY_TEST_2',
    'Monthly Merchant Plan',
    '1 Month InPinch Storefront Visibility & Resident Ordering',
    499.00,
    30,
    'MONTHLY',
    'MONTHLY',
    '["Storefront visible on InPinch user portal", "Customers can view and buy products", "Vendor panel dashboard access", "Real-time order notifications", "Priority merchant support"]'::jsonb,
    TRUE,
    1
WHERE NOT EXISTS (
    SELECT 1 FROM plans WHERE plan_code = 'MONTHLY_TEST_2'
);

-- 2. Keep legacy plans (including ANNUAL_5999) inactive and fix ANNUAL_5999 billing_interval metadata
UPDATE plans
SET is_active = FALSE,
    billing_interval = 'YEARLY'
WHERE plan_code = 'ANNUAL_5999';

UPDATE plans
SET is_active = FALSE
WHERE plan_code <> 'MONTHLY_TEST_2' AND is_active = TRUE;

-- 3. Update PostgreSQL column defaults so future inserts never inherit stale 5999.00 / Annual defaults
ALTER TABLE plans ALTER COLUMN price SET DEFAULT 499.00;
ALTER TABLE plans ALTER COLUMN duration_days SET DEFAULT 30;
ALTER TABLE plans ALTER COLUMN billing_cycle SET DEFAULT 'MONTHLY';
ALTER TABLE plans ALTER COLUMN billing_interval SET DEFAULT 'MONTHLY';

ALTER TABLE subscriptions ALTER COLUMN plan_name SET DEFAULT 'Monthly Merchant Plan';
ALTER TABLE subscriptions ALTER COLUMN original_price SET DEFAULT 499.00;
ALTER TABLE subscriptions ALTER COLUMN final_price SET DEFAULT 499.00;
ALTER TABLE subscriptions ALTER COLUMN billing_interval SET DEFAULT 'MONTHLY';

-- 4. Repair unassociated monthly test subscriptions that inherited PostgreSQL's 5999.00 default
--    Strictly excludes any row tied to an actual payment or Cashfree/TXN order or explicit plan_id.
UPDATE subscriptions s
SET plan_id = p.plan_id,
    plan_name = p.name,
    original_price = p.price,
    discount_amount = 0.00,
    final_price = p.price,
    billing_interval = 'MONTHLY',
    updated_at = CURRENT_TIMESTAMP
FROM plans p
WHERE p.plan_code = 'MONTHLY_TEST_2'
  AND s.plan_id IS NULL
  AND s.transaction_id IS NULL
  AND s.cashfree_order_id IS NULL
  AND s.cashfree_payment_id IS NULL
  AND s.coupon_code IS NULL
  AND s.plan_name = 'Annual Merchant Plan'
  AND s.original_price = 5999.00
  AND s.final_price = 5999.00
  AND UPPER(COALESCE(s.billing_interval, 'MONTHLY')) = 'MONTHLY'
  AND (s.end_date - s.start_date) <= 35
  AND NOT EXISTS (
    SELECT 1 FROM payments pay WHERE pay.vendor_id = s.vendor_id AND pay.amount = 5999.00
  );
