'use strict';

/**
 * Verified Jaipur Residential Societies Dataset
 * Sources: Developer websites (Ashiana Housing, Manglam Group, Vardhman Group, Okay Plus,
 * ARG Group, Felicity Group, Upasana Group) & public property directories (99acres, Magicbricks,
 * Housing.com, Aurum PropTech, Justdial).
 *
 * Strictly scoped to Jaipur city and surrounding residential localities in Rajasthan, India.
 * Latitude/longitude are left null unless explicitly verified to avoid fabricated coordinates.
 */

function normalizeSocietyName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/['’"`.,]/g, '')
    .replace(/[-_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const RAW_JAIPUR_SOCIETIES = [
  // 1. Vaishali Nagar & Gandhi Path (302021)
  {
    society_name: 'Ashiana Manglam Rangoli Gardens',
    locality: 'Vaishali Nagar',
    address: 'Gandhi Path West, Near Vaishali Nagar, Lalarpura, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: ['Rangoli Gardens', 'Ashiana Rangoli Gardens'],
    source_reference: '99acres.com / ashianahousing.com'
  },
  {
    society_name: "Manglam's Vaishali Estate",
    locality: 'Vaishali Nagar',
    address: 'Sirsi-Bhankrota Link Road, Near Vaishali Nagar, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: ['Vaishali Estate', 'Manglam Vaishali Estate'],
    source_reference: 'manglamgroup.com'
  },
  {
    society_name: 'Manglam Aadhar',
    locality: 'Vaishali Nagar',
    address: 'Vaishali Estate, Near 200 Feet Bypass, Gandhi Path West, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: ['Manglam Aadhar Vaishali'],
    source_reference: 'manglamgroup.com'
  },
  {
    society_name: 'Vardhman Silver Crown',
    locality: 'Gandhi Path',
    address: 'Gandhi Path West, Vaishali Nagar, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: ['Silver Crown'],
    source_reference: 'magicbricks.com / vardhmangroup.org'
  },
  {
    society_name: 'Vardhman Kings Court',
    locality: 'Gandhi Path',
    address: 'Gandhi Path West, Vaishali Nagar, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: ['Kings Court'],
    source_reference: 'vardhmangroup.org'
  },
  {
    society_name: 'Vardhman Imperial Heights',
    locality: 'Gandhi Path',
    address: 'Gandhi Path West, Vaishali Nagar, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: ['Imperial Heights'],
    source_reference: 'vardhmangroup.org'
  },
  {
    society_name: 'Vardhman Sampada',
    locality: 'Gandhi Path',
    address: 'Gandhi Path West, Vaishali Nagar, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: [],
    source_reference: 'vardhmangroup.org'
  },
  {
    society_name: 'Sky Palacio',
    locality: 'Gandhi Path',
    address: 'Gandhi Path, Vaishali Nagar, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'SDC The Destination',
    locality: 'Vaishali Nagar',
    address: 'Vaishali Nagar, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: ['The Destination'],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'SDC Oasis',
    locality: 'Vaishali Nagar',
    address: 'Vaishali Nagar, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: [],
    source_reference: 'realestateindia.com'
  },

  // 2. Sirsi Road, Panchyawala & Lalarpura (302021 / 302034)
  {
    society_name: 'Star Islands',
    locality: 'Sirsi Road',
    address: 'Vaishali Nagar Extension, Sirsi Road, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: [],
    source_reference: 'housing.com'
  },
  {
    society_name: 'Balaji Homes',
    locality: 'Sirsi Road',
    address: 'Sirsi Road, Jaipur, Rajasthan 302034',
    pincode: '302034',
    aliases: [],
    source_reference: '99acres.com'
  },
  {
    society_name: 'Raghunandan Heights',
    locality: 'Panchyawala',
    address: 'Panchyawala, Near 200 Feet Bypass, Jaipur, Rajasthan 302034',
    pincode: '302034',
    aliases: [],
    source_reference: '99acres.com'
  },
  {
    society_name: 'Maruti Apartments',
    locality: 'Panchyawala',
    address: 'Panchyawala, Jaipur, Rajasthan 302034',
    pincode: '302034',
    aliases: [],
    source_reference: '99acres.com'
  },
  {
    society_name: 'Prime Enclave',
    locality: 'Lalarpura',
    address: 'Lalarpura, Gandhi Path West, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: [],
    source_reference: 'housing.com'
  },
  {
    society_name: 'S S Home',
    locality: 'Lalarpura',
    address: 'Lalarpura, Vaishali West, Jaipur, Rajasthan 302021',
    pincode: '302021',
    aliases: ['SS Home'],
    source_reference: '99acres.com'
  },

  // 3. Mansarovar & Mansarovar Extension (302020 / 302029)
  {
    society_name: 'Vardhman Eminara',
    locality: 'Mansarovar',
    address: 'Sector 3, Vande Mataram Road, Mansarovar, Jaipur, Rajasthan 302020',
    pincode: '302020',
    aliases: ['Eminara'],
    source_reference: '99acres.com / vardhmangroup.org'
  },
  {
    society_name: 'Unique Sanghi Apartment',
    locality: 'Mansarovar',
    address: 'Mansarovar, Jaipur, Rajasthan 302020',
    pincode: '302020',
    aliases: ['Unique Sanghi'],
    source_reference: 'justdial.com'
  },
  {
    society_name: 'Mahima Elanza',
    locality: 'Mansarovar',
    address: 'Mansarovar, Jaipur, Rajasthan 302020',
    pincode: '302020',
    aliases: [],
    source_reference: 'justdial.com'
  },
  {
    society_name: 'Naman Residency',
    locality: 'Mansarovar',
    address: 'Mansarovar, Jaipur, Rajasthan 302020',
    pincode: '302020',
    aliases: [],
    source_reference: 'justdial.com'
  },
  {
    society_name: 'Mahima Valenza',
    locality: 'Mansarovar Extension',
    address: 'Patrakar Colony, Mansarovar Extension, Jaipur, Rajasthan 302029',
    pincode: '302029',
    aliases: [],
    source_reference: '99acres.com / magicbricks.com'
  },
  {
    society_name: 'Mahima Florenza',
    locality: 'Mansarovar Extension',
    address: 'Patrakar Colony, Mansarovar Extension, Jaipur, Rajasthan 302029',
    pincode: '302029',
    aliases: [],
    source_reference: '99acres.com / magicbricks.com'
  },
  {
    society_name: 'Platinum Greens Opulence',
    locality: 'Mansarovar Extension',
    address: 'Mansarovar Extension, Jaipur, Rajasthan 302029',
    pincode: '302029',
    aliases: [],
    source_reference: '99acres.com / magicbricks.com'
  },
  {
    society_name: 'Manglam Garden City',
    locality: 'Mansarovar Extension',
    address: 'Muhana Mandi Road, Mansarovar Extension, Jaipur, Rajasthan 302029',
    pincode: '302029',
    aliases: [],
    source_reference: 'manglamgroup.com'
  },
  {
    society_name: 'Manglam Aanand Bagh',
    locality: 'Mansarovar Extension',
    address: '160 Feet Road, Mansarovar Extension, Jaipur, Rajasthan 302029',
    pincode: '302029',
    aliases: ['Manglam Anand Bagh'],
    source_reference: 'manglamgroup.com'
  },
  {
    society_name: 'Manglam Aananda',
    locality: 'Mansarovar Extension',
    address: 'Tiwari Road, Dada Gurudev Nagar, Muhana, Mansarovar Extension, Jaipur, Rajasthan 302029',
    pincode: '302029',
    aliases: ['Mangalam Aananda', 'Mangalam Ananda', 'Manglam Ananda'],
    source_reference: 'magicbricks.com / manglamgroup.com'
  },
  {
    society_name: 'Manglam Tarang',
    locality: 'Mansarovar Extension',
    address: '200 Ft. Main Road, SEZ Sanganer Link Road, Mansarovar Extension, Jaipur, Rajasthan 302029',
    pincode: '302029',
    aliases: ['Mangalam Tarang'],
    source_reference: 'magicbricks.com / manglamgroup.com'
  },
  {
    society_name: 'Manglams Aroma',
    locality: 'Mansarovar Extension',
    address: 'Mansarovar Extension, Jaipur, Rajasthan 302020',
    pincode: '302020',
    aliases: ['Manglam Aroma'],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'KGK Akshar',
    locality: 'Mansarovar Extension',
    address: 'Mansarovar Extension, Jaipur, Rajasthan 302020',
    pincode: '302020',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Ashiana Oma',
    locality: 'Mansarovar Extension',
    address: 'Mansarovar Extension, Near Ajmer Road, Jaipur, Rajasthan 302020',
    pincode: '302020',
    aliases: [],
    source_reference: 'ashianahousing.com'
  },

  // 4. Muhana (302029)
  {
    society_name: 'Shubhashish Prakash',
    locality: 'Muhana',
    address: 'Muhana, Mansarovar Extension, Jaipur, Rajasthan 302029',
    pincode: '302029',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'SSBC Prangan',
    locality: 'Muhana',
    address: 'Muhana, Mansarovar Extension, Jaipur, Rajasthan 302029',
    pincode: '302029',
    aliases: [],
    source_reference: 'magicbricks.com'
  },

  // 5. Jagatpura & Malviya Nagar (302017 / 302025)
  {
    society_name: 'Ashiana Daksh',
    locality: 'Jagatpura',
    address: 'Village Srikishanpura, Jagatpura, Tehsil Sanganer, Jaipur, Rajasthan 302017',
    pincode: '302017',
    aliases: [],
    source_reference: 'ashianahousing.com'
  },
  {
    society_name: 'Felicity Aventura',
    locality: 'Jagatpura',
    address: 'Jagatpura, Jaipur, Rajasthan 302017',
    pincode: '302017',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Mahima Panorama',
    locality: 'Jagatpura',
    address: 'Mahal Road, Jagatpura, Jaipur, Rajasthan 302025',
    pincode: '302025',
    aliases: [],
    source_reference: 'getpincode.info / mahimagroup'
  },
  {
    society_name: 'Mahima Panache',
    locality: 'Jagatpura',
    address: 'Mahal Road, Ramnagaria, Jagatpura, Jaipur, Rajasthan 302025',
    pincode: '302025',
    aliases: ['Mahima Panash', 'mahima panash'],
    source_reference: 'getpincode.info / mahimagroup'
  },
  {
    society_name: 'Lotus Villa',
    locality: 'Jagatpura',
    address: 'Ramnagaria, Jagatpura, Jaipur, Rajasthan 302025',
    pincode: '302025',
    aliases: [],
    source_reference: 'getpincode.info'
  },
  {
    society_name: 'KGK The Residence',
    locality: 'Malviya Nagar',
    address: 'Near Jawahar Circle, JLN Marg, Malviya Nagar, Jaipur, Rajasthan 302017',
    pincode: '302017',
    aliases: [],
    source_reference: '99acres.com / kgkrealty'
  },
  {
    society_name: 'Okay Plus Spaces',
    locality: 'Malviya Nagar',
    address: 'Near Apex Circle, Malviya Nagar, Jaipur, Rajasthan 302017',
    pincode: '302017',
    aliases: ['OK Plus Spaces'],
    source_reference: 'okayplusgroup.com'
  },

  // 6. Pratap Nagar & Sanganer (302033)
  {
    society_name: 'Manglam Rambagh',
    locality: 'Pratap Nagar',
    address: 'Haldighati Marg, Near JDA Staff Colony, Pratap Nagar, Jaipur, Rajasthan 302033',
    pincode: '302033',
    aliases: [],
    source_reference: 'manglamgroup.com'
  },
  {
    society_name: 'Vision 204',
    locality: 'Pratap Nagar',
    address: 'Pratap Nagar, Sanganer, Jaipur, Rajasthan 302033',
    pincode: '302033',
    aliases: [],
    source_reference: 'aurumproptech.in'
  },
  {
    society_name: 'SDC Keystone',
    locality: 'Sanganer',
    address: 'Pratap Nagar / Sanganer, Jaipur, Rajasthan 302033',
    pincode: '302033',
    aliases: [],
    source_reference: 'jaipurpropertyhouse.in'
  },

  // 7. Tonk Road, Vatika Road & Sitapura (302015 / 302022 / 303905)
  {
    society_name: 'Mahima Palm Springs',
    locality: 'Tonk Road',
    address: 'Tonk Road, Jaipur, Rajasthan 302015',
    pincode: '302015',
    aliases: [],
    source_reference: 'mahimagroup'
  },
  {
    society_name: 'Mahima Sansaar',
    locality: 'Tonk Road',
    address: 'Tonk Road, Jaipur, Rajasthan 302022',
    pincode: '302022',
    aliases: [],
    source_reference: 'mahimagroup'
  },
  {
    society_name: 'Manglam Radiance',
    locality: 'Tonk Road',
    address: 'Tonk Road, Jaipur, Rajasthan 302015',
    pincode: '302015',
    aliases: [],
    source_reference: 'groupbuyproperty.com / manglamgroup.com'
  },
  {
    society_name: 'Unique Sapphire',
    locality: 'Tonk Road',
    address: 'Tonk Road, Jaipur, Rajasthan 302015',
    pincode: '302015',
    aliases: [],
    source_reference: 'realestatedekho.com'
  },
  {
    society_name: 'Ashiana Gulmohar Gardens',
    locality: 'Vatika Road',
    address: 'Vatika Road, Tehsil Sanganer, Jaipur, Rajasthan 303905',
    pincode: '303905',
    aliases: ['Gulmohar Gardens', 'Manglam Gulmohar Gardens'],
    source_reference: 'ashianahousing.com'
  },
  {
    society_name: 'Ashiana Vrinda Gardens',
    locality: 'Vatika Road',
    address: 'Vatika Road, Jagatpura Extension, Tehsil Sanganer, Jaipur, Rajasthan 303905',
    pincode: '303905',
    aliases: ['Vrinda Gardens'],
    source_reference: 'ashianahousing.com'
  },

  // 8. Nirman Nagar, Durgapura & Gopalpura (302019 / 302018)
  {
    society_name: 'Parth Crown',
    locality: 'Nirman Nagar',
    address: 'Nirman Nagar, Jaipur, Rajasthan 302019',
    pincode: '302019',
    aliases: [],
    source_reference: 'housing.com'
  },
  {
    society_name: 'The Shyam Haveli',
    locality: 'Nirman Nagar',
    address: 'Brijlalpura, Nirman Nagar, Jaipur, Rajasthan 302019',
    pincode: '302019',
    aliases: ['Shyam Haveli'],
    source_reference: '99acres.com / housing.com'
  },
  {
    society_name: 'Nirman Residency',
    locality: 'Nirman Nagar',
    address: 'Nirman Nagar, Jaipur, Rajasthan 302019',
    pincode: '302019',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Hanumante Heights',
    locality: 'Nirman Nagar',
    address: 'Nirman Nagar, Jaipur, Rajasthan 302019',
    pincode: '302019',
    aliases: [],
    source_reference: '99acres.com'
  },
  {
    society_name: 'Santosh Apartment',
    locality: 'Nirman Nagar',
    address: 'Nirman Nagar, Jaipur, Rajasthan 302019',
    pincode: '302019',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Ridhi Sidhi Royal Gracia',
    locality: 'Durgapura',
    address: 'Mahaveer Nagar, Durgapura, Jaipur, Rajasthan 302018',
    pincode: '302018',
    aliases: ['Royal Gracia'],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'JKD Pearl Stylome',
    locality: 'Durgapura',
    address: 'Durgapura, Jaipur, Rajasthan 302018',
    pincode: '302018',
    aliases: ['Pearl Stylome'],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Anukampa Residency',
    locality: 'Gopalpura',
    address: 'Gopalpura Bypass, Jaipur, Rajasthan 302018',
    pincode: '302018',
    aliases: [],
    source_reference: '99acres.com'
  },
  {
    society_name: 'Sigma Rameshwaram',
    locality: 'Gopalpura',
    address: 'Brijlalpura, Gopalpura Bypass, Jaipur, Rajasthan 302019',
    pincode: '302019',
    aliases: [],
    source_reference: 'housing.com'
  },

  // 9. Ajmer Road, Bhakrota & Mahapura (302026 / 302006 / 303007)
  {
    society_name: 'Ashiana Umang',
    locality: 'Ajmer Road',
    address: 'Near Mahindra SEZ, Village Jhai, Bhankrota, Ajmer Road, Jaipur, Rajasthan 302026',
    pincode: '302026',
    aliases: [],
    source_reference: 'ashianahousing.com / 99acres.com'
  },
  {
    society_name: 'Ashiana Amantran',
    locality: 'Bhakrota',
    address: 'Near Keshopura, Bhankrota, Ajmer Road, Jaipur, Rajasthan 302026',
    pincode: '302026',
    aliases: [],
    source_reference: 'magicbricks.com / 99acres.com'
  },
  {
    society_name: 'Sky Crest Apartments',
    locality: 'Bhakrota',
    address: 'Bhankrota, Ajmer Road, Jaipur, Rajasthan 302026',
    pincode: '302026',
    aliases: ['Sky Crest'],
    source_reference: 'aurumproptech.in'
  },
  {
    society_name: 'Omaxe City',
    locality: 'Ajmer Road',
    address: 'Near Bhankrota, Ajmer Road, Jaipur, Rajasthan 302026',
    pincode: '302026',
    aliases: [],
    source_reference: 'housing.com / aurumproptech.in'
  },
  {
    society_name: 'Vatika Infotech City',
    locality: 'Ajmer Road',
    address: 'Ajmer Road, Jaipur, Rajasthan 302006',
    pincode: '302006',
    aliases: [],
    source_reference: 'getpincode.info'
  },
  {
    society_name: 'Unique New Town',
    locality: 'Mahapura',
    address: 'Mahapura, Ajmer Road, Jaipur, Rajasthan 302026',
    pincode: '302026',
    aliases: [],
    source_reference: 'realestatedekho.com'
  },
  {
    society_name: 'Vardhman Empire Estate',
    locality: 'Mahapura',
    address: 'Mahapura, Ajmer Road, Jaipur, Rajasthan 303007',
    pincode: '303007',
    aliases: ['Empire Estate'],
    source_reference: 'vardhmangroup.org'
  },

  // 10. Jhotwara, Vidhyadhar Nagar & Sikar Road (302012 / 302039 / 302013)
  {
    society_name: 'Vinayaka Residency',
    locality: 'Jhotwara',
    address: 'Jhotwara, Jaipur, Rajasthan 302012',
    pincode: '302012',
    aliases: [],
    source_reference: '99acres.com / magicbricks.com'
  },
  {
    society_name: 'The Platinum Homes',
    locality: 'Vidhyadhar Nagar',
    address: 'Vidhyadhar Nagar, Jaipur, Rajasthan 302039',
    pincode: '302039',
    aliases: ['Platinum Homes'],
    source_reference: 'aurumproptech.in'
  },
  {
    society_name: 'Vivana Apartment',
    locality: 'Vidhyadhar Nagar',
    address: 'Vidhyadhar Nagar, Jaipur, Rajasthan 302039',
    pincode: '302039',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Avalon Residency',
    locality: 'Vidhyadhar Nagar',
    address: 'Vidhyadhar Nagar, Jaipur, Rajasthan 302039',
    pincode: '302039',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Ashiana Greens',
    locality: 'Sikar Road',
    address: 'Sikar Road, Near Suncity, Village Neendar, Amer, Jaipur, Rajasthan 302013',
    pincode: '302013',
    aliases: [],
    source_reference: 'ashianagreens.in'
  },

  // 11. C-Scheme (302001)
  {
    society_name: 'Upasana 1st Avenue',
    locality: 'C-Scheme',
    address: 'C-Scheme, Jaipur, Rajasthan 302001',
    pincode: '302001',
    aliases: [],
    source_reference: 'upasnagroup.com'
  },
  {
    society_name: 'Upasana 5th Avenue',
    locality: 'C-Scheme',
    address: 'C-Scheme, Jaipur, Rajasthan 302001',
    pincode: '302001',
    aliases: [],
    source_reference: 'upasnagroup.com'
  },
  {
    society_name: 'Upasana Mayfair',
    locality: 'C-Scheme',
    address: 'C-Scheme, Jaipur, Rajasthan 302001',
    pincode: '302001',
    aliases: [],
    source_reference: 'homes247.in'
  },
  {
    society_name: 'Man Upasna',
    locality: 'C-Scheme',
    address: 'C-Scheme, Jaipur, Rajasthan 302001',
    pincode: '302001',
    aliases: [],
    source_reference: 'upasnagroup.com'
  },
  {
    society_name: 'Trimurty Divinity',
    locality: 'C-Scheme',
    address: 'Malviya Marg, C-Scheme, Jaipur, Rajasthan 302001',
    pincode: '302001',
    aliases: [],
    source_reference: 'trimurty.com / homes247.in'
  },
  {
    society_name: 'Trimurty Aurum',
    locality: 'C-Scheme',
    address: 'C-Scheme, Jaipur, Rajasthan 302001',
    pincode: '302001',
    aliases: [],
    source_reference: 'trimurty.com'
  },
  {
    society_name: 'Trimurty Valeria',
    locality: 'C-Scheme',
    address: 'C-Scheme, Jaipur, Rajasthan 302001',
    pincode: '302001',
    aliases: [],
    source_reference: 'trimurty.com'
  },
  {
    society_name: "The General's Retreat",
    locality: 'C-Scheme',
    address: 'Sardar Patel Marg, C-Scheme, Jaipur, Rajasthan 302001',
    pincode: '302001',
    aliases: ['Generals Retreat'],
    source_reference: 'trimurty.com'
  },
  {
    society_name: 'Trimurty Kachnar',
    locality: 'C-Scheme',
    address: 'Hospital Road, C-Scheme, Jaipur, Rajasthan 302001',
    pincode: '302001',
    aliases: [],
    source_reference: 'trimurty.com'
  },

  // 12. Bani Park (302016)
  {
    society_name: 'Upasana Raj Kirti',
    locality: 'Bani Park',
    address: 'Bani Park, Jaipur, Rajasthan 302016',
    pincode: '302016',
    aliases: [],
    source_reference: 'upasnagroup.com'
  },
  {
    society_name: 'Upasna Residency',
    locality: 'Bani Park',
    address: 'Bani Park, Jaipur, Rajasthan 302016',
    pincode: '302016',
    aliases: ['Upasana Residency'],
    source_reference: 'upasnagroup.com'
  },
  {
    society_name: 'SDC Gateway',
    locality: 'Bani Park',
    address: 'Bani Park, Jaipur, Rajasthan 302016',
    pincode: '302016',
    aliases: [],
    source_reference: 'housing.com'
  },
  {
    society_name: 'SDC Anita Enclave',
    locality: 'Bani Park',
    address: 'Bani Park, Jaipur, Rajasthan 302016',
    pincode: '302016',
    aliases: [],
    source_reference: 'realestateindia.com'
  },
  {
    society_name: 'SDC Kalpvriksha',
    locality: 'Bani Park',
    address: 'Bani Park, Jaipur, Rajasthan 302016',
    pincode: '302016',
    aliases: [],
    source_reference: 'realestateindia.com'
  },
  {
    society_name: 'Trimurty Crimson',
    locality: 'Bani Park',
    address: 'Devi Marg, Bani Park, Jaipur, Rajasthan 302016',
    pincode: '302016',
    aliases: [],
    source_reference: 'trimurty.com / magicbricks.com'
  },
  {
    society_name: "Trimurty's Gulmohar",
    locality: 'Bani Park',
    address: 'Bani Park, Jaipur, Rajasthan 302016',
    pincode: '302016',
    aliases: ['Trimurtys Gulmohar'],
    source_reference: 'trimurty.com'
  },
  {
    society_name: "Trimurty's Arabella",
    locality: 'Bani Park',
    address: 'Panipech, Bani Park, Jaipur, Rajasthan 302016',
    pincode: '302016',
    aliases: ['Trimurtys Arabella'],
    source_reference: 'trimurty.com'
  },

  // 13. Tilak Nagar (302004)
  {
    society_name: 'Upasana Abode',
    locality: 'Tilak Nagar',
    address: 'Tilak Nagar, Jaipur, Rajasthan 302004',
    pincode: '302004',
    aliases: [],
    source_reference: 'homes247.in'
  },
  {
    society_name: 'Upasana Prime',
    locality: 'Tilak Nagar',
    address: 'Tilak Nagar, Jaipur, Rajasthan 302004',
    pincode: '302004',
    aliases: [],
    source_reference: 'homes247.in'
  },
  {
    society_name: 'Upasana Roop Garden',
    locality: 'Tilak Nagar',
    address: 'Tilak Nagar, Jaipur, Rajasthan 302004',
    pincode: '302004',
    aliases: [],
    source_reference: 'homes247.in'
  },
  {
    society_name: 'Upasana Sukh Samridhi',
    locality: 'Tilak Nagar',
    address: 'Tilak Nagar, Jaipur, Rajasthan 302004',
    pincode: '302004',
    aliases: [],
    source_reference: 'homes247.in'
  },
  {
    society_name: 'Upasana Aurallis',
    locality: 'Tilak Nagar',
    address: 'Shanti Path, Tilak Nagar, Jaipur, Rajasthan 302004',
    pincode: '302004',
    aliases: [],
    source_reference: 'housing.com / groupbuyproperty.com'
  },
  {
    society_name: 'Upasana Amore',
    locality: 'Tilak Nagar',
    address: 'Tilak Nagar, Jaipur, Rajasthan 302004',
    pincode: '302004',
    aliases: [],
    source_reference: 'upasnagroup.com'
  },
  {
    society_name: 'SDC Embassy Park',
    locality: 'Tilak Nagar',
    address: 'Yash Path, Tilak Nagar, Jaipur, Rajasthan 302004',
    pincode: '302004',
    aliases: [],
    source_reference: 'housing.com'
  },
  {
    society_name: 'SDC Suman Abode',
    locality: 'Tilak Nagar',
    address: 'Tilak Nagar, Jaipur, Rajasthan 302004',
    pincode: '302004',
    aliases: [],
    source_reference: 'realestateindia.com'
  },
  {
    society_name: 'SDC Ashiyana',
    locality: 'Tilak Nagar',
    address: 'Tilak Nagar, Jaipur, Rajasthan 302004',
    pincode: '302004',
    aliases: [],
    source_reference: '99acres.com'
  },
  {
    society_name: 'SDC Akriti',
    locality: 'Tilak Nagar',
    address: 'Tilak Nagar, Jaipur, Rajasthan 302004',
    pincode: '302004',
    aliases: [],
    source_reference: 'ghar.tv'
  },

  // 14. Bapu Nagar & Barkat Nagar (302015)
  {
    society_name: 'Upasana Elegance',
    locality: 'Bapu Nagar',
    address: 'Bapu Nagar, Jaipur, Rajasthan 302015',
    pincode: '302015',
    aliases: [],
    source_reference: 'upasnagroup.com'
  },
  {
    society_name: 'SDC Royale',
    locality: 'Bapu Nagar',
    address: 'Bapu Nagar, Jaipur, Rajasthan 302015',
    pincode: '302015',
    aliases: [],
    source_reference: 'realestateindia.com'
  },
  {
    society_name: 'SDC Ganesh Kripa',
    locality: 'Bapu Nagar',
    address: 'Bapu Nagar, Jaipur, Rajasthan 302015',
    pincode: '302015',
    aliases: [],
    source_reference: 'realestateindia.com'
  },
  {
    society_name: 'SDC Aura',
    locality: 'Barkat Nagar',
    address: 'Barkat Nagar, Jaipur, Rajasthan 302015',
    pincode: '302015',
    aliases: [],
    source_reference: 'realestateindia.com'
  },

  // 15. Shyam Nagar & Sodala (302019 / 302006)
  {
    society_name: 'Ridhiraj Air Ridhiraj',
    locality: 'Shyam Nagar',
    address: 'Shyam Nagar, Jaipur, Rajasthan 302019',
    pincode: '302019',
    aliases: ['Air Ridhiraj'],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Neelkanth Suraj Heights',
    locality: 'Shyam Nagar',
    address: 'Shyam Nagar, Jaipur, Rajasthan 302019',
    pincode: '302019',
    aliases: ['Suraj Heights'],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Balaji Green Leaf Residences',
    locality: 'Shyam Nagar',
    address: 'Shyam Nagar, Jaipur, Rajasthan 302019',
    pincode: '302019',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'UDB Aranya',
    locality: 'Sodala',
    address: 'Sodala, Jaipur, Rajasthan 302006',
    pincode: '302006',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Laxmi Nivesh Empire Heights',
    locality: 'Sodala',
    address: 'Sodala, Jaipur, Rajasthan 302006',
    pincode: '302006',
    aliases: ['Empire Heights Sodala'],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Parth Sunshine',
    locality: 'Sodala',
    address: 'Sodala, Jaipur, Rajasthan 302006',
    pincode: '302006',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Metro Prime XIII',
    locality: 'Sodala',
    address: 'Sodala, Jaipur, Rajasthan 302006',
    pincode: '302006',
    aliases: [],
    source_reference: 'magicbricks.com'
  },

  // 16. Kalwar Road & Murlipura (302012 / 302039)
  {
    society_name: 'SPH Lotus Tower',
    locality: 'Kalwar Road',
    address: 'Kalwar Road, Jaipur, Rajasthan 302012',
    pincode: '302012',
    aliases: ['Lotus Tower'],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'JB Prime 2',
    locality: 'Kalwar Road',
    address: 'Kalwar Road, Jaipur, Rajasthan 302012',
    pincode: '302012',
    aliases: [],
    source_reference: '99acres.com'
  },
  {
    society_name: 'SPH Kardhani Heights',
    locality: 'Kalwar Road',
    address: 'Kardhani, Kalwar Road, Jaipur, Rajasthan 302012',
    pincode: '302012',
    aliases: ['Kardhani Heights'],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Ashiana Utsav',
    locality: 'Kalwar Road',
    address: 'Kalwar Road, Jaipur, Rajasthan 302012',
    pincode: '302012',
    aliases: [],
    source_reference: '99acres.com'
  },
  {
    society_name: 'Ansal Sushant City',
    locality: 'Kalwar Road',
    address: 'Kalwar Road, Jaipur, Rajasthan 302012',
    pincode: '302012',
    aliases: ['Sushant City'],
    source_reference: '99acres.com'
  },
  {
    society_name: 'Balaji Green Empire',
    locality: 'Kalwar Road',
    address: 'Kalwar Road, Jaipur, Rajasthan 302012',
    pincode: '302012',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Balaji The Velocity',
    locality: 'Murlipura',
    address: 'Murlipura, Jaipur, Rajasthan 302039',
    pincode: '302039',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Shyam Iconic',
    locality: 'Murlipura',
    address: 'Murlipura, Jaipur, Rajasthan 302039',
    pincode: '302039',
    aliases: [],
    source_reference: 'magicbricks.com'
  },
  {
    society_name: 'Shree Shyam Residency',
    locality: 'Murlipura',
    address: 'Murlipura, Jaipur, Rajasthan 302039',
    pincode: '302039',
    aliases: [],
    source_reference: '99acres.com'
  },
  {
    society_name: 'Royal Residency',
    locality: 'Murlipura',
    address: 'Murlipura, Jaipur, Rajasthan 302039',
    pincode: '302039',
    aliases: ['Royal Residency 2'],
    source_reference: '99acres.com'
  },
  {
    society_name: 'Radhe Residency',
    locality: 'Murlipura',
    address: 'Murlipura, Jaipur, Rajasthan 302039',
    pincode: '302039',
    aliases: [],
    source_reference: '99acres.com'
  }
];

const JAIPUR_RESIDENTIAL_SOCIETIES = RAW_JAIPUR_SOCIETIES.map(item => ({
  society_name: item.society_name.trim().replace(/\s+/g, ' '),
  normalized_name: normalizeSocietyName(item.society_name),
  locality: item.locality.trim(),
  address: item.address.trim(),
  pincode: item.pincode.trim(),
  city: 'Jaipur',
  state: 'Rajasthan',
  country: 'India',
  latitude: null,
  longitude: null,
  aliases: Array.isArray(item.aliases) ? item.aliases.map(a => String(a).trim()).filter(Boolean) : [],
  source_reference: item.source_reference,
  verification_status: 'verified',
  status: 'active'
}));

// Verified Jaipur Areas / Localities Master (derived from societies + additional verified Jaipur localities)
const EXTRA_JAIPUR_AREAS = [
  { area: 'Civil Lines', pincode: '302006', source_reference: 'housing.com' },
  { area: 'Raja Park', pincode: '302004', source_reference: 'housing.com' },
  { area: 'Jawahar Nagar', pincode: '302004', source_reference: 'mapsofindia.com' },
  { area: 'Mahesh Nagar', pincode: '302015', source_reference: 'relgrow.com' },
  { area: 'Lalkothi', pincode: '302015', source_reference: 'housing.com' },
  { area: 'Chitrakoot', pincode: '302021', source_reference: 'housing.com' },
  { area: 'Khatipura', pincode: '302012', source_reference: 'magicbricks.com' },
  { area: 'Hathoj', pincode: '302012', source_reference: 'abplive.com' },
  { area: 'Patrakar Colony', pincode: '302034', source_reference: '99acres.com' },
  { area: 'Sitapura', pincode: '302022', source_reference: 'speedposttrack.co.in' },
  { area: 'Agra Road', pincode: '302031', source_reference: 'pincode.net.in' }
];

const JAIPUR_AREA_MAP = new Map();
for (const soc of JAIPUR_RESIDENTIAL_SOCIETIES) {
  const key = normalizeSocietyName(soc.locality);
  if (!JAIPUR_AREA_MAP.has(key)) {
    JAIPUR_AREA_MAP.set(key, {
      area: soc.locality,
      normalized_area: key,
      city: 'Jaipur',
      state: 'Rajasthan',
      country: 'India',
      pincode: soc.pincode,
      is_active: true,
      verification_status: 'verified',
      source_reference: soc.source_reference
    });
  }
}
for (const extra of EXTRA_JAIPUR_AREAS) {
  const key = normalizeSocietyName(extra.area);
  if (!JAIPUR_AREA_MAP.has(key)) {
    JAIPUR_AREA_MAP.set(key, {
      area: extra.area,
      normalized_area: key,
      city: 'Jaipur',
      state: 'Rajasthan',
      country: 'India',
      pincode: extra.pincode,
      is_active: true,
      verification_status: 'verified',
      source_reference: extra.source_reference
    });
  }
}
const JAIPUR_AREAS = Array.from(JAIPUR_AREA_MAP.values());

/**
 * Idempotently seeds verified Jaipur areas (`locations`) and residential societies (`societies`).
 * - Preserves existing society/location IDs and never overwrites customer/merchant data.
 * - Links every society to its primary Jaipur area's `location_id`.
 * - Matches existing societies by normalized name + city/pincode or known aliases to avoid duplicates.
 */
async function seedJaipurSocieties(queryFn) {
  let importedAreasCount = 0;
  let importedCount = 0;
  let skippedDuplicates = 0;
  const localityCounts = {};
  const areaIdByNormalizedName = new Map();

  // Step 1: Seed/resolve Jaipur Area Master rows in `locations`
  for (const areaObj of JAIPUR_AREAS) {
    const locCheck = await queryFn(
      `SELECT location_id, area, pincode FROM locations
       WHERE LOWER(TRIM(area)) = ?
         AND LOWER(TRIM(COALESCE(city, ''))) = 'jaipur'
       ORDER BY location_id ASC
       LIMIT 1`,
      [areaObj.normalized_area]
    ).catch(() => ({ rows: [] }));

    let areaId = null;
    if (locCheck.rows && locCheck.rows.length > 0) {
      areaId = Number(locCheck.rows[0].location_id);
      await queryFn(
        `UPDATE locations
         SET normalized_area = COALESCE(NULLIF(TRIM(normalized_area), ''), ?),
             country = COALESCE(NULLIF(TRIM(country), ''), 'India'),
             is_active = COALESCE(is_active, TRUE),
             source_reference = COALESCE(NULLIF(TRIM(source_reference), ''), ?),
             verification_status = COALESCE(NULLIF(TRIM(verification_status), ''), 'verified'),
             updated_at = CURRENT_TIMESTAMP
         WHERE location_id = ?`,
        [areaObj.normalized_area, areaObj.source_reference, areaId]
      ).catch(() => {});
    } else {
      const insLoc = await queryFn(
        `INSERT INTO locations (area, normalized_area, city, state, country, pincode, is_active, source_reference, verification_status)
         VALUES (?, ?, ?, ?, ?, ?, TRUE, ?, 'verified')
         ON CONFLICT DO NOTHING
         RETURNING location_id`,
        [areaObj.area, areaObj.normalized_area, areaObj.city, areaObj.state, areaObj.country, areaObj.pincode, areaObj.source_reference]
      ).catch(() => ({ rows: [] }));
      areaId = Number(insLoc.rows?.[0]?.location_id || insLoc.insertId || 0) || null;
      if (areaId) importedAreasCount += 1;
    }

    if (areaId) {
      areaIdByNormalizedName.set(areaObj.normalized_area, areaId);
    }
  }

  // Step 2: Seed/resolve verified Jaipur societies and link `location_id`
  for (const soc of JAIPUR_RESIDENTIAL_SOCIETIES) {
    localityCounts[soc.locality] = (localityCounts[soc.locality] || 0) + 1;
    const areaId = areaIdByNormalizedName.get(normalizeSocietyName(soc.locality)) || null;

    const candidateNames = [soc.normalized_name, ...soc.aliases.map(a => normalizeSocietyName(a))];
    const existingRes = await queryFn(
      `SELECT society_id, society_name, pincode, normalized_name, source_reference, verification_status, aliases, location_id
       FROM societies
       WHERE (
         LOWER(TRIM(society_name)) = ANY(?)
         OR LOWER(TRIM(COALESCE(normalized_name, ''))) = ANY(?)
       )
         AND (
           LOWER(TRIM(COALESCE(city, ''))) = 'jaipur'
           OR TRIM(COALESCE(pincode, '')) = ?
         )
       ORDER BY society_id ASC
       LIMIT 1`,
      [candidateNames, candidateNames, soc.pincode]
    ).catch(() => ({ rows: [] }));

    if (existingRes.rows && existingRes.rows.length > 0) {
      skippedDuplicates += 1;
      const existing = existingRes.rows[0];
      await queryFn(
        `UPDATE societies
         SET normalized_name = COALESCE(NULLIF(TRIM(normalized_name), ''), ?),
             country = COALESCE(NULLIF(TRIM(country), ''), 'India'),
             pincode = COALESCE(NULLIF(TRIM(pincode), ''), ?),
             location_id = COALESCE(location_id, ?),
             source_reference = COALESCE(NULLIF(TRIM(source_reference), ''), ?),
             verification_status = COALESCE(NULLIF(TRIM(verification_status), ''), 'verified'),
             aliases = CASE WHEN aliases IS NULL OR array_length(aliases, 1) IS NULL THEN ? ELSE aliases END,
             updated_at = CURRENT_TIMESTAMP
         WHERE society_id = ?`,
        [soc.normalized_name, soc.pincode, areaId, soc.source_reference, soc.aliases, existing.society_id]
      ).catch(() => {});
    } else {
      await queryFn(
        `INSERT INTO societies (
           society_name, normalized_name, location, location_id, address, city, state, country,
           pincode, latitude, longitude, source_reference, verification_status, aliases, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
        [
          soc.society_name,
          soc.normalized_name,
          soc.locality,
          areaId,
          soc.address,
          soc.city,
          soc.state,
          soc.country,
          soc.pincode,
          soc.latitude,
          soc.longitude,
          soc.source_reference,
          soc.verification_status,
          soc.aliases,
          soc.status
        ]
      ).catch(() => {});
      importedCount += 1;
    }
  }

  return {
    totalAreas: JAIPUR_AREAS.length,
    importedAreasCount,
    totalCollected: JAIPUR_RESIDENTIAL_SOCIETIES.length,
    importedCount,
    skippedDuplicates,
    localityCounts
  };
}

// Global canonical alias lookup: maps any known spelling variation / alias -> canonical normalized_name
const CANONICAL_ALIAS_MAP = new Map();
for (const soc of JAIPUR_RESIDENTIAL_SOCIETIES) {
  const canonicalNorm = soc.normalized_name;
  CANONICAL_ALIAS_MAP.set(canonicalNorm, canonicalNorm);
  for (const alias of soc.aliases) {
    const aliasNorm = normalizeSocietyName(alias);
    if (aliasNorm && !CANONICAL_ALIAS_MAP.has(aliasNorm)) {
      CANONICAL_ALIAS_MAP.set(aliasNorm, canonicalNorm);
    }
  }
}

function resolveCanonicalSocietyName(name) {
  const norm = normalizeSocietyName(name);
  return CANONICAL_ALIAS_MAP.get(norm) || norm;
}

module.exports = {
  JAIPUR_AREAS,
  JAIPUR_RESIDENTIAL_SOCIETIES,
  CANONICAL_ALIAS_MAP,
  normalizeSocietyName,
  resolveCanonicalSocietyName,
  seedJaipurSocieties
};
