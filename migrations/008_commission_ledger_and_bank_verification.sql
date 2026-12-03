-- Migration 008: 5% Platform Commission Ledger & Mandatory Merchant Bank Verification
-- Non-destructive migration: preserves all historical orders, payments, and merchants.

-- 1. Configurable platform commission & fee rates on platform_config
ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS platform_commission_rate DECIMAL(5,2) DEFAULT 5.00;
ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS commission_gst_rate DECIMAL(5,2) DEFAULT 0.00;
ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS cashfree_fee_rate DECIMAL(5,2) DEFAULT 0.00;

UPDATE platform_config
SET platform_commission_rate = COALESCE(platform_commission_rate, 5.00),
    commission_gst_rate = COALESCE(commission_gst_rate, 0.00),
    cashfree_fee_rate = COALESCE(cashfree_fee_rate, 0.00);

-- 2. Merchant bank verification & payout status columns on vendors
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS bank_verification_status VARCHAR(30) DEFAULT 'NOT_PROVIDED';
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS payout_status VARCHAR(40) DEFAULT 'BANK_DETAILS_REQUIRED';
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS bank_verified_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS cashfree_vendor_id VARCHAR(120);
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS bank_details_updated_at TIMESTAMP WITH TIME ZONE;

-- Safe backfill for existing merchants without deleting or suspending any merchant
UPDATE vendors
SET bank_verification_status = CASE
      WHEN account_number ~ '^[0-9]{9,18}$' AND UPPER(TRIM(COALESCE(ifsc_code, ''))) ~ '^[A-Z]{4}0[A-Z0-9]{6}$'
        THEN CASE WHEN bank_verification_status IN ('VERIFIED', 'FAILED') THEN bank_verification_status ELSE 'PENDING_VERIFICATION' END
      ELSE 'NOT_PROVIDED'
    END,
    payout_status = CASE
      WHEN account_number ~ '^[0-9]{9,18}$' AND UPPER(TRIM(COALESCE(ifsc_code, ''))) ~ '^[A-Z]{4}0[A-Z0-9]{6}$'
        THEN CASE WHEN bank_verification_status = 'VERIFIED' THEN 'ELIGIBLE' WHEN bank_verification_status = 'FAILED' THEN 'ON_HOLD' ELSE 'PENDING_VERIFICATION' END
      ELSE 'BANK_DETAILS_REQUIRED'
    END
WHERE bank_verification_status IS NULL
   OR payout_status IS NULL
   OR bank_verification_status = 'NOT_PROVIDED';

-- 3. Financial breakdown columns on orders (nullable/defaulted so historical orders remain untouched)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS product_gst_amount DECIMAL(10,2) DEFAULT 0.00;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS platform_commission_rate DECIMAL(5,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS platform_commission_amount DECIMAL(10,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS commission_gst_rate DECIMAL(5,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS commission_gst_amount DECIMAL(10,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cashfree_fee_amount DECIMAL(10,2) DEFAULT 0.00;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS other_deductions_amount DECIMAL(10,2) DEFAULT 0.00;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS merchant_payable_amount DECIMAL(10,2);

-- 4. Auditable Order Commission Ledger (prevents duplicate calculations via UNIQUE order_id)
CREATE TABLE IF NOT EXISTS order_commission_ledger (
    id BIGSERIAL PRIMARY KEY,
    order_id VARCHAR(100) NOT NULL UNIQUE REFERENCES orders(order_id) ON DELETE CASCADE,
    vendor_id BIGINT REFERENCES vendors(vendor_id) ON DELETE SET NULL,
    payment_method VARCHAR(50) NOT NULL DEFAULT 'COD',
    order_subtotal DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    product_gst_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    delivery_charge DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    commissionable_base_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    customer_paid_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    platform_commission_rate DECIMAL(5,2) NOT NULL DEFAULT 5.00,
    platform_commission_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    commission_gst_rate DECIMAL(5,2) NOT NULL DEFAULT 0.00,
    commission_gst_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    cashfree_fee_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    other_deductions_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    merchant_payable_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    settlement_status VARCHAR(40) NOT NULL DEFAULT 'PENDING_ELIGIBILITY',
    cashfree_settlement_id VARCHAR(120),
    payout_eligible BOOLEAN NOT NULL DEFAULT FALSE,
    eligibility_reason TEXT,
    refunded_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    disputed_at TIMESTAMP WITH TIME ZONE,
    calculated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    reversed_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_order_commission_ledger_vendor ON order_commission_ledger (vendor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_commission_ledger_status ON order_commission_ledger (settlement_status);
