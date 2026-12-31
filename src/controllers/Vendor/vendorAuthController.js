const { query } = require('../../models/db');
const authConfig = require('../../config/auth');
const { hashPassword, comparePassword, generateTokens, generateOTP, verifyOTP } = require('../../utils/auth');
const { recordVendorFieldChanges } = require('../../services/vendorDiffService');
const { sendOTP: sendCentralOTP, verifyOTP: verifyCentralOTP, formatSmsErrorResponse } = require('../../services/messageCentralService');
const { sendWhatsAppOtp, formatWhatsAppErrorResponse } = require('../../services/whatsappService');
const { verifyOtpForReset, verifyChannelOtp } = require('../otpController');
const vendorService = require('../../services/vendorService');
const crypto = require('crypto');
const { generateUniquePublicId } = require('../../utils/idGenerator');
const {
  validateBankDetailsPayload,
  maskAccountNumber,
  getVendorPaymentEligibility
} = require('../../services/paymentEligibilityService');

/**
 * POST /api/vendors/register
 * Smart GSTIN / PAN Detection & Auto-Extraction Logic:
 * - If 15-char GSTIN is provided, auto-extracts 10-char PAN (chars 3-12).
 * - If 10-char PAN is provided, stores PAN.
 * - Stores both gstin and pan_number in database.
 */
