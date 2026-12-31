'use strict';
const { query } = require('../models/db');
const { sendOTP: sendCentralOTP, verifyOTP: verifyCentralOTP, formatSmsErrorResponse } = require('../services/messageCentralService');
const { sendWhatsAppOtp, formatWhatsAppErrorResponse } = require('../services/whatsappService');
const {
  generateOTP,
  verifyOTP,
  generateTokens,
  recordOtpChannelDispatch,
  getLatestOtpDispatch,
  recordVerifiedOtp,
  consumeVerifiedOtp,
  checkOtpChannelMismatch
} = require('../utils/auth');
const { sendEmail } = require('../services/emailService');
const { otpTemplate } = require('../templates/emailTemplates');
const { checkCooldown, recordOtpSent, resetCooldown, getCooldownStatus } = require('../utils/otpCooldown');

function isUserDeleted(user) {
  if (!user) return false;
  const statusLower = String(user.status || '').trim().toLowerCase();
  return user.is_deleted === true || user.is_active === false || Boolean(user.deleted_at) || statusLower === 'deleted';
}

function normalizeOtpRole(req) {
  const raw = String(
    req.body?.role || req.body?.portal || req.body?.user_type || req.body?.userType || req.body?.account_type || req.body?.accountType ||
    req.query?.role || ''
  ).trim().toLowerCase();
  if (!raw) return '';
  if (['vendor', 'merchant', 'seller', 'store', 'partner'].includes(raw)) return 'vendor';
  if (['user', 'customer', 'resident'].includes(raw)) return 'user';
  return raw;
}

function pickPreferredUserRow(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const activeRows = rows.filter(r => !isUserDeleted(r));
  if (activeRows.length > 0) {
    return activeRows.find(r => !String(r.user_id).startsWith('usr_v_')) || activeRows[0];
  }
  return rows.find(r => !String(r.user_id).startsWith('usr_v_')) || rows[0];
}

/**
 * Helper: Searches database for account by phone number.
 */
async function findAccountByPhone(phone, targetRole = null) {
  const cleanTarget = String(phone || '').trim();
  const cleanedDigits = cleanTarget.replace(/\D/g, '');
  const last10 = cleanedDigits.slice(-10);

  let user = null;
  let vendor = null;

  if (!targetRole || targetRole === 'vendor') {
    const vendorRes = await query(
      `SELECT * FROM vendors 
       WHERE (phone_number = ? 
          OR phone_number = ? 
          OR phone_number = ? 
          OR phone_number LIKE ? 
          OR (LENGTH(?) >= 10 AND RIGHT(REGEXP_REPLACE(phone_number, '\\D', '', 'g'), 10) = ?))
         AND deleted_at IS NULL
         AND UPPER(COALESCE(status, '')) != 'DELETED'`,
      [cleanTarget, cleanedDigits, last10, `%${last10}`, last10, last10]
    ).catch(() => ({ rows: [] }));
    if (vendorRes.rows && vendorRes.rows.length > 0) {
      vendor = vendorRes.rows[0];
    }
  }

  if (!targetRole || targetRole === 'user') {
    const userRes = await query(
      `SELECT * FROM users 
       WHERE phone = ? 
          OR phone = ? 
          OR phone = ? 
          OR phone LIKE ? 
          OR (LENGTH(?) >= 10 AND RIGHT(REGEXP_REPLACE(phone, '\\D', '', 'g'), 10) = ?)`,
      [cleanTarget, cleanedDigits, last10, `%${last10}`, last10, last10]
    ).catch(() => ({ rows: [] }));
    if (userRes.rows && userRes.rows.length > 0) {
      user = pickPreferredUserRow(userRes.rows);
    }

    // Fallback: If querying for user and not in users table, check if merchant exists with this phone
    // (merchants are permitted to log in to customer application with their mobile number)
    if (!user) {
      const vendorUserRes = await query(
        `SELECT * FROM vendors 
         WHERE (phone_number = ? 
            OR phone_number = ? 
            OR phone_number = ? 
            OR phone_number LIKE ? 
            OR (LENGTH(?) >= 10 AND RIGHT(REGEXP_REPLACE(phone_number, '\\D', '', 'g'), 10) = ?))
           AND deleted_at IS NULL
           AND UPPER(COALESCE(status, '')) != 'DELETED'`,
        [cleanTarget, cleanedDigits, last10, `%${last10}`, last10, last10]
      ).catch(() => ({ rows: [] }));
      if (vendorUserRes.rows && vendorUserRes.rows.length > 0) {
        vendor = vendorUserRes.rows[0];
      }
    }
  }

  return { user, vendor, exists: !!(user || vendor) };
}

