const { query, withTransaction } = require('../models/db');
const { normalizeImageUrl, DEFAULT_PRODUCT_SERVICE_IMAGE } = require('../utils/imageUtils');
const { recordVendorFieldChanges } = require('./vendorDiffService');
const { formatISTISO, formatISTReadable } = require('../utils/time');
const {
  validateBankDetailsPayload,
  maskAccountNumber,
  getVendorPaymentEligibility
} = require('./paymentEligibilityService');

/**
 * Service handling Vendor Profile, Store Settings, Subscription Renewals, and Dashboard Data.
 */
class VendorService {
  /**
   * Fetches full vendor dashboard data (Profile, Items, Orders, Subscription, Payments).
   * Supports numeric vendor_id, string vendor_id, or public_id (e.g., "v_1785912204092" or "UB8UKK").
   */
  async getVendorDashboard(vendorIdParam) {
    const rawIdStr = String(vendorIdParam || '').trim();
    const isPureNum = /^\d+$/.test(rawIdStr);

    let vendorRes;
    if (isPureNum) {
      const numId = parseInt(rawIdStr, 10);
      vendorRes = await query(
        `SELECT v.*, s.society_name, COALESCE(NULLIF(v.location, ''), NULLIF(v.area, ''), s.location) as location 
         FROM vendors v 
         LEFT JOIN societies s ON v.society_id = s.society_id 
         WHERE v.vendor_id = ?`,
        [numId]
      );
    } else {
      vendorRes = await query(
        `SELECT v.*, s.society_name, COALESCE(NULLIF(v.location, ''), NULLIF(v.area, ''), s.location) as location 
         FROM vendors v 
         LEFT JOIN societies s ON v.society_id = s.society_id 
         WHERE v.public_id = ? OR CAST(v.vendor_id AS TEXT) = ?`,
        [rawIdStr, rawIdStr]
      );
    }

    if (!vendorRes.rows || vendorRes.rows.length === 0) {
      return null;
    }

    const vendor = vendorRes.rows[0];
    delete vendor.password;

    const actualVendorId = Number(vendor.vendor_id);

    // Fetch vendor menu items
    const itemsRes = await query(
      `SELECT * FROM items WHERE vendor_id = ? ORDER BY item_id DESC`,
      [actualVendorId]
    ).catch(() => ({ rows: [] }));

    // Fetch vendor orders safely using LEFT JOIN
    const ordersRes = await query(
      `SELECT o.order_id, o.user_id, o.vendor_id, 
              COALESCE(NULLIF(o.customer_name, ''), NULLIF(u.name, ''), 'Resident Customer') as customer_name,
              COALESCE(NULLIF(o.customer_phone, ''), NULLIF(u.phone, ''), '') as phone,
              COALESCE(NULLIF(o.delivery_address, ''), NULLIF(u.address, ''), '') as delivery_address,
              COALESCE(o.remarks, '') as remarks,
              o.total_amount, o.status, COALESCE(o.created_at, o.order_timestamp) as created_at
       FROM orders o
       LEFT JOIN users u ON o.user_id = u.user_id
       WHERE o.vendor_id = ?
       ORDER BY o.order_id DESC`,
      [actualVendorId]
    ).catch(() => ({ rows: [] }));

    // Batch load order details
    const orderIds = (ordersRes.rows || []).map(o => o.order_id);
    let orderDetailsMap = {};
    if (orderIds.length > 0) {
      const placeholders = orderIds.map(() => '?').join(',');
      const detailsRes = await query(
        `SELECT od.*, COALESCE(od.item_name, i.item_name, 'Item') as item_name
         FROM order_details od
         LEFT JOIN items i ON od.item_id = i.item_id
         WHERE od.order_id IN (${placeholders})`,
        orderIds
      ).catch(() => ({ rows: [] }));

      (detailsRes.rows || []).forEach(dt => {
        if (!orderDetailsMap[dt.order_id]) orderDetailsMap[dt.order_id] = [];
        orderDetailsMap[dt.order_id].push(dt);
      });
    }

    const orders = (ordersRes.rows || []).map(o => {
      const rawItems = orderDetailsMap[o.order_id] || [];
      // Normalize each item so AlarmOverlay can read price/item_total correctly
      const normalizedItems = rawItems.map(it => ({
        ...it,
        item_name: it.item_name || 'Item',
        quantity: Number(it.quantity || 1),
        price: Number(it.price || it.unit_price || 0),
        unit_price: Number(it.unit_price || it.price || 0),
        item_total: Number(it.item_total || (Number(it.price || it.unit_price || 0) * Number(it.quantity || 1)))
      }));
      // Recalculate total from items if DB total_amount is 0 or missing
      const dbTotal = Number(o.total_amount || 0);
      const computedTotal = normalizedItems.reduce((acc, it) => acc + it.item_total, 0);
      const finalTotal = dbTotal > 0 ? dbTotal : computedTotal;

      return {
        ...o,
        customer_name: o.customer_name || 'Resident',
        total_amount: finalTotal,
        remarks: o.remarks || '',
        notes: o.remarks || '',
        instructions: o.remarks || '',
        delivery_instructions: o.remarks || '',
        created_at: formatISTISO(o.created_at),
        created_at_readable: formatISTReadable(o.created_at),
        items: normalizedItems
      };
    });

    // Fetch subscription and payments (prioritize ACTIVE subscriptions with latest end_date)
    const subRes = await query(
      `SELECT * FROM subscriptions 
       WHERE vendor_id = ? 
       ORDER BY CASE WHEN UPPER(status) = 'ACTIVE' THEN 1 ELSE 2 END, end_date DESC, subscription_id DESC 
       LIMIT 1`,
      [actualVendorId]
    ).catch(() => ({ rows: [] }));

    // Fetch service enquiries if vendor is a Service provider
    let enquiries = [];
    const vendorType = vendor.vendor_type || 'product';
    if (vendorType === 'service') {
      const enquiriesRes = await query(
        `SELECT * FROM enquiries WHERE vendor_id = ? ORDER BY enquiry_id DESC`,
        [actualVendorId]
      ).catch(() => ({ rows: [] }));
      enquiries = (enquiriesRes.rows || []).map(r => ({
        ...r,
        enquiry_id: Number(r.enquiry_id),
        vendor_id: Number(r.vendor_id),
        society_id: r.society_id ? Number(r.society_id) : null
      }));
    }

    const payRes = await query(
      `SELECT * FROM payments WHERE vendor_id = ? ORDER BY payment_id DESC`,
      [actualVendorId]
    ).catch(() => ({ rows: [] }));

    const normalizedItems = (itemsRes.rows || []).map(item => {
      const finalImg = normalizeImageUrl(item.image_url, DEFAULT_PRODUCT_SERVICE_IMAGE);
      return {
        ...item,
        image_url: finalImg,
        image: finalImg,
        imageUrl: finalImg,
        photo_url: finalImg,
        photo: finalImg,
        images: finalImg ? [finalImg] : []
      };
    });

    // Normalize vendor classification and zone coverage attributes
    vendor.merchant_id = Number(vendor.vendor_id);
    vendor.merchant_name = vendor.vendor_name || vendor.owner_name || '';
    vendor.merchant_id = Number(vendor.vendor_id);
    vendor.merchant_name = vendor.vendor_name || vendor.owner_name || '';
    vendor.shop_id = String(vendor.vendor_id);
    vendor.id = String(vendor.vendor_id);
    vendor.public_id = vendor.public_id || ('vnd@' + String(vendor.vendor_id).padStart(4, '0'));
    vendor.store_name = vendor.store_name || vendor.shop_name || "InPinch Partner Store";
    vendor.vendor_name = vendor.vendor_name || vendor.owner_name || '';
    vendor.owner_name = vendor.vendor_name || vendor.owner_name || '';
    vendor.email = vendor.email || '';
    vendor.address = vendor.address || '';
    vendor.area = vendor.area || vendor.location || '';
    vendor.location = vendor.area || vendor.location || '';
    vendor.city = vendor.city || '';
    vendor.state = vendor.state || '';
    vendor.pincode = vendor.pincode || '';
    vendor.bank_name = vendor.bank_name || '';
    vendor.ifsc_code = vendor.ifsc_code || '';
    vendor.account_holder_name = vendor.account_holder_name || '';

    // Calculate live payment eligibility and mask account numbers
    const eligibility = await getVendorPaymentEligibility(vendor);
    vendor.is_online_eligible = eligibility.is_online_eligible;
    vendor.eligible_payment_methods = eligibility.eligible_methods;
    vendor.default_payment_method = eligibility.default_method;
    vendor.payment_eligibility = eligibility;
    vendor.account_number = maskAccountNumber(vendor.account_number || vendor.bank_account_number);
    vendor.bank_account_number = vendor.account_number;
    vendor.gstin = String(vendor.gstin || vendor.gst_number || '').trim().toUpperCase();
    vendor.gst_number = vendor.gstin;
    vendor.pan_number = String(vendor.pan_number || '').trim().toUpperCase();
    vendor.vendor_type = vendorType;

    vendor.can_add_items = vendor.can_add_items !== false && vendorType === 'product';
    vendor.location_type = vendor.location_type || 'society';
    vendor.is_global_coverage = Boolean(vendor.is_global_coverage);
    vendor.delivery_radius_km = Number(vendor.delivery_radius_km || 0);
    vendor.selected_zones = typeof vendor.selected_zones === 'string' ? (JSON.parse(vendor.selected_zones || '[]')) : (vendor.selected_zones || []);
    vendor.shop_number = vendor.shop_number || vendor.shop_no || '';
    vendor.shop_no = vendor.shop_number || vendor.shop_no || '';
    if (vendor.logo) vendor.logo = normalizeImageUrl(vendor.logo);
    if (vendor.shop_image) vendor.shop_image = normalizeImageUrl(vendor.shop_image);
    vendor.logo_url = vendor.logo || vendor.shop_image || null;
    vendor.banner_image = vendor.banner_image ? normalizeImageUrl(vendor.banner_image) : null;
    vendor.shop_banner = vendor.banner_image;
    vendor.owner_photo = vendor.owner_photo ? normalizeImageUrl(vendor.owner_photo) : null;
    vendor.owner_image = vendor.owner_photo;
    vendor.owner_phone = vendor.owner_phone || vendor.phone_number || '';
    const completion = this.computeMerchantProfileCompletion(vendor);
    vendor.profile_completed = completion.profile_completed;
    vendor.next_step = completion.next_step;
    vendor.missing_fields = completion.missing_fields;
    vendor.business_type_selected = vendor.business_type_selected !== false;

    const latestSub = subRes.rows && subRes.rows[0] ? subRes.rows[0] : null;
    let daysRemaining = 0;
    let isSubActive = false;
    if (latestSub && String(latestSub.status).toUpperCase() === 'ACTIVE' && latestSub.end_date) {
      const end = new Date(latestSub.end_date).getTime();
      const diff = end - Date.now();
      daysRemaining = Math.max(0, Math.ceil(diff / (1000 * 60 * 60 * 24)));
      isSubActive = daysRemaining > 0;
    }

    vendor.subscription_status = isSubActive ? 'ACTIVE' : (latestSub ? latestSub.status : 'NONE');
    vendor.subscription_end_date = latestSub?.end_date || null;
    vendor.days_remaining = daysRemaining;
    vendor.subscription_tier = vendor.subscription_tier || latestSub?.plan_name || 'Monthly Merchant Plan';

    if (latestSub) {
      latestSub.days_remaining = daysRemaining;
      latestSub.days_left = daysRemaining;
      latestSub.is_expired = !isSubActive;
    }

    return {
      vendor,
      merchant: vendor,
      items: normalizedItems,
      orders,
      enquiries,
      subscription: latestSub,
      payments: payRes.rows || []
    };
  }

