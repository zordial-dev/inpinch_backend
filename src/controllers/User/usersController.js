const { query } = require('../../models/db');
const { hashPassword, comparePassword, generateTokens, generateOTP, verifyOTP, normalizePhone, recordOtpChannelDispatch, checkOtpChannelMismatch, revokeToken } = require('../../utils/auth');

function isUserDeleted(user) {
  if (!user) return false;
  const statusLower = String(user.status || '').trim().toLowerCase();
  return user.is_deleted === true || user.is_active === false || Boolean(user.deleted_at) || statusLower === 'deleted';
}

function pickPreferredUserRow(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const activeRows = rows.filter(r => !isUserDeleted(r));
  if (activeRows.length > 0) {
    return activeRows.find(r => !String(r.user_id).startsWith('usr_v_')) || activeRows[0];
  }
  return rows.find(r => !String(r.user_id).startsWith('usr_v_')) || rows[0];
}
const { formatISTISO } = require('../../utils/time');
const { sendOTP: sendCentralOTP, verifyOTP: verifyCentralOTP, formatSmsErrorResponse } = require('../../services/messageCentralService');
const { sendWhatsAppOtp, formatWhatsAppErrorResponse } = require('../../services/whatsappService');
const logger = require('../../utils/logger');
const { generateUniquePublicId } = require('../../utils/idGenerator');
const { checkCooldown, recordOtpSent, resetCooldown, getCooldownStatus } = require('../../utils/otpCooldown');
const { verifyOtpForReset } = require('../otpController');

/**
 * B0. Send OTP to Resident User Phone via Message Central
 * POST /api/users/send-otp
 */
async function sendOtp(req, res) {
  try {
    const { identifier, phone, mobile, phone_number, email, purpose, type, mode: reqMode, country_code, countryCode } = req.body;
    const target = identifier || phone || mobile || phone_number || email;

    if (!target) {
      return res.status(400).json({ success: false, error: 'Phone number is required' });
    }

    const cleanTarget = String(target).trim();
    const cleanPhoneDigits = cleanTarget.replace(/[^0-9]/g, '');
    const last10 = cleanPhoneDigits.length >= 10 ? cleanPhoneDigits.slice(-10) : cleanPhoneDigits;
    const mode = (purpose || type || reqMode || '').toLowerCase();

    // 0. Progressive Exponential Cooldown Check (10s, 20s, 40s, 80s...)
    const cooldownCheck = checkCooldown(cleanTarget);
    if (!cooldownCheck.allowed) {
      return res.status(429).json({
        success: false,
        error: `Please wait ${cooldownCheck.retryAfter} seconds before requesting a new OTP.`,
        message: `Please wait ${cooldownCheck.retryAfter} seconds before requesting a new OTP.`,
        retry_after: cooldownCheck.retryAfter,
        cooldown_seconds: cooldownCheck.cooldownSeconds,
        attempt: cooldownCheck.attempt
      });
    }

    const isRegistrationIntent = mode === 'register' || mode === 'signup' || mode === 'check_register';
    const rawRole = String(req.body?.role || req.body?.portal || req.body?.user_type || req.body?.account_type || '').trim().toLowerCase();
    const effectiveRole = ['vendor', 'merchant', 'seller', 'store', 'partner'].includes(rawRole)
      ? 'vendor'
      : (['user', 'customer', 'resident'].includes(rawRole) ? 'user' : '');

    // Verify user/vendor account existence in database
    const userRes = await query(
      `SELECT user_id, status, is_deleted, is_active, deleted_at FROM users WHERE phone = ? OR phone = ? OR phone = ? OR phone LIKE ?`,
      [cleanTarget, cleanPhoneDigits, last10, `%${last10}`]
    ).catch(() => ({ rows: [] }));

    const vendorRes = await query(
      `SELECT vendor_id FROM vendors
       WHERE (phone_number = ? OR phone_number = ? OR phone_number = ? OR phone_number LIKE ?)
         AND deleted_at IS NULL
         AND UPPER(COALESCE(status, '')) != 'DELETED'`,
      [cleanTarget, cleanPhoneDigits, last10, `%${last10}`]
    ).catch(() => ({ rows: [] }));

    const matchedUser = pickPreferredUserRow(userRes.rows);
    // Dedicated resident user account (not an auto-created vendor placeholder and not deleted)
    const hasDedicatedUser = userRes.rows && userRes.rows.some(r => !String(r.user_id).startsWith('usr_v_') && !isUserDeleted(r));
    const hasActiveVendor = !!(vendorRes.rows && vendorRes.rows.length > 0);
    const canLoginAsUser = (matchedUser && !isUserDeleted(matchedUser)) || (!matchedUser && hasActiveVendor);

    if (isRegistrationIntent) {
      if (effectiveRole === 'vendor') {
        if (hasActiveVendor) {
          return res.status(400).json({
            success: false,
            exists: true,
            code: 'VENDOR_ALREADY_EXISTS',
            error: 'A vendor store account with this mobile number already exists. Please log in instead.'
          });
        }
      } else if (hasDedicatedUser) {
        return res.status(400).json({
          success: false,
          exists: true,
          code: 'ALREADY_REGISTERED',
          error: 'An account with this mobile number already exists. Please log in instead.'
        });
      }
    } else {
      if (matchedUser && isUserDeleted(matchedUser)) {
        return res.status(403).json({
          success: false,
          is_deleted: true,
          code: 'ACCOUNT_DELETED',
          error: 'Account has been deleted. Please register a new account.',
          message: 'Account has been deleted. Please register a new account.'
        });
      }
      if (mode === 'login' && !canLoginAsUser) {
        console.log(`⚠️ [SEND OTP BLOCKED] Account "${cleanTarget}" not found in database. Disallowing login OTP.`);
        return res.status(404).json({
          success: false,
          exists: false,
          error: 'No account found with this mobile number. Please register your account first.'
        });
      }
    }

    const channel = String(
      req.body.channel || req.body.delivery_channel || req.body.method || req.body.otp_channel || 'sms'
    ).toLowerCase();

    // Option A: WhatsApp OTP
    if (channel === 'whatsapp') {
      try {
        const generatedCode = generateOTP(cleanTarget, { channel: 'WHATSAPP' });
        const waResult = await sendWhatsAppOtp(cleanTarget, generatedCode, { countryCode: country_code || countryCode });
        const cooldownInfo = recordOtpSent(cleanTarget);

        return res.status(200).json({
          success: true,
          channel: 'whatsapp',
          provider: 'whatsapp_cloud_api',
          message: 'OTP sent successfully via WhatsApp',
          target: cleanTarget,
          phone: cleanTarget,
          message_id: waResult.messageId,
          verification_id: waResult.messageId,
          verificationId: waResult.messageId,
          retry_after: cooldownInfo.retryAfter,
          cooldown_seconds: cooldownInfo.cooldownSeconds,
          resend_available_in_seconds: cooldownInfo.retryAfter,
          attempt: cooldownInfo.attempt,
          data: waResult
        });
      } catch (waErr) {
        console.error('usersController WhatsApp sendOtp error:', waErr.message);
        const { statusCode, body } = formatWhatsAppErrorResponse(waErr);
        return res.status(statusCode).json(body);
      }
    }

    // Option B: Message Central SMS OTP (Default)
    const otpLength = Number(req.body.otp_length || req.body.otpLength || 6);
    const centralResult = await sendCentralOTP(cleanTarget, country_code || countryCode, 'SMS', otpLength);
    recordOtpChannelDispatch(cleanTarget, 'SMS', { verificationId: centralResult.verificationId });

    // Record progressive cooldown entry upon successful dispatch
    const cooldownInfo = recordOtpSent(cleanTarget);

    res.status(200).json({
      success: true,
      channel: 'mobile_sms',
      message: 'OTP sent successfully via Message Central',
      target: cleanTarget,
      provider: 'message_central',
      verification_id: centralResult.verificationId,
      verificationId: centralResult.verificationId,
      retry_after: cooldownInfo.retryAfter,
      cooldown_seconds: cooldownInfo.cooldownSeconds,
      resend_available_in_seconds: cooldownInfo.retryAfter,
      attempt: cooldownInfo.attempt,
      data: centralResult
    });
  } catch (err) {
    console.error('❌ [MESSAGE CENTRAL OTP ERROR] Error handling send OTP:', err.message);
    logger.error('Error in send OTP route:', { error: err.message });
    const { statusCode, body } = formatSmsErrorResponse(err);
    return res.status(statusCode).json(body);
  }
}

/**
 * B0.2 Check if User or Vendor Account Exists by Phone or Email
 * POST /api/auth/check-account
 * POST /api/users/check-account
 * POST /api/users/check-phone
 */
