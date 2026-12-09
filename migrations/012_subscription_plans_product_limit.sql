-- Migration 012: Two-tier Monthly Subscription Plans (Basic ₹399 / 20 products & Growth ₹499 / >20 products)
-- Idempotent: preserves existing plan_id values, historical subscriptions, and payment records.

-- 1. Add configurable product limit entitlement columns to plans
ALTER TABLE plans ADD COLUMN IF NOT EXISTS max_products INT DEFAULT NULL;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS is_unlimited_products BOOLEAN DEFAULT FALSE;

-- 2. Configure existing ₹499/month plan (MONTHLY_TEST_2, plan_id=221) as Growth plan
UPDATE plans
SET name = 'Growth',
    description = '1 Month Growth Merchant Plan (More than 20 products / Unlimited catalog)',
    price = 499.00,
    duration_days = 30,
    billing_cycle = 'MONTHLY',
    billing_interval = 'MONTHLY',
    max_products = NULL,
    is_unlimited_products = TRUE,
    is_active = TRUE,
    sort_order = 2,
    features = '["Storefront visible on InPinch user portal", "Unlimited products (more than 20 products)", "Customers can view and buy products", "Vendor panel dashboard access", "Real-time order notifications", "Priority merchant support"]'::jsonb
WHERE plan_code = 'MONTHLY_TEST_2';

-- Ensure Growth plan exists on fresh databases
INSERT INTO plans (
    plan_code, name, description, price, duration_days,
    billing_cycle, billing_interval, max_products, is_unlimited_products,
    features, is_active, sort_order
)
SELECT
    'MONTHLY_TEST_2',
    'Growth',
    '1 Month Growth Merchant Plan (More than 20 products / Unlimited catalog)',
    499.00,
    30,
    'MONTHLY',
    'MONTHLY',
    NULL,
    TRUE,
    '["Storefront visible on InPinch user portal", "Unlimited products (more than 20 products)", "Customers can view and buy products", "Vendor panel dashboard access", "Real-time order notifications", "Priority merchant support"]'::jsonb,
    TRUE,
    2
WHERE NOT EXISTS (
    SELECT 1 FROM plans WHERE plan_code = 'MONTHLY_TEST_2'
);

-- 3. Seed Basic ₹399/month plan (maximum 20 products) idempotently
INSERT INTO plans (
    plan_code, name, description, price, duration_days,
    billing_cycle, billing_interval, max_products, is_unlimited_products,
    features, is_active, sort_order
)
SELECT
    'BASIC_399',
    'Basic',
    '1 Month Basic Merchant Plan (Maximum 20 products)',
    399.00,
    30,
    'MONTHLY',
    'MONTHLY',
    20,
    FALSE,
    '["Storefront visible on InPinch user portal", "Maximum 20 products in catalog", "Customers can view and buy products", "Vendor panel dashboard access", "Real-time order notifications"]'::jsonb,
    TRUE,
    1
WHERE NOT EXISTS (
    SELECT 1 FROM plans WHERE plan_code = 'BASIC_399'
);

-- Keep legacy ANNUAL_5999 inactive
UPDATE plans
SET is_active = FALSE,
    billing_interval = 'YEARLY'
WHERE plan_code = 'ANNUAL_5999';
