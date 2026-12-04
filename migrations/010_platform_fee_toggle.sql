-- Migration 010: Configuration toggle to enable/disable platform fee without losing the 5% rate
ALTER TABLE platform_config
  ADD COLUMN IF NOT EXISTS platform_fee_enabled BOOLEAN NOT NULL DEFAULT FALSE;