async function checkAccountExists(req, res) {
  try {
    const rawTarget = String(
      req.body?.phone || req.body?.identifier || req.body?.mobile || req.body?.phone_number || req.body?.email ||
      req.query?.phone || req.query?.identifier || req.query?.number || ''
    ).trim();

    const targetRole = String(req.body?.role || req.body?.account_type || req.query?.role || '').trim().toLowerCase();

    if (!rawTarget) {
      return res.status(400).json({ success: false, error: 'Phone number or email is required' });
    }

    const isEmail = rawTarget.includes('@');
    const cleanDigits = rawTarget.replace(/[^0-9]/g, '');
    const last10 = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;

    let user = null;
    let vendor = null;

    // Build candidate phone representations for ultra-fast indexed matching
    const phoneCandidates = Array.from(new Set([
      cleanDigits,
      last10,
      `+91${last10}`,
      `91${last10}`,
      `0${last10}`,
      `+91 ${last10}`,
      rawTarget
    ])).filter(Boolean);

    const placeholders = phoneCandidates.map(() => '?').join(',');

    let userPromise = Promise.resolve({ rows: [] });
    let vendorPromise = Promise.resolve({ rows: [] });

    const shouldCheckUser = true;
    const shouldCheckVendor = true;

    if (shouldCheckUser) {
      if (isEmail) {
        userPromise = query(
          `SELECT user_id, public_id, name, email, phone, status, is_deleted, is_active, deleted_at, society_id, society_name FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?))`,
          [rawTarget]
        ).catch(() => ({ rows: [] }));
      } else {
        userPromise = query(
          `SELECT user_id, public_id, name, email, phone, status, is_deleted, is_active, deleted_at, society_id, society_name 
           FROM users 
           WHERE phone IN (${placeholders}) 
              OR phone = ? 
              OR (LENGTH(?) >= 10 AND RIGHT(REGEXP_REPLACE(phone, '\\D', '', 'g'), 10) = ?)`,
          [...phoneCandidates, rawTarget, last10, last10]
        ).catch(() => ({ rows: [] }));
      }
    }

    if (shouldCheckVendor) {
      if (isEmail) {
        vendorPromise = query(
          `SELECT vendor_id, public_id, store_name, vendor_name, email, phone_number, status, vendor_type
           FROM vendors
           WHERE LOWER(TRIM(email)) = LOWER(TRIM(?))
             AND deleted_at IS NULL
             AND UPPER(COALESCE(status, '')) != 'DELETED'
           LIMIT 1`,
          [rawTarget]
        ).catch(() => ({ rows: [] }));
      } else {
        vendorPromise = query(
          `SELECT vendor_id, public_id, store_name, vendor_name, email, phone_number, status, vendor_type 
           FROM vendors 
           WHERE (phone_number IN (${placeholders}) 
              OR phone_number = ? 
              OR (LENGTH(?) >= 10 AND RIGHT(REGEXP_REPLACE(phone_number, '\\D', '', 'g'), 10) = ?))
             AND deleted_at IS NULL
             AND UPPER(COALESCE(status, '')) != 'DELETED'
           LIMIT 1`,
          [...phoneCandidates, rawTarget, last10, last10]
        ).catch(() => ({ rows: [] }));
      }
    }

    // Execute queries concurrently in parallel for sub-millisecond response times
    const [userRes, vendorRes] = await Promise.all([userPromise, vendorPromise]);
    const preferredUser = pickPreferredUserRow(userRes.rows);
    if (preferredUser && !isUserDeleted(preferredUser)) {
      user = preferredUser;
    }
    if (vendorRes.rows && vendorRes.rows.length > 0) {
      vendor = vendorRes.rows[0];
    }

    const userExists = !!user;
    const hasDedicatedUser = !!(user && !String(user.user_id).startsWith('usr_v_'));
    const vendorExists = !!vendor;
    const checkPurpose = String(req.body?.purpose || req.query?.purpose || '').trim().toLowerCase();
    const isRegCheck = checkPurpose === 'register' || checkPurpose === 'signup';
    let exists = userExists || vendorExists;
    if (targetRole && (targetRole.includes('vendor') || targetRole.includes('merchant') || targetRole.includes('seller') || targetRole.includes('store'))) {
      exists = vendorExists;
    } else if (targetRole && (targetRole.includes('user') || targetRole.includes('resident') || targetRole.includes('customer'))) {
      exists = isRegCheck ? hasDedicatedUser : (userExists || vendorExists);
    }

    let accountType = 'none';
    if (userExists && vendorExists) {
      if (targetRole && (targetRole.includes('vendor') || targetRole.includes('merchant'))) {
        accountType = 'vendor';
      } else if (targetRole && (targetRole.includes('user') || targetRole.includes('resident') || targetRole.includes('customer'))) {
        accountType = 'user';
      } else {
        accountType = 'both';
      }
    } else if (vendorExists) {
      accountType = 'vendor';
    } else if (userExists) {
      accountType = 'user';
    }

    const nextAction = exists ? 'LOGIN' : 'REGISTER';
    const cooldownInfo = getCooldownStatus(rawTarget);

    return res.status(200).json({
      success: true,
      exists,
      is_registered: exists,
      registered: exists,
      user_exists: userExists,
      vendor_exists: vendorExists,
      can_register_user: !hasDedicatedUser,
      can_register_vendor: !vendorExists,
      account_type: accountType,
      role: accountType,
      next_action: nextAction,
      identifier: rawTarget,
      phone: !isEmail ? (cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits) : null,
      email: isEmail ? rawTarget.toLowerCase() : (user?.email || vendor?.email || null),
      message: exists 
        ? `Account found as ${accountType}. Proceed to login.` 
        : 'No account found with this identifier. Proceed to registration.',
      cooldown: {
        active: cooldownInfo.active,
        retry_after: cooldownInfo.retryAfter,
        cooldown_seconds: cooldownInfo.currentCooldownSeconds || 10,
        next_cooldown_seconds: cooldownInfo.nextCooldownSeconds,
        attempt: cooldownInfo.currentAttempt
      },
      user: user ? {
        user_id: user.user_id,
        public_id: user.public_id,
        name: user.name,
        phone: user.phone,
        email: user.email,
        status: user.status || 'ACTIVE'
      } : null,
      vendor: vendor ? {
        vendor_id: Number(vendor.vendor_id),
        id: Number(vendor.vendor_id),
        public_id: vendor.public_id,
        store_name: vendor.store_name,
        vendor_name: vendor.vendor_name,
        name: vendor.vendor_name || vendor.store_name,
        phone: vendor.phone_number,
        phone_number: vendor.phone_number,
        email: vendor.email,
        status: vendor.status || 'ACTIVE',
        vendor_type: vendor.vendor_type || 'product'
      } : null
    });
  } catch (err) {
    console.error('Error in checkAccountExists:', err);
    res.status(500).json({ success: false, error: 'Failed to check account existence' });
  }
}

// Backward-compatible alias for existing tests and routes
const checkPhone = checkAccountExists;

/**
 * B0.1 Verify Message Central SMS OTP
 * POST /api/users/verify-otp
 */
async function verifyOtp(req, res) {
  try {
    const { otp, code, otp_code, phone, mobile, identifier, phone_number, country_code, countryCode, verification_id, verificationId } = req.body;
    const cleanOtp = String(otp || code || otp_code || '').trim();
    const target = String(phone || mobile || identifier || phone_number || '').trim();
    const verId = verification_id || verificationId;
    const channel = String(
      req.body.channel || req.body.delivery_channel || req.body.method || req.body.otp_channel || ''
    ).toLowerCase();

    if (!target || !cleanOtp) {
      return res.status(400).json({
        success: false,
        message: 'Phone number and OTP code are required'
      });
    }

    const mode = String(req.body.purpose || req.body.type || req.body.mode || '').toLowerCase();
    const isRegistrationIntent = mode === 'register' || mode === 'signup' || mode === 'check_register';
    if (!isRegistrationIntent) {
      const cleanDigits = target.replace(/[^0-9]/g, '');
      const last10 = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;
      const userCheckRes = await query(
        `SELECT user_id, status, is_deleted, is_active, deleted_at FROM users WHERE phone = ? OR phone = ? OR phone = ? OR phone LIKE ?`,
        [target, cleanDigits, last10, `%${last10}`]
      ).catch(() => ({ rows: [] }));
      const matchedUser = pickPreferredUserRow(userCheckRes.rows);
      if (matchedUser && isUserDeleted(matchedUser)) {
        return res.status(403).json({
          success: false,
          valid: false,
          is_deleted: true,
          code: 'ACCOUNT_DELETED',
          error: 'Account has been deleted. Please register a new account.',
          message: 'Account has been deleted. Please register a new account.'
        });
      }
    }

    if (channel === 'whatsapp') {
      const verifyResult = verifyOTP(target, cleanOtp, { expectedChannel: 'WHATSAPP' });
      if (!verifyResult || !verifyResult.valid) {
        return res.status(400).json({
          success: false,
          valid: false,
          channel: 'whatsapp',
          ...(verifyResult?.code ? { code: verifyResult.code } : {}),
          error: verifyResult?.reason || 'Invalid or expired WhatsApp OTP code',
          message: verifyResult?.reason || 'Invalid or expired WhatsApp OTP code'
        });
      }
      resetCooldown(target);
      return res.status(200).json({
        success: true,
        message: 'WhatsApp OTP verified successfully',
        valid: true,
        channel: 'whatsapp',
        provider: 'whatsapp_cloud_api',
        phone_number: target
      });
    }

    const smsMismatch = checkOtpChannelMismatch(target, 'SMS');
    if (smsMismatch.mismatch) {
      return res.status(400).json({
        success: false,
        valid: false,
        channel: 'mobile_sms',
        code: smsMismatch.code,
        error: smsMismatch.reason,
        message: smsMismatch.reason
      });
    }

    try {
      const centralResult = await verifyCentralOTP(target, cleanOtp, country_code || countryCode, verId);

      // Reset progressive cooldown upon successful verification
      resetCooldown(target);

      return res.status(200).json({
        success: true,
        message: 'OTP verified successfully',
        valid: true,
        channel: 'mobile_sms',
        provider: 'message_central',
        data: centralResult,
        phone_number: target
      });
    } catch (err) {
      console.error('❌ [MESSAGE CENTRAL VERIFY ERROR]:', err.message);
      return res.status(400).json({
        success: false,
        message: err.message || 'Invalid or expired OTP'
      });
    }
  } catch (err) {
    console.error('❌ [VERIFY OTP ERROR]:', err.message);
    res.status(400).json({
      success: false,
      message: err.message || 'Invalid or expired OTP'
    });
  }
}


