-- Migration 009: Order Cancellation, Refund History & COD Cancellation Charge Ledger
-- Safe and idempotent for existing production records.

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS cancellation_status VARCHAR(50),
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(30),
  ADD COLUMN IF NOT EXISTS cancel_reason TEXT,
  ADD COLUMN IF NOT EXISTS new_order_amount DECIMAL(12, 2),
  ADD COLUMN IF NOT EXISTS cancellation_charge_applied DECIMAL(12, 2) NOT NULL DEFAULT 0.00;

CREATE TABLE IF NOT EXISTS cancellation_charge_ledger (
  charge_id SERIAL PRIMARY KEY,
  customer_id VARCHAR(128) NOT NULL,
  customer_phone VARCHAR(30),
  original_order_id VARCHAR(100) NOT NULL UNIQUE,
  original_order_amount DECIMAL(12, 2) NOT NULL,
  cancellation_reason TEXT,
  cancellation_stage VARCHAR(50) NOT NULL,
  charge_percentage DECIMAL(5, 2) NOT NULL DEFAULT 50.00,
  charge_amount DECIMAL(12, 2) NOT NULL,
  status VARCHAR(50) NOT NULL DEFAULT 'CANCELLATION_CHARGE_PENDING',
  next_order_id VARCHAR(100),
  collected_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_cancel_charge_customer_status
  ON cancellation_charge_ledger (customer_id, status);

CREATE INDEX IF NOT EXISTS idx_cancel_charge_phone_status
  ON cancellation_charge_ledger (customer_phone, status);

CREATE INDEX IF NOT EXISTS idx_cancel_charge_next_order
  ON cancellation_charge_ledger (next_order_id);

CREATE TABLE IF NOT EXISTS order_refund_transactions (
  refund_tx_id SERIAL PRIMARY KEY,
  order_id VARCHAR(100) NOT NULL,
  refund_id VARCHAR(120) UNIQUE,
  cf_refund_id VARCHAR(120),
  payment_method VARCHAR(30) NOT NULL,
  prepaid_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
  commission_deducted DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
  refund_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
  within_free_window BOOLEAN NOT NULL DEFAULT FALSE,
  elapsed_seconds DECIMAL(10, 2),
  refund_status VARCHAR(50) NOT NULL DEFAULT 'REFUND_PENDING',
  failure_reason TEXT,
  initiated_by VARCHAR(50),
  gateway_response JSONB,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_refund_tx_order_id
  ON order_refund_transactions (order_id, created_at DESC);
