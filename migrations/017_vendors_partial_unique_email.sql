-- Migration 017: Replace global vendors_email_key with partial unique index for non-deleted vendors
-- Allows a soft-deleted vendor's email to be used when registering a new vendor account
-- while preserving the deleted vendor record and email for Admin history.
ALTER TABLE vendors DROP CONSTRAINT IF EXISTS vendors_email_key;
DROP INDEX IF EXISTS vendors_email_key;
CREATE UNIQUE INDEX IF NOT EXISTS vendors_email_active_key
  ON vendors (email)
  WHERE deleted_at IS NULL AND UPPER(COALESCE(status, '')) != 'DELETED';
