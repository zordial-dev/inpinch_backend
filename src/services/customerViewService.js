'use strict';

const { query } = require('../models/db');
const { verifyJwt } = require('../utils/auth');
const authConfig = require('../config/auth');
const subscriptionService = require('./subscriptionService');
const notificationService = require('./notificationService');

const BOT_USER_AGENT_RE = /bot|crawl|spider|slurp|health|uptime|monitor|pingdom|kube-probe|statuscake|render/i;
const DEDUP_WINDOW_MINUTES = 30;

function extractOptionalActor(req) {
  if (req.user) return req.user;
  const authHeader = req.headers?.authorization || req.headers?.Authorization;
  const token = (authHeader && authHeader.startsWith('Bearer '))
    ? authHeader.split(' ')[1]
    : (req.headers?.['x-access-token'] || req.query?.token || null);
  if (!token) return null;
  return verifyJwt(token, authConfig.jwt.secret) || null;
}

function detectPlatform(req) {
  const hdr = req.headers?.['x-client-platform'] || req.headers?.['x-platform'] || '';
  if (hdr) return String(hdr).slice(0, 50);
  const ua = String(req.headers?.['user-agent'] || '');
  if (/expo|okhttp|dalvik|cfnetwork|android|iphone|ipad|mobile/i.test(ua)) return 'mobile';
  return 'web';
}

function formatLeadRow(row) {
  const consentGranted = Boolean(row.contact_sharing_consent);
  const phone = consentGranted && row.customer_phone ? String(row.customer_phone) : null;
  const email = consentGranted && row.customer_email ? String(row.customer_email) : null;
  const displayName = consentGranted && row.customer_name
    ? String(row.customer_name)
    : 'InPinch Customer';

  return {
    view_id: Number(row.view_id),
    lead_id: Number(row.view_id),
    vendor_id: Number(row.vendor_id),
    customer_id: consentGranted ? String(row.user_id) : null,
    customer_name: displayName,
    customer_phone: phone,
    customer_email: email,
    contact_available: Boolean(phone || email),
    consent_granted: consentGranted,
    call_link: phone ? `tel:${phone}` : null,
    service_id: row.service_id ? Number(row.service_id) : null,
    service_name: row.service_name || null,
    view_type: row.view_type,
    source_platform: row.source_platform || null,
    viewed_at: row.viewed_at
  };
}

