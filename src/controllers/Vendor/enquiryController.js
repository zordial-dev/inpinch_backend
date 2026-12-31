const { query } = require('../../models/db');
const { formatISTISO, formatISTReadable } = require('../../utils/time');

/**
 * POST /api/enquiries
 * Resident service enquiry submission endpoint.
 */
async function createEnquiry(req, res) {
    try {
        const body = req.body || {};
        const vendor_id = req.params?.vendorId || req.params?.id || body.vendor_id || body.vendorId || body.merchant_id || body.merchantId;
        const user_name = String(body.name || body.user_name || body.userName || body.username || '').trim();
        const user_phone = String(body.phone || body.user_phone || body.userPhone || body.mobile || '').trim();
        const user_id = body.user_id || body.userId || null;
        const society_id = body.society_id || body.societyId || null;
        const society_name = String(body.society_name || body.societyName || '').trim();
        const sector = String(body.sector || body.area || '').trim();
        const service_type = String(body.service_type || body.serviceType || body.subject || 'General Service Request').trim();
        const preferred_time = String(body.preferred_time || body.preferredTime || body.time_slot || 'As soon as possible').trim();
        const description = String(body.description || body.notes || body.issue || '').trim();
        let issue_photos = body.issue_photos || body.photos || body.images || [];

        if (typeof issue_photos === 'string') {
            issue_photos = [issue_photos];
        }

        if (!vendor_id) {
            return res.status(400).json({ error: 'vendor_id is required to submit a service enquiry' });
        }

        if (!user_name || !user_phone) {
            return res.status(400).json({ error: 'name and phone are required fields for service enquiry' });
        }

        // Verify vendor exists
        const vendorCheck = await query(
            `SELECT vendor_id, vendor_name, store_name, email, phone_number, whatsapp_number, vendor_type FROM vendors WHERE vendor_id = ? OR CAST(vendor_id AS TEXT) = ?`,
            [vendor_id, String(vendor_id)]
        );

        if (!vendorCheck.rows || vendorCheck.rows.length === 0) {
            return res.status(404).json({ error: `Vendor with ID "${vendor_id}" not found` });
        }

        const vendor = vendorCheck.rows[0];
        const targetVendorId = Number(vendor.vendor_id);

        // Enforce active vendor subscription: residents cannot submit service enquiries to an unsubscribed, pending, or expired service merchant
        const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
        const subCheck = await query(
            `SELECT subscription_id, status, TO_CHAR(end_date, 'YYYY-MM-DD') as end_date 
             FROM subscriptions 
             WHERE vendor_id = ? AND UPPER(status) = 'ACTIVE' AND end_date >= ?
             ORDER BY end_date DESC, subscription_id DESC LIMIT 1`,
            [targetVendorId, todayStr]
        );

        if (!subCheck.rows || subCheck.rows.length === 0) {
            return res.status(403).json({
                success: false,
                code: 'MERCHANT_SUBSCRIPTION_INACTIVE',
                error: 'Cannot submit service enquiry: This service provider is currently not eligible to receive enquiries because their subscription is inactive or pending. Please choose an active service provider.',
                message: 'Cannot submit service enquiry: This service provider is currently not eligible to receive enquiries because their subscription is inactive or pending. Please choose an active service provider.',
                enquiry_eligible: false,
                is_enquiry_eligible: false,
                order_eligible: false,
                subscription_active: false
            });
        }

        // Check for duplicate rapid submission (within 15 seconds)
        const dupCheck = await query(
            `SELECT * FROM enquiries 
             WHERE vendor_id = ? AND user_phone = ? AND service_type = ? AND created_at >= CURRENT_TIMESTAMP - INTERVAL '15 seconds'
             ORDER BY enquiry_id DESC LIMIT 1`,
            [targetVendorId, user_phone, service_type]
        ).catch(() => ({ rows: [] }));

        if (dupCheck.rows && dupCheck.rows.length > 0) {
            const existing = dupCheck.rows[0];
            const cleanVendorPhone = (vendor.whatsapp_number || vendor.phone_number || '').replace(/[^0-9]/g, '');
            const whatsapp_link = cleanVendorPhone ? `https://wa.me/${cleanVendorPhone.length === 10 ? '91' + cleanVendorPhone : cleanVendorPhone}?text=${encodeURIComponent(`Hi ${vendor.store_name}, I have submitted a service request #${existing.enquiry_id} for ${service_type}.`)}` : null;
            const call_link = cleanVendorPhone ? `tel:${cleanVendorPhone}` : null;

            return res.status(201).json({
                success: true,
                message: 'Service enquiry submitted successfully!',
                enquiry: {
                    enquiry_id: Number(existing.enquiry_id),
                    vendor_id: targetVendorId,
                    vendor_name: vendor.vendor_name,
                    store_name: vendor.store_name,
                    name: existing.user_name,
                    user_name: existing.user_name,
                    phone: existing.user_phone,
                    user_phone: existing.user_phone,
                    user_id: existing.user_id,
                    society_id: existing.society_id,
                    society_name: existing.society_name,
                    sector: existing.sector,
                    service_type: existing.service_type,
                    preferred_time: existing.preferred_time,
                    description: existing.description,
                    issue_photos: existing.issue_photos,
                    status: existing.status || 'NEW',
                    created_at: existing.created_at,
                    created_at_ist: formatISTISO(existing.created_at),
                    created_at_readable: formatISTReadable(existing.created_at),
                    direct_actions: { whatsapp_link, call_link }
                }
            });
        }

        const result = await query(
            `INSERT INTO enquiries (vendor_id, user_id, user_name, user_phone, society_id, society_name, sector, service_type, preferred_time, description, issue_photos, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NEW') RETURNING *`,
            [targetVendorId, user_id, user_name, user_phone, society_id ? Number(society_id) : null, society_name, sector, service_type, preferred_time, description, issue_photos]
        );

        const newEnquiry = result.rows[0] || {};
        const enquiry_id = Number(newEnquiry.enquiry_id || result.insertId);


        // 1. Dispatch In-App Notification (Socket.IO + Mobile Push via Expo / FCM)
        try {
            const notificationService = require('../../services/notificationService');
            notificationService.notifyVendorNewEnquiry({
                vendor_id: targetVendorId,
                enquiry_id,
                user_name,
                user_phone,
                service_type,
                preferred_time,
                description,
                society_name,
                sector,
                created_at: newEnquiry.created_at
            }).catch(notifErr => {
                console.warn(`[Enquiry Notification Warning] Failed to notify vendor #${targetVendorId}:`, notifErr.message);
            });
        } catch (notifErr) {
            console.warn(`[Enquiry Notification Error] Notification service invocation failed:`, notifErr.message);
        }

        // 2. Dispatch Merchant Email Alert
        const vendorEmail = vendor.email ? String(vendor.email).trim() : null;
        if (vendorEmail && vendorEmail.includes('@') && !vendorEmail.endsWith('.internal')) {
            try {
                const { sendEnquiryAlertEmail } = require('../../services/emailService');
                sendEnquiryAlertEmail({
                    to: vendorEmail,
                    merchant_name: vendor.vendor_name,
                    store_name: vendor.store_name,
                    enquiry: {
                        ...newEnquiry,
                        enquiry_id,
                        user_name,
                        user_phone,
                        service_type,
                        preferred_time,
                        description,
                        society_name,
                        sector
                    }
                }).then(async (emailRes) => {
                    if (emailRes?.sent) {
                        await query(
                            `UPDATE enquiries SET email_sent = TRUE, email_sent_at = CURRENT_TIMESTAMP WHERE enquiry_id = ?`,
                            [enquiry_id]
                        ).catch(() => {});
                    }
                }).catch(emailErr => {
                    console.warn(`[Enquiry Email Warning] Failed to email vendor #${targetVendorId} (${vendorEmail}):`, emailErr.message);
                });
            } catch (emailErr) {
                console.warn(`[Enquiry Email Error] Email service invocation failed:`, emailErr.message);
            }
        } else {
            console.log(`ℹ️ [Enquiry Email] Merchant #${targetVendorId} has no registered email. Skipped email alert.`);
        }

        // 3. Dispatch Non-Blocking WhatsApp Enquiry Confirmations (Customer & Merchant) with idempotency guard
        if (!newEnquiry.customer_whatsapp_notified || !newEnquiry.merchant_whatsapp_notified) {
            try {
                const { sendEnquiryWhatsAppConfirmations } = require('../../services/whatsappService');
                sendEnquiryWhatsAppConfirmations({
                    enquiry_id,
                    customer_phone: user_phone,
                    customer_name: user_name,
                    vendor_phone: vendor.whatsapp_number || vendor.phone_number,
                    store_name: vendor.store_name || vendor.vendor_name,
                    service_type,
                    preferred_time,
                    skipCustomer: Boolean(newEnquiry.customer_whatsapp_notified),
                    skipMerchant: Boolean(newEnquiry.merchant_whatsapp_notified)
                }).then(async (waRes) => {
                    if (waRes?.customer?.sent) {
                        await query(
                            `UPDATE enquiries SET customer_whatsapp_notified = TRUE, customer_whatsapp_notified_at = CURRENT_TIMESTAMP WHERE enquiry_id = ?`,
                            [enquiry_id]
                        ).catch(() => {});
                    }
                    if (waRes?.merchant?.sent) {
                        await query(
                            `UPDATE enquiries SET merchant_whatsapp_notified = TRUE, merchant_whatsapp_notified_at = CURRENT_TIMESTAMP WHERE enquiry_id = ?`,
                            [enquiry_id]
                        ).catch(() => {});
                    }
                }).catch((waErr) => {
                    console.warn(`[Enquiry WhatsApp Warning] Failed for enquiry #${enquiry_id}:`, waErr.message);
                });
            } catch (waErr) {
                console.warn(`[Enquiry WhatsApp Error] Invocation failed:`, waErr.message);
            }
        }

                // Build direct contact action URLs for resident response
        const cleanVendorPhone = (vendor.whatsapp_number || vendor.phone_number || '').replace(/[^0-9]/g, '');
        const whatsapp_link = cleanVendorPhone ? `https://wa.me/${cleanVendorPhone.length === 10 ? '91' + cleanVendorPhone : cleanVendorPhone}?text=${encodeURIComponent(`Hi ${vendor.store_name}, I have submitted a service request #${enquiry_id} for ${service_type}.`)}` : null;
        const call_link = cleanVendorPhone ? `tel:${cleanVendorPhone}` : null;

        res.status(201).json({
            success: true,
            message: 'Service enquiry submitted successfully!',
            enquiry: {
                enquiry_id,
                vendor_id: targetVendorId,
                vendor_name: vendor.vendor_name,
                store_name: vendor.store_name,
                name: user_name,
                user_name,
                phone: user_phone,
                user_phone,
                user_id,
                society_id,
                society_name,
                sector,
                service_type,
                preferred_time,
                description,
                issue_photos,
                status: 'NEW',
                created_at: newEnquiry.created_at || new Date().toISOString(),
                created_at_ist: formatISTISO(newEnquiry.created_at),
                created_at_readable: formatISTReadable(newEnquiry.created_at),
                direct_actions: {
                    whatsapp_link,
                    call_link
                }
            }
        });
    } catch (err) {
        console.error('Error creating service enquiry:', err);
        res.status(500).json({ error: err.message || 'Failed to submit service enquiry' });
    }
}

