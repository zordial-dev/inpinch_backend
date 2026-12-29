-- Migration 020: Jaipur Area Master metadata on locations & Area-to-Society relationship

ALTER TABLE locations ADD COLUMN IF NOT EXISTS normalized_area VARCHAR(255);
ALTER TABLE locations ADD COLUMN IF NOT EXISTS country VARCHAR(100) DEFAULT 'India';
ALTER TABLE locations ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;
ALTER TABLE locations ADD COLUMN IF NOT EXISTS source_reference TEXT;
ALTER TABLE locations ADD COLUMN IF NOT EXISTS verification_status VARCHAR(30) DEFAULT 'verified';
ALTER TABLE locations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;

UPDATE locations
SET normalized_area = LOWER(TRIM(REGEXP_REPLACE(area, '\s+', ' ', 'g'))),
    country = COALESCE(NULLIF(TRIM(country), ''), 'India'),
    is_active = COALESCE(is_active, TRUE),
    verification_status = COALESCE(NULLIF(TRIM(verification_status), ''), 'verified'),
    updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)
WHERE normalized_area IS NULL OR TRIM(normalized_area) = '';

ALTER TABLE societies ADD COLUMN IF NOT EXISTS location_id BIGINT REFERENCES locations(location_id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_locations_city ON locations (LOWER(TRIM(COALESCE(city, ''))));
CREATE INDEX IF NOT EXISTS idx_locations_normalized_area ON locations (normalized_area);
CREATE INDEX IF NOT EXISTS idx_societies_location_id ON societies (location_id);
