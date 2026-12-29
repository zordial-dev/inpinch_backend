'use strict';

/**
 * Consolidated Platform Categories and Subcategories (InPinch)
 * - Hobbies deactivated (removed from active listings)
 * - Healthcare consolidated (Hospitals, Nursing Services, Dermatologists, Clinics, Dental, Pharmacy, Labs)
 * - Education & Training consolidated (Tuitions, Exam Coaching, Language/Coding, Music/Dance, Computer Training, Vocational)
 * - Transportation & Travel separated from Logistics & Courier
 * - Home Improvement & Design, Events/Catering/Photography, Digital & Print Services grouped cleanly
 * - Scrap Dealers & Buyers consolidated; Registration Consultants mapped under CA, Tax & Legal Services
 */

const DISCOVERY_CATEGORIES = [
  {
    name: 'Restaurants & Food',
    slug: 'restaurants',
    type: 'product',
    icon_url: 'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=120',
    image_url: 'https://images.unsplash.com/photo-1555396273-367ea4eb4db5?w=600',
    display_order: 1,
    subcategories: [
      { name: 'Fast Food', slug: 'fast-food' },
      { name: 'Cafes & Bakeries', slug: 'cafes-bakeries' },
      { name: 'Meals & Thali', slug: 'meals-thali' },
      { name: 'Sweets & Desserts', slug: 'sweets-desserts' },
      { name: 'Beverages & Juices', slug: 'beverages-juices' }
    ]
  },
  {
    name: 'Grocery & Essentials',
    slug: 'grocery',
    type: 'product',
    icon_url: 'https://images.unsplash.com/photo-1542838132-92c53300491e?w=120',
    image_url: 'https://images.unsplash.com/photo-1578916171728-46686eac8d58?w=600',
    display_order: 2,
    subcategories: [
      { name: 'Vegetables & Fruits', slug: 'vegetables-fruits' },
      { name: 'Daily Essentials & Staples', slug: 'daily-essentials' },
      { name: 'Dairy & Bakery', slug: 'dairy-bakery' },
      { name: 'Snacks & Packaged Food', slug: 'snacks-packaged-food' },
      { name: 'Organic & Dry Fruits', slug: 'organic-dry-fruits' }
    ]
  },
  {
    name: 'Healthcare',
    slug: 'healthcare',
    type: 'service',
    icon_url: 'https://images.unsplash.com/photo-1505751172876-fa1923c5c528?w=120',
    image_url: 'https://images.unsplash.com/photo-1519494026892-80bbd2d6fd0d?w=600',
    display_order: 3,
    subcategories: [
      { name: 'Clinics & General Physicians', slug: 'clinics-doctors' },
      { name: 'Hospitals', slug: 'hospitals' },
      { name: 'Nursing Services', slug: 'nursing-services' },
      { name: 'Dental Care & RCT', slug: 'dental-care' },
      { name: 'Dermatologists', slug: 'skincare' },
      { name: 'Pharmacies & Chemists', slug: 'pharmacy-chemist' },
      { name: 'Diagnostic Labs & Pathology', slug: 'diagnostic-labs' }
    ]
  },
  {
    name: 'Home Services & Repairs',
    slug: 'repair-services',
    type: 'service',
    icon_url: 'https://images.unsplash.com/photo-1581578731548-c64695cc6952?w=120',
    image_url: 'https://images.unsplash.com/photo-1621905251189-08b45d6a269e?w=600',
    display_order: 4,
    subcategories: [
      { name: 'Electrician & Wiring', slug: 'electrician' },
      { name: 'Plumbing & Sanitary Works', slug: 'plumbing' },
      { name: 'AC Cleaning & Repair', slug: 'ac-repair' },
      { name: 'Housekeeping & Deep Cleaning', slug: 'deep-cleaning' },
      { name: 'Appliance Repair', slug: 'appliance-repair' },
      { name: 'Pest Control Services', slug: 'pest-control-services' },
      { name: 'Furniture Repair Services', slug: 'furniture-repair-services' },
      { name: 'Fabricators', slug: 'fabricators' }
    ]
  },
  {
    name: 'Home Improvement & Design',
    slug: 'home-improvement-design',
    type: 'service',
    icon_url: null,
    image_url: null,
    display_order: 5,
    subcategories: [
      { name: 'Interior Designers', slug: 'interior-designers' },
      { name: 'Painting Contractors', slug: 'painting-contractors' }
    ]
  },
  {
    name: 'Beauty & Personal Care',
    slug: 'beauty-spa',
    type: 'service',
    icon_url: 'https://images.unsplash.com/photo-1560066984-138dadb4c035?w=120',
    image_url: 'https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?w=600',
    display_order: 6,
    subcategories: [
      { name: 'Salons & Hair Care', slug: 'salons-hair' },
      { name: 'Spa & Massage Centers', slug: 'spa-massage' },
      { name: 'Bridal & Makeup Artists', slug: 'bridal-makeup' }
    ]
  },
  {
    name: 'Home Decor & Handicrafts',
    slug: 'home-decor',
    type: 'product',
    icon_url: 'https://images.unsplash.com/photo-1513519245088-0e12902e5a38?w=120',
    image_url: 'https://images.unsplash.com/photo-1616486338812-3dadae4b4ace?w=600',
    display_order: 7,
    subcategories: [
      { name: 'Resin Art & Custom Gifts', slug: 'resin-art-gifts' },
      { name: 'Handicrafts & Souvenirs', slug: 'handicrafts' },
      { name: 'Furniture & Living Decor', slug: 'furniture-decor' },
      { name: 'Lighting & Wall Decor', slug: 'lighting-wall-decor' }
    ]
  },
  {
    name: 'Electronics & Gadgets',
    slug: 'electronics',
    type: 'product',
    icon_url: 'https://images.unsplash.com/photo-1526738549149-8e07eca6c147?w=120',
    image_url: 'https://images.unsplash.com/photo-1498049794561-7780e7231661?w=600',
    display_order: 8,
    subcategories: [
      { name: 'Mobile Phones & Accessories', slug: 'mobile-phones' },
      { name: 'Computers & Peripherals', slug: 'computers-peripherals' },
      { name: 'Home Appliances', slug: 'home-appliances' },
      { name: 'Gadget Repairs', slug: 'gadget-repairs' },
      { name: 'Computer & Laptop Repair & Services', slug: 'computer-laptop-repair-services' }
    ]
  },
  {
    name: 'Education & Training',
    slug: 'education',
    type: 'service',
    icon_url: 'https://images.unsplash.com/photo-1503676260728-1c00da094a0b?w=120',
    image_url: 'https://images.unsplash.com/photo-1524178232363-1fb2b075b655?w=600',
    display_order: 9,
    subcategories: [
      { name: 'School & College Tuitions', slug: 'tuitions' },
      { name: 'Competitive Exams Coaching', slug: 'exam-coaching' },
      { name: 'Language & Coding Classes', slug: 'language-coding' },
      { name: 'Music & Dance Academies', slug: 'music-dance' },
      { name: 'Computer Training Institutes', slug: 'computer-training-institutes' },
      { name: 'Vocational Training', slug: 'vocational-training' }
    ]
  },
  {
    name: 'Fitness & Sports',
    slug: 'fitness',
    type: 'service',
    icon_url: 'https://images.unsplash.com/photo-1534438327276-14e5300c3a48?w=120',
    image_url: 'https://images.unsplash.com/photo-1517838277536-f5f99be501cd?w=600',
    display_order: 10,
    subcategories: [
      { name: 'Gyms & Fitness Centers', slug: 'gyms' },
      { name: 'Yoga & Meditation', slug: 'yoga' },
      { name: 'Swimming & Sports Clubs', slug: 'sports-clubs' }
    ]
  },
  {
    name: 'CA, Tax & Legal Services',
    slug: 'legal-financial',
    type: 'service',
    icon_url: 'https://images.unsplash.com/photo-1450133064473-71024230f91b?w=120',
    image_url: 'https://images.unsplash.com/photo-1486406146926-c627a92ad1ab?w=600',
    display_order: 11,
    subcategories: [
      { name: 'Chartered Accountants (CA)', slug: 'chartered-accountants' },
      { name: 'GST & Income Tax Filing', slug: 'gst-income-tax' },
      { name: 'Advocates & Legal Advisors', slug: 'advocates-legal' },
      { name: 'Business Registration & IP', slug: 'business-registration' }
    ]
  },
  {
    name: 'Pet Care & Veterinary',
    slug: 'pet-care',
    type: 'service',
    icon_url: 'https://images.unsplash.com/photo-1548767797-d8c844163c4c?w=120',
    image_url: 'https://images.unsplash.com/photo-1583511655857-d19b40a7a54e?w=600',
    display_order: 12,
    subcategories: [
      { name: 'Veterinary Clinics & Doctors', slug: 'veterinary-doctors' },
      { name: 'Pet Grooming & Spa', slug: 'pet-grooming' },
      { name: 'Pet Food & Supplies', slug: 'pet-food-supplies' }
    ]
  },
  {
    name: 'Transportation & Travel',
    slug: 'travel',
    type: 'service',
    icon_url: 'https://images.unsplash.com/photo-1488646953014-85cb44e25828?w=120',
    image_url: 'https://images.unsplash.com/photo-1469854523086-cc02fe5d8800?w=600',
    display_order: 13,
    subcategories: [
      { name: 'Taxi & Car Rentals', slug: 'taxi-car-rental' },
      { name: 'Tour & Travel Agents', slug: 'tour-travel-agents' },
      { name: 'Transporters', slug: 'transporters' }
    ]
  },
  {
    name: 'Logistics & Courier',
    slug: 'logistics-courier',
    type: 'service',
    icon_url: null,
    image_url: null,
    display_order: 14,
    subcategories: [
      { name: 'Packers & Movers', slug: 'packers-movers' },
      { name: 'Courier Services', slug: 'courier-services' }
    ]
  },
  {
    name: 'Car Repair & Services',
    slug: 'car-repair-services',
    type: 'service',
    icon_url: null,
    image_url: null,
    display_order: 15,
    subcategories: []
  },
  {
    name: 'Events, Catering & Photography',
    slug: 'events-catering-photography',
    type: 'service',
    icon_url: null,
    image_url: null,
    display_order: 16,
    subcategories: [
      { name: 'Event Organizers', slug: 'event-organizer' },
      { name: 'Photographers', slug: 'photographers' },
      { name: 'Caterers', slug: 'caterers' }
    ]
  },
  {
    name: 'Digital & Print Services',
    slug: 'digital-print-services',
    type: 'service',
    icon_url: null,
    image_url: null,
    display_order: 17,
    subcategories: [
      { name: 'Website Designers', slug: 'internet-website-designers' },
      { name: 'Printing & Publishing Services', slug: 'printing-publishing-services' }
    ]
  },
  {
    name: 'Security & Surveillance',
    slug: 'security-system',
    type: 'all',
    icon_url: null,
    image_url: null,
    display_order: 18,
    subcategories: []
  },
  {
    name: 'Real Estate',
    slug: 'real-estate',
    type: 'service',
    icon_url: null,
    image_url: null,
    display_order: 19,
    subcategories: []
  },
  {
    name: 'Jewellery Showrooms',
    slug: 'jewellery-showrooms',
    type: 'product',
    icon_url: null,
    image_url: null,
    display_order: 20,
    subcategories: []
  },
  {
    name: 'Scrap Dealers & Buyers',
    slug: 'scrap-dealers',
    type: 'all',
    icon_url: null,
    image_url: null,
    display_order: 21,
    subcategories: []
  },
  {
    name: 'Placement Services',
    slug: 'placement-services',
    type: 'service',
    icon_url: null,
    image_url: null,
    display_order: 22,
    subcategories: []
  },
  {
    name: 'Astrologers',
    slug: 'astrologers',
    type: 'service',
    icon_url: null,
    image_url: null,
    display_order: 23,
    subcategories: []
  }
];

module.exports = {
  DISCOVERY_CATEGORIES
};
