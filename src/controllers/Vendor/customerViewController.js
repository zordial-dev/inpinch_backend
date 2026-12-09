'use strict';

const customerViewService = require('../../services/customerViewService');
const subscriptionService = require('../../services/subscriptionService');
const { query } = require('../../models/db');

async function resolveNumericVendorId(rawVendorId) {
  if (!rawVendorId) return null;
  const num = Number(rawVendorId);
  if (num && !isNaN(num)) return num;
  const res = await query(`SELECT vendor_id FROM vendors WHERE public_id = ? LIMIT 1`, [String(rawVendorId)]);
  return res.rows?.[0]?.vendor_id ? Number(res.rows[0].vendor_id) : null;
}

async function getLeadEligibility(req, res) {
  try {
    const rawVendorId = req.params.vendorId || req.user?.vendor_id || req.user?.id;
    const vendorId = await resolveNumericVendorId(rawVendorId);
    if (!vendorId) {
      return res.status(404).json({ success: false, error: `Merchant "${rawVendorId}" not found.` });
    }
    const eligibility = await subscriptionService.getServiceLeadEligibility(vendorId);
    return res.status(200).json({ success: true, data: eligibility, ...eligibility });
  } catch (err) {
    console.error('[CustomerViewController.getLeadEligibility Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

async function listCustomerViews(req, res) {
  try {
    const rawVendorId = req.params.vendorId || req.user?.vendor_id || req.user?.id;
    const vendorId = await resolveNumericVendorId(rawVendorId);
    if (!vendorId) {
      return res.status(404).json({ success: false, error: `Merchant "${rawVendorId}" not found.` });
    }

    const { page, limit, view_type, service_id } = req.query;
    const result = await customerViewService.listMerchantLeads({
      vendorId,
      page,
      limit,
      viewType: view_type,
      serviceId: service_id
    });

    return res.status(200).json({
      success: true,
      data: result.leads,
      leads: result.leads,
      pagination: result.pagination
    });
  } catch (err) {
    if (err && err.statusCode === 403 && err.payload) {
      return res.status(403).json(err.payload);
    }
    console.error('[CustomerViewController.listCustomerViews Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

async function getCustomerViewSummary(req, res) {
  try {
    const rawVendorId = req.params.vendorId || req.user?.vendor_id || req.user?.id;
    const vendorId = await resolveNumericVendorId(rawVendorId);
    if (!vendorId) {
      return res.status(404).json({ success: false, error: `Merchant "${rawVendorId}" not found.` });
    }

    const summary = await customerViewService.getMerchantLeadSummary(vendorId);
    return res.status(200).json({ success: true, data: summary, ...summary });
  } catch (err) {
    if (err && err.statusCode === 403 && err.payload) {
      return res.status(403).json(err.payload);
    }
    console.error('[CustomerViewController.getCustomerViewSummary Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

async function getCustomerViewById(req, res) {
  try {
    const rawVendorId = req.params.vendorId || req.user?.vendor_id || req.user?.id;
    const vendorId = await resolveNumericVendorId(rawVendorId);
    if (!vendorId) {
      return res.status(404).json({ success: false, error: `Merchant "${rawVendorId}" not found.` });
    }

    const { viewId } = req.params;
    const lead = await customerViewService.getMerchantLeadById({ vendorId, viewId });
    if (!lead) {
      return res.status(404).json({ success: false, error: `Lead #${viewId} not found for this merchant.` });
    }

    return res.status(200).json({ success: true, data: lead, lead });
  } catch (err) {
    if (err && err.statusCode === 403 && err.payload) {
      return res.status(403).json(err.payload);
    }
    console.error('[CustomerViewController.getCustomerViewById Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

async function listNotifications(req, res) {
  try {
    const rawVendorId = req.params.vendorId || req.user?.vendor_id || req.user?.id;
    const vendorId = await resolveNumericVendorId(rawVendorId);
    if (!vendorId) {
      return res.status(404).json({ success: false, error: `Merchant "${rawVendorId}" not found.` });
    }

    const result = await customerViewService.listMerchantNotifications({
      vendorId,
      page: req.query.page,
      limit: req.query.limit
    });

    return res.status(200).json({
      success: true,
      data: result.notifications,
      notifications: result.notifications,
      unread_count: result.unread_count,
      total: result.total,
      page: result.page,
      limit: result.limit
    });
  } catch (err) {
    console.error('[CustomerViewController.listNotifications Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

async function markNotificationRead(req, res) {
  try {
    const rawVendorId = req.params.vendorId || req.user?.vendor_id || req.user?.id;
    const vendorId = await resolveNumericVendorId(rawVendorId);
    if (!vendorId) {
      return res.status(404).json({ success: false, error: `Merchant "${rawVendorId}" not found.` });
    }

    const updated = await customerViewService.markNotificationRead({
      vendorId,
      notificationId: req.params.notificationId
    });
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Notification not found.' });
    }

    return res.status(200).json({ success: true, data: updated });
  } catch (err) {
    console.error('[CustomerViewController.markNotificationRead Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

module.exports = {
  getLeadEligibility,
  listCustomerViews,
  getCustomerViewSummary,
  getCustomerViewById,
  listNotifications,
  markNotificationRead
};
