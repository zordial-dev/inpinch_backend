-- Migration 023: 6th January Merchant Registration Flow & Enquiry WhatsApp Tracking
-- Safe, idempotent migration preserving all existing merchants, passwords, and historical records.

-- 1. Make email and password nullable for OTP-based passwordless merchant registration
ALTER TABLE vendors ALTER COLUMN email DROP NOT NULL;
ALTER TABLE vendors ALTER COLUMN password DROP NOT NULL;

-- 2. Replace active email unique index to allow NULL/empty email while preserving uniqueness for non-empty emails
DROP INDEX IF EXISTS vendors_email_active_key;
CREATE UNIQUE INDEX IF NOT EXISTS vendors_email_active_key
  ON vendors (LOWER(TRIM(email)))
  WHERE email IS NOT NULL
    AND TRIM(email) != ''
    AND deleted_at IS NULL
    AND UPPER(COALESCE(status, '')) != 'DELETED';

-- 3. Profile completion, owner contact, and business-type selection tracking
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS owner_phone VARCHAR(20);
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS profile_completed BOOLEAN DEFAULT TRUE;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS business_type_selected BOOLEAN DEFAULT TRUE;

-- 4. Idempotent WhatsApp enquiry notification tracking
ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS customer_whatsapp_notified BOOLEAN DEFAULT FALSE;
ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS customer_whatsapp_notified_at TIMESTAMP;
ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS merchant_whatsapp_notified BOOLEAN DEFAULT FALSE;
ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS merchant_whatsapp_notified_at TIMESTAMP;