class CustomerViewService {
  /**
   * Tracks an authenticated customer's view of a Service Merchant's store profile or service.
   * Silently ignores anonymous visitors, bots/healthchecks, self-views, admin views, and Product-only merchants.
   */
  async trackCustomerView({ req, vendor, viewType, serviceId = null, serviceName = null }) {
    try {
      if (!vendor || !vendor.vendor_id) return { tracked: false, reason: 'INVALID_VENDOR' };

      // 1. Only track Service Merchants
      if (String(vendor.vendor_type || '').toLowerCase() !== 'service') {
        return { tracked: false, reason: 'NOT_SERVICE_MERCHANT' };
      }
      if (String(vendor.status || '').toUpperCase() !== 'ACTIVE') {
        return { tracked: false, reason: 'MERCHANT_INACTIVE' };
      }

      // 2. Ignore bots / health checks / internal probes
      const ua = String(req?.headers?.['user-agent'] || '');
      if (req?.headers?.['x-internal-healthcheck'] || BOT_USER_AGENT_RE.test(ua)) {
        return { tracked: false, reason: 'IGNORED_BOT_OR_HEALTHCHECK' };
      }

      // 3. Require authenticated customer (never record anonymous visitors as identified customers)
      const actor = extractOptionalActor(req || {});
      if (!actor) return { tracked: false, reason: 'ANONYMOUS_VISITOR' };

      const role = String(actor.role || '').toLowerCase();
      if (['vendor', 'merchant', 'admin', 'super_admin', 'superadmin', 'sub_admin'].includes(role)) {
        return { tracked: false, reason: 'NON_CUSTOMER_ACTOR' };
      }

      const actorUserId = actor.user_id || actor.id;
      if (!actorUserId) return { tracked: false, reason: 'MISSING_USER_ID' };

      // Prevent merchant viewing their own profile
      if (String(actorUserId) === String(vendor.vendor_id)) {
        return { tracked: false, reason: 'SELF_VIEW_IGNORED' };
      }

      const cleanServiceId = serviceId ? Number(serviceId) : null;
      const normalizedViewType = viewType === 'SERVICE_VIEW' && cleanServiceId ? 'SERVICE_VIEW' : 'STORE_PROFILE';

      // 4. Deduplicate within 30-minute window for identical (vendor, user, view_type, service_id)
      const dupRes = await query(
        `SELECT view_id, notified FROM customer_profile_views
         WHERE vendor_id = ? AND user_id = ? AND view_type = ?
           AND COALESCE(service_id, 0) = COALESCE(?, 0)
           AND viewed_at >= CURRENT_TIMESTAMP - (? * INTERVAL '1 minute')
         ORDER BY viewed_at DESC LIMIT 1`,
        [Number(vendor.vendor_id), String(actorUserId), normalizedViewType, cleanServiceId, DEDUP_WINDOW_MINUTES]
      );

      if (dupRes.rows && dupRes.rows.length > 0) {
        return {
          tracked: false,
          deduplicated: true,
          view_id: Number(dupRes.rows[0].view_id)
        };
      }

      // 5. Insert view event
      const platform = detectPlatform(req || {});
      const insRes = await query(
        `INSERT INTO customer_profile_views (vendor_id, user_id, service_id, view_type, source_platform)
         VALUES (?, ?, ?, ?, ?)
         RETURNING view_id, viewed_at`,
        [Number(vendor.vendor_id), String(actorUserId), cleanServiceId, normalizedViewType, platform]
      );

      const viewId = Number(insRes.rows[0].view_id);
      const viewedAt = insRes.rows[0].viewed_at;

      // 6. Notify ONLY if merchant has an active eligible subscription
      const eligibility = await subscriptionService.getServiceLeadEligibility(vendor.vendor_id);
      let notified = false;

      if (eligibility.eligible) {
        const consentRes = await query(
          `SELECT COALESCE(contact_sharing_consent, FALSE) AS consent FROM users WHERE user_id = ? LIMIT 1`,
          [String(actorUserId)]
        ).catch(() => ({ rows: [] }));
        const consentGranted = Boolean(consentRes.rows?.[0]?.consent);

        let resolvedServiceName = serviceName;
        if (!resolvedServiceName && cleanServiceId) {
          const sRes = await query(`SELECT service_name FROM services WHERE service_id = ? LIMIT 1`, [cleanServiceId]).catch(() => ({ rows: [] }));
          resolvedServiceName = sRes.rows?.[0]?.service_name || null;
        }

        const notifRes = await notificationService.notifyServiceMerchantCustomerView({
          vendor_id: vendor.vendor_id,
          view_id: viewId,
          user_id: actorUserId,
          service_id: cleanServiceId,
          service_name: resolvedServiceName,
          view_type: normalizedViewType,
          viewed_at: viewedAt,
          consent_granted: consentGranted
        });

        if (notifRes.success) {
          notified = true;
          await query(
            `UPDATE customer_profile_views SET notified = TRUE, notified_at = CURRENT_TIMESTAMP WHERE view_id = ?`,
            [viewId]
          ).catch(() => {});
        }
      }

      return { tracked: true, view_id: viewId, viewed_at: viewedAt, notified };
    } catch (err) {
      console.error('[CustomerViewService.trackCustomerView Error]:', err.message);
      return { tracked: false, error: err.message };
    }
  }

  /**
   * Lists customer views / leads for an eligible Service Merchant with pagination & filters.
   */
  async listMerchantLeads({ vendorId, page = 1, limit = 20, viewType = null, serviceId = null }) {
    const eligibility = await subscriptionService.getServiceLeadEligibility(vendorId);
    if (!eligibility.eligible) {
      const err = new Error(eligibility.message);
      err.statusCode = 403;
      err.payload = { success: false, code: eligibility.reason, error: eligibility.message, eligibility };
      throw err;
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
    const offset = (pageNum - 1) * limitNum;

    const where = ['cpv.vendor_id = ?'];
    const params = [Number(vendorId)];

    if (viewType && ['STORE_PROFILE', 'SERVICE_VIEW'].includes(String(viewType).toUpperCase())) {
      where.push('cpv.view_type = ?');
      params.push(String(viewType).toUpperCase());
    }
    if (serviceId && !isNaN(Number(serviceId))) {
      where.push('cpv.service_id = ?');
      params.push(Number(serviceId));
    }

    const whereClause = where.join(' AND ');

    const countRes = await query(
      `SELECT COUNT(*) AS total FROM customer_profile_views cpv WHERE ${whereClause}`,
      params
    );
    const total = parseInt(countRes.rows?.[0]?.total || 0, 10);

    const rowsRes = await query(
      `SELECT cpv.view_id, cpv.vendor_id, cpv.user_id, cpv.service_id, cpv.view_type,
              cpv.source_platform, cpv.viewed_at,
              u.name AS customer_name, u.phone AS customer_phone, u.email AS customer_email,
              COALESCE(u.contact_sharing_consent, FALSE) AS contact_sharing_consent,
              srv.service_name
       FROM customer_profile_views cpv
       LEFT JOIN users u ON cpv.user_id = u.user_id
       LEFT JOIN services srv ON cpv.service_id = srv.service_id
       WHERE ${whereClause}
       ORDER BY cpv.viewed_at DESC, cpv.view_id DESC
       LIMIT ? OFFSET ?`,
      [...params, limitNum, offset]
    );

    const leads = (rowsRes.rows || []).map(formatLeadRow);
    return {
      leads,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        total_pages: Math.ceil(total / limitNum)
      }
    };
  }