/**
 * Helper: Searches database for account by email.
 */
async function findAccountByEmail(email, targetRole = null) {
  const cleanEmail = String(email || '').trim().toLowerCase();

  let user = null;
  let vendor = null;

  if (!targetRole || targetRole === 'vendor') {
    const vendorRes = await query(
      `SELECT * FROM vendors
       WHERE LOWER(email) = ?
         AND deleted_at IS NULL
         AND UPPER(COALESCE(status, '')) != 'DELETED'`,
      [cleanEmail]
    ).catch(() => ({ rows: [] }));
    if (vendorRes.rows && vendorRes.rows.length > 0) {
      vendor = vendorRes.rows[0];
    }
  }

  if (!targetRole || targetRole === 'user') {
    const userRes = await query(
      `SELECT * FROM users WHERE LOWER(email) = ?`,
      [cleanEmail]
    ).catch(() => ({ rows: [] }));
    if (userRes.rows && userRes.rows.length > 0) {
      user = pickPreferredUserRow(userRes.rows);
    }
  }

  return { user, vendor, exists: !!(user || vendor), cleanEmail };
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * 1. MOBILE OTP CONTROLLERS (SMS via Message Central VerifyNow)
 * ─────────────────────────────────────────────────────────────────────────────
 */

/**
 * POST /api/otp/mobile/send-otp (and /api/otp/send-mobile-otp, /api/mobile/send-otp)
 * Sends an OTP SMS via Message Central to the provided phone number.
 */
const sendMobileOtpController = async (req, res) => {
  try {
    const phone = req.body.phone || req.body.mobile || req.body.phone_number || req.body.identifier || req.body.number;
    const countryCode = req.body.country_code || req.body.countryCode || req.body.country || req.body.dial_code;
    const purpose = req.body.purpose || req.body.type || req.body.mode;
    const role = normalizeOtpRole(req);

    if (!phone) {
      return res.status(400).json({
        success: false,
        error: 'Phone number is required',
        message: 'Phone number is required'
      });
    }

    const cleanedPhone = String(phone).replace(/\D/g, '');
    if (cleanedPhone.length < 10) {
      return res.status(400).json({
        success: false,
        error: 'Invalid phone number format. Provide a valid 10-digit mobile number.',
        message: 'Invalid phone number format. Provide a valid 10-digit mobile number.'
      });
    }

    const cleanTarget = String(phone).trim();

    // Progressive Exponential Cooldown Check (10s, 20s, 40s, 80s...)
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

    const mode = (purpose || '').toLowerCase();
    const isRegistrationIntent = mode === 'register' || mode === 'signup' || mode === 'check_register';

    // Auto-detect role if not explicitly provided
    let effectiveRole = role;
    let { user, vendor, exists: accountExists } = await findAccountByPhone(cleanTarget, effectiveRole || null);

    if (!isRegistrationIntent && !effectiveRole) {
      if (user) {
        effectiveRole = 'user';
      } else if (vendor) {
        effectiveRole = 'vendor';
      } else {
        effectiveRole = 'user';
      }
    }

    if (isRegistrationIntent) {
      let isAlreadyRegistered = false;
      let label = 'account';

      if (effectiveRole === 'vendor') {
        if (vendor) {
          isAlreadyRegistered = true;
          label = 'vendor store account';
        }
      } else if (effectiveRole === 'user') {
        // Dedicated active resident customer account already exists (disallow duplicate user registration)
        if (user && !isUserDeleted(user) && !String(user.user_id).startsWith('usr_v_')) {
          isAlreadyRegistered = true;
          label = 'user account';
        }
      } else {
        if (vendor && user && !isUserDeleted(user) && !String(user.user_id).startsWith('usr_v_')) {
          isAlreadyRegistered = true;
          label = 'account';
        }
      }

      if (isAlreadyRegistered) {
        const errorMsg = `A ${label} with this mobile number already exists. Please log in instead.`;
        console.log(`⚠️ [REGISTRATION OTP BLOCKED] Phone "${cleanTarget}" already has a registered ${label}. Disallowing registration OTP.`);
        return res.status(400).json({
          success: false,
          exists: true,
          is_registered: true,
          code: effectiveRole === 'vendor' ? 'VENDOR_ALREADY_EXISTS' : 'ALREADY_REGISTERED',
          error: errorMsg,
          message: errorMsg
        });
      }
    } else {
      if (effectiveRole !== 'vendor' && user && isUserDeleted(user)) {
        return res.status(403).json({
          success: false,
          is_deleted: true,
          code: 'ACCOUNT_DELETED',
          error: 'Account has been deleted. Please register a new account.',
          message: 'Account has been deleted. Please register a new account.'
        });
      }
      // Login or Default: ONLY registered phone numbers can receive OTP!
      const canLogin = effectiveRole === 'vendor' ? !!vendor : (effectiveRole === 'user' ? !!((user && !isUserDeleted(user)) || vendor) : accountExists);
      if (!canLogin) {
        const portalLabel = effectiveRole === 'vendor' ? 'vendor store ' : effectiveRole === 'user' ? 'user ' : '';
        console.log(`⚠️ [MOBILE OTP BLOCKED] Unregistered ${portalLabel}account "${cleanTarget}". Disallowing OTP send.`);
        return res.status(404).json({
          success: false,
          exists: false,
          error: `No ${portalLabel}account found with this mobile number. Please register your account first.`,
          message: `No ${portalLabel}account found with this mobile number. Please register your account first.`
        });
      }
    }

    const channel = String(
      req.body.channel || req.body.delivery_channel || req.body.method || req.body.otp_channel || 'sms'
    ).toLowerCase();

    // ─────────────────────────────────────────────────────────────────────────
    // OPTION A: WHATSAPP CLOUD API OTP DELIVERY
    // ─────────────────────────────────────────────────────────────────────────
    if (channel === 'whatsapp') {
      try {
        const generatedCode = generateOTP(cleanTarget, { channel: 'WHATSAPP' });
        const waResult = await sendWhatsAppOtp(cleanTarget, generatedCode, { countryCode });

        // Record progressive cooldown entry upon successful dispatch
        const cooldownInfo = recordOtpSent(cleanTarget);

        return res.status(200).json({
          success: true,
          channel: 'whatsapp',
          provider: 'whatsapp_cloud_api',
          message: 'Mobile OTP sent successfully via WhatsApp',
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
        console.error('WhatsApp OTP dispatch error:', waErr.message);
        const { statusCode, body } = formatWhatsAppErrorResponse(waErr);
        return res.status(statusCode).json(body);
      }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // OPTION B: MESSAGE CENTRAL SMS OTP DELIVERY (Default)
    // ─────────────────────────────────────────────────────────────────────────
    const otpLength = Number(req.body.otp_length || req.body.otpLength || 6);
    const result = await sendCentralOTP(phone, countryCode, 'SMS', otpLength);
    recordOtpChannelDispatch(cleanTarget, 'SMS', { verificationId: result.verificationId });

    // Record progressive cooldown entry upon successful dispatch
    const cooldownInfo = recordOtpSent(cleanTarget);

    return res.status(200).json({
      success: true,
      channel: 'mobile_sms',
      provider: 'message_central',
      message: 'Mobile OTP sent successfully via SMS',
      phone: cleanTarget,
      verification_id: result.verificationId,
      verificationId: result.verificationId,
      retry_after: cooldownInfo.retryAfter,
      cooldown_seconds: cooldownInfo.cooldownSeconds,
      resend_available_in_seconds: cooldownInfo.retryAfter,
      attempt: cooldownInfo.attempt,
      data: result
    });
  } catch (error) {
    console.error('sendMobileOtpController error:', error.message);
    const { statusCode, body } = formatSmsErrorResponse(error);
    return res.status(statusCode).json(body);
  }
};

/**
 * POST /api/otp/mobile/verify-otp (and /api/otp/verify-mobile-otp, /api/mobile/verify-otp)
 * Verifies mobile OTP code submitted by the client via Message Central or WhatsApp.
 */
const verifyMobileOtpController = async (req, res) => {
  try {
    const phone = req.body.phone || req.body.mobile || req.body.phone_number || req.body.number;
    const otp = req.body.otp || req.body.otp_code || req.body.code;
    const countryCode = req.body.country_code || req.body.countryCode || req.body.country || req.body.dial_code;
    const verificationId = req.body.verification_id || req.body.verificationId;
    const channel = String(
      req.body.channel || req.body.delivery_channel || req.body.method || req.body.otp_channel || ''
    ).toLowerCase();

    if (!phone || !otp) {
      return res.status(400).json({
        success: false,
        verified: false,
        valid: false,
        error: 'Phone number and OTP code are required',
        message: 'Phone number and OTP code are required'
      });
    }

    const cleanOtp = String(otp).trim();
    const cleanPhone = String(phone).trim();
    const role = normalizeOtpRole(req);
    const mode = (req.body.purpose || req.body.type || req.body.mode || '').toLowerCase();
    const isRegistrationIntent = mode === 'register' || mode === 'signup' || mode === 'check_register';

    if (!isRegistrationIntent && role !== 'vendor') {
      const { user: matchedUser } = await findAccountByPhone(cleanPhone, 'user');
      if (matchedUser && isUserDeleted(matchedUser)) {
        return res.status(403).json({
          success: false,
          verified: false,
          valid: false,
          is_deleted: true,
          code: 'ACCOUNT_DELETED',
          error: 'Account has been deleted. Please register a new account.',
          message: 'Account has been deleted. Please register a new account.'
        });
      }
    }

    // If channel is explicitly WhatsApp, verify using WhatsApp channel-bound store
    if (channel === 'whatsapp') {
      const verifyResult = verifyOTP(cleanPhone, cleanOtp, { expectedChannel: 'WHATSAPP' });
      if (!verifyResult || !verifyResult.valid) {
        return res.status(400).json({
          success: false,
          verified: false,
          valid: false,
          channel: 'whatsapp',
          ...(verifyResult?.code ? { code: verifyResult.code } : {}),
          error: verifyResult?.reason || 'Invalid or expired WhatsApp OTP code',
          message: verifyResult?.reason || 'Invalid or expired WhatsApp OTP code'
        });
      }

      recordVerifiedOtp(cleanPhone, 'WHATSAPP', cleanOtp, verificationId || null);
      resetCooldown(cleanPhone);
      return res.status(200).json({
        success: true,
        verified: true,
        valid: true,
        channel: 'whatsapp',
        provider: 'whatsapp_cloud_api',
        message: 'WhatsApp OTP verified successfully',
        phone: cleanPhone,
        phone_number: cleanPhone
      });
    }

    // Enforce strict channel binding for SMS verification (reject WhatsApp OTPs without consuming them)
    const smsMismatch = checkOtpChannelMismatch(cleanPhone, 'SMS');
    if (smsMismatch.mismatch) {
      return res.status(400).json({
        success: false,
        verified: false,
        valid: false,
        channel: 'mobile_sms',
        code: smsMismatch.code,
        error: smsMismatch.reason,
        message: smsMismatch.reason
      });
    }

    // Default flow: Message Central SMS OTP verification (no cross-channel fallback)
    try {
      const result = await verifyCentralOTP(cleanPhone, cleanOtp, countryCode, verificationId);

      // Reset progressive cooldown upon successful verification
      recordVerifiedOtp(cleanPhone, 'SMS', cleanOtp, verificationId || null);
      resetCooldown(cleanPhone);

      return res.status(200).json({
        success: true,
        verified: true,
        valid: true,
        channel: 'mobile_sms',
        provider: 'message_central',
        message: 'Mobile OTP verified successfully',
        phone: cleanPhone,
        phone_number: cleanPhone,
        data: result
      });
    } catch (smsError) {
      console.error('verifyMobileOtpController error:', smsError.message || smsError);
      return res.status(400).json({
        success: false,
        verified: false,
        valid: false,
        error: smsError.message || 'Invalid or expired mobile OTP code',
        message: smsError.message || 'Invalid or expired mobile OTP code'
      });
    }
  } catch (error) {
    console.error('verifyMobileOtpController error:', error.message || error);
    return res.status(400).json({
      success: false,
      verified: false,
      valid: false,
      error: error.message || 'Invalid or expired mobile OTP code',
      message: error.message || 'Invalid or expired mobile OTP code'
    });
  }
};

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * 2. EMAIL OTP CONTROLLERS (Transactional Email via AWS SES / Nodemailer)
 * ─────────────────────────────────────────────────────────────────────────────
 */

/**
 * POST /api/otp/email/send-otp (and /api/email/send-otp, /api/email/otp/send)
 * Generates and emails an OTP verification code to the target email address.
 */
const sendEmailOtpController = async (req, res) => {
  try {
    const email = req.body.email || req.body.to || req.body.recipient || req.body.identifier;
    const name = req.body.name || req.body.user_name || req.body.vendor_name || 'Valued User';
    const purpose = req.body.purpose || req.body.type || req.body.mode;
    const role = normalizeOtpRole(req);

    if (!email) {
      return res.status(400).json({
        success: false,
        error: 'Email address is required',
        message: 'Email address is required. Please provide "email" in JSON body.'
      });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid email address format',
        message: 'Please provide a valid email address.'
      });
    }

    const mode = (purpose || '').toLowerCase();
    const isRegistrationIntent = mode === 'register' || mode === 'signup' || mode === 'check_register';

    // For login intent, role MUST be specified to prevent cross-table leakage
    if (!isRegistrationIntent && !['vendor', 'user'].includes(role)) {
      return res.status(400).json({
        success: false,
        error: '"role" is required for login. Pass role: "vendor" or role: "user".',
        message: '"role" is required for login. Pass role: "vendor" or role: "user".'
      });
    }

    // Verify existence in database (role is guaranteed non-null for login)
    const { user, vendor, exists: accountExists } = await findAccountByEmail(cleanEmail, role || null);

    if (isRegistrationIntent) {
      let isAlreadyRegistered = false;
      let label = 'account';

      if (role === 'vendor') {
        if (vendor) {
          isAlreadyRegistered = true;
          label = 'vendor store account';
        }
      } else if (role === 'user') {
        if (user && !isUserDeleted(user) && !String(user.user_id).startsWith('usr_v_')) {
          isAlreadyRegistered = true;
          label = 'user account';
        }
      } else {
        if (vendor && user && !isUserDeleted(user) && !String(user.user_id).startsWith('usr_v_')) {
          isAlreadyRegistered = true;
          label = 'account';
        }
      }

      if (isAlreadyRegistered) {
        return res.status(400).json({
          success: false,
          exists: true,
          error: `An account with this email address already exists. Please log in instead.`,
          message: `An account with this email address already exists. Please log in instead.`
        });
      }
    } else {
      if (role !== 'vendor' && user && isUserDeleted(user)) {
        return res.status(403).json({
          success: false,
          is_deleted: true,
          code: 'ACCOUNT_DELETED',
          error: 'Account has been deleted. Please register a new account.',
          message: 'Account has been deleted. Please register a new account.'
        });
      }
      // Login or Default: ONLY registered emails can receive OTP!
      const canLogin = role === 'vendor' ? !!vendor : (role === 'user' ? !!((user && !isUserDeleted(user)) || vendor) : accountExists);
      if (!canLogin) {
        const portalLabel = role === 'vendor' ? 'vendor store ' : role === 'user' ? 'user ' : '';
        console.log(`⚠️ [EMAIL OTP BLOCKED] Unregistered ${portalLabel}account "${cleanEmail}". Disallowing OTP send.`);
        return res.status(404).json({
          success: false,
          exists: false,
          error: `No ${portalLabel}account found with this email address. Please register your account first.`,
          message: `No ${portalLabel}account found with this email address. Please register your account first.`
        });
      }
    }

    // Determine greeting name
    const greetingName = user?.name || vendor?.vendor_name || vendor?.store_name || name;

    // Generate 6-digit cryptographic OTP (10 min TTL)
    const code = generateOTP(cleanEmail);

    // Build responsive HTML template
    const emailHtml = otpTemplate({
      name: greetingName,
      otp: code,
      ttlMinutes: 10
    });

    // Send email via AWS SES / Nodemailer
    const isPasswordReset = mode === 'reset_password' || mode === 'forgot_password';
    const emailResult = await sendEmail({
      to: cleanEmail,
      subject: isPasswordReset
        ? `🔐 ${code} is your InPinch Password Reset Code`
        : `🔐 ${code} is your InPinch Verification Code`,
      html: emailHtml
    });

    if (!emailResult.sent) {
      return res.status(502).json({
        success: false,
        error: `Failed to deliver email: ${emailResult.reason || 'SMTP failure'}`,
        message: 'Failed to send OTP to email. Please verify SMTP configuration.'
      });
    }

    return res.status(200).json({
      success: true,
      channel: 'email',
      provider: 'aws_ses',
      message: `OTP verification code sent to ${cleanEmail}`,
      email: cleanEmail,
      expires_in_seconds: 600,
      ttl_minutes: 10
    });
  } catch (error) {
    console.error('sendEmailOtpController error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Internal error dispatching email OTP',
      message: error.message || 'Internal error dispatching email OTP'
    });
  }
};

/**
 * POST /api/otp/email/verify-otp (and /api/email/verify-otp, /api/email/otp/verify)
 * Verifies email OTP code. Authenticates only registered accounts!
 */
const verifyEmailOtpController = async (req, res) => {
  try {
    const email = req.body.email || req.body.to || req.body.recipient || req.body.identifier;
    const otp = req.body.otp || req.body.code || req.body.otp_code;

    if (!email || !otp) {
      return res.status(400).json({
        success: false,
        verified: false,
        valid: false,
        error: 'Email address and OTP code are required',
        message: 'Both "email" and "otp" fields are required in JSON body.'
      });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanOtp = String(otp).trim();

    // 1. Verify OTP against in-memory hash store
    const verifyResult = verifyOTP(cleanEmail, cleanOtp);

    if (!verifyResult || !verifyResult.valid) {
      return res.status(400).json({
        success: false,
        verified: false,
        valid: false,
        error: verifyResult?.reason || 'Invalid or expired OTP code',
        message: verifyResult?.reason || 'Invalid or expired OTP code'
      });
    }

    recordVerifiedOtp(cleanEmail, 'EMAIL', cleanOtp, req.body.verification_id || req.body.verificationId || null);

    return res.status(200).json({
      success: true,
      verified: true,
      valid: true,
      channel: 'email',
      message: 'Email OTP verified successfully',
      email: cleanEmail
    });
  } catch (error) {
    console.error('verifyEmailOtpController error:', error);
    return res.status(500).json({
      success: false,
      verified: false,
      error: error.message || 'Internal error verifying email OTP',
      message: error.message || 'Internal error verifying email OTP'
    });
  }
};

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * 3. UNIVERSAL / BACKWARD-COMPATIBLE OTP CONTROLLERS
 * Auto-detects whether the client passed a phone number or an email address!
 * ─────────────────────────────────────────────────────────────────────────────
 */

const sendOtpController = async (req, res) => {
  const target = req.body.email || req.body.phone || req.body.mobile || req.body.identifier || req.body.phone_number;
  if (target && String(target).includes('@')) {
    return sendEmailOtpController(req, res);
  }
  return sendMobileOtpController(req, res);
};

const verifyOtpController = async (req, res) => {
  const target = req.body.email || req.body.phone || req.body.mobile || req.body.identifier || req.body.phone_number;
  if (target && String(target).includes('@')) {
    return verifyEmailOtpController(req, res);
  }
  return verifyMobileOtpController(req, res);
};

/**
 * Verifies an OTP for password reset flows, enforcing channel and verification_id binding
 * and supporting both direct 2-step reset and 3-step (verify-otp then reset-password) flows.
 */
async function verifyOtpForReset({
  phone,
  email,
  identifier,
  otp,
  channel,
  verificationId,
  countryCode
}) {
  const cleanOtp = String(otp || '').trim();
  if (!cleanOtp) {
    return { valid: false, status: 400, error: 'OTP code is required.' };
  }

  const rawChannel = String(channel || '').trim().toLowerCase();
  let expectedChannel = '';
  if (rawChannel) {
    if (rawChannel === 'email') expectedChannel = 'EMAIL';
    else if (rawChannel === 'whatsapp') expectedChannel = 'WHATSAPP';
    else if (['sms', 'mobile_sms', 'mobile'].includes(rawChannel)) expectedChannel = 'SMS';
    else {
      return {
        valid: false,
        status: 400,
        error: 'Invalid OTP channel. Supported channels: sms, whatsapp, email.'
      };
    }
  } else if (email || (identifier && String(identifier).includes('@'))) {
    expectedChannel = 'EMAIL';
  } else if (phone || identifier) {
    expectedChannel = 'SMS';
  } else {
    return { valid: false, status: 400, error: 'Phone number or email is required.' };
  }

  const target = expectedChannel === 'EMAIL'
    ? String(email || (identifier && String(identifier).includes('@') ? identifier : '')).trim().toLowerCase()
    : String(phone || (identifier && !String(identifier).includes('@') ? identifier : '')).trim();

  if (!target) {
    return {
      valid: false,
      status: 400,
      error: expectedChannel === 'EMAIL'
        ? 'Email address is required for email OTP verification.'
        : 'Phone number is required for mobile OTP verification.'
    };
  }

  const mismatch = checkOtpChannelMismatch(target, expectedChannel);
  if (mismatch.mismatch) {
    return {
      valid: false,
      status: 400,
      code: mismatch.code,
      error: mismatch.reason
    };
  }

  const latest = getLatestOtpDispatch(target);
  if (
    latest &&
    latest.channel === expectedChannel &&
    latest.verificationId &&
    verificationId &&
    String(latest.verificationId) !== String(verificationId).trim()
  ) {
    return {
      valid: false,
      status: 400,
      code: 'VERIFICATION_ID_MISMATCH',
      error: 'Verification ID does not match the active OTP session.'
    };
  }

  const preVerified = consumeVerifiedOtp(target, expectedChannel, cleanOtp, verificationId);
  if (preVerified && preVerified.valid) {
    return { valid: true, channel: expectedChannel, target };
  }
  if (preVerified && preVerified.code === 'VERIFICATION_ID_MISMATCH') {
    return {
      valid: false,
      status: 400,
      code: preVerified.code,
      error: preVerified.reason
    };
  }

  if (expectedChannel === 'EMAIL' || expectedChannel === 'WHATSAPP') {
    const verifyResult = verifyOTP(target, cleanOtp, { expectedChannel });
    if (!verifyResult || !verifyResult.valid) {
      return {
        valid: false,
        status: 400,
        ...(verifyResult?.code ? { code: verifyResult.code } : {}),
        error: verifyResult?.reason || 'Invalid or expired OTP code.'
      };
    }
    resetCooldown(target);
    return { valid: true, channel: expectedChannel, target };
  }

  try {
    await verifyCentralOTP(target, cleanOtp, countryCode, verificationId);
    resetCooldown(target);
    return { valid: true, channel: 'SMS', target };
  } catch (smsError) {
    return {
      valid: false,
      status: 400,
      error: smsError.message || 'Invalid or expired mobile OTP code.'
    };
  }
}

module.exports = {
  // Dedicated Mobile OTP
  sendMobileOtp: sendMobileOtpController,
  verifyMobileOtp: verifyMobileOtpController,
  sendMobileOtpController,
  verifyMobileOtpController,

  // Dedicated Email OTP
  sendEmailOtp: sendEmailOtpController,
  verifyEmailOtp: verifyEmailOtpController,
  sendEmailOtpController,
  verifyEmailOtpController,

  // Universal fallback
  sendOtp: sendOtpController,
  verifyOtp: verifyOtpController,
  sendOtpController,
  verifyOtpController,
  verifyOtpForReset,
  verifyChannelOtp: verifyOtpForReset
};