/**
 * GET /api/vendors/:vendorId/enquiries
 * Fetch service enquiries for a specific vendor. Supports filtering by status.
 */
async function getVendorEnquiries(req, res) {
    try {
        const { vendorId } = req.params;
        const { status } = req.query;

        if (!vendorId) {
            return res.status(400).json({ error: 'vendorId is required' });
        }

        const vendorCheck = await query(
            `SELECT vendor_id FROM vendors WHERE vendor_id = ? OR CAST(vendor_id AS TEXT) = ?`,
            [vendorId, String(vendorId)]
        );

        if (!vendorCheck.rows || vendorCheck.rows.length === 0) {
            return res.status(404).json({ error: `Vendor with ID "${vendorId}" not found` });
        }

        const actualVendorId = Number(vendorCheck.rows[0].vendor_id);

        let sql = `SELECT * FROM enquiries WHERE vendor_id = ?`;
        const params = [actualVendorId];

        if (status) {
            sql += ` AND LOWER(status) = LOWER(?)`;
            params.push(String(status).trim());
        }

        sql += ` ORDER BY enquiry_id DESC`;

        const enquiriesRes = await query(sql, params);

        const enquiries = (enquiriesRes.rows || []).map(row => ({
            enquiry_id: Number(row.enquiry_id),
            vendor_id: Number(row.vendor_id),
            user_id: row.user_id,
            name: row.user_name,
            user_name: row.user_name,
            phone: row.user_phone,
            user_phone: row.user_phone,
            society_id: row.society_id ? Number(row.society_id) : null,
            society_name: row.society_name,
            sector: row.sector,
            service_type: row.service_type,
            preferred_time: row.preferred_time,
            description: row.description,
            issue_photos: row.issue_photos || [],
            status: row.status || 'NEW',
            created_at: row.created_at,
            created_at_ist: row.created_at ? formatISTISO(row.created_at) : null,
            created_at_readable: row.created_at ? formatISTReadable(row.created_at) : null,
            updated_at: row.updated_at,
            updated_at_ist: row.updated_at ? formatISTISO(row.updated_at) : null,
            updated_at_readable: row.updated_at ? formatISTReadable(row.updated_at) : null
        }));

        res.status(200).json({
            success: true,
            vendor_id: actualVendorId,
            total_enquiries: enquiries.length,
            enquiries
        });
    } catch (err) {
        console.error('Error fetching vendor enquiries:', err);
        res.status(500).json({ error: 'Failed to fetch service enquiries' });
    }
}

