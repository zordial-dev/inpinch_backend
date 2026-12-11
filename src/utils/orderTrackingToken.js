'use strict';

const crypto = require('crypto');
const authConfig = require('../config/auth');

const TRACKING_DOMAIN_PREFIX = 'inpinch_order_track_v1';
const DEFAULT_TRACKING_TTL_DAYS = 30;

function getTrackingSecret() {
  const baseSecret = process.env.ORDER_TRACKING_SECRET || authConfig.jwt.secret || 'inpinch-fallback-secret';
  return crypto.createHmac('sha256', String(baseSecret)).update(TRACKING_DOMAIN_PREFIX).digest();
}

function getWebsiteBaseUrl() {
  const raw = String(
    process.env.WEBSITE_URL || process.env.FRONTEND_URL || 'https://inpinch.com'
  ).trim().replace(/\/+$/, '');

  if (process.env.NODE_ENV === 'production' && raw.startsWith('http://')) {
    return raw.replace(/^http:\/\//, 'https://');
  }
  return raw;
}

function generateOrderTrackingToken({ orderId, userId = '', ttlDays = DEFAULT_TRACKING_TTL_DAYS, ttlSeconds = null }) {
  const cleanOrderId = Number(orderId);
  if (!cleanOrderId || isNaN(cleanOrderId)) {
    throw new Error('Valid numeric orderId is required to generate tracking token');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = ttlSeconds !== null && ttlSeconds !== undefined
    ? Number(ttlSeconds)
    : Number(ttlDays ?? DEFAULT_TRACKING_TTL_DAYS) * 86400;
  const expSec = nowSec + ttlSec;

  const payload = {
    typ: 'order_track',
    oid: cleanOrderId,
    uid: String(userId || ''),
    iat: nowSec,
    exp: expSec
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sigB64 = crypto
    .createHmac('sha256', getTrackingSecret())
    .update(payloadB64)
    .digest('base64url');

  return `${payloadB64}.${sigB64}`;
}

function verifyOrderTrackingToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }

  const parts = token.split('.');
  if (parts.length !== 2) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }

  const [payloadB64, incomingSig] = parts;
  if (!payloadB64 || !incomingSig) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }

  const expectedSig = crypto
    .createHmac('sha256', getTrackingSecret())
    .update(payloadB64)
    .digest('base64url');

  const a = Buffer.from(incomingSig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (decoded.typ !== 'order_track' || !decoded.oid) {
      return { valid: false, reason: 'INVALID_TOKEN_SCOPE' };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (!decoded.exp || decoded.exp < nowSec) {
      return { valid: false, reason: 'TOKEN_EXPIRED' };
    }
    return {
      valid: true,
      orderId: Number(decoded.oid),
      userId: String(decoded.uid || '')
    };
  } catch {
    return { valid: false, reason: 'INVALID_PAYLOAD' };
  }
}

function buildOrderTrackingUrl({ orderId, userId = '' }) {
  const token = generateOrderTrackingToken({ orderId, userId });
  const baseUrl = getWebsiteBaseUrl();
  return {
    token,
    url: `${baseUrl}/track-order/${token}`
  };
}

module.exports = {
  getWebsiteBaseUrl,
  generateOrderTrackingToken,
  verifyOrderTrackingToken,
  buildOrderTrackingUrl
};
