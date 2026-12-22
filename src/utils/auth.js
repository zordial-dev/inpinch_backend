const crypto = require('crypto');
const authConfig = require('../config/auth');

// In-memory revoked tokens store (blacklist)
const revokedTokens = new Set();

// In-memory OTP storage: Map<email, { otpHash, expiresAt, attempts }>
const otpStore = new Map();

/**
 * Base64URL encoding helper
 */
function base64UrlEncode(str) {
  return Buffer.from(str)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/**
 * Base64URL decoding helper
 */
function base64UrlDecode(str) {
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) base64 += '=';
  return Buffer.from(base64, 'base64').toString('utf8');
}

/**
 * Hashes a plaintext password securely using Node.js crypto.scrypt.
 * Format: $scrypt$salt$derivedKey
 */
async function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(authConfig.password.saltBytes).toString('hex');
    crypto.scrypt(password, salt, authConfig.password.keyLen, (err, derivedKey) => {
      if (err) return reject(err);
      const hash = derivedKey.toString('hex');
      resolve(`$scrypt$${salt}$${hash}`);
    });
  });
}

/**
 * Verifies a plaintext password against a stored hash or legacy plaintext string.
 * Supports automatic upgrade of legacy plaintext passwords.
 */
async function comparePassword(plaintextPassword, storedPassword) {
  if (!storedPassword || !plaintextPassword) {
    return { matches: false, needsRehash: false };
  }

  // Handle scrypt hash format
  if (storedPassword.startsWith('$scrypt$')) {
    const parts = storedPassword.split('$');
    if (parts.length !== 4) return { matches: false, needsRehash: false };
    const salt = parts[2];
    const originalHashHex = parts[3];

    return new Promise((resolve) => {
      crypto.scrypt(plaintextPassword, salt, authConfig.password.keyLen, (err, derivedKey) => {
        if (err) return resolve({ matches: false, needsRehash: false });
        const keyBuffer = Buffer.from(originalHashHex, 'hex');
        const matches = crypto.timingSafeEqual(derivedKey, keyBuffer);
        resolve({ matches, needsRehash: false });
      });
    });
  }

  // Handle bcrypt hash format ($2a$, $2b$, $2y$)
  if (storedPassword.startsWith('$2a$') || storedPassword.startsWith('$2b$') || storedPassword.startsWith('$2y$')) {
    try {
      const bcrypt = require('bcryptjs');
      const matches = await bcrypt.compare(plaintextPassword, storedPassword);
      return { matches, needsRehash: false };
    } catch (_) {
      try {
        const bcrypt = require('bcrypt');
        const matches = await bcrypt.compare(plaintextPassword, storedPassword);
        return { matches, needsRehash: false };
      } catch (_) {}
    }
  }

  // Legacy Plaintext Password Check (for initial seed data backward compatibility)
  const isPlaintextMatch = (storedPassword === plaintextPassword);
  return {
    matches: isPlaintextMatch,
    needsRehash: isPlaintextMatch // Signal handler to auto-upgrade to scrypt
  };
}

/**
 * Generates an HMAC-SHA256 JWT Token.
 */
function signJwt(payload, secret, expiresInSeconds = 86400) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    iat: now,
    exp: now + expiresInSeconds
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(fullPayload));
  const dataToSign = `${encodedHeader}.${encodedPayload}`;

  const signature = crypto
    .createHmac('sha256', secret)
    .update(dataToSign)
    .digest('base64url');

  return `${dataToSign}.${signature}`;
}

/**
 * Verifies and decodes an HMAC-SHA256 JWT Token.
 */
function verifyJwt(token, secret) {
  if (!token || typeof token !== 'string') return null;
  if (revokedTokens.has(token)) return null;

  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [encodedHeader, encodedPayload, signature] = parts;
  const dataToSign = `${encodedHeader}.${encodedPayload}`;

  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(dataToSign)
    .digest('base64url');

  const sigBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSignature);

  if (sigBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
    return null; // Invalid signature
  }

  try {
    const payload = JSON.parse(base64UrlDecode(encodedPayload));
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < now) {
      return null; // Expired token
    }
    return payload;
  } catch (_) {
    return null;
  }
}

/**
 * Generates an Access Token (24h) and Refresh Token (7d) pair.
 */