async function registerVendor(req, res) {
  try {
    const body = req.body || {};

    const rawAddress = String(
      body.address || body.street_address || body.shop_address ||
      body.full_address || body.address_line1 || body.addressLine1 ||
      body.shop_number || body.shopNumber || body.shop_no || ''
    ).trim();

    const vendor_name = String(
      body.merchant_name || body.merchantName || body.vendor_name || body.owner_name || body.ownerName ||
      body.vendorName || body.name || body.owner || ''
    ).trim();

    const store_name = String(
      body.store_name || body.shop_name || body.business_name ||
      body.storeName || body.shopName || body.businessName || ''
    ).trim();

    const rawEmailInput = String(
      body.email || body.email_address || body.emailAddress || ''
    ).trim();
    const email = rawEmailInput || null;

    const password = String(
      body.password || body.pass || body.create_password || ''
    );

    let phone_number = String(
      body.phone_number || body.mobile_number || body.mobile ||
      body.phone || body.phoneNumber || body.mobileNumber || ''
    ).trim();

    const otp = String(body.otp || body.code || body.otp_code || '').trim();
    const otpChannel = body.channel || body.delivery_channel || body.method || body.otp_channel || 'sms';
    const verificationId = body.verification_id || body.verificationId || '';
    const countryCode = body.country_code || body.countryCode || body.country || body.dial_code || '';

    const area = String(
      body.area || body.society_name || body.location_name || body.society || ''
    ).trim();

    const city = String(body.city || '').trim();
    const state = String(body.state || '').trim();
    const pincode = String(body.pincode || body.pin_code || body.pinCode || '').trim();

    const whatsapp_number = String(
      body.whatsapp_number || body.whatsapp || body.merchant_whatsapp || ''
    ).trim();

    const shop_number = String(
      body.shop_number || body.shopNumber || body.shop_no || ''
    ).trim();

    const rawShopImage = String(
      body.shop_image || body.logo || body.shop_images?.[0] || body.images?.[0] || body.shopImage || ''
    ).trim();
    const shop_image = rawShopImage || null;

    // Optional Bank Details Validation
    const bankValidation = validateBankDetailsPayload({
      account_number: body.account_number || body.bank_account_number || body.accountNumber || body.bank_account || '',
      ifsc_code: body.ifsc_code || body.ifsc || body.ifscCode || body.ifsc_number || '',
      account_holder_name: body.account_holder_name || body.accountHolderName || '',
      bank_name: body.bank_name || body.bankName || body.bank || ''
    });

    const account_number = bankValidation.normalized.account_number;
    const ifsc_code = bankValidation.normalized.ifsc_code;

    // Comprehensive Field-Level Validations (Email, Password & Photo are OPTIONAL in 6th Jan OTP flow)
    const fieldErrors = {};

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (email && !emailRegex.test(email)) {
      fieldErrors.email = 'Please provide a valid email address.';
    }

    const cleanPhoneDigits = phone_number.replace(/\D/g, '');
    if (!phone_number) {
      fieldErrors.phone_number = 'Phone number is required for registration.';
    } else if (cleanPhoneDigits.length < 10) {
      fieldErrors.phone_number = 'Phone number must be at least 10 digits.';
    }

    if (!otp) {
      fieldErrors.otp = 'Mobile OTP is required for merchant registration.';
    }

    const minPassLength = authConfig?.password?.minPasswordLength || 6;
    if (password && password.length < minPassLength) {
      fieldErrors.password = `Password must be at least ${minPassLength} characters long.`;
    }

    const cleanPincode = pincode.replace(/\s/g, '');
    if (pincode && !/^\d{6}$/.test(cleanPincode)) {
      fieldErrors.pincode = 'Pincode must be a valid 6-digit number.';
    }

    const cleanWaDigits = whatsapp_number.replace(/\D/g, '');
    if (whatsapp_number && cleanWaDigits.length < 10) {
      fieldErrors.whatsapp_number = 'WhatsApp number must be at least 10 digits.';
    }

    // Shop number is OPTIONAL.
    if (shop_number && shop_number.length > 100) {
      fieldErrors.shop_number = 'Shop number must be under 100 characters.';
    }

    // Optional Bank Details Validation
    if (bankValidation.hasBankDetails && !bankValidation.isValid) {
      fieldErrors.bank_details = bankValidation.errors[0];
      if (ifsc_code && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc_code)) {
        fieldErrors.ifsc_code = 'Invalid IFSC code format. An IFSC code must be exactly 11 characters (e.g., SBIN0000001).';
      }
      if (account_number && !/^\d{9,18}$/.test(account_number)) {
        fieldErrors.account_number = 'Bank account number must be between 9 and 18 digits.';
      }
    } else if (ifsc_code) {
      const ifscRegex = /^[A-Z]{4}0[A-Z0-9]{6}$/;
      if (!ifscRegex.test(ifsc_code)) {
        fieldErrors.ifsc_code = 'Invalid IFSC code format. An IFSC code must be exactly 11 characters (e.g., SBIN0000001).' ;
      }
    }

    // Geolocation Latitude & Longitude Validation
    const rawLatitude = body.latitude !== undefined ? body.latitude : (body.lat !== undefined ? body.lat : null);
    const rawLongitude = body.longitude !== undefined ? body.longitude : (body.lng !== undefined ? body.lng : (body.lon !== undefined ? body.lon : null));

    let validatedLatitude = null;
    let validatedLongitude = null;

    if (rawLatitude !== null && rawLatitude !== undefined && String(rawLatitude).trim() !== '') {
      const numLat = Number(rawLatitude);
      if (isNaN(numLat) || numLat < -90 || numLat > 90) {
        fieldErrors.latitude = 'Invalid latitude value. Latitude must be a valid number between -90 and 90 degrees.';
      } else {
        validatedLatitude = numLat;
      }
    }

    if (rawLongitude !== null && rawLongitude !== undefined && String(rawLongitude).trim() !== '') {
      const numLon = Number(rawLongitude);
      if (isNaN(numLon) || numLon < -180 || numLon > 180) {
        fieldErrors.longitude = 'Invalid longitude value. Longitude must be a valid number between -180 and 180 degrees.';
      } else {
        validatedLongitude = numLon;
      }
    }

    // City, State & Pincode Validation
    const rawCityInput = body.city !== undefined ? String(body.city).trim() : undefined;
    const rawStateInput = body.state !== undefined ? String(body.state).trim() : undefined;
    const rawPincodeRaw = body.pincode !== undefined ? body.pincode : (body.pin_code !== undefined ? body.pin_code : body.pinCode);
    const rawPincodeInput = rawPincodeRaw !== undefined && rawPincodeRaw !== null ? String(rawPincodeRaw).trim() : undefined;

    if (rawPincodeInput !== undefined) {
      if (!/^[1-9]\d{5}$/.test(rawPincodeInput)) {
        fieldErrors.pincode = 'Invalid pincode. Please provide a valid 6-digit Indian pincode.';
      }
    }
    if (rawCityInput !== undefined) {
      if (rawCityInput.length < 2 || !/^[a-zA-Z\s.'-]+$/.test(rawCityInput)) {
        fieldErrors.city = 'Invalid city name. Please provide a valid city.';
      }
    }
    if (rawStateInput !== undefined) {
      if (rawStateInput.length < 2 || !/^[a-zA-Z\s.'-]+$/.test(rawStateInput)) {
        fieldErrors.state = 'Invalid state name. Please provide a valid state.';
      }
    }

    // Return field-level errors if any validations failed
    if (Object.keys(fieldErrors).length > 0) {
      const firstError = Object.values(fieldErrors)[0];
      return res.status(400).json({
        success: false,
        error: firstError,
        message: firstError,
        errors: fieldErrors,
        details: Object.entries(fieldErrors).map(([field, message]) => ({ field, message }))
      });
    }

    // Mandatory Backend Mobile OTP Verification (prevents unverified / bypassed / reused OTP registration)
    const otpCheck = await verifyChannelOtp({
      phone: phone_number,
      otp,
      channel: otpChannel,
      verificationId,
      countryCode
    });
    if (!otpCheck.valid) {
      return res.status(otpCheck.status || 400).json({
        success: false,
        code: otpCheck.code || 'INVALID_OTP',
        error: otpCheck.error,
        message: otpCheck.error
      });
    }

    // Store GSTIN & PAN exactly as provided (both are completely optional; vendor can register without either)
    let gstin = String(body.gstin || body.gst_number || body.gstNumber || body.gst || '').trim().toUpperCase();
    let pan_number = String(body.pan_number || body.pan || body.panNumber || '').trim().toUpperCase();

    // Auto-extract 10-char PAN if a 15-char GSTIN is provided and PAN was not explicitly provided
    if (gstin && gstin.length === 15 && !pan_number) {
      pan_number = gstin.substring(2, 12);
    }

    // Check if active/non-deleted vendor already exists
    const cleanPhone = phone_number.replace(/\D/g, '').slice(-10);
    const existingCheck = email
      ? await query(
          `SELECT * FROM vendors
           WHERE (phone_number = ? OR phone_number LIKE ? OR LOWER(email) = LOWER(?))
             AND deleted_at IS NULL
             AND UPPER(COALESCE(status, '')) != 'DELETED'`,
          [phone_number, `%${cleanPhone}`, email]
        )
      : await query(
          `SELECT * FROM vendors
           WHERE (phone_number = ? OR phone_number LIKE ?)
             AND deleted_at IS NULL
             AND UPPER(COALESCE(status, '')) != 'DELETED'`,
          [phone_number, `%${cleanPhone}`]
        );

    let existingVendor = existingCheck.rows && existingCheck.rows.length > 0 ? existingCheck.rows[0] : null;
    if (existingVendor) {
      const statusUpper = String(existingVendor.status || '').toUpperCase();
      if (statusUpper === 'ACTIVE' || statusUpper === 'APPROVED') {
        return res.status(400).json({ error: 'An active vendor store account with this mobile number/email already exists. Please log in.' });
      }
      if (statusUpper === 'BLOCKED') {
        return res.status(403).json({ error: 'Your vendor store account has been blocked by admin. Please contact support.' });
      }
    }

    // Optional Fields
    const finalVendorName = vendor_name || 'Merchant';
    const finalStoreName = store_name || 'My Store';
    const finalWhatsapp = whatsapp_number || phone_number;
    const category = String(body.category || body.business_category || body.businessCategory || 'General').trim();
    const bank_name = bankValidation.normalized.bank_name || String(body.bank_name || body.bankName || body.bank || '').trim();
    const account_holder_name = bankValidation.normalized.account_holder_name || String(body.account_holder_name || body.accountHolderName || (bankValidation.hasBankDetails ? finalVendorName : '')).trim();
    const upi_id = String(body.upi_id || body.upiId || body.upi || '').trim();
    const qr_code = String(body.qr_code || body.qr_code_url || body.upi_qr_code || body.qrCodeUrl || '').trim();

    const hashedPassword = password ? await hashPassword(password) : null;
    const userPlaceholderHash = hashedPassword || await hashPassword(crypto.randomBytes(32).toString('hex'));
    const defaultDesc = `Welcome to ${finalStoreName}! ${category} daily essentials sourced for InPinch residents.`;

    // Resolve & validate City (if city_id or city provided)
    let resolvedCityName = city;
    let resolvedStateName = state;
    if (body.city_id !== undefined && body.city_id !== null && String(body.city_id).trim() !== '') {
      const cRes = await query(`SELECT city_id, name, state FROM cities WHERE city_id = ? LIMIT 1`, [Number(body.city_id)]).catch(() => ({ rows: [] }));
      if (!cRes.rows || cRes.rows.length === 0) {
        return res.status(400).json({ success: false, error: 'Invalid city_id.', errors: { city_id: 'Invalid city_id.' } });
      }
      resolvedCityName = resolvedCityName || cRes.rows[0].name;
      resolvedStateName = resolvedStateName || cRes.rows[0].state;
    }

    // Resolve & validate Society (never create duplicate societies; verify society belongs to selected city)
    let society_id = null;
    let resolvedSocName = '';
    let resolvedSocPincode = '';
    let resolvedSocLocation = '';
    const rawSocietyId = body.society_id ?? body.societyId;
    const rawSociety = rawSocietyId ?? body.society ?? body.society_name ?? body.societyName;

    if (rawSociety !== undefined && rawSociety !== null && String(rawSociety).trim() !== '') {
      const rawStr = String(rawSociety).trim();
      let socRes;
      if (/^\d+$/.test(rawStr)) {
        socRes = await query(
          `SELECT society_id, society_name, city, state, pincode, location FROM societies WHERE society_id = ? AND LOWER(COALESCE(status, 'active')) = 'active' LIMIT 1`,
          [parseInt(rawStr, 10)]
        ).catch(() => ({ rows: [] }));
        if (!socRes.rows || socRes.rows.length === 0) {
          return res.status(400).json({ success: false, error: 'Invalid or inactive society_id.', errors: { society_id: 'Invalid or inactive society_id.' } });
        }
      } else {
        const normalizedSocName = rawStr.replace(/\s+/g, ' ');
        socRes = await query(
          `SELECT society_id, society_name, city, state, pincode, location FROM societies
           WHERE LOWER(TRIM(society_name)) = LOWER(TRIM(?))
             AND LOWER(COALESCE(status, 'active')) = 'active'
           ORDER BY society_id ASC LIMIT 1`,
          [normalizedSocName]
        ).catch(() => ({ rows: [] }));
        if (!socRes.rows || socRes.rows.length === 0) {
          return res.status(400).json({ success: false, error: 'Selected society was not found. Please select a valid society from the list.', errors: { society_id: 'Selected society was not found.' } });
        }
      }

      const socRow = socRes.rows[0];
      if (resolvedCityName && socRow.city && socRow.city.trim().toLowerCase() !== resolvedCityName.trim().toLowerCase()) {
        return res.status(400).json({
          success: false,
          error: `Selected society "${socRow.society_name}" does not belong to city "${resolvedCityName}".`,
          errors: { society_id: 'Selected society does not belong to the selected city.' }
        });
      }
      society_id = Number(socRow.society_id);
      resolvedSocName = socRow.society_name;
      resolvedCityName = resolvedCityName || socRow.city || '';
      resolvedStateName = resolvedStateName || socRow.state || '';
      resolvedSocPincode = socRow.pincode || '';
      resolvedSocLocation = socRow.location || socRow.society_name;
    }

    const address = String(body.address || body.full_address || body.shop_address || body.address_line || '').trim();
    const vendorLocation = String(body.location || body.area || body.location_name || resolvedSocLocation || address || '').trim();
    const vendorCity = String(resolvedCityName || '').trim();
    const vendorState = String(resolvedStateName || '').trim();
    const vendorPincode = String(pincode || resolvedSocPincode || '').trim();

    const rawVendorTypeInput = body.vendor_type ?? body.vendorType ?? body.business_type ?? body.selling_type ?? body.sellingType;
    const hasExplicitBusinessType = rawVendorTypeInput !== undefined && rawVendorTypeInput !== null && String(rawVendorTypeInput).trim() !== '';
    let vendor_type = 'product';
    if (hasExplicitBusinessType) {
      const vt = String(rawVendorTypeInput).toLowerCase().trim();
      vendor_type = ['service', 'services', 'selling_services'].includes(vt) ? 'service' : 'product';
    }
    const can_add_items = vendor_type === 'product';

    // Validate category compatibility if an explicit category was supplied
    let resolvedCategory = category;
    if (category && category.toLowerCase() !== 'general') {
      resolvedCategory = await vendorService.validateAndResolveCategoryForMerchant(category, vendor_type);
    }

    const completionInfo = vendorService.computeMerchantProfileCompletion({
      store_name: finalStoreName,
      owner_name: finalVendorName,
      vendor_name: finalVendorName,
      phone_number,
      city: vendorCity,
      society_id,
      area: vendorLocation,
      pincode: vendorPincode,
      category: resolvedCategory,
      business_type_selected: hasExplicitBusinessType
    });

    // When bank details are omitted, vendor store defaults to COD only and payout_status = BANK_DETAILS_REQUIRED.
    const hasBankDetails = Boolean(account_number && ifsc_code);
    const bankVerificationStatus = hasBankDetails ? 'PENDING_VERIFICATION' : 'NOT_PROVIDED';
    const payoutStatus = hasBankDetails ? 'PENDING_VERIFICATION' : 'BANK_DETAILS_REQUIRED';
    const defaultPaymentMethods = hasBankDetails ? ['COD', 'ONLINE', 'UPI'] : ['COD'];
    const accepted_payment_methods = JSON.stringify(body.accepted_payment_methods || body.payment_methods || defaultPaymentMethods);

    const utcNow = new Date().toISOString();

    let vendor_id = null;
    let registeredLat = validatedLatitude;
    let registeredLon = validatedLongitude;

    if (existingVendor) {
      // Update existing rejected/hold vendor record with new details and move to PENDING status
      vendor_id = Number(existingVendor.vendor_id);
      await recordVendorFieldChanges(vendor_id, existingVendor, body);
      await query(
        `UPDATE vendors SET 
                    vendor_name = ?, store_name = ?, email = ?, phone_number = ?, password = ?, password_hash = ?, 
                    gstin = ?, pan_number = ?, shop_number = ?, shop_no = ?, address = ?, location = ?, city = ?, state = ?, pincode = ?, 
                    shop_image = ?, logo = ?, category = ?, 
                    account_number = ?, bank_account_number = ?, ifsc_code = ?,
                    bank_name = COALESCE(NULLIF(?, ''), bank_name), account_holder_name = COALESCE(NULLIF(?, ''), account_holder_name),
                    bank_verification_status = ?, payout_status = ?,
                    bank_details_updated_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE bank_details_updated_at END,
                    society_id = COALESCE(?, society_id), area = COALESCE(NULLIF(?, ''), area),
                    latitude = COALESCE(?, latitude), longitude = COALESCE(?, longitude),
                    profile_completed = ?, business_type_selected = ?,
                    status = 'PENDING', has_resubmitted = TRUE, resubmitted_at = CURRENT_TIMESTAMP
                 WHERE vendor_id = ?`,
        [finalVendorName, finalStoreName, email, phone_number, hashedPassword, hashedPassword, gstin, pan_number, shop_number, shop_number, address || shop_number || area || vendorLocation || '', vendorLocation || resolvedSocName || area || '', vendorCity, vendorState, vendorPincode, shop_image, shop_image, existingVendor.category || resolvedCategory, account_number, account_number, ifsc_code, bank_name, account_holder_name, bankVerificationStatus, payoutStatus, hasBankDetails, society_id, resolvedSocName || area, validatedLatitude, validatedLongitude, completionInfo.profile_completed, hasExplicitBusinessType, vendor_id]
      );
    } else {
      // Generate standardized Option B public_id (vnd@XXXX)
      const vendorPublicId = await generateUniquePublicId('vendor', query);

      // Insert new vendor record
      const vendorRes = await query(
        `INSERT INTO vendors (society_id, area, vendor_name, owner_name, public_id, gst_number, gstin, pan_number, phone_number, email, password, password_hash, store_name, category, shop_number, shop_no, address, location, city, state, pincode, logo, shop_image, description, account_number, bank_account_number, ifsc_code, bank_name, account_holder_name, bank_verification_status, payout_status, bank_details_updated_at, upi_id, qr_code, whatsapp_number, accepted_payment_methods, vendor_type, can_add_items, profile_completed, business_type_selected, status, created_at, latitude, longitude) 
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?) RETURNING *`,
        [society_id, resolvedSocName || area || vendorLocation || '', finalVendorName, finalVendorName, vendorPublicId, gstin, gstin, pan_number, phone_number, email, hashedPassword, hashedPassword, finalStoreName, resolvedCategory, shop_number, shop_number, address || shop_number || area || vendorLocation || '', vendorLocation || resolvedSocName || area || '', vendorCity, vendorState, vendorPincode, shop_image, shop_image, defaultDesc, account_number, account_number, ifsc_code, bank_name, account_holder_name, bankVerificationStatus, payoutStatus, hasBankDetails ? utcNow : null, upi_id, qr_code, finalWhatsapp, accepted_payment_methods, vendor_type, can_add_items, completionInfo.profile_completed, hasExplicitBusinessType, utcNow, validatedLatitude, validatedLongitude]
      );
      const newVendorRow = vendorRes.rows[0] || {};
      vendor_id = Number(newVendorRow.vendor_id || vendorRes.insertId);
      if (newVendorRow.latitude !== undefined && newVendorRow.latitude !== null) {
        registeredLat = Number(newVendorRow.latitude);
      }
      if (newVendorRow.longitude !== undefined && newVendorRow.longitude !== null) {
        registeredLon = Number(newVendorRow.longitude);
      }
    }


    if (vendorLocation) {
      const locArea = String(vendorLocation).trim().replace(/\s+/g, ' ');
      const locCity = String(vendorCity || 'N/A').trim();
      const locPin = String(vendorPincode || '000000').trim();
      const existingLoc = await query(
        `SELECT location_id FROM locations
         WHERE LOWER(TRIM(area)) = LOWER(TRIM(?))
           AND (
             LOWER(TRIM(COALESCE(city, ''))) = LOWER(TRIM(?))
             OR (TRIM(COALESCE(pincode, '')) != '' AND TRIM(COALESCE(pincode, '')) = TRIM(?))
           )`,
        [locArea, locCity, locPin]
      ).catch(() => ({ rows: [] }));

      if (!existingLoc.rows || existingLoc.rows.length === 0) {
        await query(
          `INSERT INTO locations (area, city, state, pincode) VALUES (?, ?, ?, ?)`,
          [locArea, locCity, vendorState || 'N/A', locPin]
        ).catch(() => { });
      }
    }

    if (!vendor_id || isNaN(vendor_id)) {
      throw new Error('Failed to obtain vendor ID during registration');
    }
    // Subscriptions are optional during registration and not created upfront


    // Auto-create corresponding Resident User account in users table only if no customer account already exists with this phone
    const vLast10 = cleanPhoneDigits.slice(-10);
    const existingUserCheck = await query(
      `SELECT user_id FROM users WHERE phone = ? OR phone = ? OR phone = ? OR phone LIKE ? LIMIT 1`,
      [phone_number, cleanPhoneDigits, vLast10, `%${vLast10}`]
    ).catch(() => ({ rows: [] }));

    if (!existingUserCheck.rows || existingUserCheck.rows.length === 0) {
      const userPublicId = await generateUniquePublicId('user', query);
      await query(
        `INSERT INTO users (user_id, public_id, name, email, phone, password_hash, society_id, society_name, flat, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`,
        [`usr_v_${vendor_id}`, userPublicId, finalVendorName, email || `vendor_${vendor_id}@inpinch.internal`, phone_number, userPlaceholderHash, society_id, resolvedSocName || area || vendorLocation || 'General Area', shop_number || 'Merchant Store']
      ).catch(err => console.log('Auto user creation on vendor registration:', err.message));
    }

    // Fetch final vendor record to ensure accurate public_id
    const finalVendorRes = await query(`SELECT public_id FROM vendors WHERE vendor_id = ?`, [vendor_id]).catch(() => ({ rows: [] }));
    const finalPublicId = finalVendorRes.rows[0]?.public_id || ('vnd@' + String(vendor_id).padStart(4, '0'));

    const authUser = { id: vendor_id, vendor_id, name: finalVendorName, role: 'vendor', roles: ['vendor'], isVendor: true, isUser: false };
    const tokens = generateTokens(authUser);

    // 1. Resolve configurable subscription plan for new merchant registration
    const targetPlanIdOrCode = body.plan_id || body.planId || body.plan_code || body.planCode;
    let selectedPlan = null;
    if (targetPlanIdOrCode) {
      const isNum = !isNaN(Number(targetPlanIdOrCode));
      const pRes = await query(
        isNum ? `SELECT * FROM plans WHERE plan_id = ? AND is_active = TRUE` : `SELECT * FROM plans WHERE UPPER(plan_code) = UPPER(?) AND is_active = TRUE`,
        [isNum ? Number(targetPlanIdOrCode) : String(targetPlanIdOrCode)]
      );
      if (pRes.rows && pRes.rows.length > 0) selectedPlan = pRes.rows[0];
    }
    if (!selectedPlan) {
      const defaultPlanRes = await query(`SELECT * FROM plans WHERE is_active = TRUE ORDER BY sort_order ASC, plan_id ASC LIMIT 1`);
      selectedPlan = defaultPlanRes.rows?.[0] || { plan_id: null, plan_code: 'MONTHLY_TEST_2', name: 'Monthly Merchant Plan', price: 499.00, duration_days: 30, billing_interval: 'MONTHLY' };
    }

    // 2. Subscription is optional during registration. Generate Cashfree payment session only if explicitly requested.
    let paymentSessionData = null;
    if (body.subscribe === true || body.initiate_subscription === true || body.create_payment_session === true) {
      try {
        const cashfreeService = require('../../services/cashfreeService');
        const returnUrl = body.return_url || body.returnUrl || `${(process.env.PUBLIC_API_URL || 'https://services.inpinch.com').replace('http://', 'https://')}/vendor/subscription/verify?order_id={order_id}`;
        const notifyUrl = body.notify_url || body.notifyUrl || `${(process.env.PUBLIC_API_URL || 'https://services.inpinch.com').replace('http://', 'https://')}/api/payments/cashfree/webhook`;

        const cashfreeSession = await cashfreeService.createSubscriptionPaymentSession({
          vendor_id,
          store_name,
          vendor_name,
          amount: Number(selectedPlan.price),
          plan_id: selectedPlan.plan_id,
          email,
          phone_number,
          return_url: returnUrl,
          notify_url: notifyUrl
        }, {
          mock: body.mock === true || body.simulation === true,
          env: body.env
        });

        const cfOrderId = cashfreeSession.order_id;
        await query(
          `INSERT INTO subscriptions (vendor_id, plan_id, plan_name, original_price, final_price, billing_interval, cashfree_order_id, start_date, end_date, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_DATE, CURRENT_DATE + INTERVAL '30 days', 'PENDING')`,
          [vendor_id, selectedPlan.plan_id, selectedPlan.name, selectedPlan.price, selectedPlan.price, selectedPlan.billing_interval || 'MONTHLY', cfOrderId]
        ).catch(() => {});

        await query(
          `INSERT INTO payments (order_id, vendor_id, amount, currency, payment_status, payment_method, payment_gateway, cashfree_order_id, customer_name, customer_phone, customer_email, notes, created_at)
           VALUES (?, ?, ?, 'INR', 'PENDING', 'CASHFREE', 'CASHFREE', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
          [cfOrderId, vendor_id, Number(selectedPlan.price), cfOrderId, vendor_name, phone_number, email, `Registration Subscription Payment for ${store_name} [${selectedPlan.name}]`]
        ).catch(() => {});

        paymentSessionData = {
          payment_session_id: cashfreeSession.payment_session_id,
          order_id: cashfreeSession.order_id,
          cf_order_id: cashfreeSession.cf_order_id,
          payment_url: cashfreeSession.payment_url,
          order_amount: Number(selectedPlan.price),
          order_currency: 'INR'
        };
      } catch (sessErr) {
        console.warn('[Registration] Optional subscription session skipped:', sessErr.message);
      }
    }

    const isOnlineEligible = Boolean(bankValidation.hasBankDetails && bankValidation.isValid);
    const eligiblePaymentMethods = isOnlineEligible ? ['COD', 'ONLINE'] : ['COD'];
    const registeredStatus = existingVendor ? 'PENDING' : 'ACTIVE';
    const isAutoActivated = registeredStatus === 'ACTIVE';

    return res.status(201).json({
      registration_status: 'SUCCESS',
      message: 'Vendor registration completed successfully. Welcome to InPinch!',
      status: registeredStatus,
      is_active: isAutoActivated,
      is_approved: isAutoActivated,
      approval_status: isAutoActivated ? 'APPROVED' : 'PENDING',
      subscription_required: false,
      subscription_status: 'NONE',
      has_subscription: false,
      is_order_eligible: false,
      profile_completed: completionInfo.profile_completed,
      next_step: completionInfo.next_step,
      missing_fields: completionInfo.missing_fields,
      business_type_selected: hasExplicitBusinessType,
      plan: {
        plan_id: Number(selectedPlan.plan_id),
        plan_code: selectedPlan.plan_code,
        name: selectedPlan.name,
        price: Number(selectedPlan.price),
        duration_days: Number(selectedPlan.duration_days || 30),
        billing_interval: selectedPlan.billing_interval || 'MONTHLY'
      },
      payment_session: paymentSessionData,
      success: true,
      token: tokens.accessToken,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      merchant_id: vendor_id,
      vendor_id,
      public_id: finalPublicId,
      merchant: {
        merchant_id: vendor_id,
        vendor_id,
        public_id: finalPublicId,
        store_name: finalStoreName,
        merchant_name: finalVendorName,
        vendor_name: finalVendorName,
        owner_name: finalVendorName,
        profile_completed: completionInfo.profile_completed,
        next_step: completionInfo.next_step,
        status: registeredStatus,
        is_active: isAutoActivated,
        is_approved: isAutoActivated,
        approval_status: isAutoActivated ? 'APPROVED' : 'PENDING'
      },
      vendor: {
        vendor_id,
        public_id: finalPublicId,
        store_name: finalStoreName,
        vendor_name: finalVendorName,
        owner_name: finalVendorName,
        profile_completed: completionInfo.profile_completed,
        next_step: completionInfo.next_step,
        missing_fields: completionInfo.missing_fields,
        business_type_selected: hasExplicitBusinessType,
        society_id,
        societyId: society_id ? String(society_id) : '',
        society_name: resolvedSocName || area || '',
        societyName: resolvedSocName || area || '',
        society: resolvedSocName || area || '',
        shop_number,
        shop_no: shop_number,
        address: address || shop_number || area || vendorLocation || '',
        area: resolvedSocName || area || vendorLocation || '',
        location: vendorLocation || resolvedSocName || area || '',
        locationArea: resolvedSocName || area || vendorLocation || '',
        city: vendorCity,
        state: vendorState,
        pincode: vendorPincode,
        gstin,
        pan_number,
        account_holder_name: account_holder_name || null,
        account_number: maskAccountNumber(account_number),
        ifsc_code: ifsc_code || null,
        bank_name: bank_name || null,
        is_online_eligible: isOnlineEligible,
        eligible_payment_methods: eligiblePaymentMethods,
        default_payment_method: 'COD',
        upi_id,
        qr_code: qr_code,
        whatsapp_number,
        accepted_payment_methods: body.accepted_payment_methods || eligiblePaymentMethods,
        vendor_type,
        can_add_items,
        latitude: registeredLat !== null && registeredLat !== undefined ? Number(registeredLat) : null,
        longitude: registeredLon !== null && registeredLon !== undefined ? Number(registeredLon) : null,
        status: registeredStatus,
        is_active: isAutoActivated,
        is_approved: isAutoActivated,
        approval_status: isAutoActivated ? 'APPROVED' : 'PENDING'
      }
    });
  } catch (err) {
    console.error('Error registering vendor:', err);
    return res.status(500).json({ error: 'Failed to process vendor registration', details: err.message });
  }
}

async function getVendorStatus(req, res) {
  try {
    let authVendorId = req.user?.merchant_id || req.user?.vendor_id || req.user?.id;
    if (!authVendorId && req.headers['authorization']) {
      try {
        const token = req.headers['authorization'].replace('Bearer ', '').trim();
        const { verifyJwt } = require('../../utils/auth');
        const authConfig = require('../../config/auth');
        const payload = verifyJwt(token, authConfig.jwt.secret);
        if (payload) authVendorId = payload.merchant_id || payload.vendor_id || payload.id;
      } catch (_) { }
    }

    const isAdmin = ['admin', 'super_admin', 'sub_admin'].includes(String(req.user?.role || '').toLowerCase());
    let vendorId = (authVendorId && !isAdmin)
      ? authVendorId
      : (req.params.merchantId || req.params.merchant_id || req.params.vendorId || req.params.id || authVendorId || req.query.merchantId || req.query.merchant_id || req.query.vendorId || req.query.vendor_id);

    if (!vendorId) return res.status(400).json({ success: false, error: 'Vendor ID or Authorization Bearer token is required to fetch status.' });

    const result = await query(
      `SELECT vendor_id, public_id, store_name, vendor_name, area, city, status, hold_reason, hold_email_subject, has_resubmitted, resubmitted_at, created_at FROM vendors WHERE vendor_id = ? OR public_id = ? OR CAST(vendor_id AS TEXT) = ?`,
      [vendorId, String(vendorId), String(vendorId)]
    );

    if (!result.rows || result.rows.length === 0) {
      return res.status(404).json({ success: false, error: `Vendor ID "${vendorId}" not found.` });
    }

    const v = result.rows[0];
    const statusLower = (v.status || 'pending').toLowerCase();
    const isApproved = statusLower === 'active' || statusLower === 'approved' || statusLower === 'accepted';
    const isPending = statusLower === 'pending';
    const isRejected = statusLower === 'rejected';
    const isOnHold = statusLower === 'hold' || statusLower === 'on_hold';
    const isBlocked = statusLower === 'blocked';

    let normalizedStatus = 'pending';
    let approvalStatus = 'pending';
    if (isApproved) {
      normalizedStatus = 'active';
      approvalStatus = 'approved';
    } else if (isBlocked) {
      normalizedStatus = 'blocked';
      approvalStatus = 'blocked';
    } else if (isRejected) {
      normalizedStatus = 'rejected';
      approvalStatus = 'rejected';
    } else if (isOnHold) {
      normalizedStatus = 'on_hold';
      approvalStatus = 'on_hold';
    }

    const isActive = isApproved;

    let message = 'Your application request will be processed soon.';
    let recommended_ui_text = 'Your registration request is under review by admin. Verification will be completed soon.';

    if (isBlocked) {
      return res.status(403).json({
        success: false,
        merchant_id: Number(v.vendor_id),
        vendor_id: Number(v.vendor_id),
        public_id: v.public_id || ('vnd@' + String(v.vendor_id).padStart(4, '0')),
        status: 'blocked',
        approval_status: 'blocked',
        is_active: false,
        code: 'VENDOR_BLOCKED',
        is_blocked: true,
        is_accepted: false,
        is_pending: false,
        is_rejected: false,
        is_on_hold: false,
        action: 'logout',
        error: 'Vendor account has been blocked by administrator.',
        message: 'Your vendor store account has been blocked. Please log out and contact customer support.',
        recommended_ui_text: 'Your vendor account has been blocked by admin. Access denied.'
      });
    }

    if (isApproved) {
      message = 'Store is verified and active.';
      recommended_ui_text = 'Congratulations! Your shop application is approved and active.';
    } else if (isRejected) {
      message = 'Merchant application was rejected by admin.';
      recommended_ui_text = 'Your application was rejected. Please contact support for details.';
    } else if (isOnHold) {
      if (v.has_resubmitted) {
        message = 'Your updated details have been resubmitted and are currently under review.';
        recommended_ui_text = 'Your resubmitted application is currently under review by admin.';
      } else {
        message = 'Your application is currently on hold. Please update your details as requested in the email/reason and resubmit.';
        recommended_ui_text = 'Your request is on hold. Please edit your store settings and click Resubmit Request.';
      }
    }

    return res.status(200).json({
      success: true,
      merchant_id: Number(v.vendor_id),
      vendor_id: Number(v.vendor_id),
      status: normalizedStatus,
      approval_status: approvalStatus,
      is_active: isActive,
      public_id: v.public_id || ('vnd@' + String(v.vendor_id).padStart(4, '0')),
      is_accepted: isApproved,
      is_pending: isPending,
      is_rejected: isRejected,
      is_on_hold: isOnHold,
      is_blocked: false,
      has_resubmitted: Boolean(v.has_resubmitted),
      resubmitted_at: v.resubmitted_at || null,
      hold_email_subject: v.hold_email_subject || '',
      hold_reason: v.hold_reason || '',
      message,
      recommended_ui_text
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to fetch vendor status.' });
  }
}

async function resubmitVendorRequest(req, res) {
  try {
    let vendorId = req.params.vendorId || req.params.id || req.user?.vendor_id || req.user?.id || req.body?.vendor_id;
    if (!vendorId) return res.status(400).json({ error: 'Vendor ID is required for resubmission.' });

    const body = req.body || {};

    // Fetch prior vendor data to record diff
    const currentRes = await query(`SELECT * FROM vendors WHERE vendor_id = ? OR CAST(vendor_id AS TEXT) = ?`, [vendorId, String(vendorId)]);
    const currentVendor = currentRes.rows && currentRes.rows.length > 0 ? currentRes.rows[0] : {};

    if (currentVendor && currentVendor.vendor_id) {
      // 1. Permanent Merchant Type Lock
      const requestedType = body.vendor_type ?? body.vendorType ?? body.merchant_type ?? body.merchantType;
      if (requestedType && currentVendor.vendor_type && String(requestedType).trim().toLowerCase() !== String(currentVendor.vendor_type).trim().toLowerCase()) {
        return res.status(400).json({
          success: false,
          error: 'Merchant type is permanently locked and cannot be changed.',
          message: 'Merchant type is permanently locked and cannot be changed.'
        });
      }

      // 2. Validate Category Compatibility when updating category
      const rawCat = body.category ?? body.category_id ?? body.categoryId ?? body.business_category ?? body.businessCategory;
      let resolvedResubmitCategory = null;
      if (rawCat !== undefined && rawCat !== null && String(rawCat).trim() !== '') {
        try {
          const vendorService = require('../../services/vendorService');
          resolvedResubmitCategory = await vendorService.validateAndResolveCategoryForMerchant(rawCat, currentVendor.vendor_type || 'product');
        } catch (catErr) {
          return res.status(400).json({
            success: false,
            error: catErr.message,
            message: catErr.message
          });
        }
      }
      body._resolvedCategory = resolvedResubmitCategory;

      // 3. Do not allow mobile number changes through registration-related profile update flows
      if (body.phone_number && currentVendor.phone_number) {
        const cleanNew = String(body.phone_number).replace(/\D/g, '').slice(-10);
        const cleanOld = String(currentVendor.phone_number).replace(/\D/g, '').slice(-10);
        if (cleanNew && cleanOld && cleanNew !== cleanOld) {
          return res.status(400).json({
            success: false,
            error: 'Mobile number cannot be changed during profile resubmission. Mobile number can only be updated through the authenticated Settings flow.',
            message: 'Mobile number cannot be changed during profile resubmission. Mobile number can only be updated through the authenticated Settings flow.'
          });
        }
      }

      await recordVendorFieldChanges(currentVendor.vendor_id, currentVendor, body);
    }

    await query(`
      UPDATE vendors SET 
        store_name = COALESCE(?, store_name),
        vendor_name = COALESCE(?, vendor_name),
        phone_number = COALESCE(?, phone_number),
        gstin = COALESCE(?, gstin),
        pan_number = COALESCE(?, pan_number),
        area = COALESCE(?, area),
        city = COALESCE(?, city),
        pincode = COALESCE(?, pincode),
        category = COALESCE(?, category),
        status = 'PENDING',
        has_resubmitted = TRUE,
        resubmitted_at = CURRENT_TIMESTAMP
      WHERE vendor_id = ? OR CAST(vendor_id AS TEXT) = ?
    `, [body.store_name, body.vendor_name, currentVendor.phone_number || body.phone_number, body.gstin, body.pan_number, body.area, body.city, body.pincode, body._resolvedCategory || null, vendorId, String(vendorId)]);

    return res.status(200).json({
      vendor_id: Number(vendorId),
      status: 'pending',
      has_resubmitted: true,
      message: 'Your application has been resubmitted successfully for Admin review.'
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to resubmit vendor application.' });
  }
}

async function checkVendorPhone(req, res) {
  try {
    const rawTarget = req.body?.phone || req.body?.mobile || req.body?.phone_number || req.body?.number || req.body?.identifier || req.body?.email || req.query?.phone || req.query?.mobile || req.query?.number || req.query?.email || req.query?.identifier;

    if (!rawTarget) {
      return res.status(400).json({ exists: false, is_registered: false, error: 'Phone number, email, or identifier is required.' });
    }

    const cleanTarget = String(rawTarget).trim();
    const digitsOnly = cleanTarget.replace(/\D/g, '');
    const last10 = digitsOnly.slice(-10);

    const result = await query(
      `SELECT vendor_id, public_id, store_name, vendor_name, email, phone_number, status 
       FROM vendors 
       WHERE (phone_number = ? OR phone_number = ? OR (LENGTH(?) >= 10 AND phone_number LIKE ?) OR LOWER(email) = LOWER(?) OR public_id = ?)
         AND deleted_at IS NULL
         AND UPPER(COALESCE(status, '')) != 'DELETED'`,
      [cleanTarget, digitsOnly, last10, `%${last10}`, cleanTarget, cleanTarget]
    );

    if (result.rows && result.rows.length > 0) {
      const v = result.rows[0];
      const statusLower = (v.status || 'pending').toLowerCase();
      return res.status(200).json({
        exists: true,
        is_registered: true,
        vendor_id: Number(v.vendor_id),
        public_id: v.public_id || ('vnd@' + String(v.vendor_id).padStart(4, '0')),
        store_name: v.store_name || '',
        vendor_name: v.vendor_name || '',
        phone_number: v.phone_number || '',
        email: v.email || '',
        status: statusLower,
        message: 'Vendor store account found.'
      });
    }

    return res.status(200).json({
      exists: false,
      is_registered: false,
      message: 'No vendor store account found with this credential.'
    });
  } catch (err) {
    console.error('Error in checkVendorPhone:', err);
    return res.status(500).json({ exists: false, is_registered: false, error: 'Failed to check vendor registration.' });
  }
}
async function getVendorPublicProfile(req, res, next) {
  const storefrontController = require('../Storefront/storefrontController');
  return storefrontController.getVendorStorefront(req, res, next);
}
async function loginVendor(req, res) {
  try {
    const { email, phone, mobile, phone_number, number, identifier, phone_no, mobile_number, user_phone, password, pass, otp, code, otp_code } = req.body || {};
    const target = phone_number || phone || mobile || phone_no || mobile_number || user_phone || identifier || number || email;
    const loginPassword = password || pass;
    const loginOtp = otp || code || otp_code;

    // Seamlessly delegate to OTP login if OTP is provided without password
    if (!loginPassword && loginOtp) {
      return loginVendorWithOtp(req, res);
    }

    if (!target || !loginPassword) {
      return res.status(400).json({ error: 'Identifier and password are required.' });
    }

    const cleanTarget = String(target).trim();
    const digitsOnly = cleanTarget.replace(/\D/g, '');
    const last10 = digitsOnly.slice(-10);

    const result = await query(
      `SELECT * FROM vendors 
       WHERE (LOWER(email) = LOWER(?) 
          OR phone_number = ? 
          OR phone_number = ? 
          OR (LENGTH(?) >= 10 AND phone_number LIKE ?) 
          OR CAST(vendor_id AS TEXT) = ?
          OR public_id = ?)
         AND deleted_at IS NULL
         AND UPPER(COALESCE(status, '')) != 'DELETED'`,
      [cleanTarget, cleanTarget, digitsOnly, last10, `%${last10}`, cleanTarget, cleanTarget]
    );

    if (!result.rows || result.rows.length === 0) {
      return res.status(404).json({ error: 'No account found with this credential.' });
    }

    const v = result.rows[0];
    const statusLower = (v.status || 'pending').toLowerCase();

    if (['blocked', 'suspended', 'deactivated', 'inactive'].includes(statusLower)) {
      return res.status(403).json({
        success: false,
        error: `Your vendor account has been ${statusLower} by admin.`,
        code: statusLower === 'suspended' ? 'VENDOR_SUSPENDED' : 'VENDOR_BLOCKED',
        is_blocked: true,
        status: statusLower,
        message: `Your vendor store account has been ${statusLower}. Please contact customer support for assistance.`
      });
    }

    // ⚠️ CRITICAL: Compare submitted password with stored hashed password
    const storedHash = v.password_hash || v.password;
    let isPasswordValid = false;

    if (storedHash) {
      const matchRes = await comparePassword(String(loginPassword), storedHash);
      if (matchRes && matchRes.matches) {
        isPasswordValid = true;
      } else if (storedHash === String(loginPassword)) {
        // Fallback for plain-text legacy passwords
        isPasswordValid = true;
      }
    }

    if (!isPasswordValid) {
      return res.status(401).json({ error: 'Incorrect password. Please check your password and try again.' });
    }

    // Subscription status check (informational; does not block merchant panel access)
    const subCheck = await query(
      `SELECT subscription_id, status, end_date FROM subscriptions WHERE vendor_id = ? AND UPPER(status) = 'ACTIVE' AND end_date >= CURRENT_DATE LIMIT 1`,
      [v.vendor_id]
    );
    const hasActiveSub = Boolean(subCheck.rows && subCheck.rows.length > 0);

    const authUser = { id: v.vendor_id, vendor_id: v.vendor_id, name: v.vendor_name, role: 'vendor', roles: ['vendor'], isVendor: true, isUser: false };
    const tokens = generateTokens(authUser);

    const vendorPublicId = v.public_id || ('vnd@' + String(v.vendor_id).padStart(4, '0'));

    // Login notification emails disabled for Merchant password logins.

    const isVendorActive = ['active', 'approved'].includes(statusLower);
    const vendorData = {
      merchant_id: Number(v.vendor_id),
      vendor_id: Number(v.vendor_id),
      public_id: vendorPublicId,
      store_name: v.store_name,
      merchant_name: v.vendor_name,
      vendor_name: v.vendor_name,
      email: v.email,
      phone_number: v.phone_number,
      status: statusLower,
      is_active: isVendorActive,
      is_approved: isVendorActive
    };

    return res.status(200).json({
      success: true,
      token: tokens.accessToken,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      merchant_id: Number(v.vendor_id),
      vendor_id: Number(v.vendor_id),
      public_id: vendorPublicId,
      status: statusLower,
      has_subscription: hasActiveSub,
      has_active_subscription: hasActiveSub,
      is_order_eligible: hasActiveSub,
      subscription_status: hasActiveSub ? 'ACTIVE' : 'INACTIVE',
      merchant: vendorData,
      vendor: vendorData
    });
  } catch (err) {
    console.error('Error during vendor login:', err);
    return res.status(500).json({ error: 'Internal server error during login.' });
  }
}
async function handleUserLogin(req, res) { return res.status(200).json({ message: 'User Login' }); }
async function handleUserRegisterCheck(req, res) { return res.status(200).json({ message: 'User Register Check' }); }
async function refreshToken(req, res) { return res.status(200).json({ accessToken: 'newToken' }); }
async function logoutVendor(req, res) {
  try {
    const { vendor_id, vendorId } = req.body || {};
    const targetVendorId = vendorId || vendor_id || req.user?.id || req.user?.vendor_id;

    if (targetVendorId) {
      await query(
        `UPDATE vendors SET push_token = NULL, fcm_token = NULL, device_token = NULL WHERE vendor_id = ? OR CAST(vendor_id AS TEXT) = ?`,
        [targetVendorId, String(targetVendorId)]
      ).catch(() => { });
    }

    return res.status(200).json({
      code: 200,
      status: 'success',
      message: 'Vendor logged out successfully. Session invalidated.'
    });
  } catch (err) {
    return res.status(200).json({
      code: 200,
      status: 'success',
      message: 'Vendor logged out successfully.'
    });
  }
}
async function forgotPassword(req, res) { return res.status(200).json({ message: 'Forgot password link sent' }); }

/**
 * PUT /api/vendors/:vendorId/password
 * PATCH /api/vendors/:vendorId/password
 * POST /api/vendors/:vendorId/password
 * PUT /api/vendors/:vendorId/change-password
 * Changes / updates the password for a vendor.
 */
async function updateVendorPassword(req, res) {
  try {
    const rawVendorId = req.params.vendorId || req.params.id || req.user?.vendorId || req.user?.id || req.body?.vendor_id || req.body?.vendorId;
    const body = req.body || {};

    if (!rawVendorId) {
      return res.status(400).json({ success: false, error: 'Vendor ID is required to update password.' });
    }

    const newPassword = String(
      body.new_password ||
      body.newPassword ||
      body.password ||
      body.pass ||
      body.newPass ||
      body.create_password ||
      ''
    ).trim();

    const currentPassword = String(
      body.current_password ||
      body.currentPassword ||
      body.old_password ||
      body.oldPassword ||
      body.existing_password ||
      body.current_pass ||
      body.old_pass ||
      ''
    ).trim();

    const confirmPassword = String(
      body.confirm_password ||
      body.confirmPassword ||
      body.confirm_new_password ||
      ''
    ).trim();

    if (!newPassword) {
      return res.status(400).json({ success: false, error: 'New password is required.' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters long.' });
    }

    if (confirmPassword && confirmPassword !== newPassword) {
      return res.status(400).json({ success: false, error: 'New password and confirmation password do not match.' });
    }

    // Lookup vendor in database
    const vendorRes = await query(
      `SELECT vendor_id, vendor_name, email, phone_number, password, password_hash 
       FROM vendors 
       WHERE vendor_id = ? OR CAST(vendor_id AS TEXT) = ?`,
      [rawVendorId, String(rawVendorId)]
    );

    if (!vendorRes.rows || vendorRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: `Vendor with ID "${rawVendorId}" not found.` });
    }

    const vendor = vendorRes.rows[0];

    // Strictly require and verify current password against stored hash or plaintext
    if (!currentPassword) {
      return res.status(400).json({
        success: false,
        error: 'Current password is required.'
      });
    }

    const storedHash = vendor.password_hash || vendor.password;
    let isCurrentValid = false;
    if (storedHash) {
      const matchRes = await comparePassword(currentPassword, storedHash);
      if (matchRes && matchRes.matches) {
        isCurrentValid = true;
      } else if (storedHash === currentPassword) {
        isCurrentValid = true;
      }
    }

    if (!isCurrentValid) {
      return res.status(401).json({
        success: false,
        error: 'Current password is incorrect. Please check and try again.'
      });
    }

    // Hash the new password securely
    const hashedPassword = await hashPassword(newPassword);

    // Update vendors table (both password and password_hash for backward compatibility)
    await query(
      `UPDATE vendors 
       SET password = ?, password_hash = ? 
       WHERE vendor_id = ? OR CAST(vendor_id AS TEXT) = ?`,
      [hashedPassword, hashedPassword, vendor.vendor_id, String(vendor.vendor_id)]
    );

    // Also update linked merchant placeholder in users table if present
    await query(
      `UPDATE users 
       SET password_hash = ? 
       WHERE user_id = ?`,
      [hashedPassword, `usr_v_${vendor.vendor_id}`]
    ).catch(() => {});

    return res.status(200).json({
      success: true,
      status: 'success',
      message: 'Password updated successfully.',
      vendor_id: Number(vendor.vendor_id)
    });
  } catch (err) {
    console.error('Error updating vendor password:', err);
    return res.status(500).json({ success: false, error: err.message || 'Internal server error while updating password.' });
  }
}

async function resetPassword(req, res) {
  try {
    const body = req.body || {};
    const phone = String(body.phone || body.mobile || body.phone_number || body.mobile_number || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const identifier = String(body.identifier || body.vendor_id || body.vendorId || '').trim();
    const otp = String(body.otp || body.code || body.otp_code || '').trim();
    const newPassword = String(body.new_password || body.newPassword || body.password || body.pass || '').trim();
    const confirmPassword = String(body.confirm_password || body.confirmPassword || body.confirm_new_password || '').trim();
    const channel = body.channel || body.delivery_channel || body.method || body.otp_channel || '';
    const verificationId = body.verification_id || body.verificationId || '';
    const countryCode = body.country_code || body.countryCode || body.country || body.dial_code || '';

    if (!newPassword) {
      return res.status(400).json({ success: false, error: 'New password is required.' });
    }

    if (newPassword.length < 6 || newPassword.length > 128) {
      return res.status(400).json({ success: false, error: 'Password must be between 6 and 128 characters long.' });
    }

    if (confirmPassword && confirmPassword !== newPassword) {
      return res.status(400).json({ success: false, error: 'New password and confirmation password do not match.' });
    }

    const otpCheck = await verifyOtpForReset({
      phone,
      email,
      identifier,
      otp,
      channel,
      verificationId,
      countryCode
    });

    if (!otpCheck.valid) {
      return res.status(otpCheck.status || 400).json({
        success: false,
        ...(otpCheck.code ? { code: otpCheck.code } : {}),
        error: otpCheck.error,
        message: otpCheck.error
      });
    }

    let vendorRes;
    if (otpCheck.channel === 'EMAIL') {
      vendorRes = await query(
        `SELECT vendor_id, vendor_name, email, phone_number FROM vendors
         WHERE LOWER(email) = LOWER(?)
           AND deleted_at IS NULL
           AND UPPER(COALESCE(status, '')) != 'DELETED'`,
        [otpCheck.target]
      );
    } else {
      const cleanTarget = String(otpCheck.target).trim();
      const cleanDigits = cleanTarget.replace(/\D/g, '');
      const last10 = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;
      vendorRes = await query(
        `SELECT vendor_id, vendor_name, email, phone_number FROM vendors
         WHERE (phone_number = ? OR phone_number = ? OR phone_number = ? OR (LENGTH(?) >= 10 AND phone_number LIKE ?))
           AND deleted_at IS NULL
           AND UPPER(COALESCE(status, '')) != 'DELETED'`,
        [cleanTarget, cleanDigits, last10, last10, `%${last10}`]
      );
    }

    if (!vendorRes.rows || vendorRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Vendor account not found with the provided details.' });
    }

    const vendor = vendorRes.rows[0];
    const hashedPassword = await hashPassword(newPassword);

    await query(
      `UPDATE vendors SET password = ?, password_hash = ? WHERE vendor_id = ? OR CAST(vendor_id AS TEXT) = ?`,
      [hashedPassword, hashedPassword, vendor.vendor_id, String(vendor.vendor_id)]
    );

    await query(
      `UPDATE users SET password_hash = ? WHERE user_id = ?`,
      [hashedPassword, `usr_v_${vendor.vendor_id}`]
    ).catch(() => {});

    return res.status(200).json({
      success: true,
      status: 'success',
      message: 'Password reset successfully.',
      vendor_id: Number(vendor.vendor_id)
    });
  } catch (err) {
    console.error('Error resetting vendor password:', err);
    return res.status(500).json({ success: false, error: err.message || 'Internal server error while resetting password.' });
  }
}

async function checkCoverage(req, res) { return res.status(200).json({ is_serviceable: true }); }

/**
 * POST /api/vendors/send-otp
 * Sends SMS or Email OTP to vendor for login or verification
 */
async function sendVendorOtp(req, res) {
  try {
    const rawTarget = req.body?.phone || req.body?.mobile || req.body?.phone_number || req.body?.number || req.body?.identifier || req.body?.email;
    const countryCode = req.body?.country_code || req.body?.countryCode || req.body?.country;

    if (!rawTarget) {
      return res.status(400).json({ success: false, error: 'Phone number or email is required.' });
    }

    const cleanTarget = String(rawTarget).trim();
    if (cleanTarget.includes('@')) {
      req.body.email = cleanTarget;
      req.body.role = 'vendor';
      const otpController = require('../otpController');
      return otpController.sendEmailOtp(req, res);
    }

    const digitsOnly = cleanTarget.replace(/\D/g, '');
    const last10 = digitsOnly.slice(-10);

    // Check if vendor exists
    const mode = (req.body?.purpose || req.body?.mode || req.body?.intent || req.body?.action || '').toLowerCase();
    const isRegister = mode === 'register' || mode === 'signup' || mode === 'check_register';

    const vendorRes = await query(
      `SELECT vendor_id, store_name, status, phone_number FROM vendors 
       WHERE (phone_number = ? 
          OR phone_number = ? 
          OR (LENGTH(?) >= 10 AND phone_number LIKE ?) 
          OR (LENGTH(?) >= 10 AND RIGHT(REGEXP_REPLACE(phone_number, '\\D', '', 'g'), 10) = ?))
         AND deleted_at IS NULL
         AND UPPER(COALESCE(status, '')) != 'DELETED'`,
      [cleanTarget, digitsOnly, last10, `%${last10}`, last10, last10]
    );

    if (isRegister) {
      if (vendorRes.rows && vendorRes.rows.length > 0) {
        const existingV = vendorRes.rows[0];
        console.log(`⚠️ [VENDOR REGISTER OTP BLOCKED] Mobile number "${cleanTarget}" is already registered (Vendor #${existingV.vendor_id}, Store: "${existingV.store_name}"). Disallowing registration OTP.`);
        return res.status(400).json({
          success: false,
          exists: true,
          is_registered: true,
          code: 'VENDOR_ALREADY_EXISTS',
          error: 'A vendor store account with this mobile number already exists. Please log in instead.',
          message: 'A vendor store account with this mobile number already exists. Please log in instead.'
        });
      }
    } else {
      if (!vendorRes.rows || vendorRes.rows.length === 0) {
        return res.status(404).json({
          success: false,
          exists: false,
          is_registered: false,
          code: 'VENDOR_NOT_FOUND',
          error: 'No vendor store account found with this phone number. Please register first.',
          message: 'No vendor store account found with this phone number. Please register first.'
        });
      }
    }

    const channel = String(
      req.body?.channel || req.body?.delivery_channel || req.body?.method || req.body?.otp_channel || 'sms'
    ).toLowerCase();

    if (channel === 'whatsapp') {
      try {
        const generatedCode = generateOTP(cleanTarget);
        const waResult = await sendWhatsAppOtp(cleanTarget, generatedCode, { countryCode });
        return res.status(200).json({
          success: true,
          channel: 'whatsapp',
          provider: 'whatsapp_cloud_api',
          message: 'OTP sent successfully via WhatsApp',
          verification_id: waResult.messageId,
          verificationId: waResult.messageId,
          data: waResult
        });
      } catch (waErr) {
        console.error('vendorAuthController WhatsApp sendOtp error:', waErr.message);
        const { statusCode, body } = formatWhatsAppErrorResponse(waErr);
        return res.status(statusCode).json(body);
      }
    }

    const otpLength = Number(req.body?.otp_length || req.body?.otpLength || 6);
    const result = await sendCentralOTP(cleanTarget, countryCode, 'SMS', otpLength);
    return res.status(200).json({
      success: true,
      channel: 'mobile_sms',
      provider: 'message_central',
      message: 'OTP sent successfully via Message Central',
      verification_id: result.verificationId,
      verificationId: result.verificationId,
      data: result
    });
  } catch (err) {
    console.error('Error sending vendor OTP:', err);
    const { statusCode, body } = formatSmsErrorResponse(err);
    return res.status(statusCode).json(body);
  }
}

/**
 * POST /api/vendors/otp-login & /api/vendors/login-with-otp
 * Authenticates vendor using phone number / email and OTP code
 */
async function loginVendorWithOtp(req, res) {
  try {
    const { phone, mobile, phone_number, number, identifier, phone_no, mobile_number, user_phone, email, otp, code, otp_code, country_code, countryCode, verification_id, verificationId } = req.body || {};
    const target = phone || mobile || phone_number || number || identifier || phone_no || mobile_number || user_phone || email;
    const cleanOtp = String(otp || code || otp_code || '').trim();

    if (!target) {
      return res.status(400).json({ error: 'Phone number or email is required for OTP login.' });
    }
    if (!cleanOtp) {
      return res.status(400).json({ error: 'OTP code is required for OTP login.' });
    }

    const cleanTarget = String(target).trim();
    const isEmail = cleanTarget.includes('@');

    const channel = String(
      req.body?.channel || req.body?.delivery_channel || req.body?.method || req.body?.otp_channel || ''
    ).toLowerCase();

    // 1. Verify OTP code
    if (isEmail) {
      const verifyRes = verifyOTP(cleanTarget.toLowerCase(), cleanOtp, { expectedChannel: 'EMAIL' });
      if (!verifyRes || !verifyRes.valid) {
        return res.status(400).json({
          success: false,
          ...(verifyRes?.code ? { code: verifyRes.code } : {}),
          error: verifyRes?.reason || 'Invalid or expired OTP code. Please enter the correct verification code.'
        });
      }
    } else if (channel === 'whatsapp') {
      const verifyRes = verifyOTP(cleanTarget, cleanOtp, { expectedChannel: 'WHATSAPP' });
      if (!verifyRes || !verifyRes.valid) {
        return res.status(400).json({
          success: false,
          channel: 'whatsapp',
          ...(verifyRes?.code ? { code: verifyRes.code } : {}),
          error: verifyRes?.reason || 'Invalid or expired WhatsApp OTP code. Please enter the correct verification code.'
        });
      }
    } else {
      const { checkOtpChannelMismatch } = require('../../utils/auth');
      const smsMismatch = checkOtpChannelMismatch(cleanTarget, 'SMS');
      if (smsMismatch.mismatch) {
        return res.status(400).json({
          success: false,
          code: smsMismatch.code,
          error: smsMismatch.reason
        });
      }

      const verId = verification_id || verificationId;
      try {
        const verifyRes = await verifyCentralOTP(cleanTarget, cleanOtp, country_code || countryCode, verId);
        if (!verifyRes || !verifyRes.valid) {
          return res.status(400).json({ error: 'Invalid or expired OTP code. Please enter the correct verification code.' });
        }
      } catch (otpErr) {
        return res.status(400).json({ error: otpErr.message || 'Invalid or expired OTP code.' });
      }
    }

    const digitsOnly = cleanTarget.replace(/\D/g, '');
    const last10 = digitsOnly.slice(-10);

    // 2. Lookup vendor strictly in vendors database
    const result = await query(
      `SELECT * FROM vendors 
       WHERE (phone_number = ? 
          OR phone_number = ? 
          OR (LENGTH(?) >= 10 AND phone_number LIKE ?) 
          OR LOWER(email) = LOWER(?)
          OR CAST(vendor_id AS TEXT) = ?)
         AND deleted_at IS NULL
         AND UPPER(COALESCE(status, '')) != 'DELETED'`,
      [cleanTarget, digitsOnly, last10, `%${last10}`, cleanTarget, cleanTarget]
    );

    if (!result.rows || result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        exists: false,
        is_registered: false,
        code: 'VENDOR_NOT_FOUND',
        error: 'No vendor store account found with this credential. Please register your vendor store first.',
        message: 'No vendor store account found with this credential. Please register your vendor store first.'
      });
    }

    const v = result.rows[0];
    const statusLower = (v.status || 'pending').toLowerCase();

    if (['blocked', 'suspended', 'deactivated', 'inactive'].includes(statusLower)) {
      return res.status(403).json({
        success: false,
        error: `Your vendor account has been ${statusLower} by admin.`,
        code: statusLower === 'suspended' ? 'VENDOR_SUSPENDED' : 'VENDOR_BLOCKED',
        is_blocked: true,
        status: statusLower,
        message: `Your vendor store account has been ${statusLower}. Please contact customer support for assistance.`
      });
    }

    // Subscription status check (informational; does not block merchant panel access)
    const subCheck = await query(
      `SELECT subscription_id, status, end_date FROM subscriptions WHERE vendor_id = ? AND UPPER(status) = 'ACTIVE' AND end_date >= CURRENT_DATE LIMIT 1`,
      [v.vendor_id]
    );
    const hasActiveSub = Boolean(subCheck.rows && subCheck.rows.length > 0);

    const authUser = { id: v.vendor_id, vendor_id: v.vendor_id, name: v.vendor_name, role: 'vendor', roles: ['vendor'], isVendor: true, isUser: false };
    const tokens = generateTokens(authUser);

    const vendorPublicId = v.public_id || ('vnd@' + String(v.vendor_id).padStart(4, '0'));

    // Login notification emails disabled for Merchant OTP logins.

    const vendorOtpData = {
      ...v,
      merchant_id: Number(v.vendor_id),
      vendor_id: Number(v.vendor_id),
      public_id: vendorPublicId,
      store_name: v.store_name,
      merchant_name: v.vendor_name,
      vendor_name: v.vendor_name,
      email: v.email,
      phone_number: v.phone_number,
      status: statusLower,
      role: 'merchant',
      isMerchant: true,
      isVendor: true
    };

    return res.status(200).json({
      success: true,
      verified: true,
      valid: true,
      message: 'Merchant login successful',
      token: tokens.accessToken,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      merchant_id: Number(v.vendor_id),
      vendor_id: Number(v.vendor_id),
      public_id: vendorPublicId,
      status: statusLower,
      has_subscription: hasActiveSub,
      has_active_subscription: hasActiveSub,
      is_order_eligible: hasActiveSub,
      subscription_status: hasActiveSub ? 'ACTIVE' : 'INACTIVE',
      ...vendorService.computeMerchantProfileCompletion(v),
      merchant: vendorOtpData,
      vendor: vendorOtpData
    });
  } catch (err) {
    console.error('Error in loginVendorWithOtp:', err);
    return res.status(500).json({ error: 'Internal server error during OTP login.' });
  }
}

/**
 * Search and retrieve bank branch and location details using IFSC code
 * GET /api/vendors/bank/:ifsc
 * GET /api/vendors/bank-details/:ifsc
 * GET /api/vendors/ifsc/:ifsc
 */
async function getBankDetailsByIfsc(req, res) {
  try {
    const rawIfsc = req.params.ifsc || req.query.ifsc || req.query.code || '';
    const ifsc = String(rawIfsc).trim().toUpperCase();

    if (!ifsc) {
      return res.status(400).json({
        success: false,
        error: 'IFSC code is required.'
      });
    }

    // Basic format validation: 11 characters (e.g. SBIN0000001, HDFC0001234)
    const ifscRegex = /^[A-Z]{4}0[A-Z0-9]{6}$/;
    if (!ifscRegex.test(ifsc)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid IFSC code format. An IFSC code must be exactly 11 characters (e.g., SBIN0000001, HDFC0001234).'
      });
    }

    // Fetch details from authoritative Indian banking directory via Razorpay public IFSC gateway
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);

    const response = await fetch(`https://ifsc.razorpay.com/${encodeURIComponent(ifsc)}`, {
      signal: controller.signal,
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'InPinch-Backend/1.0'
      }
    });
    clearTimeout(timeoutId);

    if (response.status === 404) {
      return res.status(404).json({
        success: false,
        error: `No bank branch found for IFSC code "${ifsc}". Please check and enter a valid IFSC code.`
      });
    }

    if (!response.ok) {
      return res.status(502).json({
        success: false,
        error: 'Unable to reach IFSC lookup service. Please try again shortly.'
      });
    }

    const data = await response.json();

    return res.status(200).json({
      success: true,
      message: 'Bank branch details retrieved successfully',
      data: {
        ifsc: data.IFSC || ifsc,
        bank_name: data.BANK || '',
        bank_code: data.BANKCODE || '',
        branch: data.BRANCH || '',
        address: data.ADDRESS || '',
        city: data.CITY || '',
        district: data.DISTRICT || '',
        state: data.STATE || '',
        centre: data.CENTRE || '',
        contact: data.CONTACT || '',
        micr: data.MICR || '',
        upi: Boolean(data.UPI),
        rtgs: Boolean(data.RTGS),
        neft: Boolean(data.NEFT),
        imps: Boolean(data.IMPS)
      }
    });
  } catch (err) {
    if (err.name === 'AbortError') {
      return res.status(504).json({
        success: false,
        error: 'IFSC lookup request timed out. Please try again.'
      });
    }
    console.error('[IFSC Lookup Error]', err);
    return res.status(500).json({
      success: false,
      error: 'An unexpected error occurred during IFSC lookup.'
    });
  }
}