/**
 * PATCH /api/enquiries/:enquiryId or /api/vendors/:vendorId/enquiries/:enquiryId
 * Update service enquiry status (NEW, CONTACTED, SCHEDULED, COMPLETED, CANCELLED).
 */
async function updateEnquiryStatus(req, res) {
    try {
        const enquiryId = req.params.enquiryId || req.params.id;
        const { status } = req.body || {};

        if (!enquiryId) {
            return res.status(400).json({ error: 'enquiryId is required' });
        }

        if (!status) {
            return res.status(400).json({ error: 'status is required' });
        }

        const validStatuses = ['NEW', 'CONTACTED', 'SCHEDULED', 'COMPLETED', 'CANCELLED'];
        const newStatusNorm = String(status).toUpperCase().trim();

        if (!validStatuses.includes(newStatusNorm)) {
            return res.status(400).json({
                error: `Invalid status "${status}". Allowed values: ${validStatuses.join(', ')}`
            });
        }

        const enquiryCheck = await query(`SELECT * FROM enquiries WHERE enquiry_id = ? OR CAST(enquiry_id AS TEXT) = ?`, [enquiryId, String(enquiryId)]);
        if (!enquiryCheck.rows || enquiryCheck.rows.length === 0) {
            return res.status(404).json({ error: `Service enquiry with ID "${enquiryId}" not found` });
        }

        await query(
            `UPDATE enquiries SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE enquiry_id = ?`,
            [newStatusNorm, enquiryCheck.rows[0].enquiry_id]
        );

        const now = new Date();
        res.status(200).json({
            success: true,
            message: `Enquiry status updated to ${newStatusNorm}`,
            enquiry_id: Number(enquiryCheck.rows[0].enquiry_id),
            status: newStatusNorm,
            updated_at: now.toISOString(),
            updated_at_ist: formatISTISO(now),
            updated_at_readable: formatISTReadable(now)
        });
    } catch (err) {
        console.error('Error updating service enquiry status:', err);
        res.status(500).json({ error: err.message || 'Failed to update service enquiry status' });
    }
}

