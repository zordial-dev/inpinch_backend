-- Migration 011: Add missing business categories from the 40-category expansion list
-- Idempotent: preserves all existing category IDs, slugs, names, and parent/child relationships.
-- Existing exact/equivalent categories preserved without duplication:
--   1. AC Service -> AC Cleaning & Repair (ac-repair)
--   3. Body Massage Centers -> Spa & Massage Centers (spa-massage)
--   4. Beauty Spa -> Beauty & Personal Care (beauty-spa)
--   5. Car Hire -> Taxi & Car Rentals (taxi-car-rental)
--   7. Chartered Accountant -> Chartered Accountants (CA) (chartered-accountants)
--  12. Dermatologists -> Skincare & Dermatology (skincare)
--  13. Dentists -> Dental Care & RCT (dental-care)
--  14. Electricians -> Electrician & Wiring (electrician)
--  20. House keeping Services -> Housekeeping & Deep Cleaning (deep-cleaning)
--  25. Lawyers -> Advocates & Legal Advisors (advocates-legal)
--  33. Packers & Movers -> Packers & Movers (packers-movers) [exact match]
--  38. Coaching -> Education & Coaching (education) / Competitive Exams Coaching (exam-coaching)
--  40. Home Services -> Home Services & Repairs (repair-services)

INSERT INTO categories (name, slug, type, parent_id, icon_url, image_url, display_order, is_active)
VALUES
  ('Astrologers', 'astrologers', 'service', NULL, NULL, NULL, 13, TRUE),
  ('Caterers', 'caterers', 'service', NULL, NULL, NULL, 14, TRUE),
  ('Computer Training Institutes', 'computer-training-institutes', 'service', NULL, NULL, NULL, 15, TRUE),
  ('Courier Services', 'courier-services', 'service', NULL, NULL, NULL, 16, TRUE),
  ('Computer & Laptop Repair & Services', 'computer-laptop-repair-services', 'service', NULL, NULL, NULL, 17, TRUE),
  ('Car Repair & Services', 'car-repair-services', 'service', NULL, NULL, NULL, 18, TRUE),
  ('Event Organizer', 'event-organizer', 'service', NULL, NULL, NULL, 19, TRUE),
  ('Real Estate', 'real-estate', 'service', NULL, NULL, NULL, 20, TRUE),
  ('Fabricators', 'fabricators', 'service', NULL, NULL, NULL, 21, TRUE),
  ('Furniture Repair Services', 'furniture-repair-services', 'service', NULL, NULL, NULL, 22, TRUE),
  ('Hospitals', 'hospitals', 'service', NULL, NULL, NULL, 23, TRUE),
  ('Hobbies', 'hobbies', 'all', NULL, NULL, NULL, 24, TRUE),
  ('Interior Designers', 'interior-designers', 'service', NULL, NULL, NULL, 25, TRUE),
  ('Internet Website Designers', 'internet-website-designers', 'service', NULL, NULL, NULL, 26, TRUE),
  ('Jewellery Showrooms', 'jewellery-showrooms', 'product', NULL, NULL, NULL, 27, TRUE),
  ('Transporters', 'transporters', 'service', NULL, NULL, NULL, 28, TRUE),
  ('Photographers', 'photographers', 'service', NULL, NULL, NULL, 29, TRUE),
  ('Nursing Services', 'nursing-services', 'service', NULL, NULL, NULL, 30, TRUE),
  ('Printing & Publishing Services', 'printing-publishing-services', 'service', NULL, NULL, NULL, 31, TRUE),
  ('Placement Services', 'placement-services', 'service', NULL, NULL, NULL, 32, TRUE),
  ('Pest Control Services', 'pest-control-services', 'service', NULL, NULL, NULL, 33, TRUE),
  ('Painting Contractors', 'painting-contractors', 'service', NULL, NULL, NULL, 34, TRUE),
  ('Scrap Dealers', 'scrap-dealers', 'all', NULL, NULL, NULL, 35, TRUE),
  ('Scrap Buyers', 'scrap-buyers', 'all', NULL, NULL, NULL, 36, TRUE),
  ('Registration Consultants', 'registration-consultants', 'service', NULL, NULL, NULL, 37, TRUE),
  ('Security System', 'security-system', 'all', NULL, NULL, NULL, 38, TRUE),
  ('Vocational training', 'vocational-training', 'service', NULL, NULL, NULL, 39, TRUE)
ON CONFLICT (slug) DO NOTHING;