function generateTokens(vendorOrUser, targetRole = null) {
  const rawRole = String(targetRole || vendorOrUser.role || (vendorOrUser.email?.includes('admin') ? 'admin' : 'vendor')).toLowerCase();
  const isAdmin = ['admin', 'super_admin', 'superadmin', 'sub_admin'].includes(rawRole);
  const isVendor = rawRole === 'vendor' || rawRole === 'merchant';
  const isMerchant = isVendor;
  const isUser = (rawRole === 'user' || rawRole === 'customer') && !isVendor && !isAdmin;
  const role = isVendor ? (rawRole === 'merchant' ? 'merchant' : 'vendor') : rawRole;

  const vId = vendorOrUser.vendor_id || vendorOrUser.merchant_id || vendorOrUser.id;
  const payload = {
    id: vId || vendorOrUser.user_id,
    email: vendorOrUser.email,
    name: vendorOrUser.vendor_name || vendorOrUser.merchant_name || vendorOrUser.customer_name || vendorOrUser.name || (isAdmin ? 'Admin' : (isVendor ? 'Merchant' : 'User')),
    role: role,
    roles: isAdmin ? [role, 'admin'] : (isVendor ? ['merchant', 'vendor'] : ['user']),
    isVendor: isVendor,
    isMerchant: isMerchant,
    isUser: isUser,
    isAdmin: isAdmin
  };

  if (isVendor) {
    payload.vendor_id = vId;
    payload.merchant_id = vId;
    if (vendorOrUser.public_id) payload.public_id = vendorOrUser.public_id;
  } else if (isAdmin) {
    if (vendorOrUser.powers) {
      payload.powers = vendorOrUser.powers;
    }
  } else if (isUser) {
    payload.user_id = vendorOrUser.user_id || vendorOrUser.id;
    if (vendorOrUser.phone) payload.phone = vendorOrUser.phone;
    if (vendorOrUser.public_id) payload.public_id = vendorOrUser.public_id;
  }

  const accessToken = signJwt(payload, authConfig.jwt.secret, 24 * 3600); // 24 Hours
  const refreshToken = signJwt({ id: payload.id, type: 'refresh' }, authConfig.jwt.refreshTokenSecret, 90 * 86400); // 90 Days

  return { accessToken, refreshToken, expiresIn: '24h' };
}



/**
 * Revokes a token (adds to blacklist).
 */
function revokeToken(token) {
  if (token) revokedTokens.add(token);
}

/**
 * Normalizes phone numbers by extracting 10-digit national number.
 * e.g. "+919876543210" -> "9876543210"
 */