  /**
   * Validates that a target category (by ID, slug, name, or alias) exists, is active,
   * and is compatible with the merchant's immutable vendor_type ('product' | 'service').
   * Returns the canonical category name from the categories table.
   */
  async validateAndResolveCategoryForMerchant(categoryInput, currentVendorType) {
    if (categoryInput === undefined || categoryInput === null || String(categoryInput).trim() === '') {
      throw new Error('Invalid or nonexistent business category selected.');
    }

    const val = String(categoryInput).trim();
    let catRow = null;

    if (/^\d+$/.test(val)) {
      const r = await query(
        `SELECT category_id, name, slug, type, is_active FROM categories WHERE category_id = ? LIMIT 1`,
        [parseInt(val, 10)]
      );
      catRow = r.rows?.[0] || null;
    }

    if (!catRow) {
      const r = await query(
        `SELECT category_id, name, slug, type, is_active
         FROM categories
         WHERE LOWER(slug) = LOWER(?) OR LOWER(name) = LOWER(?)
         LIMIT 1`,
        [val, val]
      );
      catRow = r.rows?.[0] || null;
    }

    if (!catRow) {
      const { getCanonicalSlugForAlias } = require('../utils/categoryMapping');
      const canonicalSlug = getCanonicalSlugForAlias(val);
      if (canonicalSlug) {
        const r = await query(
          `SELECT category_id, name, slug, type, is_active
           FROM categories
           WHERE LOWER(slug) = LOWER(?) OR LOWER(name) = LOWER(?)
           LIMIT 1`,
          [canonicalSlug, canonicalSlug]
        );
        catRow = r.rows?.[0] || null;
      }
    }

    if (!catRow || !catRow.is_active) {
      throw new Error(`Invalid or nonexistent business category "${val}".`);
    }

    const catType = String(catRow.type || 'all').trim().toLowerCase();
    const merchantType = String(currentVendorType || 'product').trim().toLowerCase();

    if (catType !== 'all' && catType !== merchantType) {
      throw new Error(
        `Category "${catRow.name}" (${catType}) is not compatible with ${merchantType.toUpperCase()} merchant type. Merchant type cannot be changed.`
      );
    }

    return catRow.name;
  }