async function verifyVendorOtp(req, res) {
  const otpController = require('../otpController');
  return otpController.verifyOtp(req, res);
}

/**
 * GET /api/vendors/profile-completion & /api/vendors/:vendorId/profile-completion
 * Returns deterministic profile completion status for an authenticated merchant.
 */
async function getProfileCompletionStatus(req, res) {
  try {
    const vendorId = req.params.vendorId || req.user?.vendor_id || req.user?.id;
    if (!vendorId) {
      return res.status(401).json({ success: false, error: 'Vendor authentication required.' });
    }
    const vRes = await query(`SELECT * FROM vendors WHERE vendor_id = ? OR CAST(vendor_id AS TEXT) = ? LIMIT 1`, [vendorId, String(vendorId)]);
    if (!vRes.rows || vRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Merchant not found.' });
    }
    const v = vRes.rows[0];
    const completion = vendorService.computeMerchantProfileCompletion(v);
    return res.status(200).json({
      success: true,
      vendor_id: Number(v.vendor_id),
      ...completion,
      business_type_selected: v.business_type_selected !== false,
      vendor_type: v.vendor_type || 'product',
      category: v.category || null
    });
  } catch (err) {
    console.error('Error fetching profile completion status:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch profile completion status.' });
  }
}

/**
 * GET /api/vendors/categories/suggestions?type=product|service
 * Returns active categories and subcategories compatible with the selected selling type.
 */
