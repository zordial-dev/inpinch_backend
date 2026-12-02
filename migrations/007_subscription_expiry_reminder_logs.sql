-- Migration 007: WhatsApp Subscription Expiry Reminder Audit & Delivery Logs
-- Tracks manual Super Admin WhatsApp reminders with masked recipient numbers,
-- Meta message IDs, delivery status, failure reasons, duplicate prevention, and retry history.

CREATE TABLE IF NOT EXISTS subscription_reminder_logs (
    id BIGSERIAL PRIMARY KEY,
    subscription_id BIGINT NOT NULL REFERENCES subscriptions(subscription_id) ON DELETE CASCADE,
    vendor_id BIGINT NOT NULL REFERENCES vendors(vendor_id) ON DELETE CASCADE,
    masked_whatsapp_number VARCHAR(30) NOT NULL,
    template_name VARCHAR(100) NOT NULL,
    template_language VARCHAR(20) NOT NULL DEFAULT 'en_US',
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED')),
    meta_message_id VARCHAR(255),
    delivery_status VARCHAR(50),
    http_status INT,
    failure_reason TEXT,
    initiated_by_admin_id VARCHAR(100),
    initiated_by_admin_email VARCHAR(255),
    subscription_end_date DATE,
    request_idempotency_key VARCHAR(150),
    sent_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sub_reminder_logs_sub_created
    ON subscription_reminder_logs (subscription_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sub_reminder_logs_vendor
    ON subscription_reminder_logs (vendor_id);

CREATE INDEX IF NOT EXISTS idx_sub_reminder_logs_meta_msg_id
    ON subscription_reminder_logs (meta_message_id)
    WHERE meta_message_id IS NOT NULL;