async function getAllVendors(Req, res) {

}

/**
 * B1. Resident User Login (Password or Message Central SMS OTP)
 * POST /api/users/login
 */
async function loginUser(req, res) {
  try {
    const { phone, mobile, phone_number, mobile_number, identifier, password, otp, code, otp_code } = req.body;
    const loginOtp = otp || code || otp_code;

    let userPhone = String(phone || mobile || phone_number || mobile_number || identifier || '').trim();

    if (loginOtp) {
      if (!userPhone) {
        return res.status(400).json({ error: 'Mobile number is required for OTP login' });
      }
      const channel = String(req.body.channel || req.body.delivery_channel || req.body.method || '').toLowerCase();
      const verId = req.body.verification_id || req.body.verificationId;

      if (channel === 'whatsapp') {
        console.log(`🔐 [LOGIN ATTEMPT] Authenticating ${userPhone} via WhatsApp OTP`);
        const verifyRes = verifyOTP(userPhone, loginOtp, { expectedChannel: 'WHATSAPP' });
        if (!verifyRes || !verifyRes.valid) {
          return res.status(400).json({
            success: false,
            ...(verifyRes?.code ? { code: verifyRes.code } : {}),
            error: verifyRes?.reason || 'Invalid or expired WhatsApp OTP code. Please enter the correct verification code.'
          });
        }
      } else {
        const smsMismatch = checkOtpChannelMismatch(userPhone, 'SMS');
        if (smsMismatch.mismatch) {
          return res.status(400).json({
            success: false,
            code: smsMismatch.code,
            error: smsMismatch.reason
          });
        }

        console.log(`🔐 [LOGIN ATTEMPT] Authenticating ${userPhone} via Message Central OTP`);
        try {
          const verifyRes = await verifyCentralOTP(userPhone, loginOtp, null, verId);
          if (!verifyRes || !verifyRes.valid) {
            return res.status(400).json({ error: 'Invalid or expired OTP code. Please enter the correct verification code.' });
          }
        } catch (otpErr) {
          return res.status(400).json({ error: otpErr.message || 'Invalid or expired OTP code.' });
        }
      }
    } else if (password) {
      if (!userPhone) {
        return res.status(400).json({ error: 'Mobile number is required for password login' });
      }
      console.log(`🔐 [LOGIN ATTEMPT] Authenticating ${userPhone} via Password`);
    } else {
      return res.status(400).json({ error: 'Either password or OTP is required for login' });
    }

    const cleanPhoneDigits = userPhone.replace(/[^0-9]/g, '');
    const last10 = cleanPhoneDigits.length >= 10 ? cleanPhoneDigits.slice(-10) : cleanPhoneDigits;

    // Database Lookup for Phone Number in users table
    let userRes = await query(
      `SELECT u.*, s.society_name 
       FROM users u 
       LEFT JOIN societies s ON u.society_id = s.society_id 
       WHERE u.phone = ? OR u.phone = ? OR u.phone = ? OR u.phone LIKE ? OR u.phone LIKE ? OR REPLACE(REPLACE(REPLACE(u.phone, '+', ''), ' ', ''), '-', '') LIKE ?`,
      [userPhone, cleanPhoneDigits, last10, `%${last10}`, `+91${last10}`, `%${last10}`]
    );

    // Prioritize active dedicated resident user account over auto-created vendor placeholder
    let user = pickPreferredUserRow(userRes.rows);

    // Fallback: Check vendors table if mobile number not yet in users table (allows vendor to act as Resident User)
    if (!user) {
      const vendorUserRes = await query(
        `SELECT v.*, s.society_name 
         FROM vendors v 
         LEFT JOIN societies s ON v.society_id = s.society_id 
         WHERE v.phone_number = ? OR v.phone_number = ? OR v.phone_number = ? OR v.phone_number LIKE ? OR v.phone_number LIKE ?`,
        [userPhone, cleanPhoneDigits, last10, `%${last10}`, `+91${last10}`]
      );

      if (vendorUserRes.rows && vendorUserRes.rows.length > 0) {
        const v = vendorUserRes.rows[0];
        // Vendor acting as Resident User: customer capabilities are ACTIVE regardless of vendor store status (PENDING/REJECTED/BLOCKED/HOLD)
        user = {
          user_id: `usr_v_${v.vendor_id}`,
          name: v.vendor_name || v.store_name,
          email: v.email,
          phone: v.phone_number,
          password_hash: v.password_hash || v.password,
          password: v.password,
          society_id: v.society_id,
          society_name: v.society_name || v.area || '',
          flat: v.shop_number || '',
          status: 'ACTIVE'
        };

        // Auto-persist in users table for seamless future user API calls
        const userPublicId = await generateUniquePublicId('user', query);
        user.public_id = userPublicId;
        await query(
          `INSERT INTO users (user_id, public_id, name, email, phone, password_hash, society_id, society_name, flat, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`,
          [user.user_id, userPublicId, user.name, user.email, user.phone, user.password_hash || user.password, user.society_id, user.society_name, user.flat]
        ).catch(() => {});
      }
    }

    if (!user) {
      return res.status(404).json({
        exists: false,
        error: `No user account found with mobile number ${userPhone}. Please register your account first.`
      });
    }
    if (isUserDeleted(user)) {
      return res.status(403).json({
        success: false,
        is_deleted: true,
        code: 'ACCOUNT_DELETED',
        error: 'Account has been deleted. Please register a new account.',
        message: 'Account has been deleted. Please register a new account.'
      });
    }
    const userStatusLower = String(user.status || 'active').toLowerCase();

    if (userStatusLower === 'blocked' || userStatusLower === 'suspended') {
      return res.status(403).json({
        success: false,
        error: 'Your resident user account has been blocked by admin.',
        code: 'USER_BLOCKED',
        is_blocked: true,
        block_reason: user.block_reason || 'Policy violation / Admin restriction',
        message: 'Your account is blocked. Please contact customer support for assistance.'
      });
    }

    if (password && !loginOtp) {
      let matchRes = await comparePassword(password, user.password_hash || user.password);
      if (!matchRes || !matchRes.matches) {
        // Fallback: Check if password matches merchant password in vendors table
        const vCheck = await query(
          `SELECT password, password_hash FROM vendors 
           WHERE phone_number = ? OR phone_number = ? OR phone_number = ? OR (LENGTH(?) >= 10 AND phone_number LIKE ?) LIMIT 1`,
          [userPhone, cleanPhoneDigits, last10, `%${last10}`]
        ).catch(() => ({ rows: [] }));
        if (vCheck.rows && vCheck.rows.length > 0) {
          const vPwd = vCheck.rows[0].password_hash || vCheck.rows[0].password;
          const vMatch = await comparePassword(password, vPwd);
          if (vMatch && vMatch.matches) {
            matchRes = { matches: true };
          }
        }
      }
      if (!matchRes || !matchRes.matches) {
        return res.status(401).json({ error: 'Incorrect password. Please check your password and try again.' });
      }
    }

    const tokenPayload = { id: user.user_id, role: 'user', phone: user.phone };
    const tokens = generateTokens(tokenPayload, 'user');

    logger.auth(`User login successful for phone ${user.phone} (ID: ${user.user_id}) via ${loginOtp ? 'Message Central OTP' : 'Password'}`, {
      userId: user.user_id,
      phone: user.phone,
      method: loginOtp ? 'message_central_otp' : 'password'
    });

    const resolvedUserPublicId = user.public_id || (user.user_id?.startsWith('usr@') ? user.user_id : ('usr@' + String(user.user_id).slice(-4)));

    // Login notification emails disabled for Customer logins (OTP/registration/transactional emails unaffected).

    res.status(200).json({
      token: tokens.accessToken,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      user: {
        user_id: String(user.user_id),
        public_id: resolvedUserPublicId,
        name: user.name || '',
        email: user.email || '',
        phone: user.phone || '',
        status: userStatusLower,
        is_blocked: false,
        society_id: user.society_id ? String(user.society_id) : '',
        society_name: user.society_name || user.area || '',
        area: user.area || user.society_name || '',
        flat: user.flat || '',
        city: user.city || '',
        state: user.state || '',
        pincode: user.pincode || '',
        pin_code: user.pincode || '',
        address: user.address || ''
      }
    });
  } catch (err) {
    logger.error('Error during resident user login:', { error: err.message });
    res.status(500).json({ error: err.message || 'User login failed due to a server error' });
  }
}

