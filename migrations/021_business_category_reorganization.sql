-- Migration 021: Business Category Cleanup & Consolidation (InPinch)
-- Safe, idempotent migration:
--   - Preserves all existing category_id values and historical merchant/vendor references
--   - Never hard-deletes referenced categories
--   - Deactivates Hobbies, Scrap Buyers (consolidated into Scrap Dealers & Buyers), and Registration Consultants (mapped to Business Registration & IP)

-- 1. Deactivate removed / consolidated legacy categories
UPDATE categories SET is_active = FALSE WHERE slug IN ('hobbies', 'scrap-buyers', 'registration-consultants');

-- 2. Rename consolidated parent categories & standalone categories
UPDATE categories SET name = 'Healthcare', display_order = 3, is_active = TRUE WHERE slug = 'healthcare';
UPDATE categories SET name = 'Education & Training', display_order = 9, is_active = TRUE WHERE slug = 'education';
UPDATE categories SET name = 'Transportation & Travel', display_order = 13, is_active = TRUE WHERE slug = 'travel';
UPDATE categories SET name = 'Security & Surveillance', display_order = 18, is_active = TRUE WHERE slug = 'security-system';
UPDATE categories SET name = 'Scrap Dealers & Buyers', display_order = 21, is_active = TRUE WHERE slug = 'scrap-dealers';

-- 3. Create new parent categories if not present
INSERT INTO categories (name, slug, type, parent_id, display_order, is_active)
VALUES
  ('Home Improvement & Design', 'home-improvement-design', 'service', NULL, 5, TRUE),
  ('Logistics & Courier', 'logistics-courier', 'service', NULL, 14, TRUE),
  ('Events, Catering & Photography', 'events-catering-photography', 'service', NULL, 16, TRUE),
  ('Digital & Print Services', 'digital-print-services', 'service', NULL, 17, TRUE)
ON CONFLICT (slug) DO UPDATE SET
  name = EXCLUDED.name,
  type = EXCLUDED.type,
  parent_id = NULL,
  display_order = EXCLUDED.display_order,
  is_active = TRUE;

-- 4. Re-parent subcategories under their consolidated parents (preserving existing category_ids)
-- 4a. Healthcare: Hospitals, Nursing Services, Dermatologists (skincare)
UPDATE categories
SET parent_id = (SELECT category_id FROM categories WHERE slug = 'healthcare' LIMIT 1),
    is_active = TRUE
WHERE slug IN ('hospitals', 'nursing-services');

UPDATE categories
SET name = 'Dermatologists',
    parent_id = (SELECT category_id FROM categories WHERE slug = 'healthcare' LIMIT 1),
    is_active = TRUE
WHERE slug = 'skincare';

-- 4b. Home Services & Repairs: Pest Control, Furniture Repair, Fabricators
UPDATE categories
SET parent_id = (SELECT category_id FROM categories WHERE slug = 'repair-services' LIMIT 1),
    is_active = TRUE
WHERE slug IN ('pest-control-services', 'furniture-repair-services', 'fabricators');

-- 4c. Home Improvement & Design: Interior Designers, Painting Contractors
UPDATE categories
SET parent_id = (SELECT category_id FROM categories WHERE slug = 'home-improvement-design' LIMIT 1),
    is_active = TRUE
WHERE slug IN ('interior-designers', 'painting-contractors');

-- 4d. Electronics & Gadgets: Computer & Laptop Repair & Services
UPDATE categories
SET parent_id = (SELECT category_id FROM categories WHERE slug = 'electronics' LIMIT 1),
    is_active = TRUE
WHERE slug = 'computer-laptop-repair-services';

-- 4e. Education & Training: Computer Training Institutes, Vocational Training
UPDATE categories
SET parent_id = (SELECT category_id FROM categories WHERE slug = 'education' LIMIT 1),
    is_active = TRUE
WHERE slug = 'computer-training-institutes';

UPDATE categories
SET name = 'Vocational Training',
    parent_id = (SELECT category_id FROM categories WHERE slug = 'education' LIMIT 1),
    is_active = TRUE
WHERE slug = 'vocational-training';

-- 4f. Transportation & Travel: Transporters
UPDATE categories
SET parent_id = (SELECT category_id FROM categories WHERE slug = 'travel' LIMIT 1),
    is_active = TRUE
WHERE slug = 'transporters';

-- 4g. Logistics & Courier: Packers & Movers, Courier Services
UPDATE categories
SET parent_id = (SELECT category_id FROM categories WHERE slug = 'logistics-courier' LIMIT 1),
    is_active = TRUE
WHERE slug IN ('packers-movers', 'courier-services');

-- 4h. Events, Catering & Photography: Event Organizers, Photographers, Caterers
UPDATE categories
SET name = 'Event Organizers',
    parent_id = (SELECT category_id FROM categories WHERE slug = 'events-catering-photography' LIMIT 1),
    is_active = TRUE
WHERE slug = 'event-organizer';

UPDATE categories
SET parent_id = (SELECT category_id FROM categories WHERE slug = 'events-catering-photography' LIMIT 1),
    is_active = TRUE
WHERE slug IN ('photographers', 'caterers');

-- 4i. Digital & Print Services: Website Designers, Printing & Publishing Services
UPDATE categories
SET name = 'Website Designers',
    parent_id = (SELECT category_id FROM categories WHERE slug = 'digital-print-services' LIMIT 1),
    is_active = TRUE
WHERE slug = 'internet-website-designers';

UPDATE categories
SET parent_id = (SELECT category_id FROM categories WHERE slug = 'digital-print-services' LIMIT 1),
    is_active = TRUE
WHERE slug = 'printing-publishing-services';
