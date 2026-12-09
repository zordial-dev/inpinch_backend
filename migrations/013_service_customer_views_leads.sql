-- Migration 013: Service Merchant Customer Profile Views, Lead Management & Customer Consent
-- Idempotent and non-destructive.

-- 1. Plan-level entitlement flag for Customer Profile Views / Service Leads (default FALSE: never silently enabled)
ALTER TABLE plans ADD COLUMN IF NOT EXISTS can_view_customer_leads BOOLEAN DEFAULT FALSE;

-- 2. Customer opt-in contact sharing consent on users (default FALSE: privacy-by-default)
ALTER TABLE users ADD COLUMN IF NOT EXISTS contact_sharing_consent BOOLEAN DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS contact_sharing_consent_updated_at TIMESTAMP;

-- 3. Customer Profile & Service View Tracking Ledger
CREATE TABLE IF NOT EXISTS customer_profile_views (
    view_id BIGSERIAL PRIMARY KEY,
    vendor_id BIGINT NOT NULL REFERENCES vendors(vendor_id) ON DELETE CASCADE,
    user_id VARCHAR(100) NOT NULL,
    service_id BIGINT REFERENCES services(service_id) ON DELETE SET NULL,
    view_type VARCHAR(20) NOT NULL CHECK (view_type IN ('STORE_PROFILE', 'SERVICE_VIEW')),
    source_platform VARCHAR(50),
    viewed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    notified BOOLEAN DEFAULT FALSE,
    notified_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_cpv_vendor_viewed_at
    ON customer_profile_views (vendor_id, viewed_at DESC);

CREATE INDEX IF NOT EXISTS idx_cpv_dedup_lookup
    ON customer_profile_views (vendor_id, user_id, view_type, COALESCE(service_id, 0), viewed_at DESC);
