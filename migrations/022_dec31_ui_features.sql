-- Migration 022: 31st December UI Changes
-- 1. Add banner_image and owner_photo to vendors
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS banner_image TEXT;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS owner_photo TEXT;

-- 2. Customer Favorites table (products, services, stores)
CREATE TABLE IF NOT EXISTS user_favorites (
  favorite_id BIGSERIAL PRIMARY KEY,
  user_id VARCHAR(100) NOT NULL,
  item_type VARCHAR(20) NOT NULL CHECK (item_type IN ('product', 'service', 'store')),
  target_id VARCHAR(100) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (user_id, item_type, target_id)
);

CREATE INDEX IF NOT EXISTS idx_user_favorites_user_id ON user_favorites (user_id, created_at DESC);

-- 3. Customer Recently Viewed table (products, services, stores)
CREATE TABLE IF NOT EXISTS user_recently_viewed (
  view_id BIGSERIAL PRIMARY KEY,
  user_id VARCHAR(100) NOT NULL,
  item_type VARCHAR(20) NOT NULL CHECK (item_type IN ('product', 'service', 'store')),
  target_id VARCHAR(100) NOT NULL,
  viewed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (user_id, item_type, target_id)
);

CREATE INDEX IF NOT EXISTS idx_user_recently_viewed_user_id ON user_recently_viewed (user_id, viewed_at DESC);
