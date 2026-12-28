-- Migration 018: Deduplicate societies & locations and enforce uniqueness on normalized (name, city, pincode)

-- 1. Re-point any vendors/users referencing duplicate society rows to the canonical (lowest/active) society_id
WITH ranked_societies AS (
  SELECT
    society_id,
    FIRST_VALUE(society_id) OVER (
      PARTITION BY
        LOWER(TRIM(REGEXP_REPLACE(society_name, '\s+', ' ', 'g'))),
        LOWER(TRIM(COALESCE(city, ''))),
        TRIM(COALESCE(pincode, ''))
      ORDER BY
        CASE WHEN LOWER(COALESCE(status, '')) = 'active' THEN 0 ELSE 1 END,
        society_id ASC
    ) AS canonical_id
  FROM societies
)
UPDATE vendors v
SET society_id = rs.canonical_id
FROM ranked_societies rs
WHERE v.society_id = rs.society_id
  AND rs.society_id <> rs.canonical_id;

WITH ranked_societies AS (
  SELECT
    society_id,
    FIRST_VALUE(society_id) OVER (
      PARTITION BY
        LOWER(TRIM(REGEXP_REPLACE(society_name, '\s+', ' ', 'g'))),
        LOWER(TRIM(COALESCE(city, ''))),
        TRIM(COALESCE(pincode, ''))
      ORDER BY
        CASE WHEN LOWER(COALESCE(status, '')) = 'active' THEN 0 ELSE 1 END,
        society_id ASC
    ) AS canonical_id
  FROM societies
)
UPDATE users u
SET society_id = rs.canonical_id
FROM ranked_societies rs
WHERE u.society_id = rs.society_id
  AND rs.society_id <> rs.canonical_id;

-- 2. Delete duplicate society rows
WITH ranked_societies AS (
  SELECT
    society_id,
    ROW_NUMBER() OVER (
      PARTITION BY
        LOWER(TRIM(REGEXP_REPLACE(society_name, '\s+', ' ', 'g'))),
        LOWER(TRIM(COALESCE(city, ''))),
        TRIM(COALESCE(pincode, ''))
      ORDER BY
        CASE WHEN LOWER(COALESCE(status, '')) = 'active' THEN 0 ELSE 1 END,
        society_id ASC
    ) AS rn
  FROM societies
)
DELETE FROM societies s
USING ranked_societies rs
WHERE s.society_id = rs.society_id
  AND rs.rn > 1;

-- 3. Re-point any vendors referencing duplicate location rows and delete duplicate locations
WITH ranked_locations AS (
  SELECT
    location_id,
    FIRST_VALUE(location_id) OVER (
      PARTITION BY
        LOWER(TRIM(REGEXP_REPLACE(area, '\s+', ' ', 'g'))),
        LOWER(TRIM(COALESCE(city, ''))),
        TRIM(COALESCE(pincode, ''))
      ORDER BY location_id ASC
    ) AS canonical_id
  FROM locations
)
UPDATE vendors v
SET location_id = rl.canonical_id
FROM ranked_locations rl
WHERE v.location_id = rl.location_id
  AND rl.location_id <> rl.canonical_id;

WITH ranked_locations AS (
  SELECT
    location_id,
    ROW_NUMBER() OVER (
      PARTITION BY
        LOWER(TRIM(REGEXP_REPLACE(area, '\s+', ' ', 'g'))),
        LOWER(TRIM(COALESCE(city, ''))),
        TRIM(COALESCE(pincode, ''))
      ORDER BY location_id ASC
    ) AS rn
  FROM locations
)
DELETE FROM locations l
USING ranked_locations rl
WHERE l.location_id = rl.location_id
  AND rl.rn > 1;

-- 4. Enforce uniqueness on normalized (name/area, city, pincode)
CREATE UNIQUE INDEX IF NOT EXISTS idx_societies_unique_norm_name_city_pin
ON societies (
  LOWER(TRIM(society_name)),
  LOWER(TRIM(COALESCE(city, ''))),
  TRIM(COALESCE(pincode, ''))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_locations_unique_norm_area_city_pin
ON locations (
  LOWER(TRIM(area)),
  LOWER(TRIM(COALESCE(city, ''))),
  TRIM(COALESCE(pincode, ''))
);