async function getCategorySuggestions(req, res) {
  try {
    const rawType = String(req.query.type || req.query.vendor_type || req.query.selling_type || 'product').trim().toLowerCase();
    const targetType = ['service', 'services', 'selling_services'].includes(rawType) ? 'service' : 'product';

    const parentsRes = await query(
      `SELECT category_id, name, slug, type, icon_url, image_url, display_order
       FROM categories
       WHERE parent_id IS NULL
         AND is_active = TRUE
         AND (LOWER(COALESCE(type, 'all')) = ? OR LOWER(COALESCE(type, 'all')) = 'all')
       ORDER BY display_order ASC, name ASC`,
      [targetType]
    );

    const subsRes = await query(
      `SELECT category_id, name, slug, type, parent_id, display_order
       FROM categories
       WHERE parent_id IS NOT NULL AND is_active = TRUE
       ORDER BY display_order ASC, name ASC`
    ).catch(() => ({ rows: [] }));

    const subsByParent = new Map();
    for (const sub of subsRes.rows || []) {
      const pid = Number(sub.parent_id);
      if (!subsByParent.has(pid)) subsByParent.set(pid, []);
      subsByParent.get(pid).push({
        category_id: Number(sub.category_id),
        name: sub.name,
        slug: sub.slug,
        type: sub.type || targetType
      });
    }

    const categories = (parentsRes.rows || []).map(c => ({
      category_id: Number(c.category_id),
      name: c.name,
      slug: c.slug,
      type: c.type || targetType,
      icon_url: c.icon_url || null,
      image_url: c.image_url || null,
      subcategories: subsByParent.get(Number(c.category_id)) || []
    }));

    return res.status(200).json({
      success: true,
      selling_type: targetType,
      total: categories.length,
      data: categories,
      categories
    });
  } catch (err) {
    console.error('Error fetching category suggestions:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch category suggestions.' });
  }
}