/**
 * B2. Resident User Registration (Mobile Number Primary with Message Central OTP or Password)
 * POST /api/users/register
 */
async function registerUser(req, res) {
  try {
    const { name, email, phone, mobile, phone_number, mobile_number, identifier, password, society_id, flat, area, location, city, state, pincode, pin_code, pinCode, address, otp, code, otp_code } = req.body;
    const inputOtp = otp || code || otp_code;

    let userPhone = String(phone || mobile || phone_number || mobile_number || identifier || '').trim();
    const userName = String(name || 'Resident User').trim();

    if (inputOtp) {
      if (!userPhone) {
        return res.status(400).json({ error: 'Mobile number is required for OTP verification' });
      }
      const verId = req.body.verification_id || req.body.verificationId;
      try {
        const verifyRes = await verifyCentralOTP(userPhone, inputOtp, null, verId);
        if (!verifyRes || !verifyRes.valid) {
          return res.status(400).json({ error: 'Invalid or expired OTP code for registration' });
        }
      } catch (otpErr) {
        return res.status(400).json({ error: otpErr.message || 'Invalid or expired OTP code for registration' });
      }
    }

    if (!userPhone) {
      return res.status(400).json({ error: 'Mobile number is required for user registration' });
    }

    const cleanPhoneDigits = userPhone.replace(/[^0-9]/g, '');
    const last10 = cleanPhoneDigits.length >= 10 ? cleanPhoneDigits.slice(-10) : cleanPhoneDigits;

    const existing = await query(
      `SELECT user_id, status, is_deleted, is_active, deleted_at FROM users WHERE phone = ? OR phone = ? OR phone = ? OR phone LIKE ?`,
      [userPhone, cleanPhoneDigits, last10, `%${last10}`]
    );

    // If an existing active dedicated resident customer account is already registered, disallow duplicate
    const dedicatedExisting = existing.rows && existing.rows.find(r => !String(r.user_id).startsWith('usr_v_') && !isUserDeleted(r));
    if (dedicatedExisting) {
      return res.status(400).json({ error: 'An account with this mobile number already exists' });
    }

    const placeholderExisting = existing.rows && existing.rows.find(r => String(r.user_id).startsWith('usr_v_') && !isUserDeleted(r));
    const userId = placeholderExisting ? placeholderExisting.user_id : `usr_${Date.now().toString().slice(-6)}`;
    const publicId = await generateUniquePublicId('user', query);
    const pwdHash = password ? await hashPassword(password) : await hashPassword('UserDefaultPass123!');
    const socId = (society_id !== undefined && society_id !== null && !isNaN(parseInt(society_id, 10))) ? parseInt(society_id, 10) : null;
    const userArea = String(area || location || req.body.society_name || '').trim();
    const userFlat = String(flat || req.body.unit || req.body.house_number || '').trim();
    const userCity = String(city || '').trim();
    const userState = String(state || req.body.state_name || '').trim();
    const userPincode = String(pincode || pin_code || pinCode || '').trim();
    const userAddress = String(address || '').trim();
    const userEmail = String(email || '').trim();

    if (placeholderExisting) {
      // Upgrade existing auto-created vendor placeholder to full resident customer profile
      await query(
        `UPDATE users 
         SET name = ?, email = COALESCE(NULLIF(?, ''), email), phone = ?, password_hash = ?, society_id = ?, society_name = ?, area = ?, flat = ?, city = ?, state = ?, pincode = ?, address = ?, status = 'ACTIVE'
         WHERE user_id = ?`,
        [userName, userEmail, userPhone, pwdHash, socId, userArea, userArea, userFlat, userCity, userState, userPincode, userAddress, userId]
      ).catch(async () => {
        return query(
          `UPDATE users 
           SET name = ?, email = COALESCE(NULLIF(?, ''), email), phone = ?, password_hash = ?, society_id = ?, society_name = ?, flat = ?, city = ?, pincode = ?, status = 'ACTIVE'
           WHERE user_id = ?`,
          [userName, userEmail, userPhone, pwdHash, socId, userArea, userFlat, userCity, userPincode, userId]
        );
      });
    } else {
      await query(
        `INSERT INTO users (user_id, public_id, name, email, phone, password_hash, society_id, society_name, area, flat, city, state, pincode, address, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`,
        [userId, publicId, userName, userEmail, userPhone, pwdHash, socId, userArea, userArea, userFlat, userCity, userState, userPincode, userAddress]
      ).catch(async () => {
        // Fallback if state/city/pincode/address columns missing in older Postgres schema
        return query(
          `INSERT INTO users (user_id, public_id, name, email, phone, password_hash, society_id, society_name, flat, city, pincode, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`,
          [userId, publicId, userName, userEmail, userPhone, pwdHash, socId, userArea, userFlat, userCity, userPincode]
        ).catch(() => {
          return query(
            `INSERT INTO users (user_id, public_id, name, email, phone, password_hash, society_id, society_name, flat, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`,
            [userId, publicId, userName, userEmail, userPhone, pwdHash, socId, userArea, userFlat]
          );
        });
      });
    }

    let societyName = userArea;
    if (socId) {
      const socRes = await query(`SELECT society_name FROM societies WHERE society_id = ?`, [socId]).catch(() => ({ rows: [] }));
      societyName = socRes.rows[0]?.society_name || userArea;
    }

    // Dispatch welcome email asynchronously if email provided
    if (userEmail) {
      const { sendAccountRegistrationEmail } = require('../../templates/accountRegistrationEmail');
      sendAccountRegistrationEmail('user', {
        name: userName,
        email: userEmail,
        phone: userPhone,
        society_name: societyName,
        flat: userFlat
      });
    }

    const tokens = generateTokens({ id: userId, role: 'user', phone: userPhone }, 'user');

    logger.auth(`Customer registered successfully: ${userName} (${userPhone})`, {
      userId,
      publicId,
      phone: userPhone,
      method: inputOtp ? 'message_central_otp' : 'password'
    });

    res.status(201).json({
      success: true,
      token: tokens.accessToken,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      user_id: String(userId),
      public_id: publicId,
      user: {
        user_id: String(userId),
        public_id: publicId,
        name: userName,
        email: userEmail,
        phone: userPhone,
        status: 'active',
        is_blocked: false,
        society_id: socId ? String(socId) : '',
        society_name: societyName,
        area: userArea,
        flat: userFlat,
        city: userCity,
        state: userState,
        pincode: userPincode,
        pin_code: userPincode,
        address: userAddress
      }
    });
  } catch (err) {
    logger.error('Error during resident user registration:', { error: err.message });
    res.status(500).json({ error: 'User registration failed due to a server error' });
  }
}

/**
 * B3. Fetch Resident User Orders by User ID or Phone Number
 * GET /api/users/:userId/orders
 */
