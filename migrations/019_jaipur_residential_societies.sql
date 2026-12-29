-- Migration 019: Extend societies table for verified residential directory metadata & Jaipur societies

ALTER TABLE societies ADD COLUMN IF NOT EXISTS normalized_name VARCHAR(255);
ALTER TABLE societies ADD COLUMN IF NOT EXISTS country VARCHAR(100) DEFAULT 'India';
ALTER TABLE societies ADD COLUMN IF NOT EXISTS source_reference TEXT;
ALTER TABLE societies ADD COLUMN IF NOT EXISTS verification_status VARCHAR(30) DEFAULT 'verified';
ALTER TABLE societies ADD COLUMN IF NOT EXISTS aliases TEXT[] DEFAULT '{}';
ALTER TABLE societies ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;

-- Backfill normalized_name and country on existing rows without touching customer/merchant data
UPDATE societies
SET normalized_name = LOWER(TRIM(REGEXP_REPLACE(society_name, '\s+', ' ', 'g'))),
    country = COALESCE(NULLIF(TRIM(country), ''), 'India'),
    verification_status = COALESCE(NULLIF(TRIM(verification_status), ''), 'verified'),
    updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)
WHERE normalized_name IS NULL OR TRIM(normalized_name) = '';

-- Supporting indexes for city, locality, verification_status, and normalized_name filtering
CREATE INDEX IF NOT EXISTS idx_societies_city ON societies (LOWER(TRIM(COALESCE(city, ''))));
CREATE INDEX IF NOT EXISTS idx_societies_locality ON societies (LOWER(TRIM(COALESCE(location, ''))));
CREATE INDEX IF NOT EXISTS idx_societies_verification_status ON societies (LOWER(TRIM(COALESCE(verification_status, ''))));
CREATE INDEX IF NOT EXISTS idx_societies_normalized_name ON societies (normalized_name);