function normalizePhone(phone) {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

const latestOtpChannelStore = new Map();
const verifiedOtpStore = new Map();

function normalizeOtpChannel(channel) {
  const ch = String(channel || '').trim().toUpperCase();
  if (ch === 'WHATSAPP') return 'WHATSAPP';
  if (ch === 'EMAIL') return 'EMAIL';
  if (ch === 'SMS' || ch === 'MOBILE_SMS') return 'SMS';
  return 'INTERNAL';
}

function normalizeOtpIdentifier(identifier) {
  const isEmail = String(identifier || '').includes('@');
  return isEmail ? String(identifier).toLowerCase().trim() : normalizePhone(identifier);
}

/**
 * Records the delivery channel of the most recent OTP dispatched to an identifier
 * (used for external providers like Message Central SMS as well as internal OTPs).
 */
function recordOtpChannelDispatch(identifier, channel, meta = {}) {
  const cleanId = normalizeOtpIdentifier(identifier);
  const normChannel = normalizeOtpChannel(channel);
  const expiresAt = Date.now() + authConfig.otp.ttlMs;
  verifiedOtpStore.delete(`${normChannel}:${cleanId}`);
  latestOtpChannelStore.set(cleanId, {
    channel: normChannel,
    expiresAt,
    verificationId: meta.verificationId || null
  });
}

function getLatestOtpDispatch(identifier) {
  const cleanId = normalizeOtpIdentifier(identifier);
  const latest = latestOtpChannelStore.get(cleanId);
  if (!latest) return null;
  if (Date.now() > latest.expiresAt) {
    latestOtpChannelStore.delete(cleanId);
    return null;
  }
  return latest;
}

function recordVerifiedOtp(identifier, channel, otpCode, verificationId = null) {
  const cleanId = normalizeOtpIdentifier(identifier);
  const normChannel = normalizeOtpChannel(channel);
  const cleanCode = String(otpCode || '').trim();
  if (!cleanId || !cleanCode) return;
  const otpHash = crypto.createHash('sha256').update(cleanCode).digest('hex');
  verifiedOtpStore.set(`${normChannel}:${cleanId}`, {
    otpHash,
    verificationId: verificationId ? String(verificationId).trim() : null,
    expiresAt: Date.now() + authConfig.otp.ttlMs
  });
}

function consumeVerifiedOtp(identifier, channel, otpCode, verificationId = null) {
  const cleanId = normalizeOtpIdentifier(identifier);
  const normChannel = normalizeOtpChannel(channel);
  const cleanCode = String(otpCode || '').trim();
  const key = `${normChannel}:${cleanId}`;
  const entry = verifiedOtpStore.get(key);
  if (!entry) return { valid: false };

  if (Date.now() > entry.expiresAt) {
    verifiedOtpStore.delete(key);
    return { valid: false };
  }

  const inputHash = crypto.createHash('sha256').update(cleanCode).digest('hex');
  if (inputHash !== entry.otpHash) {
    return { valid: false };
  }

  if (entry.verificationId && verificationId && entry.verificationId !== String(verificationId).trim()) {
    return {
      valid: false,
      code: 'VERIFICATION_ID_MISMATCH',
      reason: 'Verification ID does not match the verified OTP session.'
    };
  }

  verifiedOtpStore.delete(key);
  return { valid: true, channel: normChannel };
}

/**
 * Checks whether verifying on `expectedChannel` conflicts with the active OTP channel
 * dispatched to `identifier`, without consuming or mutating any stored OTP.
 */
function checkOtpChannelMismatch(identifier, expectedChannel) {
  const cleanId = normalizeOtpIdentifier(identifier);
  const normExpected = normalizeOtpChannel(expectedChannel);
  const latest = latestOtpChannelStore.get(cleanId);
  if (!latest) return { mismatch: false };
  if (Date.now() > latest.expiresAt) {
    latestOtpChannelStore.delete(cleanId);
    return { mismatch: false };
  }
  if (latest.channel !== normExpected) {
    return {
      mismatch: true,
      actualChannel: latest.channel,
      expectedChannel: normExpected,
      code: 'OTP_CHANNEL_MISMATCH',
      reason: 'This OTP was sent through a different channel. Please use the correct verification method.'
    };
  }
  return { mismatch: false };
}

/**
 * Generates a 6-digit numeric OTP for email or phone number identifier, bound to its delivery channel.
 */
function generateOTP(identifier, options = {}) {
  const cleanId = normalizeOtpIdentifier(identifier);
  const channel = normalizeOtpChannel(options.channel || (String(identifier || '').includes('@') ? 'EMAIL' : 'WHATSAPP'));

  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
  const expiresAt = Date.now() + authConfig.otp.ttlMs;

  otpStore.set(`${channel}:${cleanId}`, {
    otpHash,
    expiresAt,
    attempts: 0,
    channel
  });

  recordOtpChannelDispatch(cleanId, channel);
  return otp;
}

/**
 * Verifies an OTP for a given email or phone number identifier, enforcing strict channel binding.
 */
function verifyOTP(identifier, inputOtp, options = {}) {
  const cleanCode = String(inputOtp || '').trim();
  if (!cleanCode) {
    return { valid: false, message: 'OTP code is required', reason: 'OTP code is required' };
  }

  const cleanId = normalizeOtpIdentifier(identifier);
  const expectedChannel = normalizeOtpChannel(
    options.expectedChannel || options.channel || (String(identifier || '').includes('@') ? 'EMAIL' : 'WHATSAPP')
  );

  const mismatch = checkOtpChannelMismatch(cleanId, expectedChannel);
  if (mismatch.mismatch) {
    return {
      valid: false,
      code: mismatch.code,
      reason: mismatch.reason
    };
  }

  const storeKey = `${expectedChannel}:${cleanId}`;
  const entry = otpStore.get(storeKey);
  if (!entry) return { valid: false, reason: 'OTP expired or not found' };

  if (entry.channel !== expectedChannel) {
    return {
      valid: false,
      code: 'OTP_CHANNEL_MISMATCH',
      reason: 'This OTP was sent through a different channel. Please use the correct verification method.'
    };
  }

  if (Date.now() > entry.expiresAt) {
    otpStore.delete(storeKey);
    return { valid: false, reason: 'OTP has expired' };
  }

  if (entry.attempts >= authConfig.otp.maxAttempts) {
    otpStore.delete(storeKey);
    return { valid: false, reason: 'Maximum OTP verification attempts exceeded' };
  }

  entry.attempts += 1;
  const inputHash = crypto.createHash('sha256').update(cleanCode).digest('hex');

  if (inputHash === entry.otpHash) {
    otpStore.delete(storeKey);
    latestOtpChannelStore.delete(cleanId);
    return { valid: true, message: 'OTP verified successfully', channel: expectedChannel };
  }

  return { valid: false, reason: 'Invalid OTP code' };
}

const { verifyFirebaseToken } = require('../config/firebase');

module.exports = {
  hashPassword,
  comparePassword,
  generateTokens,
  verifyJwt,
  revokeToken,
  generateOTP,
  verifyOTP,
  recordOtpChannelDispatch,
  getLatestOtpDispatch,
  recordVerifiedOtp,
  consumeVerifiedOtp,
  checkOtpChannelMismatch,
  normalizePhone,
  verifyFirebaseToken
};