async function getUserOrders(req, res) {
  try {
    const { userId } = req.params;
    const cleanPhone = String(userId).trim().replace(/[^0-9]/g, '');
    const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;

    const uRes = await query(
      `SELECT user_id FROM users WHERE user_id = ? OR phone = ? OR phone LIKE ?`,
      [userId, userId, `%${last10}`]
    ).catch(() => ({ rows: [] }));

    const matchedUserIds = Array.from(new Set([
      userId,
      ...(uRes.rows || []).map(r => r.user_id)
    ]));

    const placeholders = matchedUserIds.map(() => '?').join(',');
    const ordersRes = await query(
      `SELECT o.order_id, o.user_id, o.vendor_id, o.customer_name, o.customer_phone,
              v.store_name, v.logo as store_logo, o.total_amount, o.status, 
              o.payment_status, o.payment_method,
              COALESCE(o.created_at, o.order_timestamp) as created_at, s.society_name, o.delivery_address,
              u.name as user_name, u.phone as user_phone,
              u.address as user_saved_address, u.flat as user_flat, u.area as user_area, u.society_name as user_soc
       FROM orders o
       LEFT JOIN vendors v ON o.vendor_id = v.vendor_id
       LEFT JOIN societies s ON o.society_id = s.society_id
       LEFT JOIN users u ON o.user_id = u.user_id
       WHERE o.user_id IN (${placeholders}) OR u.phone = ? OR u.phone LIKE ? OR o.customer_phone = ? OR o.customer_phone LIKE ?
       ORDER BY o.order_id DESC`,
      [...matchedUserIds, userId, `%${last10}`, userId, `%${last10}`]
    );

    const orders = [];
    for (const ord of (ordersRes.rows || [])) {
      const detailsRes = await query(
        `SELECT item_id, item_name, quantity, COALESCE(price, unit_price, 0) as price, COALESCE(unit_price, price, 0) as unit_price FROM order_details WHERE order_id = ?`,
        [ord.order_id]
      ).catch(() => ({ rows: [] }));

      const mappedItems = (detailsRes.rows || []).map(i => ({
        item_id: Number(i.item_id || 1),
        item_name: i.item_name || 'Item',
        quantity: Number(i.quantity || 1),
        unit_price: Number(i.unit_price || i.price || 0),
        price: Number(i.price || i.unit_price || 0),
        menuItem: {
          name: i.item_name || 'Item',
          price: Number(i.price || i.unit_price || 0)
        }
      }));

      const statusUpper = String(ord.status || 'PLACED').toUpperCase();

      // Prefer user's live profile address over whatever was stored at order creation time.
      const profileAddress = [
        String(ord.user_flat || '').trim(),
        String(ord.user_soc || ord.user_area || '').trim()
      ].filter(Boolean).join(', ');

      const fullDeliveryAddress =
        profileAddress ||
        String(ord.delivery_address || '').trim() ||
        String(ord.user_saved_address || '').trim();

      let flatNumber = String(ord.user_flat || '').trim();
      let buildingNumber = String(ord.user_soc || ord.user_area || '').trim();

      if (fullDeliveryAddress.includes(',')) {
        const parts = fullDeliveryAddress.split(',').map(p => p.trim()).filter(Boolean);
        if (parts.length > 0) flatNumber = parts[0];
        if (parts.length > 1) buildingNumber = parts[1];
      } else if (fullDeliveryAddress && !flatNumber) {
        flatNumber = fullDeliveryAddress;
      }
      if (!flatNumber) flatNumber = 'Unknown';
      if (!buildingNumber) buildingNumber = '-';

      let finalSociety = '';
      if (buildingNumber && buildingNumber !== '-' && buildingNumber !== 'Unknown') {
        finalSociety = buildingNumber;
      } else if (ord.user_soc && String(ord.user_soc).trim()) {
        finalSociety = String(ord.user_soc).trim();
      } else if (ord.user_area && String(ord.user_area).trim()) {
        finalSociety = String(ord.user_area).trim();
      } else if (ord.society_name && !['arg ananta', 'ag ananta', 'arg anantra', 'ag anantra'].includes(String(ord.society_name).trim().toLowerCase())) {
        finalSociety = String(ord.society_name).trim();
      } else {
        finalSociety = (buildingNumber !== '-' ? buildingNumber : '') || ord.user_soc || ord.user_area || '';
      }

      orders.push({
        order_id: String(ord.order_id),
        id: String(ord.order_id),
        user_id: ord.user_id ? String(ord.user_id) : '',
        customer_name: ord.customer_name || ord.user_name || 'Customer',
        phone: ord.customer_phone || ord.phone || ord.user_phone || '',
        user_phone: ord.customer_phone || ord.phone || ord.user_phone || '',
        vendor_id: Number(ord.vendor_id),
        store_name: ord.store_name || '',
        store_logo: ord.store_logo || '',
        society_name: finalSociety,
        society: finalSociety,
        societyName: finalSociety,
        delivery_address: fullDeliveryAddress,
        address: fullDeliveryAddress,
        full_address: fullDeliveryAddress,
        shipping_address: fullDeliveryAddress,
        flatNumber: flatNumber,
        buildingNumber: buildingNumber,
        flat: flatNumber,
        building: buildingNumber,
        status: statusUpper,
        status_label: statusUpper === 'DELIVERED' || statusUpper === 'COMPLETED' ? 'Order Delivered' : 'Order Paid & Out for Delivery',
        payment_status: ord.payment_status || 'PAID',
        payment_method: ord.payment_method || 'COD',
        total_amount: Number(ord.total_amount || 0),
        date: formatISTISO(ord.created_at),
        created_at: formatISTISO(ord.created_at),
        items: mappedItems
      });
    }

    res.status(200).json({
      success: true,
      count: orders.length,
      total: orders.length,
      data: orders,
      orders: orders
    });
  } catch (err) {
    console.error('Error fetching user orders:', err);
    res.status(500).json({ error: 'Failed to fetch user orders' });
  }
}

/**
 * GET /api/users/profile - Fetch Resident User Profile
 */
async function fetchStrikeDetailsForUser(userId) {
  try {
    const res = await query(
      `SELECT strike_number, reason, created_at FROM user_strikes WHERE user_id = ? OR CAST(user_id AS TEXT) = ? ORDER BY strike_number ASC, created_at ASC`,
      [String(userId), String(userId)]
    );
    const strike_reasons = (res.rows || []).map(r => ({
      strike_number: Number(r.strike_number),
      reason: r.reason,
      created_at: r.created_at ? formatISTISO(r.created_at) : formatISTISO()
    }));
    const strike_reasons_list = strike_reasons.map(r => r.reason);
    return { strike_reasons, strike_reasons_list };
  } catch (e) {
    return { strike_reasons: [], strike_reasons_list: [] };
  }
}

/**
 * GET /api/users/profile - Fetch Resident User Profile
 */