  /**
   * Returns a single customer view / lead after verifying ownership, subscription eligibility, and consent.
   */
  async getMerchantLeadById({ vendorId, viewId }) {
    const eligibility = await subscriptionService.getServiceLeadEligibility(vendorId);
    if (!eligibility.eligible) {
      const err = new Error(eligibility.message);
      err.statusCode = 403;
      err.payload = { success: false, code: eligibility.reason, error: eligibility.message, eligibility };
      throw err;
    }

    const res = await query(
      `SELECT cpv.view_id, cpv.vendor_id, cpv.user_id, cpv.service_id, cpv.view_type,
              cpv.source_platform, cpv.viewed_at,
              u.name AS customer_name, u.phone AS customer_phone, u.email AS customer_email,
              COALESCE(u.contact_sharing_consent, FALSE) AS contact_sharing_consent,
              srv.service_name
       FROM customer_profile_views cpv
       LEFT JOIN users u ON cpv.user_id = u.user_id
       LEFT JOIN services srv ON cpv.service_id = srv.service_id
       WHERE cpv.view_id = ? AND cpv.vendor_id = ?
       LIMIT 1`,
      [Number(viewId), Number(vendorId)]
    );

    if (!res.rows || res.rows.length === 0) {
      return null;
    }

    return formatLeadRow(res.rows[0]);
  }

  /**
   * Returns accurate lead summary metrics for an eligible Service Merchant.
   */
  async getMerchantLeadSummary(vendorId) {
    const eligibility = await subscriptionService.getServiceLeadEligibility(vendorId);
    if (!eligibility.eligible) {
      const err = new Error(eligibility.message);
      err.statusCode = 403;
      err.payload = { success: false, code: eligibility.reason, error: eligibility.message, eligibility };
      throw err;
    }

    const statsRes = await query(
      `SELECT
         COUNT(*) AS total_views,
         COUNT(*) FILTER (WHERE view_type = 'STORE_PROFILE') AS store_profile_views,
         COUNT(*) FILTER (WHERE view_type = 'SERVICE_VIEW') AS service_views,
         COUNT(DISTINCT user_id) AS unique_customer_views
       FROM customer_profile_views
       WHERE vendor_id = ?`,
      [Number(vendorId)]
    );

    const recentRes = await query(
      `SELECT cpv.view_id, cpv.vendor_id, cpv.user_id, cpv.service_id, cpv.view_type,
              cpv.source_platform, cpv.viewed_at,
              u.name AS customer_name, u.phone AS customer_phone, u.email AS customer_email,
              COALESCE(u.contact_sharing_consent, FALSE) AS contact_sharing_consent,
              srv.service_name
       FROM customer_profile_views cpv
       LEFT JOIN users u ON cpv.user_id = u.user_id
       LEFT JOIN services srv ON cpv.service_id = srv.service_id
       WHERE cpv.vendor_id = ?
       ORDER BY cpv.viewed_at DESC, cpv.view_id DESC
       LIMIT 5`,
      [Number(vendorId)]
    );

    const row = statsRes.rows?.[0] || {};
    return {
      vendor_id: Number(vendorId),
      total_views: parseInt(row.total_views || 0, 10),
      store_profile_views: parseInt(row.store_profile_views || 0, 10),
      service_views: parseInt(row.service_views || 0, 10),
      unique_customer_views: parseInt(row.unique_customer_views || 0, 10),
      recent_views: (recentRes.rows || []).map(formatLeadRow)
    };
  }

  /**
   * Lists notifications for a merchant from the existing notifications table.
   */
  async listMerchantNotifications({ vendorId, page = 1, limit = 20 }) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
    const offset = (pageNum - 1) * limitNum;
    const notifUserKey = `vendor_${Number(vendorId)}`;

    const res = await query(
      `SELECT id, user_id, title, message, type, is_read, created_at
       FROM notifications
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`,
      [notifUserKey, limitNum, offset]
    );

    const countRes = await query(
      `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE is_read = FALSE) AS unread_count
       FROM notifications WHERE user_id = ?`,
      [notifUserKey]
    );

    return {
      notifications: res.rows || [],
      unread_count: parseInt(countRes.rows?.[0]?.unread_count || 0, 10),
      total: parseInt(countRes.rows?.[0]?.total || 0, 10),
      page: pageNum,
      limit: limitNum
    };
  }

  async markNotificationRead({ vendorId, notificationId }) {
    const notifUserKey = `vendor_${Number(vendorId)}`;
    const res = await query(
      `UPDATE notifications SET is_read = TRUE WHERE id = ? AND user_id = ? RETURNING id, is_read`,
      [String(notificationId), notifUserKey]
    );
    return res.rows?.[0] || null;
  }
}

module.exports = new CustomerViewService();