  /**
   * Updates store profile, business hours, GST, delivery charges, address, bank details, and store status.
   */
  async updateStoreSettings(vendorIdParam, settings) {
    const rawIdStr = String(vendorIdParam || '').trim();
    const isPureNum = /^\d+$/.test(rawIdStr);
    const numId = isPureNum ? parseInt(rawIdStr, 10) : 0;

    const {
      store_name, logo, logo_url, store_logo, shop_image, image_url, image, photo, avatar, avatar_url, description, phone_number, phone,
      gst_number, gstin, gst, gstNumber, pan_number, pan, panNumber,
      opening_time, closing_time, working_days, business_type,
      min_order_value, max_quantity_limit, delivery_charge, gst_percentage, service_charge_percentage,
      vendor_name, contact_person, merchant_name, owner_name, email,
      address, location_address, area, city, state, pincode, location,
      bank_name, account_number, bank_account_number, ifsc_code, ifsc, ifscCode, account_holder_name,
      whatsapp_number, shop_number, shop_no, category, vendor_type, location_type,
      banner_image, banner_url, shop_banner, store_banner,
      owner_photo, owner_image, owner_avatar, owner_phone, owner_contact,
      is_global_coverage, delivery_radius_km, selected_zones, upi_id, qr_code, qr_code_url
    } = settings;

    const finalVendorName = String(vendor_name || contact_person || merchant_name || owner_name || '').trim();
    const finalEmail = String(email || '').trim().toLowerCase();
    const finalPhone = String(phone_number || phone || '').trim();
    const finalAddress = String(address || location_address || '').trim();
    const finalArea = String(area || location || '').trim();
    const finalLocation = String(location || area || '').trim();
    const finalCity = String(city || '').trim();
    const finalState = String(state || '').trim();
    const finalPincode = String(pincode || '').trim();
    const finalShopNumber = String(shop_number || shop_no || '').trim();
    const finalCategory = String(category || '').trim();
    const pd = (typeof settings.payment_details === 'object' && settings.payment_details !== null) ? settings.payment_details : {};
    const td = (typeof settings.tax_details === 'object' && settings.tax_details !== null) ? settings.tax_details : {};
    const bd = (typeof settings.business_details === 'object' && settings.business_details !== null) ? settings.business_details : {};

    const finalBankName = String(bank_name || pd.bank_name || pd.bankName || pd.bank || '').trim();
    const finalAccountNumber = String(account_number || bank_account_number || pd.account_number || pd.bank_account_number || pd.accountNumber || '').trim();
    const finalIfscCode = String(ifsc_code || ifsc || ifscCode || pd.ifsc_code || pd.ifsc || pd.ifscCode || '').trim().toUpperCase();
    const finalAccountHolderName = String(account_holder_name || pd.account_holder_name || pd.accountHolderName || '').trim();
    const finalUpiId = String(upi_id || pd.upi_id || pd.upiId || pd.upi || '').trim();
    const finalQrCode = String(qr_code || qr_code_url || pd.qr_code || pd.qr_code_url || pd.qrCodeUrl || pd.upi_qr_code || '').trim();
    const finalWhatsappNumber = String(whatsapp_number || '').trim();

    if (finalAccountNumber || finalIfscCode) {
      const bankVal = validateBankDetailsPayload({
        account_number: finalAccountNumber,
        ifsc_code: finalIfscCode,
        account_holder_name: finalAccountHolderName,
        bank_name: finalBankName
      });
      if (bankVal.hasBankDetails && !bankVal.isValid) {
        throw new Error(bankVal.errors[0]);
      }
    }

    let finalGst = String(gst_number || gstin || gst || gstNumber || td.gstin || td.gst_number || td.gst || bd.gstin || bd.gst_number || '').trim().toUpperCase();
    let finalPan = String(pan_number || pan || panNumber || td.pan_number || td.pan || bd.pan_number || bd.pan || '').trim().toUpperCase();

    // Auto-extract 10-digit PAN from 15-character GSTIN if PAN is omitted
    if (!finalPan && finalGst.length === 15) {
      finalPan = finalGst.substring(2, 12);
    }

    const finalOpening = opening_time || '';
    const finalClosing = closing_time || '';
    const finalWorkingDays = working_days || '';
    const finalBusinessType = business_type || '';
    const finalVendorType = vendor_type || '';
    const finalLocationType = location_type || '';

    // Fetch prior vendor data to inspect current locked fields
    const currentRes = await query(`SELECT * FROM vendors WHERE vendor_id = ? OR public_id = ?`, [numId, rawIdStr]);
    const currentVendor = currentRes.rows && currentRes.rows.length > 0 ? currentRes.rows[0] : {};

    // 1. Permanent Merchant Type Lock once business_type_selected is true (if not yet selected, allow initial selection)
    const requestedVendorType = vendor_type ?? settings.vendorType ?? settings.merchant_type ?? settings.merchantType ?? settings.selling_type ?? settings.sellingType;
    let resolvedVendorTypeToSave = '';
    let resolvedCanAddItems = null;
    let markBusinessTypeSelected = false;
    if (requestedVendorType !== undefined && requestedVendorType !== null && String(requestedVendorType).trim() !== '') {
      let incomingType = String(requestedVendorType).trim().toLowerCase();
      if (['items', 'selling_items', 'products', 'product'].includes(incomingType)) incomingType = 'product';
      else if (['services', 'selling_services', 'service'].includes(incomingType)) incomingType = 'service';

      if (!['product', 'service'].includes(incomingType)) {
        throw new Error('Invalid merchant type. Must be "product" (Selling Items) or "service" (Selling Services).');
      }

      const currentType = String(currentVendor.vendor_type || 'product').trim().toLowerCase();
      const alreadyLocked = currentVendor.business_type_selected !== false;
      if (alreadyLocked && incomingType !== currentType) {
        throw new Error('Merchant type is permanently locked and cannot be changed after registration.');
      }
      resolvedVendorTypeToSave = incomingType;
      resolvedCanAddItems = incomingType === 'product';
      markBusinessTypeSelected = true;
    }

    // 2. Allow Business Category Changes when valid, active, and compatible with Merchant Type
    const effectiveVendorType = resolvedVendorTypeToSave || currentVendor.vendor_type || 'product';
    const rawCategoryInput = category !== undefined ? category : (settings.category_id ?? settings.categoryId ?? settings.business_category ?? settings.businessCategory);
    let resolvedCategoryToSave = '';
    if (rawCategoryInput !== undefined && rawCategoryInput !== null && String(rawCategoryInput).trim() !== '') {
      resolvedCategoryToSave = await this.validateAndResolveCategoryForMerchant(
        rawCategoryInput,
        effectiveVendorType
      );
    }

    // 3. Mobile Number Update through Settings with validation & verification
    if (finalPhone) {
      const cleanedDigits = finalPhone.replace(/\D/g, '');
      const last10 = cleanedDigits.slice(-10);
      if (cleanedDigits.length < 10 || last10.length !== 10) {
        throw new Error('Invalid mobile number format. Please provide a valid 10-digit mobile number.');
      }

      const currentPhoneDigits = String(currentVendor.phone_number || '').replace(/\D/g, '').slice(-10);
      if (last10 !== currentPhoneDigits) {
        // Check duplicate across vendors
        const existingVendor = await query(
          `SELECT vendor_id FROM vendors 
           WHERE (phone_number = ? OR RIGHT(REGEXP_REPLACE(phone_number, '\\D', '', 'g'), 10) = ?) 
             AND vendor_id != ? AND public_id != ?`,
          [finalPhone, last10, numId, rawIdStr]
        );
        if (existingVendor.rows && existingVendor.rows.length > 0) {
          throw new Error('This phone number is already registered to another vendor.');
        }

        // Check duplicate across users
        const existingUser = await query(
          `SELECT user_id FROM users 
           WHERE (phone = ? OR RIGHT(REGEXP_REPLACE(phone, '\\D', '', 'g'), 10) = ?)
             AND NOT (user_id LIKE 'usr_v_%')`,
          [finalPhone, last10]
        );
        if (existingUser.rows && existingUser.rows.length > 0) {
          throw new Error('This phone number is already registered to another account.');
        }

        // Verification check
        const otpCode = settings.otp || settings.otp_code || settings.code;
        if (otpCode) {
          const { verifyOTP } = require('../utils/auth');
          const otpResult = verifyOTP(last10, otpCode);
          if (!otpResult.valid) {
            throw new Error(otpResult.reason || 'Invalid or expired OTP for mobile number verification.');
          }
        } else if (settings.is_verified !== true && settings.verified !== true && !settings._skip_otp_check) {
          throw new Error('OTP verification is required to update mobile number.');
        }
      }
    }

    // Check if new email is already taken by another vendor
    if (finalEmail) {
      const existingEmail = await query(`SELECT vendor_id FROM vendors WHERE LOWER(email) = LOWER(?) AND vendor_id != ? AND public_id != ?`, [finalEmail, numId, rawIdStr]);
      if (existingEmail.rows && existingEmail.rows.length > 0) {
        throw new Error('This email address is already registered to another vendor.');
      }
    }

    // Check if store_name (shop name) conflicts with another vendor in the same society
    if (store_name && store_name.trim() !== '') {
      const currentVendorRes = await query(`SELECT vendor_id, society_id FROM vendors WHERE vendor_id = ? OR public_id = ?`, [numId, rawIdStr]);
      if (currentVendorRes.rows && currentVendorRes.rows.length > 0) {
        const targetSocId = currentVendorRes.rows[0].society_id;
        const currentVid = currentVendorRes.rows[0].vendor_id;
        const nameDup = await query(
          `SELECT vendor_id FROM vendors WHERE society_id = ? AND vendor_id != ? AND LOWER(TRIM(store_name)) = LOWER(TRIM(?))`,
          [targetSocId, currentVid, store_name]
        );
        if (nameDup.rows && nameDup.rows.length > 0) {
          throw new Error('A shop with this name already exists in this society.');
        }
      }
    }

    const candidateLogo = logo || logo_url || store_logo || shop_image || image_url || image || photo || avatar || avatar_url;
    let logoUrl = candidateLogo && typeof candidateLogo === 'string' && candidateLogo.trim() !== '' ? candidateLogo.trim() : null;
    const candidateBanner = banner_image || banner_url || shop_banner || store_banner;
    const bannerUrl = candidateBanner && typeof candidateBanner === 'string' && candidateBanner.trim() !== '' ? candidateBanner.trim() : '';
    const candidateOwnerPhoto = owner_photo || owner_image || owner_avatar;
    const ownerPhotoUrl = candidateOwnerPhoto && typeof candidateOwnerPhoto === 'string' && candidateOwnerPhoto.trim() !== '' ? candidateOwnerPhoto.trim() : '';

    // Upgrade insecure Render URLs to HTTPS
    if (logoUrl && typeof logoUrl === 'string' && logoUrl.startsWith('http://') && logoUrl.includes('onrender.com')) {
      logoUrl = logoUrl.replace(/^http:\/\//i, 'https://');
    }

    if (logoUrl && typeof logoUrl === 'string' && (logoUrl.startsWith('data:image') || logoUrl.length > 200) && !logoUrl.startsWith('http://') && !logoUrl.startsWith('https://')) {
      try {
        const fs = require('fs');
        const path = require('path');
        let cleanBase64 = logoUrl.trim();
        let ext = 'jpg';
        const dataUriMatch = cleanBase64.match(/^data:(image\/[a-zA-Z0-9\+\-\.]+);base64,(.+)$/i);
        if (dataUriMatch) {
          cleanBase64 = dataUriMatch[2];
          ext = dataUriMatch[1].split('/')[1] || 'jpg';
          if (ext === 'jpeg' || ext === 'avif' || ext === 'heic' || ext === 'heif') ext = 'jpg';
        }
        const timestamp = Date.now();
        const savedFilename = `upload-${timestamp}-${Math.floor(Math.random() * 10000)}.${ext}`;
        const uploadDir = path.join(__dirname, '../../public/uploads');
        if (!fs.existsSync(uploadDir)) {
          fs.mkdirSync(uploadDir, { recursive: true });
        }
        const filePath = path.join(uploadDir, savedFilename);
        const buffer = Buffer.from(cleanBase64, 'base64');
        fs.writeFileSync(filePath, buffer);
        logoUrl = `/uploads/${savedFilename}`;
      } catch (err) {
        console.error('Error processing logo base64 in updateStoreSettings:', err.message);
      }
    }

    if (currentVendor && currentVendor.vendor_id) {
      await recordVendorFieldChanges(currentVendor.vendor_id, currentVendor, settings);
    }

    await query(
      `UPDATE vendors 
       SET store_name = COALESCE(NULLIF(?, ''), store_name),
           vendor_name = COALESCE(NULLIF(?, ''), vendor_name),
           owner_name = COALESCE(NULLIF(?, ''), owner_name, vendor_name),
           owner_phone = COALESCE(NULLIF(?, ''), owner_phone),
           email = COALESCE(NULLIF(?, ''), email),
           logo = COALESCE(NULLIF(?, ''), logo),
           shop_image = COALESCE(NULLIF(?, ''), shop_image, logo),
           banner_image = COALESCE(NULLIF(?, ''), banner_image),
           owner_photo = COALESCE(NULLIF(?, ''), owner_photo),
           description = COALESCE(NULLIF(?, ''), description),
           phone_number = COALESCE(NULLIF(?, ''), phone_number),
           whatsapp_number = COALESCE(NULLIF(?, ''), whatsapp_number),
           gst_number = COALESCE(NULLIF(?, ''), gst_number),
           gstin = COALESCE(NULLIF(?, ''), gstin),
           pan_number = COALESCE(NULLIF(?, ''), pan_number),
           address = COALESCE(NULLIF(?, ''), address),
           location_address = COALESCE(NULLIF(?, ''), location_address, address),
           area = COALESCE(NULLIF(?, ''), area),
           location = COALESCE(NULLIF(?, ''), location, area),
           city = COALESCE(NULLIF(?, ''), city),
           state = COALESCE(NULLIF(?, ''), state),
           pincode = COALESCE(NULLIF(?, ''), pincode),
           shop_number = COALESCE(NULLIF(?, ''), shop_number),
           shop_no = COALESCE(NULLIF(?, ''), shop_no, shop_number),
           category = COALESCE(NULLIF(?, ''), category),
           vendor_type = COALESCE(NULLIF(?, ''), vendor_type),
           can_add_items = COALESCE(?, can_add_items),
           business_type_selected = CASE WHEN ? THEN TRUE ELSE business_type_selected END,
           bank_name = COALESCE(NULLIF(?, ''), bank_name),
           account_number = COALESCE(NULLIF(?, ''), account_number),
           bank_account_number = COALESCE(NULLIF(?, ''), bank_account_number, account_number),
           ifsc_code = COALESCE(NULLIF(?, ''), ifsc_code),
           account_holder_name = COALESCE(NULLIF(?, ''), account_holder_name),
           bank_verification_status = CASE WHEN NULLIF(?, '') IS NOT NULL OR NULLIF(?, '') IS NOT NULL THEN 'PENDING_VERIFICATION' ELSE bank_verification_status END,
           payout_status = CASE WHEN NULLIF(?, '') IS NOT NULL OR NULLIF(?, '') IS NOT NULL THEN 'PENDING_VERIFICATION' ELSE payout_status END,
           bank_details_updated_at = CASE WHEN NULLIF(?, '') IS NOT NULL OR NULLIF(?, '') IS NOT NULL THEN CURRENT_TIMESTAMP ELSE bank_details_updated_at END,
           upi_id = COALESCE(NULLIF(?, ''), upi_id),
           qr_code = COALESCE(NULLIF(?, ''), qr_code),
           opening_time = COALESCE(NULLIF(?, ''), opening_time),
           closing_time = COALESCE(NULLIF(?, ''), closing_time), 
           working_days = COALESCE(NULLIF(?, ''), working_days),
           business_type = COALESCE(NULLIF(?, ''), business_type),
           min_order_value = COALESCE(?, min_order_value), 
           max_quantity_limit = COALESCE(?, max_quantity_limit),
           delivery_charge = COALESCE(?, delivery_charge), 
           gst_percentage = COALESCE(?, gst_percentage), 
           service_charge_percentage = COALESCE(?, service_charge_percentage)
       WHERE vendor_id = ? OR public_id = ?`,
      [
        store_name ? String(store_name).trim() : '',
        finalVendorName,
        finalVendorName,
        String(owner_phone || owner_contact || '').trim(),
        finalEmail,
        logoUrl || '',
        logoUrl || '',
        bannerUrl,
        ownerPhotoUrl,
        description !== undefined ? String(description).trim() : '',
        finalPhone,
        finalWhatsappNumber,
        finalGst,
        finalGst,
        finalPan,
        finalAddress,
        finalAddress,
        finalArea,
        finalLocation,
        finalCity,
        finalState,
        finalPincode,
        finalShopNumber,
        finalShopNumber,
        resolvedCategoryToSave || '',
        resolvedVendorTypeToSave,
        resolvedCanAddItems,
        markBusinessTypeSelected,
        finalBankName,
        finalAccountNumber,
        finalAccountNumber,
        finalIfscCode,
        finalAccountHolderName,
        finalAccountNumber,
        finalIfscCode,
        finalAccountNumber,
        finalIfscCode,
        finalAccountNumber,
        finalIfscCode,
        finalUpiId,
        finalQrCode,
        finalOpening,
        finalClosing,
        finalWorkingDays,
        finalBusinessType,
        min_order_value !== undefined ? Number(min_order_value) : null,
        max_quantity_limit !== undefined ? Number(max_quantity_limit) : null,
        delivery_charge !== undefined ? Number(delivery_charge) : null,
        gst_percentage !== undefined ? Number(gst_percentage) : null,
        service_charge_percentage !== undefined ? Number(service_charge_percentage) : null,
        numId,
        rawIdStr
      ]
    );

    const updatedRes = await query(`SELECT * FROM vendors WHERE vendor_id = ? OR public_id = ?`, [numId, rawIdStr]);
    const updatedVendor = updatedRes.rows && updatedRes.rows.length > 0 ? updatedRes.rows[0] : {};
    const memoryCache = require('../utils/cache');
    memoryCache.clear();
    delete updatedVendor.password;
    delete updatedVendor.password_hash;
    updatedVendor.updated_at = new Date().toISOString();
    updatedVendor.gstin = String(updatedVendor.gstin || updatedVendor.gst_number || '').trim().toUpperCase();
    updatedVendor.gst_number = updatedVendor.gstin;
    updatedVendor.pan_number = String(updatedVendor.pan_number || '').trim().toUpperCase();
    if (updatedVendor.logo) updatedVendor.logo = normalizeImageUrl(updatedVendor.logo);
    const finalLogo = updatedVendor.logo || (logoUrl ? normalizeImageUrl(logoUrl) : null);

    const updateEligibility = await getVendorPaymentEligibility(updatedVendor);
    updatedVendor.is_online_eligible = updateEligibility.is_online_eligible;
    updatedVendor.eligible_payment_methods = updateEligibility.eligible_methods;
    updatedVendor.default_payment_method = updateEligibility.default_method;
    updatedVendor.payment_eligibility = updateEligibility;
    updatedVendor.account_number = maskAccountNumber(updatedVendor.account_number);
    updatedVendor.bank_account_number = updatedVendor.account_number;

    updatedVendor.banner_image = updatedVendor.banner_image ? normalizeImageUrl(updatedVendor.banner_image) : null;
    updatedVendor.shop_banner = updatedVendor.banner_image;
    updatedVendor.owner_photo = updatedVendor.owner_photo ? normalizeImageUrl(updatedVendor.owner_photo) : null;
    updatedVendor.owner_image = updatedVendor.owner_photo;
    updatedVendor.owner_phone = updatedVendor.owner_phone || updatedVendor.phone_number || '';

    const completion = this.computeMerchantProfileCompletion(updatedVendor);
    updatedVendor.profile_completed = completion.profile_completed;
    updatedVendor.next_step = completion.next_step;
    updatedVendor.missing_fields = completion.missing_fields;
    if (currentVendor && currentVendor.vendor_id) {
      await query(
        `UPDATE vendors SET profile_completed = ? WHERE vendor_id = ?`,
        [completion.profile_completed, currentVendor.vendor_id]
      ).catch(() => {});
    }

    return {
      logo: finalLogo,
      banner_image: updatedVendor.banner_image,
      owner_photo: updatedVendor.owner_photo,
      profile_completed: completion.profile_completed,
      next_step: completion.next_step,
      missing_fields: completion.missing_fields,
      vendor: updatedVendor
    };
  }

  /**
   * Computes deterministic profile completion status for a merchant record.
   */
  computeMerchantProfileCompletion(vendor = {}) {
    const missing_fields = [];
    const storeName = String(vendor.store_name || '').trim();
    const ownerName = String(vendor.owner_name || vendor.vendor_name || '').trim();
    const phone = String(vendor.phone_number || '').trim();
    const city = String(vendor.city || '').trim();
    const hasSocietyOrArea = Boolean(vendor.society_id) || (Boolean(String(vendor.area || vendor.location || '').trim()) && Boolean(String(vendor.pincode || '').trim()));
    const category = String(vendor.category || '').trim();

    if (!storeName || storeName === 'My Store') missing_fields.push('store_name');
    if (!ownerName || ownerName === 'Merchant') missing_fields.push('owner_name');
    if (!phone) missing_fields.push('phone_number');
    if (!city) missing_fields.push('city');
    if (!hasSocietyOrArea) missing_fields.push('society_id');
    if (vendor.business_type_selected === false) missing_fields.push('vendor_type');
    if (!category || category.toLowerCase() === 'general') missing_fields.push('category');

    const profile_completed = missing_fields.length === 0;
    return {
      profile_completed,
      next_step: profile_completed ? null : 'complete_profile',
      missing_fields
    };
  }

  /**
   * Processes subscription renewal safely via SubscriptionService (₹5,999/yr, online payment only, coupons).
   */
  async renewSubscription(vendorId, paymentMethod, transactionId, extraPaymentDetails = {}) {
    const subscriptionService = require('./subscriptionService');
    const result = await subscriptionService.subscribe({
      vendorId,
      couponCode: extraPaymentDetails.coupon_code || extraPaymentDetails.couponCode,
      paymentMethod: paymentMethod || 'ONLINE',
      transactionId: transactionId || extraPaymentDetails.razorpay_payment_id || extraPaymentDetails.transaction_id
    });

    return {
      startDateStr: result.start_date,
      endDateStr: result.end_date,
      final_price: result.final_price,
      discount_amount: result.discount_amount,
      coupon_applied: result.coupon_applied
    };
  }

  /**
   * Deletes vendor store and associated catalog items from database.
   */
  async deleteVendorStore(vendorIdParam) {
    const rawIdStr = String(vendorIdParam || '').trim();
    const isPureNum = /^\d+$/.test(rawIdStr);

    let vendorRes;
    if (isPureNum) {
      const numId = parseInt(rawIdStr, 10);
      vendorRes = await query(`SELECT vendor_id, store_name, status FROM vendors WHERE vendor_id = ?`, [numId]);
    } else {
      vendorRes = await query(`SELECT vendor_id, store_name, status FROM vendors WHERE public_id = ? OR CAST(vendor_id AS TEXT) = ?`, [rawIdStr, rawIdStr]);
    }

    if (!vendorRes.rows || vendorRes.rows.length === 0) {
      throw new Error('Vendor store not found');
    }

    const actualVendorId = Number(vendorRes.rows[0].vendor_id);
    const storeName = vendorRes.rows[0].store_name;

    if (String(vendorRes.rows[0].status || '').toUpperCase() === 'DELETED') {
      return { vendor_id: actualVendorId, store_name: storeName, already_deleted: true };
    }

    const { withTransaction } = require('../models/db');
    await withTransaction(async (txQuery) => {
      // Soft-delete store while preserving merchant record, subscriptions, payments, and orders
      await txQuery(
        `UPDATE vendors
         SET status = 'DELETED',
             deleted_at = COALESCE(deleted_at, CURRENT_TIMESTAMP),
             can_add_items = FALSE
         WHERE vendor_id = ?`,
        [actualVendorId]
      );

      // Hide catalog items & services from active storefront without deleting historical references
      await txQuery(
        `UPDATE items SET in_stock = FALSE, is_available = FALSE WHERE vendor_id = ?`,
        [actualVendorId]
      ).catch(() => {});

      await txQuery(
        `UPDATE services SET is_available = FALSE WHERE vendor_id = ?`,
        [actualVendorId]
      ).catch(() => {});

      // Mark any active/pending subscriptions as CANCELLED without deleting subscription or payment history
      await txQuery(
        `UPDATE subscriptions
         SET status = 'CANCELLED',
             cancelled_at = COALESCE(cancelled_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE vendor_id = ? AND UPPER(COALESCE(status, '')) IN ('ACTIVE', 'PENDING')`,
        [actualVendorId]
      ).catch(() => {});
    });

    // Clear cache
    const memoryCache = require('../utils/cache');
    memoryCache.clear();

    return { vendor_id: actualVendorId, store_name: storeName, soft_deleted: true };
  }

  /**
   * Fetches orders placed by a vendor when buying from another vendor (Vendor-to-Vendor B2B / B2C Purchases).
   * Matches by vendor_id, public_id, phone_number, or email in orders user_id.
   */
  async getVendorPurchases(vendorIdParam) {
    const rawIdStr = String(vendorIdParam || '').trim();
    const isPureNum = /^\d+$/.test(rawIdStr);
    const numId = isPureNum ? parseInt(rawIdStr, 10) : 0;

    // 1. Fetch buyer vendor profile
    const vendorRes = await query(
      `SELECT vendor_id, public_id, store_name, vendor_name, phone_number, email, address, city 
       FROM vendors 
       WHERE vendor_id = ? OR public_id = ? OR CAST(vendor_id AS TEXT) = ? OR phone_number = ?`,
      [numId, rawIdStr, rawIdStr, rawIdStr]
    ).catch(() => ({ rows: [] }));

    const buyerVendor = vendorRes.rows && vendorRes.rows[0] ? vendorRes.rows[0] : null;
    const buyerVendorId = buyerVendor ? String(buyerVendor.vendor_id) : rawIdStr;
    const buyerPublicId = buyerVendor ? (buyerVendor.public_id || ('vnd@' + String(buyerVendorId).padStart(4, '0'))) : rawIdStr;
    const buyerStoreName = buyerVendor ? (buyerVendor.store_name || buyerVendor.vendor_name || 'Buyer Vendor') : 'Buyer Vendor Store';
    const buyerPhone = buyerVendor ? buyerVendor.phone_number : rawIdStr;
    const buyerEmail = buyerVendor ? buyerVendor.email : '';

    // Gather all matching identifiers for this buyer vendor
    const buyerIds = Array.from(new Set([
      buyerVendorId,
      buyerPublicId,
      buyerPhone,
      buyerEmail,
      `vnd_${buyerVendorId}`,
      `vendor_${buyerVendorId}`
    ])).filter(Boolean);

    const placeholders = buyerIds.map(() => '?').join(',');

    // 2. Query orders placed by this buyer vendor
    const ordersRes = await query(
      `SELECT o.order_id, o.user_id as buyer_id, o.vendor_id as seller_vendor_id, 
              v_seller.store_name as seller_store_name, v_seller.logo as seller_store_logo,
              v_seller.phone_number as seller_phone, v_seller.address as seller_address,
              o.total_amount, o.status, COALESCE(o.created_at, o.order_timestamp) as created_at,
              o.delivery_address
       FROM orders o
       LEFT JOIN vendors v_seller ON o.vendor_id = v_seller.vendor_id
       WHERE o.user_id IN (${placeholders}) OR o.customer_id IN (${placeholders})
       ORDER BY o.order_id DESC`,
      [...buyerIds, ...buyerIds]
    ).catch(() => ({ rows: [] }));

    const dbOrders = ordersRes.rows || [];

    if (dbOrders.length === 0) {
      return [];
    }


    // 3. Populate order details
    const formattedOrders = [];
    for (const ord of dbOrders) {
      const detailsRes = await query(
        `SELECT od.*, COALESCE(od.item_name, i.item_name, 'Item') as item_name
         FROM order_details od
         LEFT JOIN items i ON od.item_id = i.item_id
         WHERE od.order_id = ?`,
        [ord.order_id]
      ).catch(() => ({ rows: [] }));

      const items = (detailsRes.rows || []).map(i => ({
        item_id: Number(i.item_id || 1),
        item_name: i.item_name || 'Item',
        quantity: Number(i.quantity || 1),
        price: Number(i.price || i.unit_price || 0),
        item_total: Number(i.item_total || (Number(i.price || i.unit_price || 0) * Number(i.quantity || 1)))
      }));

      const dateObj = ord.created_at ? new Date(ord.created_at) : new Date();

      formattedOrders.push({
        order_id: String(ord.order_id),
        buyer_vendor_id: buyerVendorId,
        buyer_public_id: buyerPublicId,
        buyer_store_name: buyerStoreName,
        seller_vendor_id: String(ord.seller_vendor_id || ''),
        seller_store_name: ord.seller_store_name || 'Partner Merchant Store',
        seller_store_logo: ord.seller_store_logo || '',
        total_amount: Number(ord.total_amount || 0),
        status: String(ord.status || 'pending').toLowerCase(),
        delivery_address: ord.delivery_address || '',
        created_at: dateObj.toISOString(),
        created_at_readable: dateObj.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST',
        items: items.length > 0 ? items : [
          { item_id: 1, item_name: 'Store Supply Item', quantity: 1, price: Number(ord.total_amount || 0), item_total: Number(ord.total_amount || 0) }
        ]
      });
    }

    return formattedOrders;
  }
}


module.exports = new VendorService();