/**
 * GET /api/user/:userId/enquiries & /api/users/:userId/enquiries
 * Retrieve service enquiry history for a resident user.
 */
async function getUserEnquiries(req, res) {
    try {
        const userId = req.params.userId || req.params.id;
        if (!userId) {
            return res.status(400).json({ error: 'userId is required' });
        }

        const cleanPhone = String(userId).trim().replace(/[^0-9]/g, '');
        const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;

        const uRes = await query(
            `SELECT user_id, phone FROM users WHERE user_id = ? OR phone = ? OR phone LIKE ?`,
            [userId, userId, `%${last10}`]
        ).catch(() => ({ rows: [] }));

        const matchedUserIds = Array.from(new Set([
            userId,
            ...(uRes.rows || []).map(r => r.user_id)
        ]));

        const placeholders = matchedUserIds.map(() => '?').join(',');
        const enquiriesRes = await query(
            `SELECT e.*, v.store_name, v.vendor_name, v.phone_number as vendor_phone, v.whatsapp_number as vendor_whatsapp
             FROM enquiries e
             LEFT JOIN vendors v ON e.vendor_id = v.vendor_id
             WHERE e.user_id IN (${placeholders}) OR e.user_phone = ? OR e.user_phone LIKE ?
             ORDER BY e.enquiry_id DESC`,
            [...matchedUserIds, userId, `%${last10}`]
        );

        const enquiries = (enquiriesRes.rows || []).map(row => {
            const cleanVendorPhone = (row.vendor_whatsapp || row.vendor_phone || '').replace(/[^0-9]/g, '');
            const whatsapp_link = cleanVendorPhone
                ? `https://wa.me/${cleanVendorPhone.length === 10 ? '91' + cleanVendorPhone : cleanVendorPhone}?text=${encodeURIComponent(`Hi ${row.store_name || 'Vendor'}, regarding my service request #${row.enquiry_id} for ${row.service_type || 'service'}...`)}`
                : null;
            const call_link = cleanVendorPhone ? `tel:${cleanVendorPhone}` : null;

            return {
                enquiry_id: Number(row.enquiry_id),
                vendor_id: Number(row.vendor_id),
                store_name: row.store_name || 'Service Vendor',
                vendor_name: row.vendor_name || 'Service Provider',
                user_id: row.user_id,
                name: row.user_name,
                user_name: row.user_name,
                phone: row.user_phone,
                user_phone: row.user_phone,
                society_id: row.society_id ? Number(row.society_id) : null,
                society_name: row.society_name,
                sector: row.sector,
                service_type: row.service_type,
                preferred_time: row.preferred_time,
                description: row.description,
                issue_photos: row.issue_photos || [],
                status: row.status || 'NEW',
                created_at: row.created_at,
                created_at_ist: row.created_at ? formatISTISO(row.created_at) : null,
                created_at_readable: row.created_at ? formatISTReadable(row.created_at) : null,
                updated_at: row.updated_at,
                updated_at_ist: row.updated_at ? formatISTISO(row.updated_at) : null,
                updated_at_readable: row.updated_at ? formatISTReadable(row.updated_at) : null,
                direct_actions: {
                    whatsapp_link,
                    call_link
                }
            };
        });

        res.status(200).json({
            success: true,
            user_id: userId,
            total_enquiries: enquiries.length,
            enquiries
        });
    } catch (err) {
        console.error('Error fetching resident user enquiries:', err);
        res.status(500).json({ error: 'Failed to fetch user service enquiries' });
    }
}

module.exports = {
    createEnquiry,
    getVendorEnquiries,
    updateEnquiryStatus,
    getUserEnquiries
};