async function getUserProfile(req, res) {
  try {
    let authUserId = req.user?.id || req.user?.user_id || req.user?.phone;
    if (!authUserId && req.headers['authorization']) {
      try {
        const token = req.headers['authorization'].replace('Bearer ', '').trim();
        const { verifyJwt } = require('../../utils/auth');
        const authConfig = require('../../config/auth');
        const payload = verifyJwt(token, authConfig.jwt.secret);
        if (payload) authUserId = payload.user_id || payload.id || payload.phone;
      } catch (_) {}
    }

    const isAdmin = ['admin', 'super_admin', 'sub_admin'].includes(String(req.user?.role || '').toLowerCase());
    const userId = (authUserId && !isAdmin) ? authUserId : (req.user?.id || req.params.userId || req.query.userId || authUserId);
    if (!userId) return res.status(401).json({ error: 'Unauthorized user' });

    const cleanDigits = String(userId).replace(/\D/g, '');
    const last10 = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;

    const userRes = await query(
      `SELECT u.*, 
              s.society_name AS soc_name,
              COALESCE(NULLIF(u.city, ''), s.city, '') AS resolved_city,
              COALESCE(NULLIF(u.state, ''), s.state, '') AS resolved_state,
              COALESCE(NULLIF(u.pincode, ''), s.pincode, '') AS resolved_pincode
       FROM users u 
       LEFT JOIN societies s ON u.society_id = s.society_id 
       WHERE u.user_id = ? OR u.public_id = ? OR CAST(u.user_id AS TEXT) = ? OR u.phone = ? OR u.phone LIKE ?`,
      [userId, String(userId), String(userId), userId, `%${last10}`]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const user = userRes.rows[0];
    if (isUserDeleted(user)) {
      return res.status(403).json({
        success: false,
        is_deleted: true,
        code: 'ACCOUNT_DELETED',
        error: 'Account has been deleted. Please register a new account.',
        message: 'Account has been deleted. Please register a new account.'
      });
    }
    const userStrikes = Number(user.strikes || 0);
    const statusLower = String(user.status || 'active').toLowerCase();
    const isBlocked = statusLower === 'blocked' || statusLower === 'suspended' || userStrikes >= 3;

    const { strike_reasons, strike_reasons_list } = await fetchStrikeDetailsForUser(user.user_id);

    if (isBlocked) {
      return res.status(403).json({
        success: false,
        user_id: String(user.user_id),
        error: 'Your resident user account has been blocked by admin.',
        code: 'USER_BLOCKED',
        is_blocked: true,
        is_auto_banned: true,
        strikes: userStrikes,
        max_strikes_allowed: 3,
        action: 'logout',
        message: 'Account is blocked due to 3 policy strikes. Please log out and contact support.',
        strike_reasons,
        strike_reasons_list
      });
    }

    const show_second_strike_warning = userStrikes === 2;
    const show_strike_warning = userStrikes >= 1 && userStrikes < 3;

    let warning_title = '';
    let warning_message = '';
    if (userStrikes === 2) {
      warning_title = 'Second Strike Warning';
      warning_message = 'Warning: You have received 2 strikes on your account due to policy violations. Receiving a 3rd strike will result in your account being automatically blocked!';
    } else if (userStrikes === 1) {
      warning_title = 'First Strike Warning';
      warning_message = 'Warning: You have received 1 strike on your account due to policy violation.';
    }

    const finalCity = user.city || user.resolved_city || '';
    const finalState = user.state || user.resolved_state || '';
    const finalPincode = user.pincode || user.resolved_pincode || '';
    const resolvedProfilePublicId = user.public_id || (user.user_id?.startsWith('usr@') ? user.user_id : ('usr@' + String(user.user_id).slice(-4)));

    res.status(200).json({
      user_id: String(user.user_id),
      public_id: resolvedProfilePublicId,
      name: user.name || '',
      email: user.email || '',
      phone: user.phone || '',
      status: statusLower,
      is_blocked: false,
      strike_count: userStrikes,
      strikes: userStrikes,
      flags_count: userStrikes,
      max_strikes_allowed: 3,
      show_second_strike_warning,
      show_strike_warning,
      warning_title,
      warning_message,
      strike_reasons,
      strike_reasons_list,
      society_id: user.society_id ? String(user.society_id) : '',
      society_name: user.society_name || user.soc_name || user.area || '',
      area: user.area || user.society_name || user.soc_name || '',
      flat: user.flat || '',
      city: finalCity,
      state: finalState,
      pincode: finalPincode,
      pin_code: finalPincode,
      address: user.address || '',
      created_at: formatISTISO(user.created_at)
    });
  } catch (err) {
    console.error('Error fetching user profile:', err);
    res.status(500).json({ error: 'Failed to fetch profile' });
  }
}

/**
 * GET /api/users/status or /api/users/status/:userId - Check Resident User Status
 */
async function getUserStatus(req, res) {
  try {
    let authUserId = req.user?.id || req.user?.user_id || req.user?.phone;
    if (!authUserId && req.headers['authorization']) {
      try {
        const token = req.headers['authorization'].replace('Bearer ', '').trim();
        const { verifyJwt } = require('../../utils/auth');
        const authConfig = require('../../config/auth');
        const payload = verifyJwt(token, authConfig.jwt.secret);
        if (payload) authUserId = payload.user_id || payload.id || payload.phone;
      } catch (_) {}
    }

    const isAdmin = ['admin', 'super_admin', 'sub_admin'].includes(String(req.user?.role || '').toLowerCase());
    let userId = (authUserId && !isAdmin)
      ? authUserId
      : (req.params.userId || req.params.id || authUserId || req.query.userId || req.query.user_id || req.query.phone);

    if (!userId) return res.status(400).json({ error: 'Customer ID or Authorization Bearer token is required to fetch status.' });

    const result = await query(
      `SELECT u.*, 
              s.society_name AS soc_name,
              COALESCE(NULLIF(u.city, ''), s.city, '') AS resolved_city,
              COALESCE(NULLIF(u.state, ''), s.state, '') AS resolved_state,
              COALESCE(NULLIF(u.pincode, ''), s.pincode, '') AS resolved_pincode
       FROM users u 
       LEFT JOIN societies s ON u.society_id = s.society_id 
       WHERE u.user_id = ? OR u.public_id = ? OR CAST(u.user_id AS TEXT) = ? OR u.phone = ?`,
      [userId, String(userId), String(userId), String(userId)]
    ).catch(async () => {
      return query(`SELECT * FROM users WHERE user_id = ? OR public_id = ? OR CAST(user_id AS TEXT) = ? OR phone = ?`, [userId, String(userId), String(userId), String(userId)]);
    });

    if (!result.rows || result.rows.length === 0) {
      return res.status(404).json({ error: `Customer ID "${userId}" not found.` });
    }

    const u = result.rows[0];
    const userStrikes = Number(u.strikes || 0);
    const statusLower = String(u.status || 'active').toLowerCase();
    const isBlocked = statusLower === 'blocked' || statusLower === 'suspended' || userStrikes >= 3;

    const { strike_reasons, strike_reasons_list } = await fetchStrikeDetailsForUser(u.user_id);

    const resolvedStatusPublicId = u.public_id || (u.user_id?.startsWith('usr@') ? u.user_id : ('usr@' + String(u.user_id).slice(-4)));

    if (isBlocked) {
      return res.status(403).json({
        success: false,
        user_id: String(u.user_id),
        public_id: resolvedStatusPublicId,
        status: 'blocked',
        code: 'USER_BLOCKED',
        is_blocked: true,
        is_auto_banned: true,
        strikes: userStrikes,
        max_strikes_allowed: 3,
        action: 'logout',
        error: 'Resident user account has been blocked by administrator due to policy violation or 3 strikes limit.',
        message: 'Your resident user account has been blocked due to policy violations or 3 strikes limit. Please log out and contact customer support.',
        recommended_ui_text: 'Your user account has been blocked by admin. Access denied.',
        strike_reasons,
        strike_reasons_list
      });
    }

    const show_second_strike_warning = userStrikes === 2;
    const show_strike_warning = userStrikes >= 1 && userStrikes < 3;

    let warning_title = '';
    let warning_message = '';
    if (userStrikes === 2) {
      warning_title = 'Second Strike Warning';
      warning_message = 'Warning: You have received 2 strikes on your account due to policy violations. Receiving a 3rd strike will result in your account being automatically blocked!';
    } else if (userStrikes === 1) {
      warning_title = 'First Strike Warning';
      warning_message = 'Warning: You have received 1 strike on your account due to policy violation.';
    }

    const finalCity = u.city || u.resolved_city || '';
    const finalState = u.state || u.resolved_state || '';
    const finalPincode = u.pincode || u.resolved_pincode || '';

    return res.status(200).json({
      success: true,
      user_id: String(u.user_id),
      public_id: resolvedStatusPublicId,
      name: u.name || '',
      email: u.email || '',
      phone: u.phone || '',
      status: 'active',
      is_blocked: false,
      strike_count: userStrikes,
      strikes: userStrikes,
      flags_count: userStrikes,
      max_strikes_allowed: 3,
      show_second_strike_warning,
      show_strike_warning,
      warning_title,
      warning_message,
      strike_reasons,
      strike_reasons_list,
      society_id: u.society_id ? String(u.society_id) : '',
      society_name: u.society_name || u.soc_name || u.area || '',
      area: u.area || u.society_name || u.soc_name || '',
      flat: u.flat || '',
      city: finalCity,
      state: finalState,
      pincode: finalPincode,
      pin_code: finalPincode,
      address: u.address || '',
      message: userStrikes === 2 ? warning_message : 'User account is active.',
      recommended_ui_text: userStrikes === 2 ? warning_message : 'Your account is active.'
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch user status.' });
  }
}

/**
 * GET /api/users/strikes, /api/users/strikes/:userId, or /api/users/:userId/strikes
 * Dedicated endpoint for resident user panel to check strike count, reasons, and second strike warning details.
 */
async function getUserStrikes(req, res) {
  try {
    let authUserId = req.user?.id || req.user?.user_id || req.user?.phone;
    if (!authUserId && req.headers['authorization']) {
      try {
        const token = req.headers['authorization'].replace('Bearer ', '').trim();
        const { verifyJwt } = require('../../utils/auth');
        const authConfig = require('../../config/auth');
        const payload = verifyJwt(token, authConfig.jwt.secret);
        if (payload) authUserId = payload.user_id || payload.id || payload.phone;
      } catch (_) {}
    }

    const isAdmin = ['admin', 'super_admin', 'sub_admin'].includes(String(req.user?.role || '').toLowerCase());
    let userId = (authUserId && !isAdmin)
      ? authUserId
      : (req.params.userId || req.params.id || authUserId || req.query.userId || req.query.user_id || req.query.phone);

    if (!userId) {
      return res.status(400).json({ error: 'Customer identifier is required to check customer strikes.' });
    }

    const cleanDigits = String(userId).replace(/\D/g, '');
    const last10 = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;

    const userRes = await query(
      `SELECT u.*, 
              s.society_name AS soc_name,
              COALESCE(NULLIF(u.city, ''), s.city, '') AS resolved_city,
              COALESCE(NULLIF(u.state, ''), s.state, '') AS resolved_state,
              COALESCE(NULLIF(u.pincode, ''), s.pincode, '') AS resolved_pincode
       FROM users u 
       LEFT JOIN societies s ON u.society_id = s.society_id 
       WHERE u.user_id = ? OR CAST(u.user_id AS TEXT) = ? OR u.phone = ? OR u.phone LIKE ?`,
      [userId, String(userId), userId, `%${last10}`]
    ).catch(async () => {
      return query(`SELECT * FROM users WHERE user_id = ? OR CAST(user_id AS TEXT) = ? OR phone = ? OR phone LIKE ?`, [userId, String(userId), userId, `%${last10}`]);
    });

    if (!userRes.rows || userRes.rows.length === 0) {
      return res.status(404).json({ error: `Resident user "${userId}" not found.` });
    }

    const u = userRes.rows[0];
    const strikes = Number(u.strikes || 0);
    const maxStrikes = 3;
    const strikesRemaining = Math.max(0, maxStrikes - strikes);
    const percentageToBan = Math.min(100, Math.round((strikes / maxStrikes) * 100));
    const statusLower = String(u.status || 'active').toLowerCase();
    const is_blocked = statusLower === 'blocked' || statusLower === 'suspended' || strikes >= maxStrikes;

    const { strike_reasons, strike_reasons_list } = await fetchStrikeDetailsForUser(u.user_id);

    const show_second_strike_warning = strikes === 2;
    const show_strike_warning = strikes >= 1 && strikes < 3;

    let warning_title = '';
    let warning_message = '';
    let strike_level = 'CLEAN';

    if (strikes >= 3 || is_blocked) {
      strike_level = 'BLOCKED';
      warning_title = 'Account Blocked';
      warning_message = 'Account has reached 3 strikes and is automatically blocked.';
    } else if (strikes === 2) {
      strike_level = 'WARNING_2';
      warning_title = 'Second Strike Warning';
      warning_message = 'Warning: You have received 2 strikes on your account due to policy violations. Receiving a 3rd strike will result in your account being automatically blocked!';
    } else if (strikes === 1) {
      strike_level = 'WARNING_1';
      warning_title = 'First Strike Warning';
      warning_message = 'Warning: You have received 1 strike on your account due to policy violation.';
    }

    const finalCity = u.city || u.resolved_city || '';
    const finalState = u.state || u.resolved_state || '';
    const finalPincode = u.pincode || u.resolved_pincode || '';

    const calculation = {
      current_strikes: strikes,
      max_strikes_allowed: maxStrikes,
      strikes_remaining: strikesRemaining,
      percentage_to_ban: percentageToBan,
      is_at_risk: strikes >= 1 && strikes < maxStrikes,
      is_auto_banned: is_blocked,
      next_action_on_strike: strikes === 0 ? 'FIRST_WARNING' : strikes === 1 ? 'SECOND_WARNING' : 'ACCOUNT_AUTO_BLOCK'
    };

    return res.status(200).json({
      success: true,
      user_id: String(u.user_id),
      name: u.name || '',
      phone: u.phone || '',
      city: finalCity,
      state: finalState,
      pincode: finalPincode,
      pin_code: finalPincode,
      strike_count: strikes,
      strikes,
      flags_count: strikes,
      max_strikes_allowed: maxStrikes,
      strikes_remaining: strikesRemaining,
      percentage_to_ban: percentageToBan,
      strike_level,
      status: statusLower,
      is_blocked,
      is_auto_banned: is_blocked,
      show_second_strike_warning,
      show_strike_warning,
      warning_title,
      warning_message,
      strike_reasons,
      strike_reasons_list,
      calculation
    });
  } catch (err) {
    console.error('Error fetching user strikes info:', err);
    return res.status(500).json({ error: 'Failed to retrieve user strikes details.' });
  }
}

/**
 * B2.1 Delete / Revoke Resident User Profile
 * DELETE /api/users/profile or DELETE /api/users/:userId
 */
async function deleteAccount(req, res) {
  try {
    const rawUserId = req.params.userId || req.body?.user_id || req.query?.user_id;
    const authUserId = req.user?.id || req.user?.user_id;
    const targetUserId = rawUserId || authUserId;

    if (!targetUserId) {
      return res.status(400).json({ error: 'Customer ID is required for profile deletion.' });
    }

    const cleanDigits = String(targetUserId).replace(/\D/g, '');
    const last10 = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;

    const findRes = await query(
      `SELECT user_id, name, phone, email FROM users 
       WHERE user_id = ? OR CAST(user_id AS TEXT) = ? OR phone = ? OR phone LIKE ?`,
      [targetUserId, String(targetUserId), targetUserId, `%${last10}`]
    );

    if (!findRes.rows || findRes.rows.length === 0) {
      return res.status(404).json({ error: `Customer profile "${targetUserId}" not found.` });
    }

    const userToDelete = findRes.rows[0];
    const userIdStr = String(userToDelete.user_id);

    // Soft-delete user record so historical orders/enquiries remain intact and login/OTP/vendor-fallback are permanently blocked
    await query(
      `UPDATE users
       SET is_deleted = TRUE,
           is_active = FALSE,
           deleted_at = CURRENT_TIMESTAMP,
           status = 'DELETED'
       WHERE user_id = ? OR CAST(user_id AS TEXT) = ?`,
      [userIdStr, userIdStr]
    );

    await query(`DELETE FROM push_tokens WHERE user_id = ? OR CAST(user_id AS TEXT) = ?`, [userToDelete.user_id, userIdStr]).catch(() => {});

    const authHeader = req.headers['authorization'] || req.headers['Authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
      revokeToken(authHeader.split(' ')[1]);
    }

    return res.status(200).json({
      success: true,
      message: `User account "${userToDelete.name || userToDelete.user_id}" deleted successfully.`,
      user_id: userIdStr,
      is_deleted: true,
      is_active: false,
      deleted_at: new Date().toISOString()
    });
  } catch (err) {
    console.error('Error deleting user account:', err);
    return res.status(500).json({ error: 'Failed to delete user account.' });
  }
}

const deleteUserProfile = deleteAccount;

/**
 * B2.3 Update Resident User Profile & Address
 * PUT/POST/PATCH /api/users/profile, /api/users/address, or /api/users/:userId/address
 */
async function updateUserProfile(req, res) {
  try {
    let authUserId = req.user?.id || req.user?.user_id || req.user?.phone;
    if (!authUserId && req.headers['authorization']) {
      try {
        const token = req.headers['authorization'].replace('Bearer ', '').trim();
        const { verifyJwt } = require('../../utils/auth');
        const authConfig = require('../../config/auth');
        const payload = verifyJwt(token, authConfig.jwt.secret);
        if (payload) authUserId = payload.user_id || payload.id || payload.phone;
      } catch (_) {}
    }

    const isAdmin = ['admin', 'super_admin', 'sub_admin'].includes(String(req.user?.role || '').toLowerCase());
    const userId = (authUserId && !isAdmin)
      ? authUserId
      : (req.body?.user_id || req.body?.userId || req.params?.userId || req.params?.id || authUserId || req.body?.phone);

    if (!userId) {
      return res.status(400).json({ error: 'Customer ID or authenticated session is required to update profile/address.' });
    }

    const { name, email, flat, house_number, unit, area, location, society_name, city, state, pincode, pin_code, pinCode, address, full_address } = req.body;

    const rawIdentifier = String(userId || '').trim();
    const cleanDigits = rawIdentifier.replace(/\D/g, '');
    const last10 = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;

    const userRes = await query(
      `SELECT * FROM users 
       WHERE user_id = ? 
          OR CAST(user_id AS TEXT) = ? 
          OR phone = ? 
          OR phone = ? 
          OR phone = ? 
          OR phone LIKE ?`,
      [rawIdentifier, rawIdentifier, rawIdentifier, cleanDigits, `+${cleanDigits}`, `%${last10}`]
    );

    if (!userRes.rows || userRes.rows.length === 0) {
      return res.status(404).json({ error: `Customer profile with ID or phone "${rawIdentifier}" not found.` });
    }

    const existingUser = userRes.rows[0];

    const newName = name !== undefined ? String(name).trim() : existingUser.name;
    const newEmail = email !== undefined ? String(email).trim() : existingUser.email;
    const newFlat = (flat !== undefined ? flat : (house_number !== undefined ? house_number : unit)) !== undefined ? String(flat || house_number || unit).trim() : (existingUser.flat || '');
    const newArea = (area !== undefined ? area : (location !== undefined ? location : society_name)) !== undefined ? String(area || location || society_name).trim() : (existingUser.area || existingUser.society_name || '');
    const newCity = city !== undefined ? String(city).trim() : (existingUser.city || '');
    const newState = state !== undefined ? String(state).trim() : (existingUser.state || '');
    const newPincode = (pincode !== undefined ? pincode : (pin_code !== undefined ? pin_code : pinCode)) !== undefined ? String(pincode || pin_code || pinCode).trim() : (existingUser.pincode || '');
    const newFullAddress = (address !== undefined ? address : full_address) !== undefined ? String(address || full_address).trim() : (existingUser.address || [newFlat, newArea, newCity, newState, newPincode].filter(Boolean).join(', '));

    await query(`
      UPDATE users 
      SET name = ?,
          email = ?,
          flat = ?,
          area = ?,
          society_name = ?,
          city = ?,
          state = ?,
          pincode = ?,
          address = ?
      WHERE user_id = ? OR CAST(user_id AS TEXT) = ?
    `, [newName, newEmail, newFlat, newArea, newArea, newCity, newState, newPincode, newFullAddress, String(existingUser.user_id), String(existingUser.user_id)]).catch(async () => {
      // Fallback if city/pincode/state/address columns missing in older Postgres instances
      return query(`
        UPDATE users 
        SET name = ?, email = ?, flat = ?, society_name = ?, city = ?, pincode = ?
        WHERE user_id = ? OR CAST(user_id AS TEXT) = ?
      `, [newName, newEmail, newFlat, newArea, newCity, newPincode, String(existingUser.user_id), String(existingUser.user_id)]);
    });

    const updatedUser = {
      user_id: String(existingUser.user_id),
      name: newName,
      email: newEmail,
      phone: existingUser.phone,
      status: (existingUser.status || 'ACTIVE').toLowerCase(),
      is_blocked: false,
      area: newArea || '',
      society_name: newArea || '',
      flat: newFlat || '',
      city: newCity || '',
      state: newState || '',
      pincode: newPincode || '',
      pin_code: newPincode || '',
      address: newFullAddress || ''
    };

    return res.status(200).json({
      success: true,
      message: 'Customer profile and address updated successfully in database.',
      user: updatedUser
    });
  } catch (err) {
    console.error('Error updating customer profile/address:', err);
    return res.status(500).json({ error: 'Failed to update customer profile/address.' });
  }
}

async function getPrivacyConsent(req, res) {
  try {
    const userId = req.user?.user_id || req.user?.id;
    if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized' });

    const r = await query(
      `SELECT user_id, COALESCE(contact_sharing_consent, FALSE) AS contact_sharing_consent, contact_sharing_consent_updated_at
       FROM users WHERE user_id = ? LIMIT 1`,
      [String(userId)]
    );
    if (!r.rows || r.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Customer not found' });
    }
    return res.status(200).json({
      success: true,
      data: {
        user_id: r.rows[0].user_id,
        contact_sharing_consent: Boolean(r.rows[0].contact_sharing_consent),
        updated_at: r.rows[0].contact_sharing_consent_updated_at || null
      }
    });
  } catch (err) {
    console.error('Error fetching privacy consent:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch privacy consent.' });
  }
}

async function updatePrivacyConsent(req, res) {
  try {
    const userId = req.user?.user_id || req.user?.id;
    if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized' });

    const rawConsent = req.body?.contact_sharing_consent;
    if (typeof rawConsent !== 'boolean') {
      return res.status(400).json({ success: false, error: 'contact_sharing_consent (boolean) is required' });
    }

    const r = await query(
      `UPDATE users
       SET contact_sharing_consent = ?, contact_sharing_consent_updated_at = CURRENT_TIMESTAMP
       WHERE user_id = ?
       RETURNING user_id, contact_sharing_consent, contact_sharing_consent_updated_at`,
      [rawConsent, String(userId)]
    );
    if (!r.rows || r.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Customer not found' });
    }
    return res.status(200).json({
      success: true,
      message: 'Privacy consent updated successfully.',
      data: {
        user_id: r.rows[0].user_id,
        contact_sharing_consent: Boolean(r.rows[0].contact_sharing_consent),
        updated_at: r.rows[0].contact_sharing_consent_updated_at
      }
    });
  } catch (err) {
    console.error('Error updating privacy consent:', err);
    return res.status(500).json({ success: false, error: 'Failed to update privacy consent.' });
  }
}

/**
 * POST /api/users/reset-password
 * Resets a customer's password after verifying an OTP (SMS, WhatsApp, or Email).
 */
async function resetUserPassword(req, res) {
  try {
    const body = req.body || {};
    const phone = String(body.phone || body.mobile || body.phone_number || body.mobile_number || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const identifier = String(body.identifier || '').trim();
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

    let userRows = [];
    if (otpCheck.channel === 'EMAIL') {
      const r = await query(
        `SELECT user_id, name, email, phone, status, is_deleted, is_active, deleted_at
         FROM users
         WHERE LOWER(email) = LOWER(?)`,
        [otpCheck.target]
      );
      userRows = r.rows || [];
    } else {
      const cleanTarget = String(otpCheck.target).trim();
      const digits = cleanTarget.replace(/\D/g, '');
      const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
      const r = await query(
        `SELECT user_id, name, email, phone, status, is_deleted, is_active, deleted_at
         FROM users
         WHERE phone = ? OR phone = ? OR phone = ? OR phone LIKE ?`,
        [cleanTarget, digits, last10, `%${last10}`]
      );
      userRows = r.rows || [];
    }

    const user = pickPreferredUserRow(userRows);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Customer account not found with the provided details.' });
    }
    if (isUserDeleted(user)) {
      return res.status(403).json({
        success: false,
        is_deleted: true,
        code: 'ACCOUNT_DELETED',
        error: 'Account has been deleted. Please register a new account.'
      });
    }

    const hashedPassword = await hashPassword(newPassword);
    await query(
      `UPDATE users SET password_hash = ? WHERE user_id = ?`,
      [hashedPassword, user.user_id]
    );

    return res.status(200).json({
      success: true,
      status: 'success',
      message: 'Password reset successfully.',
      user_id: user.user_id
    });
  } catch (err) {
    console.error('Error resetting customer password:', err);
    return res.status(500).json({ success: false, error: err.message || 'Internal server error while resetting password.' });
  }
}

/**
 * PUT /api/users/password (and /api/users/change-password, /:userId/password)
 * Changes a logged-in customer's password after strictly verifying current_password.
 */
async function updateUserPassword(req, res) {
  try {
    const userId = req.params.userId || req.params.id || req.user?.user_id || req.user?.id;
    const body = req.body || {};

    if (!userId) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Customer authentication required.' });
    }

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

    const newPassword = String(
      body.new_password ||
      body.newPassword ||
      body.password ||
      body.pass ||
      body.newPass ||
      ''
    ).trim();

    const confirmPassword = String(
      body.confirm_password ||
      body.confirmPassword ||
      body.confirm_new_password ||
      ''
    ).trim();

    if (!currentPassword) {
      return res.status(400).json({ success: false, error: 'Current password is required.' });
    }
    if (!newPassword) {
      return res.status(400).json({ success: false, error: 'New password is required.' });
    }
    if (newPassword.length < 6 || newPassword.length > 128) {
      return res.status(400).json({ success: false, error: 'Password must be between 6 and 128 characters long.' });
    }
    if (confirmPassword && confirmPassword !== newPassword) {
      return res.status(400).json({ success: false, error: 'New password and confirmation password do not match.' });
    }

    const userRes = await query(
      `SELECT user_id, password_hash, status, is_deleted, is_active, deleted_at
       FROM users
       WHERE user_id = ? OR CAST(user_id AS TEXT) = ?`,
      [userId, String(userId)]
    );

    if (!userRes.rows || userRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Customer account not found.' });
    }

    const user = userRes.rows[0];
    if (isUserDeleted(user)) {
      return res.status(403).json({
        success: false,
        is_deleted: true,
        code: 'ACCOUNT_DELETED',
        error: 'Account has been deleted. Please register a new account.'
      });
    }

    const storedHash = user.password_hash || user.password;
    let isCurrentValid = false;
    if (storedHash) {
      const matchRes = await comparePassword(currentPassword, storedHash);
      if (matchRes && matchRes.matches) {
        isCurrentValid = true;
      }
    }

    if (!isCurrentValid) {
      return res.status(401).json({
        success: false,
        error: 'Current password is incorrect. Please check and try again.'
      });
    }

    const hashedPassword = await hashPassword(newPassword);
    await query(
      `UPDATE users SET password_hash = ? WHERE user_id = ?`,
      [hashedPassword, user.user_id]
    );

    return res.status(200).json({
      success: true,
      status: 'success',
      message: 'Password updated successfully.',
      user_id: user.user_id
    });
  } catch (err) {
    console.error('Error updating customer password:', err);
    return res.status(500).json({ success: false, error: err.message || 'Internal server error while updating password.' });
  }
}

module.exports = {
  sendOtp,
  verifyOtp,
  checkPhone,
  checkAccountExists,
  loginUser,
  registerUser,
  getUserOrders,
  getUserProfile,
  getUserStatus,
  getUserStrikes,
  updateUserProfile,
  deleteAccount,
  getPrivacyConsent,
  updatePrivacyConsent,
  resetUserPassword,
  updateUserPassword
};