/**
 * PUT /api/vendors/business-type & /api/vendors/:vendorId/business-type
 * Allows merchant to select Selling Items (product) or Selling Services (service) and compatible category.
 */
async function updateBusinessType(req, res) {
  try {
    const vendorId = req.params.vendorId || req.user?.vendor_id || req.user?.id;
    if (!vendorId) {
      return res.status(401).json({ success: false, error: 'Vendor authentication required.' });
    }
    const body = req.body || {};
    const rawType = body.vendor_type ?? body.vendorType ?? body.business_type ?? body.selling_type ?? body.sellingType;
    if (!rawType) {
      return res.status(400).json({ success: false, error: 'vendor_type (product or service) is required.' });
    }
    const result = await vendorService.updateStoreSettings(vendorId, {
      vendor_type: rawType,
      ...(body.category !== undefined ? { category: body.category } : {}),
      ...(body.category_id !== undefined ? { category_id: body.category_id } : {})
    });
    return res.status(200).json({
      success: true,
      message: 'Business type updated successfully.',
      vendor_type: result.vendor.vendor_type,
      can_add_items: result.vendor.can_add_items,
      category: result.vendor.category,
      profile_completed: result.profile_completed,
      next_step: result.next_step,
      missing_fields: result.missing_fields,
      vendor: result.vendor
    });
  } catch (err) {
    const msg = err.message || 'Failed to update business type.';
    const isClientErr = msg.includes('locked') || msg.includes('not compatible') || msg.includes('Invalid');
    return res.status(isClientErr ? 400 : 500).json({ success: false, error: msg });
  }
}

module.exports = {
  registerVendor,
  getVendorStatus,
  resubmitVendorRequest,
  getVendorPublicProfile,
  sendVendorOtp,
  checkVendorPhone,
  loginVendor,
  loginVendorWithOtp,
  handleUserLogin,
  handleUserRegisterCheck,
  refreshToken,
  logoutVendor,
  forgotPassword,
  verifyVendorOtp,
  resetPassword,
  updateVendorPassword,
  checkCoverage,
  getBankDetailsByIfsc,
  getProfileCompletionStatus,
  getCategorySuggestions,
  updateBusinessType
};

