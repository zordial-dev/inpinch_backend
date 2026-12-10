-- Migration 015: Enable Customer Profile Views / Service Leads on the Growth plan (₹499/month)
-- Keeps Basic (₹399/month) as can_view_customer_leads = FALSE.

UPDATE plans
SET can_view_customer_leads = TRUE
WHERE plan_code = 'MONTHLY_TEST_2' OR plan_id = 221;
