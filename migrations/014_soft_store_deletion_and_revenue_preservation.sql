-- Migration 014: Soft Store Deletion & Subscription Revenue Preservation
-- Idempotent and non-destructive.

-- 1. Add deleted_at timestamp to vendors (reuses existing vendors.status = 'DELETED')
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_vendors_status_deleted ON vendors (status, deleted_at);

-- 2. Harden financial & subscription foreign keys from ON DELETE CASCADE to ON DELETE RESTRICT
--    so historical subscriptions, payments, orders, and reminder logs can never be cascade-deleted.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'subscriptions_vendor_id_fkey'
  ) THEN
    ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_vendor_id_fkey;
    ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_vendor_id_fkey
      FOREIGN KEY (vendor_id) REFERENCES vendors(vendor_id) ON DELETE RESTRICT;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'payments_vendor_id_fkey'
  ) THEN
    ALTER TABLE payments DROP CONSTRAINT payments_vendor_id_fkey;
    ALTER TABLE payments ADD CONSTRAINT payments_vendor_id_fkey
      FOREIGN KEY (vendor_id) REFERENCES vendors(vendor_id) ON DELETE RESTRICT;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_vendor_id_fkey'
  ) THEN
    ALTER TABLE orders DROP CONSTRAINT orders_vendor_id_fkey;
    ALTER TABLE orders ADD CONSTRAINT orders_vendor_id_fkey
      FOREIGN KEY (vendor_id) REFERENCES vendors(vendor_id) ON DELETE RESTRICT;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'subscription_reminder_logs_vendor_id_fkey'
  ) THEN
    ALTER TABLE subscription_reminder_logs DROP CONSTRAINT subscription_reminder_logs_vendor_id_fkey;
    ALTER TABLE subscription_reminder_logs ADD CONSTRAINT subscription_reminder_logs_vendor_id_fkey
      FOREIGN KEY (vendor_id) REFERENCES vendors(vendor_id) ON DELETE RESTRICT;
  END IF;
END $$;
