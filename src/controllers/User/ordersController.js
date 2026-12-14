
/**
 * Helper: Build URL-encoded WhatsApp order message for vendor checkout redirect
 */
function buildWhatsAppOrderMessage({
  orderId,
  storeName,
  customerName,
  customerPhone,
  deliveryAddress,
  items,
  totalAmount,
  paymentMethod,
  remarks
}) {
  const lines = [
    '🛍️ *New Order from InPinch*',
    `Order ID: #${orderId}`,
    storeName ? `Store: ${storeName}` : null,
    `Customer: ${customerName || 'Customer'}${customerPhone ? ` (${customerPhone})` : ''}`,
    deliveryAddress ? `Delivery Address: ${deliveryAddress}` : null,
    '',
    '*Items:*',
    ...(Array.isArray(items) ? items : []).map(it => {
      const qty = it.quantity || 1;
      const price = Number(it.price || it.unit_price || 0);
      const itemTotal = price * qty;
      return `• ${it.item_name || 'Item'} x ${qty} - ₹${itemTotal}`;
    }),
    '',
    `*Total Amount:* ₹${totalAmount}`,
    `*Payment Mode:* ${paymentMethod || 'COD / Pay on WhatsApp'}`,
    (remarks && String(remarks).trim()) ? `*Instructions:* ${String(remarks).trim()}` : null,
    '',
    'Please confirm my order. Thank you!'
  ].filter(x => x !== null);

  return lines.join('\n');
}

const { query, withTransaction } = require('../../models/db');
const { formatISTISO, formatISTReadable, formatISTTimeOnly } = require('../../utils/time');
const cashfreeService = require('../../services/cashfreeService');
const notificationService = require('../../services/notificationService');
const { couponService, CouponError } = require('../../services/couponService');
const { commissionService } = require('../../services/commissionService');
const { cancellationService } = require('../../services/cancellationService');
const {
  checkOrderPaymentEligibility,
  getVendorPaymentEligibility
} = require('../../services/paymentEligibilityService');

/**
 * D1. Fetch Resident User Orders (Strictly Filtered by User ID)
 * GET /api/orders/user/:userId
 */
async function getUserOrders(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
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
              v.store_name, v.logo as store_logo, o.total_amount, o.subtotal_amount, o.delivery_charge,
              o.coupon_code, o.discount_amount, o.status, 
              o.payment_status, o.payment_method, o.refund_id, o.refund_amount, o.refund_status, o.refunded_at,
              COALESCE(o.created_at, o.order_timestamp) as created_at, s.society_name, o.delivery_address,
              COALESCE(o.remarks, '') as remarks,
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
        `SELECT item_name, quantity, COALESCE(price, unit_price, 0) as price FROM order_details WHERE order_id = ?`,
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

      const subtotal = mappedItems.reduce((acc, item) => acc + (item.price * item.quantity), 0);
      const total = Number(ord.total_amount || 0);
      const serviceCharge = Math.max(0, total - subtotal);

      // Prefer user's live profile address over whatever was stored at order creation time.
      // Stored delivery_address may have been set to just the society name during a creation-time bug.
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

      const statusUpper = String(ord.status || 'PLACED').toUpperCase();

      let statusLabel = 'Order Placed';
      if (statusUpper === 'DELIVERED' || statusUpper === 'COMPLETED') {
        statusLabel = 'Order Delivered';
      } else if (statusUpper === 'ACCEPTED' || statusUpper === 'PREPARING') {
        statusLabel = 'Order Accepted';
      } else if (statusUpper === 'IN_PROGRESS' || statusUpper === 'OUT_FOR_DELIVERY') {
        statusLabel = 'Out for Delivery';
      } else if (statusUpper === 'CANCELLED') {
        if (ord.payment_status === 'REFUND_IN_PROGRESS' || (ord.refund_status && ord.refund_status !== 'SUCCESS')) {
          statusLabel = 'Order Cancelled (Refund in Progress)';
        } else if (ord.payment_status === 'REFUNDED' || ord.refund_status === 'SUCCESS') {
          statusLabel = 'Order Cancelled (Refunded)';
        } else {
          statusLabel = 'Order Cancelled';
        }
      } else if (ord.payment_status === 'PAID') {
        statusLabel = 'Order Placed (Paid)';
      } else {
        statusLabel = 'Order Placed';
      }

      orders.push({
        id: String(ord.order_id),
        order_id: String(ord.order_id),
        user_id: ord.user_id ? String(ord.user_id) : '',
        customer_name: ord.customer_name || ord.user_name || 'Customer',
        phone: ord.customer_phone || ord.phone || ord.user_phone || '',
        user_phone: ord.customer_phone || ord.phone || ord.user_phone || '',
        merchant_id: Number(ord.vendor_id),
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
        subtotal: ord.subtotal_amount !== null && ord.subtotal_amount !== undefined ? Number(ord.subtotal_amount) : subtotal,
        subtotal_amount: ord.subtotal_amount !== null && ord.subtotal_amount !== undefined ? Number(ord.subtotal_amount) : subtotal,
        tax: 0,
        deliveryCharge: Number(ord.delivery_charge || 0),
        delivery_charge: Number(ord.delivery_charge || 0),
        coupon_code: ord.coupon_code || null,
        discount_amount: Number(ord.discount_amount || 0),
        serviceCharge: serviceCharge,
        total: total,
        total_amount: total,
        status: statusUpper,
        status_label: statusLabel,
        payment_status: ord.payment_status || 'PAID',
        refund_status: ord.refund_status || null,
        refund_status_label: ord.refund_status
          ? (ord.refund_status === 'SUCCESS' ? 'Refund Completed' : 'Refund in Progress (Crediting back to original payment source)')
          : (ord.payment_status === 'REFUND_IN_PROGRESS' ? 'Refund in Progress (Crediting back to original payment source)' : (ord.payment_status === 'REFUNDED' ? 'Refund Completed' : null)),
        is_refund_in_progress: Boolean(
          ord.payment_status === 'REFUND_IN_PROGRESS' ||
          (ord.refund_status && ord.refund_status !== 'SUCCESS')
        ),
        refund_id: ord.refund_id || null,
        refund_amount: ord.refund_amount ? Number(ord.refund_amount) : null,
        refunded_at: ord.refunded_at || null,
        remarks: ord.remarks || '',
        notes: ord.remarks || '',
        instructions: ord.remarks || '',
        delivery_instructions: ord.remarks || '',
        date: formatISTISO(ord.created_at),
        timestamp: formatISTTimeOnly(ord.created_at),
        createdAt: formatISTISO(ord.created_at),
        created_at: formatISTISO(ord.created_at),
        created_at_readable: formatISTReadable(ord.created_at),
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
    res.status(500).json({ error: 'Failed to fetch user orders: ' + err.message });
  }
}

/**
 * D2. Fetch Vendor Store Orders
 * GET /api/orders/vendor/:vendorId
 */
async function getVendorOrders(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  try {
    const vendorId = req.params.merchantId || req.params.vendorId;

    const ordersRes = await query(
      `SELECT o.order_id, o.user_id,
              COALESCE(NULLIF(o.customer_name, ''), NULLIF(u.name, ''), 'Resident') as customer_name,
              COALESCE(NULLIF(o.customer_phone, ''), NULLIF(u.phone, ''), '') as phone, 
              COALESCE(NULLIF(o.delivery_address, ''), NULLIF(u.address, ''), '') as delivery_address,
              COALESCE(o.remarks, '') as remarks,
              o.total_amount, o.subtotal_amount, o.delivery_charge, o.coupon_code, o.discount_amount,
              o.status, o.created_at,
              COALESCE(NULLIF(o.payment_method, ''), 'COD') as payment_method
       FROM orders o
       LEFT JOIN users u ON o.user_id = u.user_id
       WHERE o.vendor_id = ?
       ORDER BY o.order_id DESC`,
      [vendorId]
    );

    const orders = [];
    for (const ord of (ordersRes.rows || [])) {
      const detailsRes = await query(
        `SELECT item_name, quantity, COALESCE(price, unit_price, 0) as price FROM order_details WHERE order_id = ?`,
        [ord.order_id]
      ).catch(() => ({ rows: [] }));

      const mappedItems = (detailsRes.rows || []).map(i => ({
        quantity: Number(i.quantity || 1),
        item_name: i.item_name || 'Item',
        price: Number(i.price || i.unit_price || 0),
        unit_price: Number(i.unit_price || i.price || 0),
        item_total: Number(i.item_total || (Number(i.price || i.unit_price || 0) * Number(i.quantity || 1))),
        menuItem: {
          name: i.item_name || 'Item',
          price: Number(i.price || i.unit_price || 0)
        }
      }));

      const subtotal = mappedItems.reduce((acc, item) => acc + item.item_total, 0);
      const dbTotal = Number(ord.total_amount || 0);
      const total = dbTotal > 0 ? dbTotal : subtotal;
      const serviceCharge = Math.max(0, total - subtotal);

      let flatNumber = ord.delivery_address || 'Unknown';
      let buildingNumber = '-';
      if (flatNumber.includes(',')) {
        const parts = flatNumber.split(',');
        flatNumber = parts[0].trim();
        buildingNumber = parts.length > 1 ? parts[1].trim() : '-';
      }

      orders.push({
        id: String(ord.order_id), // Expo expects 'id'
        order_id: String(ord.order_id), // Backward compat
        user_id: ord.user_id ? String(ord.user_id) : '',
        customer_name: ord.customer_name || 'Resident',
        phone: ord.phone || '',
        delivery_address: ord.delivery_address || '',
        flatNumber: flatNumber,
        buildingNumber: buildingNumber,
        subtotal: ord.subtotal_amount !== null && ord.subtotal_amount !== undefined ? Number(ord.subtotal_amount) : subtotal,
        subtotal_amount: ord.subtotal_amount !== null && ord.subtotal_amount !== undefined ? Number(ord.subtotal_amount) : subtotal,
        tax: 0,
        deliveryCharge: Number(ord.delivery_charge || 0),
        delivery_charge: Number(ord.delivery_charge || 0),
        coupon_code: ord.coupon_code || null,
        discount_amount: Number(ord.discount_amount || 0),
        serviceCharge: serviceCharge,
        total: total,
        total_amount: total, // Backward compat
        remarks: ord.remarks || '',
        notes: ord.remarks || '',
        instructions: ord.remarks || '',
        delivery_instructions: ord.remarks || '',
        status: (ord.status || 'PENDING').toLowerCase(),
        payment_method: ord.payment_method || 'COD',
        payment_mode: ord.payment_method || 'COD', // Alias for frontend compatibility
        timestamp: formatISTTimeOnly(ord.created_at),
        createdAt: formatISTISO(ord.created_at),
        created_at: formatISTISO(ord.created_at),
        created_at_readable: formatISTReadable(ord.created_at),
        items: mappedItems
      });
    }

    res.status(200).json(orders);
  } catch (err) {
    console.error('Error fetching vendor orders:', err);
    res.status(500).json({ error: 'Failed to fetch vendor orders: ' + err.message });
  }
}

/**
 * D3. Create New Order
 * POST /api/orders
 */
async function createOrder(req, res) {
  try {
    const user_id = req.body.user_id || req.body.userId;
    const vendor_id = req.body.merchant_id || req.body.merchantId || req.body.vendor_id || req.body.vendorId;
    const society_id = req.body.society_id || req.body.societyId;
    const total_amount = req.body.total_amount || req.body.totalAmount || req.body.total;
    const delivery_address = req.body.delivery_address || req.body.deliveryAddress || req.body.address || req.body.full_address || req.body.shipping_address;
    const items = req.body.items || req.body.order_items;

    if (!vendor_id || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Missing required order fields or items array' });
    }

    // Enforce centralized order receiving eligibility (active merchant + active non-expired subscription)
    const subscriptionService = require('../../services/subscriptionService');
    const orderEligibility = await subscriptionService.checkOrderReceivingEligibility(vendor_id);
    if (!orderEligibility.eligible) {
      return res.status(403).json({
        success: false,
        error: orderEligibility.message,
        message: orderEligibility.message,
        code: orderEligibility.code || 'MERCHANT_SUBSCRIPTION_REQUIRED',
        order_eligible: false,
        subscription_active: false
      });
    }

    // Enforce vendor WhatsApp / phone contact for WhatsApp order placement:
    // If no valid WhatsApp or phone contact is configured, reject immediately with clear error without creating an order.
    const vCheck = await query(
      `SELECT vendor_id, store_name, vendor_name, phone_number, whatsapp_number, status, delivery_charge, min_order_value FROM vendors WHERE vendor_id = ?`,
      [vendor_id]
    );
    if (!vCheck.rows || vCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: `Vendor #${vendor_id} was not found.`,
        message: `Vendor #${vendor_id} was not found.`
      });
    }
    const vendorRecord = vCheck.rows[0];
    const rawWa = vendorRecord.whatsapp_number || vendorRecord.phone_number || '';
    const cleanWaDigits = String(rawWa).replace(/[^0-9]/g, '');

    if (!cleanWaDigits || cleanWaDigits.length < 10) {
      return res.status(400).json({
        success: false,
        error: `Cannot place order: Vendor "${vendorRecord.store_name || 'this merchant'}" does not have a valid WhatsApp or phone contact configured to place orders.`,
        message: `Cannot place order: Vendor "${vendorRecord.store_name || 'this merchant'}" does not have a valid WhatsApp or phone contact configured to place orders.`,
        code: 'VENDOR_WHATSAPP_UNAVAILABLE',
        whatsapp_available: false
      });
    }

    const waPhone = cleanWaDigits.length === 10 ? `91${cleanWaDigits}` : (cleanWaDigits.length === 11 && cleanWaDigits.startsWith('0') ? `91${cleanWaDigits.slice(1)}` : cleanWaDigits);

    const orderId = `ORD-${Math.floor(1000 + Math.random() * 9000)}`;
    const nowUtc = new Date();
    const nowUtcIso = nowUtc.toISOString();
    const createdAt = formatISTISO(nowUtc);
    const populatedItems = [];
    let subtotal = 0;

    for (const item of items) {
      const rawItemId = item.item_id || item.itemId || item.id;
      const itemQty = Number(item.quantity || item.qty || 1);

      if (!rawItemId) {
        return res.status(400).json({
          success: false,
          error: 'Each item in order must include a valid item_id'
        });
      }

      if (isNaN(itemQty) || itemQty <= 0) {
        return res.status(400).json({
          success: false,
          error: `Invalid quantity '${item.quantity || item.qty}' for item #${rawItemId}. Quantity must be at least 1.`
        });
      }

      // Query database for authoritative item data: name, price, stock, in_stock, is_available, vendor_id
      const dbItemRes = await query(
        `SELECT item_id, vendor_id, item_name, price, stock, in_stock, is_available FROM items WHERE item_id = ?`,
        [rawItemId]
      );

      if (!dbItemRes.rows || dbItemRes.rows.length === 0) {
        return res.status(400).json({
          success: false,
          error: `Item ID ${rawItemId} was not found in the store catalog.`,
          item_id: rawItemId
        });
      }

      const dbItem = dbItemRes.rows[0];

      // Validate vendor ownership if vendor_id specified
      if (vendor_id && Number(dbItem.vendor_id) !== Number(vendor_id)) {
        return res.status(400).json({
          success: false,
          error: `Item '${dbItem.item_name}' does not belong to vendor #${vendor_id}.`,
          item_id: rawItemId
        });
      }

      const currentStock = dbItem.stock !== null && dbItem.stock !== undefined ? Number(dbItem.stock) : 0;
      const isItemAvailable = (dbItem.in_stock !== false && dbItem.is_available !== false && dbItem.is_available !== 0);

      // Check if out of stock
      if (currentStock <= 0 || !isItemAvailable) {
        return res.status(400).json({
          success: false,
          error: `Cannot order '${dbItem.item_name}': This item is currently out of stock.`,
          message: `Cannot order '${dbItem.item_name}': This item is currently out of stock.`,
          out_of_stock: true,
          item_id: Number(dbItem.item_id),
          item_name: dbItem.item_name,
          available_stock: currentStock,
          requested_quantity: itemQty
        });
      }

      // Check if requested quantity exceeds available stock
      if (itemQty > currentStock) {
        return res.status(400).json({
          success: false,
          error: `Only ${currentStock} '${dbItem.item_name}' available in stock, but you requested ${itemQty}. Please reduce the quantity.`,
          message: `Only ${currentStock} '${dbItem.item_name}' available in stock, but you requested ${itemQty}. Please reduce the quantity.`,
          insufficient_stock: true,
          item_id: Number(dbItem.item_id),
          item_name: dbItem.item_name,
          available_stock: currentStock,
          requested_quantity: itemQty,
          max_allowed: currentStock
        });
      }

      // Authoritative database price strictly enforced from store catalog
      const itemPrice = Math.round((Number(dbItem.price) || 0) * 100) / 100;
      const itemName = dbItem.item_name || item.item_name || item.itemName || item.name || 'Item';

      populatedItems.push({
        item_id: Number(dbItem.item_id),
        _resolvedItemId: Number(dbItem.item_id),
        item_name: itemName,
        quantity: itemQty,
        price: itemPrice,
        stock_before: currentStock,
        stock_remaining: currentStock - itemQty
      });

      subtotal += itemPrice * itemQty;
    }

    // Calculate authoritative total from database prices and delivery charge (never trust client total)
    const authoritativeSubtotal = Math.round(subtotal * 100) / 100;
    let deliveryCharge = 0;
    if (vendorRecord && vendorRecord.delivery_charge !== undefined && vendorRecord.delivery_charge !== null) {
      deliveryCharge = Math.max(0, parseFloat(vendorRecord.delivery_charge) || 0);
    }
    let discountAmount = 0;
    let appliedCouponId = null;
    let appliedCouponCode = null;
    let numTotal = Math.round((authoritativeSubtotal + deliveryCharge) * 100) / 100;

    // Resolve customer name properly without defaulting to Rahul Sharma
    const rawCustomerName = req.body.customer_name || req.body.customerName || req.body.name || req.body.user_name || req.body.userName;
    const rawPhone = req.body.phone || req.body.mobile || req.body.phone_number || req.body.user_phone || req.body.customer_phone || req.user?.phone;
    const rawCouponCode = req.body.coupon_code !== undefined ? req.body.coupon_code
      : (req.body.couponCode !== undefined ? req.body.couponCode
        : (req.body.promo_code !== undefined ? req.body.promo_code : req.body.promoCode));
    const hasCouponCode = rawCouponCode !== undefined && rawCouponCode !== null && String(rawCouponCode).trim() !== '';

    let resolvedUserId = user_id || req.user?.user_id || req.user?.id || null;
    let resolvedCustomerName = rawCustomerName || null;
    let userDbAddress = '';

    if (resolvedUserId || rawPhone) {
      const uLookup = await query(
        `SELECT user_id, name, address, flat, area, society_name, city, state, pincode FROM users WHERE user_id = ? OR phone = ? OR phone = ? LIMIT 1`,
        [resolvedUserId || '', rawPhone || '', (rawPhone || '').replace(/\D/g, '')]
      ).catch(() => ({ rows: [] }));

      if (uLookup.rows.length > 0) {
        resolvedUserId = uLookup.rows[0].user_id;
        if (!resolvedCustomerName && uLookup.rows[0].name && uLookup.rows[0].name !== 'Rahul Sharma') {
          resolvedCustomerName = uLookup.rows[0].name;
        }
        const uRow = uLookup.rows[0];
        userDbAddress = String(
          uRow.address ||
          [uRow.flat, uRow.society_name || uRow.area, uRow.city, uRow.state, uRow.pincode].filter(Boolean).join(', ') ||
          ''
        ).trim();
      }
    }

    const orderFlat = String(req.body.flat || req.body.house_number || req.body.unit || '').trim();
    const orderArea = String(req.body.area || req.body.location || req.body.society_name || '').trim();
    const orderCity = String(req.body.city || '').trim();
    const orderPincode = String(req.body.pincode || req.body.zip || '').trim();
    const rawDeliveryAddress = String(delivery_address || [orderFlat, orderArea, orderCity, orderPincode].filter(Boolean).join(', ') || '').trim();
    const finalDeliveryAddress = rawDeliveryAddress || userDbAddress || '';

    if (!resolvedCustomerName) {
      resolvedCustomerName = rawCustomerName || 'Resident Customer';
    }

    const rawMethod = String(req.body.payment_method || req.body.paymentMethod || req.body.payment_mode || 'COD').trim().toUpperCase();
    const isCashfree = rawMethod === 'CASHFREE' || rawMethod === 'ONLINE' || rawMethod === 'ONLINE_PAYMENT' || rawMethod === 'CARD' || rawMethod === 'UPI';

    if (isCashfree) {
      const vBankCheck = await query(
        `SELECT vendor_id, store_name, vendor_name, account_number, ifsc_code FROM vendors WHERE vendor_id = ?`,
        [vendor_id]
      ).catch(() => ({ rows: [] }));

      const vBankRow = vBankCheck.rows && vBankCheck.rows[0];
      const hasBank = Boolean(vBankRow && String(vBankRow.account_number || '').trim() && String(vBankRow.ifsc_code || '').trim());

      if (!hasBank) {
        return res.status(400).json({
          success: false,
          error: `Online payment is not available for store "${vBankRow?.store_name || 'this merchant'}". This store currently accepts Cash on Delivery (COD) only.`,
          message: `Online payment is not available for store "${vBankRow?.store_name || 'this merchant'}". This store currently accepts Cash on Delivery (COD) only.`,
          code: 'ONLINE_PAYMENT_UNAVAILABLE',
          allowed_payment_methods: ['COD'],
          online_payment_available: false
        });
      }
    }

    let paymentMethod = isCashfree ? 'CASHFREE' : 'COD';
    let paymentStatus = 'PENDING';
    const orderStatus = 'PLACED';

    const rawRemarks = String(
      req.body.remarks || req.body.remark || req.body.notes || req.body.note ||
      req.body.instructions || req.body.delivery_instructions || req.body.special_instructions ||
      req.body.order_notes || req.body.order_note || req.body.comment || ''
    ).trim();

    let couponValidation = null;
    let zeroPayableViaCoupon = false;
    let newOrderAmount = numTotal;
    let cancellationChargeApplied = 0;
    let attachedCharges = { charge_ids: [], total_outstanding_charge: 0.00, charges: [] };
    let checkoutBreakdown = null;

    await withTransaction(async (txQuery) => {
      // 1. If a coupon code is applied, lock & validate coupon atomically inside this transaction
      if (hasCouponCode) {
        couponValidation = await couponService.validateCouponForOrder({
          couponCode: rawCouponCode,
          orderAmount: authoritativeSubtotal,
          deliveryCharge,
          userId: resolvedUserId,
          customerPhone: rawPhone,
          vendorId: vendor_id,
          txQuery,
          forUpdate: true
        });
        appliedCouponId = couponValidation.coupon_id;
        appliedCouponCode = couponValidation.coupon_code;
        discountAmount = couponValidation.discount_amount;
      }

      // 1b. Attach any outstanding COD cancellation charges for this customer atomically
      attachedCharges = await cancellationService.attachChargesToNewOrderTx(txQuery, {
        orderId,
        userId: resolvedUserId,
        customerPhone: rawPhone
      });
      cancellationChargeApplied = Number(attachedCharges.total_outstanding_charge || 0);

      // 1c. Compute authoritative checkout Bill Summary including 5% platform fee on net item subtotal
      checkoutBreakdown = await commissionService.calculateCheckoutBreakdown({
        itemSubtotal: authoritativeSubtotal,
        couponDiscount: discountAmount,
        deliveryCharge,
        applicableGst: 0,
        outstandingCancellationCharge: cancellationChargeApplied,
        exec: txQuery
      });

      newOrderAmount = checkoutBreakdown.new_order_payable;
      numTotal = checkoutBreakdown.total_payable;

      if (discountAmount > 0 && numTotal === 0) {
        zeroPayableViaCoupon = true;
        paymentStatus = 'PAID';
        paymentMethod = 'COUPON';
      } else {
        zeroPayableViaCoupon = false;
      }

      // 2. Insert Order record with authoritative server-calculated subtotal, coupon discount, 5% platform fee, cancellation charge, and final payable total
      await txQuery(
        `INSERT INTO orders (
           order_id, user_id, vendor_id, society_id,
           subtotal_amount, delivery_charge, coupon_id, coupon_code, discount_amount,
           platform_commission_rate, platform_commission_amount, product_gst_amount,
           new_order_amount, cancellation_charge_applied, total_amount,
           status, payment_status, payment_method, paid_at, customer_phone, delivery_address, created_at, customer_name, remarks
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          resolvedUserId || 'usr_anonymous',
          vendor_id,
          society_id || null,
          authoritativeSubtotal,
          deliveryCharge,
          appliedCouponId,
          appliedCouponCode,
          discountAmount,
          checkoutBreakdown.platform_fee_percentage,
          checkoutBreakdown.platform_fee_amount,
          checkoutBreakdown.applicable_gst,
          newOrderAmount,
          cancellationChargeApplied,
          numTotal,
          orderStatus,
          paymentStatus,
          paymentMethod,
          zeroPayableViaCoupon ? nowUtcIso : null,
          rawPhone || null,
          finalDeliveryAddress,
          nowUtcIso,
          resolvedCustomerName,
          rawRemarks
        ]
      );

      // 3. Insert Order Line Items
      for (const pItem of populatedItems) {
        const validItemId = pItem._resolvedItemId || Number(pItem.item_id);
        await txQuery(
          `INSERT INTO order_details (order_id, item_id, item_name, quantity, price, unit_price, item_total)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            orderId,
            validItemId,
            pItem.item_name,
            pItem.quantity,
            pItem.price,
            pItem.price,
            Math.round(pItem.price * pItem.quantity * 100) / 100
          ]
        );
      }

      // 4. Atomically deduct stock for each ordered item (rolls back entire order + coupon on failure)
      for (const pItem of populatedItems) {
        const deductId = pItem._resolvedItemId || Number(pItem.item_id);
        const deductQty = Number(pItem.quantity) || 1;
        if (!deductId) continue;

        const deductRes = await txQuery(
          `UPDATE items 
           SET stock = stock - ?,
               in_stock = CASE WHEN (stock - ?) <= 0 THEN FALSE ELSE in_stock END
           WHERE item_id = ? AND stock >= ?
           RETURNING stock, in_stock`,
          [deductQty, deductQty, deductId, deductQty]
        );

        if (deductRes.rows && deductRes.rows.length > 0) {
          pItem.stock_remaining = Number(deductRes.rows[0].stock);
        } else {
          throw new Error(`Insufficient stock for '${pItem.item_name}' during checkout. Please review your cart.`);
        }
      }

      // 5. Commit coupon redemption record and atomically increment coupon usage counter
      if (hasCouponCode && couponValidation) {
        await couponService.commitCouponRedemptionTx(txQuery, {
          validationResult: couponValidation,
          orderId,
          vendorId: vendor_id,
          userId: resolvedUserId,
          customerPhone: rawPhone
        });
      }
    });

    // ── Save last address entered by user to database ─────────────────────────────
    if (resolvedUserId || rawPhone) {
      const targetIdentifier = resolvedUserId || rawPhone;
      await query(`
        UPDATE users 
        SET flat = COALESCE(NULLIF(?, ''), flat),
            society_name = COALESCE(NULLIF(?, ''), society_name),
            area = COALESCE(NULLIF(?, ''), area),
            city = COALESCE(NULLIF(?, ''), city),
            pincode = COALESCE(NULLIF(?, ''), pincode),
            address = COALESCE(NULLIF(?, ''), address)
        WHERE user_id = ? OR CAST(user_id AS TEXT) = ? OR phone = ?
      `, [
        orderFlat,
        orderArea,
        orderArea,
        orderCity,
        orderPincode,
        finalDeliveryAddress,
        String(targetIdentifier),
        String(targetIdentifier),
        String(targetIdentifier)
      ]).catch(() => {
        // Fallback for schemas without city/pincode/address columns
        return query(`
          UPDATE users 
          SET flat = COALESCE(NULLIF(?, ''), flat),
              society_name = COALESCE(NULLIF(?, ''), society_name)
          WHERE user_id = ? OR CAST(user_id AS TEXT) = ? OR phone = ?
        `, [orderFlat, orderArea, String(targetIdentifier), String(targetIdentifier), String(targetIdentifier)]).catch(() => { });
      });
    }


    // Fetch vendor & society details for app order context
    const vendorRes = await query(`SELECT store_name, phone_number FROM vendors WHERE vendor_id = ?`, [vendor_id]);
    const societyRes = await query(`SELECT society_name FROM societies WHERE society_id = ?`, [society_id || 1]);

    const storeName = vendorRes.rows[0]?.store_name || 'Vendor Store';
    const rawDbSocName = societyRes.rows[0]?.society_name || '';
    const societyName = orderArea || (rawDbSocName && !['arg ananta', 'ag ananta'].includes(rawDbSocName.toLowerCase()) ? rawDbSocName : (orderArea || 'Society Name'));

    const finalCustomerName = resolvedCustomerName || 'Resident Customer';
    const itemsCount = populatedItems.reduce((acc, item) => acc + (Number(item.quantity) || 1), 0);

    // Initialize Cashfree session if user chose online payment AND final payable > 0
    let cashfreeSession = null;
    if (isCashfree && !zeroPayableViaCoupon && numTotal > 0) {
      const cashfreeService = require('../../services/cashfreeService');
      const cleanPhone = (rawPhone || '').replace(/\D/g, '');
      cashfreeSession = await cashfreeService.createUserToVendorPaymentSession({
        order_id: orderId,
        vendor_id: vendor_id,
        store_name: storeName,
        amount: numTotal,
        customer_id: resolvedUserId || `CUST_${cleanPhone || Date.now()}`,
        customer_name: finalCustomerName,
        customer_email: req.body.customer_email || req.body.email || 'customer@inpinch.com',
        customer_phone: cleanPhone || '9876543210',
        return_url: req.body.return_url,
        notify_url: req.body.notify_url
      }, {
        env: req.body.env,
        app_id: req.body.app_id,
        secret_key: req.body.secret_key
      }).catch(cfErr => ({ success: false, error: cfErr.message }));

      if (cashfreeSession && cashfreeSession.success && cashfreeSession.payment_session_id) {
        await query(
          `UPDATE orders SET cashfree_order_id = ?, payment_method = 'CASHFREE' WHERE order_id = ?`,
          [cashfreeSession.order_id, orderId]
        ).catch(() => { });
      }
    }

    // Record 5% platform commission & settlement ledger for zero-payable paid coupon orders
    if (zeroPayableViaCoupon) {
      await commissionService.recordOrderCommission(orderId).catch((commErr) => {
        console.warn(`[Commission] Could not record commission for 100% coupon order ${orderId}:`, commErr.message);
      });
    }

    // Trigger instant Expo Push Notification & Socket alert to vendor app (for confirmed COD or 100%-coupon orders)
    // For online payments (Cashfree) with amount > 0, notification is triggered upon successful payment verification
    if (req.body.skip_notification !== true && (!isCashfree || zeroPayableViaCoupon)) {
      const notificationService = require('../../services/notificationService');
      notificationService.notifyVendorNewOrder({
        vendor_id,
        order_id: orderId,
        total_amount: numTotal,
        customer_name: finalCustomerName,
        items_count: itemsCount,
        payment_method: paymentMethod,
        payment_status: paymentStatus,
        remarks: rawRemarks,
        delivery_address: finalDeliveryAddress,
        items: populatedItems
      }).catch(err => console.error('[Order Push Notification Error]:', err.message));
    }

    // ── Dispatch WhatsApp Order Confirmation to Customer (Approved Template: inpinch_order_received_customer) ──
    const targetCustomerPhone = rawPhone || (typeof uLookup !== 'undefined' && uLookup.rows?.[0]?.phone) || req.body.customer_phone;
    if (targetCustomerPhone && req.body.skip_whatsapp !== true) {
      const { sendOrderReceivedCustomerWhatsApp } = require('../../services/whatsappService');
      (async () => {
        try {
          // Check DB-level idempotency
          const checkNotified = await query(
            `SELECT wa_order_notified FROM orders WHERE order_id = ?`,
            [orderId]
          ).catch(() => ({ rows: [] }));

          if (checkNotified.rows?.[0]?.wa_order_notified === true) {
            console.log(`ℹ️ [WHATSAPP DEDUP] Order received WhatsApp already sent for order #${orderId}. Bypassing duplicate.`);
            return;
          }

          const waResult = await sendOrderReceivedCustomerWhatsApp({
            customerPhone: targetCustomerPhone,
            customerName: finalCustomerName,
            orderId: orderId,
            storeName: storeName,
            totalAmount: numTotal,
            items: populatedItems,
            orderTime: createdAt,
            paymentStatus: isCashfree ? 'PENDING' : 'COD',
            deliveryAddress: finalDeliveryAddress
          });

          if (waResult && waResult.success) {
            await query(
              `UPDATE orders SET wa_order_notified = TRUE WHERE order_id = ?`,
              [orderId]
            ).catch(() => {});
          }
        } catch (waErr) {
          // Requirement 4: Ensure WhatsApp failures never interrupt order creation
          console.error(`❌ [WHATSAPP ORDER NOTIFICATION ERROR] Order #${orderId}:`, waErr.message);
        }
      })();
    }

    const responsePayload = {
      success: true,
      message: zeroPayableViaCoupon
        ? `Order placed successfully! Coupon "${appliedCouponCode}" covered 100% of the order amount.`
        : (isCashfree
          ? (cashfreeSession?.success ? 'Order created. Please complete payment via Cashfree.' : 'Order created, but Cashfree payment session failed to initialize.')
          : 'Order placed successfully via Cash on Delivery.'),
      order_id: orderId,
      subtotal_amount: authoritativeSubtotal,
      item_subtotal: checkoutBreakdown.item_subtotal,
      original_amount: authoritativeSubtotal,
      delivery_charge: deliveryCharge,
      coupon_code: appliedCouponCode,
      discount_amount: discountAmount,
      coupon_discount: checkoutBreakdown.coupon_discount,
      net_item_subtotal: checkoutBreakdown.net_item_subtotal,
      platform_fee_percentage: checkoutBreakdown.platform_fee_percentage,
      platform_fee_amount: checkoutBreakdown.platform_fee_amount,
      applicable_gst: checkoutBreakdown.applicable_gst,
      total_payable: numTotal,
      total_amount: numTotal,
      final_amount: numTotal,
      bill_summary: checkoutBreakdown,
      zero_payable: zeroPayableViaCoupon,
      merchant_id: Number(vendor_id),
      vendor_id: Number(vendor_id),
      status: orderStatus,
      payment_method: paymentMethod,
      payment_status: paymentStatus,
      remarks: rawRemarks,
      notes: rawRemarks,
      delivery_instructions: rawRemarks,
      societyName: societyName,
      society_name: societyName,
      society: societyName,
      delivery_address: finalDeliveryAddress || userDbAddress || '',
      address: finalDeliveryAddress || userDbAddress || '',
      full_address: finalDeliveryAddress || userDbAddress || '',
      shipping_address: finalDeliveryAddress || userDbAddress || '',
      flatNumber: orderFlat || 'Unknown',
      buildingNumber: orderArea || societyName || '-',
      flat: orderFlat || 'Unknown',
      building: orderArea || societyName || '-',
      created_at: createdAt,
      order: {
        order_id: orderId,
        merchant_id: Number(vendor_id),
        vendor_id: Number(vendor_id),
        user_id: resolvedUserId || (req.user?.id ? String(req.user.id) : ''),
        customer_name: finalCustomerName,
        phone_number: rawPhone || (req.user?.phone ? String(req.user.phone) : ''),
        delivery_address: finalDeliveryAddress || userDbAddress || '',
        address: finalDeliveryAddress || userDbAddress || '',
        full_address: finalDeliveryAddress || userDbAddress || '',
        shipping_address: finalDeliveryAddress || userDbAddress || '',
        society_name: societyName,
        society: societyName,
        societyName: societyName,
        flatNumber: orderFlat || 'Unknown',
        buildingNumber: orderArea || societyName || '-',
        flat: orderFlat || 'Unknown',
        building: orderArea || societyName || '-',
        remarks: rawRemarks,
        notes: rawRemarks,
        delivery_instructions: rawRemarks,
        status: orderStatus,
        payment_status: paymentStatus,
        payment_method: paymentMethod,
        cashfree_order_id: cashfreeSession?.order_id || null,
        date: createdAt,
        created_at: createdAt,
        subtotal_amount: authoritativeSubtotal,
        item_subtotal: checkoutBreakdown.item_subtotal,
        delivery_charge: deliveryCharge,
        coupon_code: appliedCouponCode,
        discount_amount: discountAmount,
        coupon_discount: checkoutBreakdown.coupon_discount,
        net_item_subtotal: checkoutBreakdown.net_item_subtotal,
        platform_fee_percentage: checkoutBreakdown.platform_fee_percentage,
        platform_fee_amount: checkoutBreakdown.platform_fee_amount,
        applicable_gst: checkoutBreakdown.applicable_gst,
        new_order_amount: newOrderAmount,
        cancellation_charge_applied: cancellationChargeApplied,
        outstanding_cancellation_charge: cancellationChargeApplied,
        cancellation_charges: attachedCharges.charges || [],
        total_payable: numTotal,
        total_amount: numTotal,
        items: populatedItems.map(i => ({
          item_id: Number(i.item_id || 1),
          item_name: i.item_name || 'Item',
          quantity: Number(i.quantity || 1),
          unit_price: Number(i.price || 0),
          price: Number(i.price || 0),
          stock_remaining: i.stock_remaining !== undefined ? i.stock_remaining : null
        }))
      }
    };

    if (isCashfree && cashfreeSession) {
      responsePayload.payment_session_id = cashfreeSession.payment_session_id;
      responsePayload.payment_url = cashfreeSession.payment_url;
      responsePayload.cashfree = cashfreeSession;
      if (!cashfreeSession.success) {
        responsePayload.payment_error = cashfreeSession.error || 'Failed to initialize Cashfree payment session';
      }
    }

        const orderMessage = buildWhatsAppOrderMessage({
      orderId,
      storeName,
      customerName: finalCustomerName,
      customerPhone: rawPhone,
      deliveryAddress: finalDeliveryAddress || userDbAddress || '',
      items: populatedItems,
      totalAmount: numTotal,
      paymentMethod: paymentMethod,
      remarks: rawRemarks
    });
    const encodedOrderMessage = encodeURIComponent(orderMessage);
    const whatsappUrl = `https://wa.me/${waPhone}?text=${encodedOrderMessage}`;

    responsePayload.whatsapp_url = whatsappUrl;
    responsePayload.whatsapp_link = whatsappUrl;
    responsePayload.redirect_url = whatsappUrl;
    responsePayload.whatsapp_number = waPhone;
    responsePayload.order_message = orderMessage;

    if (req.query.redirect === 'true' || req.body?.redirect === true || (req.headers.accept && req.headers.accept.includes('text/html') && !req.headers.accept.includes('application/json'))) {
      return res.redirect(302, whatsappUrl);
    }

    return res.status(201).json(responsePayload);
  } catch (err) {
    console.error('Error creating order:', err);
    if (err instanceof CouponError) {
      return res.status(err.statusCode || 400).json({
        success: false,
        error: err.message,
        message: err.message,
        code: err.errorCode,
        details: err.details
      });
    }
    res.status(400).json({ success: false, error: err.message || 'Failed to place order' });
  }
}

/**
 * D4. Update Order Status Pipeline
 * PUT /api/orders/:id/status
 */
async function updateOrderStatus(req, res) {
  try {
    const id = req.params.id || req.params.orderId;
    let rawStatus = req.body.status || req.body.orderStatus || req.query.status;

    if (!rawStatus) {
      return res.status(400).json({ error: 'Order status is required in request body or query params' });
    }

    const norm = String(rawStatus).toUpperCase().trim();

    let targetStatus = norm;
    if (['COMPLETED', 'COMPLETE', 'DELIVERED', 'FULFILLED', 'DONE'].includes(norm)) {
      targetStatus = 'COMPLETED';
    } else if (['ACCEPT', 'ACCEPTED', 'PREPARING'].includes(norm)) {
      targetStatus = 'ACCEPTED';
    } else if (['CONFIRMED', 'PLACED'].includes(norm)) {
      targetStatus = 'PLACED';
    } else if (['CANCELLED', 'CANCELED', 'REJECTED', 'DECLINED'].includes(norm)) {
      targetStatus = 'CANCELLED';
    } else if (['IN_PROGRESS', 'PROCESSING', 'OUT_FOR_DELIVERY'].includes(norm)) {
      targetStatus = 'IN_PROGRESS';
    }

    const allowedStatuses = [
      'PLACED', 'PENDING', 'CONFIRMED', 'ACCEPTED', 'IN_PROGRESS',
      'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED',
      'COMPLETED', 'COMPLETE', 'FULFILLED', 'DONE',
      'CANCELLED', 'CANCELED', 'REJECTED', 'DECLINED'
    ];

    if (!allowedStatuses.includes(norm)) {
      return res.status(400).json({
        error: `Invalid order status '${rawStatus}'. Allowed statuses: PLACED, PENDING, ACCEPTED, IN_PROGRESS, COMPLETED, CANCELLED`,
        allowedStatuses
      });
    }

    const orderCheck = await query(`SELECT * FROM orders WHERE order_id = ?`, [id]);
    if (orderCheck.rows.length === 0) {
      return res.status(404).json({ error: `Order ID '${id}' not found` });
    }

    const order = orderCheck.rows[0];
    let refundInfo = null;

    if (targetStatus === 'CANCELLED') {
      const isOnlinePaid = (order.payment_status === 'PAID' || order.payment_status === 'SUCCESS' || order.payment_method === 'CASHFREE') &&
        (order.paid_at || order.cashfree_order_id || order.cashfree_payment_id || order.payment_status === 'PAID');
      const alreadyRefunded = order.payment_status === 'REFUNDED' || order.refund_status === 'SUCCESS';

      if (isOnlinePaid && !alreadyRefunded) {
        const refundAmount = Number(order.total_amount || 0);
        const cfOrderId = order.cashfree_order_id || order.order_id;
        const refundId = `REF_${order.order_id}_${Date.now()}`;
        const refundReason = req.body?.reason || req.body?.refund_note || req.body?.cancel_reason || 'Order cancelled';

        console.log(`[AUTO-REFUND ON STATUS UPDATE] Order #${id} cancelled. Initiating refund of ₹${refundAmount} to user original payment account...`);
        const refundResult = await cashfreeService.createRefund(cfOrderId, refundAmount, refundId, refundReason);

        const rawRefundStatus = String(refundResult.refund_status || '').toUpperCase();
        const isSuccess = rawRefundStatus === 'SUCCESS' || rawRefundStatus === 'COMPLETED';
        const finalRefundStatus = isSuccess ? 'COMPLETED' : 'IN_PROGRESS';
        const finalPaymentStatus = isSuccess ? 'REFUND_COMPLETED' : 'REFUND_IN_PROGRESS';
        const refundStatusLabel = isSuccess
          ? 'Refund Completed'
          : 'Refund in Progress (Crediting back to original payment source)';

        if (refundResult.success) {
          refundInfo = {
            ...refundResult,
            refund_status: finalRefundStatus,
            refund_status_label: refundStatusLabel,
            is_refund_in_progress: !isSuccess
          };

          await query(
            `UPDATE orders 
             SET status = 'CANCELLED',
                 payment_status = ?,
                 refund_id = ?,
                 refund_amount = ?,
                 refund_status = ?,
                 refunded_at = CURRENT_TIMESTAMP
             WHERE order_id = ?`,
            [finalPaymentStatus, refundResult.refund_id, refundAmount, finalRefundStatus, id]
          );

          await query(
            `UPDATE payments 
             SET payment_status = ?,
                 refund_id = ?,
                 refund_amount = ?,
                 refunded_at = CURRENT_TIMESTAMP
             WHERE order_id = ? OR cashfree_order_id = ?`,
            [finalPaymentStatus, refundResult.refund_id, refundAmount, id, cfOrderId]
          ).catch(() => { });
        } else {
          await query(
            `UPDATE orders 
             SET status = 'CANCELLED',
                 refund_status = 'FAILED'
             WHERE order_id = ?`,
            [id]
          );
        }
      } else {
        await query(`UPDATE orders SET status = ? WHERE order_id = ?`, [targetStatus, id]);
      }

      // ── Restore stock for cancelled orders ──────────────────────────────────
      const cancelledItemsRes = await query(
        `SELECT item_id, quantity FROM order_details WHERE order_id = ?`,
        [id]
      ).catch(() => ({ rows: [] }));
      for (const ci of (cancelledItemsRes.rows || [])) {
        if (!ci.item_id || !ci.quantity) continue;
        await query(
          `UPDATE items SET stock = stock + ?, in_stock = TRUE WHERE item_id = ?`,
          [Number(ci.quantity), Number(ci.item_id)]
        ).catch(e => console.warn(`[Stock] Could not restore stock for item ${ci.item_id} on cancel:`, e.message));
      }

      // Restore coupon usage if this cancelled order had redeemed a coupon
      await couponService.reverseCouponRedemptionForOrder(id).catch(e => {
        console.warn(`[Coupon] Could not reverse coupon redemption on status cancel for order ${id}:`, e.message);
      });

      // Reverse/cancel commission ledger if any
      await commissionService.handleOrderRefundOrDispute(id, {
        isFullRefund: true,
        reason: req.body?.reason || req.body?.cancel_reason || 'Order cancelled via status update'
      }).catch(e => console.warn(`[Commission] Could not reverse commission on cancel for order ${id}:`, e.message));

    } else {
      await query(`UPDATE orders SET status = ? WHERE order_id = ?`, [targetStatus, id]);
      if (targetStatus === 'COMPLETED') {
        await commissionService.recordOrderCommission(id).catch(e => {
          console.warn(`[Commission] Could not record commission on COMPLETED for order ${id}:`, e.message);
        });
        await withTransaction(async (txQuery) => {
          await cancellationService.markChargesCollectedTx(txQuery, { orderId: id });
        }).catch(e => console.warn(`[CancelCharge] Could not mark charges collected on COMPLETED for order ${id}:`, e.message));
      }
    }

    // Real-Time Socket.IO broadcast to order room, user room, and vendor room
    try {
      const { getIO } = require('../../socket');
      const io = getIO();
      if (io) {
        const socketPayload = {
          order_id: String(id),
          status: targetStatus,
          previous_status: order.status,
          payment_status: refundInfo ? (refundInfo.is_refund_in_progress ? 'REFUND_IN_PROGRESS' : 'REFUND_COMPLETED') : order.payment_status,
          refund_status: refundInfo ? refundInfo.refund_status : (order.refund_status || null),
          refund_status_label: refundInfo ? refundInfo.refund_status_label : null,
          is_refund_in_progress: refundInfo ? refundInfo.is_refund_in_progress : false,
          refund_amount: refundInfo ? refundInfo.refund_amount : (order.refund_amount || null),
          reason: req.body?.reason || req.body?.cancel_reason || null,
          cancelled_by: targetStatus === 'CANCELLED' ? 'VENDOR' : null,
          timestamp: new Date().toISOString()
        };

        io.to(`order_${id}`).emit('ORDER_STATUS_UPDATED', socketPayload);
        io.to(String(id)).emit('ORDER_STATUS_UPDATED', socketPayload);

        if (targetStatus === 'CANCELLED') {
          io.to(`order_${id}`).emit('ORDER_CANCELLED', socketPayload);
          io.to(String(id)).emit('ORDER_CANCELLED', socketPayload);
        }

        if (order.user_id) {
          io.to(`user_${order.user_id}`).emit('ORDER_STATUS_UPDATED', socketPayload);
          io.to(String(order.user_id)).emit('ORDER_STATUS_UPDATED', socketPayload);
          if (targetStatus === 'CANCELLED') {
            io.to(`user_${order.user_id}`).emit('ORDER_CANCELLED', socketPayload);
            io.to(String(order.user_id)).emit('ORDER_CANCELLED', socketPayload);
          }
        }

        if (order.vendor_id) {
          io.to(`vendor_${order.vendor_id}`).emit('ORDER_STATUS_UPDATED', socketPayload);
        }
      }
    } catch (_) { }

    res.status(200).json({
      success: true,
      message: refundInfo
        ? (refundInfo.is_refund_in_progress
          ? `Order status updated to CANCELLED. Refund of ₹${refundInfo.refund_amount} is in progress to customer original account.`
          : `Order status updated to CANCELLED. Refund of ₹${refundInfo.refund_amount} initiated to customer original account.`)
        : 'Order status updated successfully',
      order_id: String(id),
      status: targetStatus,
      payment_status: refundInfo ? (refundInfo.is_refund_in_progress ? 'REFUND_IN_PROGRESS' : 'REFUND_COMPLETED') : order.payment_status,
      refund_status: refundInfo ? refundInfo.refund_status : (order.refund_status || null),
      refund_status_label: refundInfo ? refundInfo.refund_status_label : null,
      is_refund_in_progress: refundInfo ? refundInfo.is_refund_in_progress : false,
      raw_status: rawStatus,
      refund: refundInfo
    });
  } catch (err) {
    console.error('Error updating order status:', err);
    res.status(500).json({ error: 'Failed to update order status' });
  }
}

/**
 * D5. Cancel Order & Automatic Online Refund
 * POST /api/orders/:id/cancel
 * When an online-paid order is cancelled by the user, initiates a refund back
 * to the original payment source (bank account / UPI / card).
 */
async function cancelOrder(req, res) {
  try {
    const id = req.params.id || req.params.orderId || req.body?.order_id || req.body?.orderId;
    if (!id) {
      return res.status(400).json({ success: false, error: 'Order ID is required' });
    }

    const reason = String(req.body?.reason || req.body?.cancel_reason || req.body?.note || 'Cancelled by customer').trim();
    const roleLower = String(req.user?.role || '').toLowerCase();
    const initiatedBy = roleLower === 'vendor' ? 'VENDOR' : (['admin', 'super_admin', 'sub_admin'].includes(roleLower) ? 'ADMIN' : 'CUSTOMER');

    const result = await cancellationService.processOrderCancellation({
      orderId: id,
      reason,
      initiatedBy
    });

    if (result.notFound) {
      return res.status(404).json({ success: false, error: `Order ID '${id}' not found` });
    }
    if (result.errorStatus) {
      return res.status(result.errorStatus).json({
        success: false,
        error: result.error,
        order_id: String(id),
        status: result.order?.status
      });
    }
    if (result.alreadyCancelled) {
      return res.status(400).json({
        success: false,
        error: 'Order is already cancelled',
        order_id: String(id),
        status: result.order.status,
        cancellation_status: result.cancellation_status,
        payment_status: result.order.payment_status,
        refund: result.refund || null
      });
    }

    const order = result.order;
    const refundData = result.refund;
    const chargeRecord = result.charge_record;

    // Notify vendor
    try {
      if (order.vendor_id) {
        notificationService.sendVendorFcmNotification(order.vendor_id, {
          title: `Order Cancelled: #${id}`,
          body: `Order #${id} was cancelled. ${refundData?.refund_initiated ? `Refund of ₹${refundData.refund_amount} initiated.` : ''}`,
          data: { orderId: String(id), status: 'CANCELLED' }
        }).catch(() => { });
      }
    } catch (_) { }

    // Real-Time Socket.IO broadcast on cancellation
    try {
      const { getIO } = require('../../socket');
      const io = getIO();
      if (io) {
        const socketPayload = {
          order_id: String(id),
          status: 'CANCELLED',
          cancellation_status: result.cancellation_status,
          previous_status: order.status,
          payment_status: refundData ? (refundData.refund_initiated ? (refundData.is_refund_in_progress ? 'REFUND_IN_PROGRESS' : 'REFUND_COMPLETED') : 'REFUND_FAILED') : (order.payment_status === 'PENDING' ? 'CANCELLED' : (order.payment_status || 'CANCELLED')),
          refund_status: refundData ? refundData.refund_status : (order.refund_status || null),
          is_refund_in_progress: refundData ? refundData.is_refund_in_progress : false,
          refund_amount: refundData ? refundData.refund_amount : null,
          cancellation_charge_amount: chargeRecord ? Number(chargeRecord.charge_amount) : 0,
          reason,
          cancelled_by: initiatedBy,
          timestamp: new Date().toISOString()
        };
        io.to(`order_${id}`).emit('ORDER_STATUS_UPDATED', socketPayload);
        io.to(`order_${id}`).emit('ORDER_CANCELLED', socketPayload);
        if (order.user_id) {
          io.to(`user_${order.user_id}`).emit('ORDER_STATUS_UPDATED', socketPayload);
          io.to(`user_${order.user_id}`).emit('ORDER_CANCELLED', socketPayload);
        }
        if (order.vendor_id) {
          io.to(`vendor_${order.vendor_id}`).emit('ORDER_STATUS_UPDATED', socketPayload);
          io.to(`vendor_${order.vendor_id}`).emit('ORDER_CANCELLED', socketPayload);
        }
      }
    } catch (_) { }

    return res.status(200).json({
      success: true,
      message: result.policy?.message || 'Order cancelled successfully.',
      order_id: String(id),
      status: 'CANCELLED',
      cancellation_status: result.cancellation_status,
      payment_status: refundData ? (refundData.refund_initiated ? (refundData.is_refund_in_progress ? 'REFUND_IN_PROGRESS' : 'REFUND_COMPLETED') : 'REFUND_FAILED') : (order.payment_status === 'PENDING' ? 'CANCELLED' : (order.payment_status || 'CANCELLED')),
      refund_status: refundData ? refundData.refund_status : null,
      is_refund_in_progress: refundData ? refundData.is_refund_in_progress : false,
      policy: result.policy,
      refund: refundData,
      cancellation_charge: chargeRecord || null
    });
  } catch (err) {
    console.error('Error cancelling order:', err);
    return res.status(500).json({ success: false, error: 'Failed to cancel order: ' + err.message });
  }
}

/**
 * GET /api/orders/:orderId - Single order detail lookup
 */
async function getOrderById(req, res) {
  try {
    const { orderId } = req.params;
    const orderRes = await query(`
      SELECT o.*, u.address as user_saved_address, u.flat as user_flat, u.area as user_area, u.society_name as user_soc
      FROM orders o
      LEFT JOIN users u ON o.user_id = u.user_id
      WHERE o.order_id = ?
    `, [orderId]);
    if (orderRes.rows.length === 0) {
      return res.status(404).json({ error: 'Order ID not found' });
    }

    const itemsRes = await query(`SELECT * FROM order_details WHERE order_id = ?`, [orderId]);

    const rawOrder = orderRes.rows[0];
    const isSuccess = rawOrder.refund_status === 'SUCCESS' || rawOrder.refund_status === 'COMPLETED' || rawOrder.payment_status === 'REFUND_COMPLETED' || rawOrder.payment_status === 'REFUNDED';
    const isProgress = rawOrder.payment_status === 'REFUND_IN_PROGRESS' || (rawOrder.refund_status && !isSuccess);
    const refundStatusLabel = isSuccess
      ? 'Refund Completed'
      : (isProgress ? 'Refund in Progress (Crediting back to original payment source)' : null);

    // Prefer user's live profile address over whatever was stored at order creation time.
    const profileAddress = [
      String(rawOrder.user_flat || '').trim(),
      String(rawOrder.user_soc || rawOrder.user_area || '').trim()
    ].filter(Boolean).join(', ');

    const resolvedDeliveryAddress =
      profileAddress ||
      String(rawOrder.delivery_address || '').trim() ||
      String(rawOrder.user_saved_address || '').trim();
    rawOrder.delivery_address = resolvedDeliveryAddress;

    let flatNumber = String(rawOrder.user_flat || '').trim();
    let buildingNumber = String(rawOrder.user_soc || rawOrder.user_area || '').trim();

    if (resolvedDeliveryAddress.includes(',')) {
      const parts = resolvedDeliveryAddress.split(',').map(p => p.trim()).filter(Boolean);
      if (parts.length > 0) flatNumber = parts[0];
      if (parts.length > 1) buildingNumber = parts[1];
    } else if (resolvedDeliveryAddress && !flatNumber) {
      flatNumber = resolvedDeliveryAddress;
    }
    if (!flatNumber) flatNumber = 'Unknown';
    if (!buildingNumber) buildingNumber = '-';

    let finalSociety = '';
    if (buildingNumber && buildingNumber !== '-' && buildingNumber !== 'Unknown') {
      finalSociety = buildingNumber;
    } else if (rawOrder.user_soc && String(rawOrder.user_soc).trim()) {
      finalSociety = String(rawOrder.user_soc).trim();
    } else if (rawOrder.user_area && String(rawOrder.user_area).trim()) {
      finalSociety = String(rawOrder.user_area).trim();
    } else if (rawOrder.society_name && !['arg ananta', 'ag ananta', 'arg anantra', 'ag anantra'].includes(String(rawOrder.society_name).trim().toLowerCase())) {
      finalSociety = String(rawOrder.society_name).trim();
    } else {
      finalSociety = (buildingNumber !== '-' ? buildingNumber : '') || rawOrder.user_soc || rawOrder.user_area || '';
    }

    rawOrder.address = resolvedDeliveryAddress;
    rawOrder.full_address = resolvedDeliveryAddress;
    rawOrder.shipping_address = resolvedDeliveryAddress;
    rawOrder.flatNumber = flatNumber;
    rawOrder.buildingNumber = buildingNumber;
    rawOrder.flat = flatNumber;
    rawOrder.building = buildingNumber;
    rawOrder.society_name = finalSociety;
    rawOrder.society = finalSociety;
    rawOrder.societyName = finalSociety;

    const orderRemarks = rawOrder.remarks || '';
    const finalCreatedAt = formatISTISO(rawOrder.created_at || rawOrder.order_timestamp);
    const finalCreatedAtReadable = formatISTReadable(rawOrder.created_at || rawOrder.order_timestamp);
    const finalTimeOnly = formatISTTimeOnly(rawOrder.created_at || rawOrder.order_timestamp);

    const enrichedOrder = {
      ...rawOrder,
      date: finalCreatedAt,
      timestamp: finalTimeOnly,
      createdAt: finalCreatedAt,
      created_at: finalCreatedAt,
      created_at_ist: finalCreatedAt,
      created_at_readable: finalCreatedAtReadable,
      order_timestamp: finalCreatedAt,
      order_timestamp_ist: finalCreatedAt,
      remarks: orderRemarks,
      notes: orderRemarks,
      instructions: orderRemarks,
      delivery_instructions: orderRemarks,
      refund_status_label: refundStatusLabel,
      is_refund_in_progress: Boolean(isProgress)
    };

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    res.status(200).json({
      order: enrichedOrder,
      items: itemsRes.rows
    });
  } catch (err) {
    console.error('Error fetching order details:', err);
    res.status(500).json({ error: 'Failed to fetch order details' });
  }
}

/**
 * GET /api/orders/:orderId/refund-status
 * Dedicated endpoint for frontend (Mobile App & Web) to verify whether refund has completed.
 */
async function getOrderRefundStatus(req, res) {
  try {
    const orderId = req.params.orderId || req.params.id;
    if (!orderId) {
      return res.status(400).json({ success: false, error: 'Order ID is required' });
    }

    const orderRes = await query(
      `SELECT o.order_id, o.user_id, o.vendor_id, o.status, o.total_amount,
              o.payment_status, o.payment_method, o.refund_id, o.refund_amount,
              o.refund_status, o.refunded_at, o.cashfree_order_id, o.cashfree_payment_id,
              o.created_at, v.store_name
       FROM orders o
       LEFT JOIN vendors v ON o.vendor_id = v.vendor_id
       WHERE o.order_id = ?`,
      [orderId]
    );

    if (!orderRes.rows || orderRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: `Order ID '${orderId}' not found` });
    }

    const ord = orderRes.rows[0];

    const rawRefundStatus = String(ord.refund_status || '').toUpperCase();
    const rawPaymentStatus = String(ord.payment_status || '').toUpperCase();

    const isCompleted = (
      rawRefundStatus === 'SUCCESS' ||
      rawRefundStatus === 'COMPLETED' ||
      rawPaymentStatus === 'REFUND_COMPLETED' ||
      rawPaymentStatus === 'REFUNDED'
    );

    const isInProgress = !isCompleted && (
      rawPaymentStatus === 'REFUND_IN_PROGRESS' ||
      rawRefundStatus === 'IN_PROGRESS' ||
      rawRefundStatus === 'PENDING' ||
      Boolean(ord.refund_id && !isCompleted)
    );

    let refundState = 'NOT_APPLICABLE';
    let refundStatusLabel = 'No Refund Applicable';
    let message = 'This order does not have any active refund.';

    if (isCompleted) {
      refundState = 'COMPLETED';
      refundStatusLabel = 'Refund Completed';
      message = 'Refund has been completed successfully and credited back to the original payment source.';
    } else if (isInProgress) {
      refundState = 'IN_PROGRESS';
      refundStatusLabel = 'Refund in Progress (Crediting back to original payment source)';
      message = 'Refund has been initiated and is currently being processed by the banking network.';
    } else if (String(ord.status).toUpperCase() === 'CANCELLED') {
      if (ord.payment_method === 'COD' || rawPaymentStatus === 'CANCELLED' || rawPaymentStatus === 'PENDING') {
        refundState = 'NOT_APPLICABLE';
        refundStatusLabel = 'No Refund Applicable (Cash on Delivery or Unpaid)';
        message = 'Order was Cash on Delivery or unpaid. No payment was deducted, so no refund is needed.';
      }
    }

    const totalAmount = Number(ord.total_amount || 0);
    const refundAmount = ord.refund_amount !== null && ord.refund_amount !== undefined
      ? Number(ord.refund_amount)
      : (isCompleted || isInProgress ? totalAmount : 0);

    return res.status(200).json({
      success: true,
      order_id: String(ord.order_id),
      user_id: ord.user_id ? String(ord.user_id) : null,
      vendor_id: ord.vendor_id ? Number(ord.vendor_id) : null,
      store_name: ord.store_name || '',
      order_status: ord.status,
      is_refund_completed: Boolean(isCompleted),
      is_refund_in_progress: Boolean(isInProgress),
      refund_status: refundState,
      refund_status_label: refundStatusLabel,
      payment_status: ord.payment_status || 'PAID',
      payment_method: ord.payment_method || 'CASHFREE',
      total_amount: totalAmount,
      refund_amount: refundAmount,
      refund_id: ord.refund_id || null,
      refunded_at: ord.refunded_at || null,
      destination: (isCompleted || isInProgress) ? 'Original Payment Source (Bank Account / UPI / Card)' : null,
      estimated_settlement: isInProgress ? '5-7 business days' : (isCompleted ? 'Completed' : null),
      message: message
    });
  } catch (err) {
    console.error('Error fetching order refund status:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch refund status: ' + err.message });
  }
}

/**
 * GET /api/orders/user/:userId/refunds
 * Fetches all refunded or in-progress refund orders for a user.
 */
async function getUserRefunds(req, res) {
  try {
    const { userId } = req.params;
    if (!userId) {
      return res.status(400).json({ success: false, error: 'Customer ID is required' });
    }

    const ordersRes = await query(
      `SELECT o.order_id, o.user_id, o.vendor_id, o.status, o.total_amount,
              o.payment_status, o.payment_method, o.refund_id, o.refund_amount,
              o.refund_status, o.refunded_at, o.created_at, v.store_name
       FROM orders o
       LEFT JOIN vendors v ON o.vendor_id = v.vendor_id
       WHERE (o.user_id = ? OR CAST(o.user_id AS TEXT) = ?)
         AND (
           o.refund_id IS NOT NULL
           OR o.payment_status IN ('REFUND_COMPLETED', 'REFUNDED', 'REFUND_IN_PROGRESS')
           OR o.refund_status IN ('COMPLETED', 'SUCCESS', 'IN_PROGRESS', 'PENDING')
         )
       ORDER BY o.order_id DESC`,
      [userId, String(userId)]
    );

    const refunds = (ordersRes.rows || []).map(ord => {
      const rawRefundStatus = String(ord.refund_status || '').toUpperCase();
      const rawPaymentStatus = String(ord.payment_status || '').toUpperCase();

      const isCompleted = (
        rawRefundStatus === 'SUCCESS' ||
        rawRefundStatus === 'COMPLETED' ||
        rawPaymentStatus === 'REFUND_COMPLETED' ||
        rawPaymentStatus === 'REFUNDED'
      );

      const isInProgress = !isCompleted && (
        rawPaymentStatus === 'REFUND_IN_PROGRESS' ||
        rawRefundStatus === 'IN_PROGRESS' ||
        rawRefundStatus === 'PENDING' ||
        Boolean(ord.refund_id && !isCompleted)
      );

      const refundState = isCompleted ? 'COMPLETED' : (isInProgress ? 'IN_PROGRESS' : 'UNKNOWN');
      const refundStatusLabel = isCompleted
        ? 'Refund Completed'
        : (isInProgress ? 'Refund in Progress (Crediting back to original payment source)' : 'Refund Pending');

      const totalAmount = Number(ord.total_amount || 0);
      const refundAmount = ord.refund_amount !== null && ord.refund_amount !== undefined
        ? Number(ord.refund_amount)
        : totalAmount;

      return {
        order_id: String(ord.order_id),
        user_id: String(ord.user_id),
        vendor_id: ord.vendor_id ? Number(ord.vendor_id) : null,
        store_name: ord.store_name || '',
        order_status: ord.status,
        is_refund_completed: Boolean(isCompleted),
        is_refund_in_progress: Boolean(isInProgress),
        refund_status: refundState,
        refund_status_label: refundStatusLabel,
        payment_status: ord.payment_status,
        payment_method: ord.payment_method || 'CASHFREE',
        total_amount: totalAmount,
        refund_amount: refundAmount,
        refund_id: ord.refund_id || null,
        refunded_at: ord.refunded_at || null,
        destination: 'Original Payment Source (Bank Account / UPI / Card)',
        created_at: ord.created_at
      };
    });

    return res.status(200).json({
      success: true,
      count: refunds.length,
      refunds: refunds
    });
  } catch (err) {
    console.error('Error fetching user refunds:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch user refunds: ' + err.message });
  }
}


/**
 * POST /api/orders/:id/notify or /api/orders/:id/confirm-whatsapp
 * Triggers Firebase push notification & socket alarm to vendor when user confirms via WhatsApp
 */
async function notifyOrderVendor(req, res) {
  try {
    const orderId = req.params.id || req.params.orderId;
    const orderRes = await query(`SELECT * FROM orders WHERE order_id = ?`, [orderId]);
    if (orderRes.rows.length === 0) {
      return res.status(404).json({ error: 'Order ID not found' });
    }
    const order = orderRes.rows[0];
    const itemsRes = await query(`SELECT * FROM order_details WHERE order_id = ?`, [orderId]);
    const items = itemsRes.rows || [];

    const userRes = await query(`SELECT name FROM users WHERE user_id = ?`, [order.user_id]).catch(() => ({ rows: [] }));
    const customerName = order.customer_name || (userRes.rows[0]?.name && userRes.rows[0]?.name !== 'Rahul Sharma' ? userRes.rows[0]?.name : null) || 'Customer';
    const itemsCount = items.reduce((acc, item) => acc + (Number(item.quantity) || 1), 0);
    const numTotal = Number(order.total_amount || 0);

    const notificationService = require('../../services/notificationService');
    await notificationService.notifyVendorNewOrder({
      vendor_id: order.vendor_id,
      order_id: order.order_id,
      total_amount: numTotal,
      customer_name: customerName,
      items_count: itemsCount,
      payment_method: order.payment_method || 'COD',
      payment_status: order.payment_status || 'PENDING',
      remarks: order.remarks || '',
      delivery_address: order.delivery_address || '',
      items: items
    });

    res.status(200).json({
      success: true,
      message: 'Vendor push notification and alert sent successfully via Firebase/Socket',
      order_id: orderId,
      customer_name: customerName,
      total_amount: numTotal
    });
  } catch (err) {
    console.error('Error sending order notification:', err);
    res.status(500).json({ error: 'Failed to send vendor notification: ' + err.message });
  }
}

/**
 * GET /api/orders
 * Query & Filter Orders via Query Params (phone, user_id, vendor_id)
 */
async function getOrdersByQuery(req, res) {
  const { phone, user_id, userId, vendor_id, vendorId } = req.query;
  const targetId = user_id || userId || phone;
  if (targetId) {
    req.params.userId = targetId;
    return getUserOrders(req, res);
  }
  if (vendor_id || vendorId) {
    req.params.vendorId = vendor_id || vendorId;
    return getVendorOrders(req, res);
  }
  if (req.user) {
    if (req.user.role === 'vendor' && (req.user.vendor_id || req.user.id)) {
      req.params.vendorId = req.user.vendor_id || req.user.id;
      return getVendorOrders(req, res);
    }
    const uid = req.user.user_id || req.user.id || req.user.phone;
    if (uid) {
      req.params.userId = uid;
      return getUserOrders(req, res);
    }
  }
  return res.status(200).json({
    success: true,
    count: 0,
    total: 0,
    data: [],
    orders: []
  });
}

/**
 * POST /api/orders/check-stock or /api/orders/validate-cart
 * Validates whether the requested item quantities can be fulfilled with currently available stock.
 */
async function validateCartStock(req, res) {
  try {
    const items = req.body.items || req.body.order_items || req.body.cart_items;
    const vendor_id = req.body.merchant_id || req.body.merchantId || req.body.vendor_id || req.body.vendorId;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Items array is required'
      });
    }

    let allCanFulfill = true;
    const validationResults = [];

    for (const item of items) {
      const rawItemId = item.item_id || item.itemId || item.id;
      const requestedQty = Number(item.quantity || item.qty || 1);

      if (!rawItemId) {
        allCanFulfill = false;
        validationResults.push({
          item_id: null,
          valid: false,
          can_fulfill: false,
          error: 'Missing item_id'
        });
        continue;
      }

      const dbRes = await query(
        `SELECT item_id, vendor_id, item_name, price, stock, in_stock, is_available FROM items WHERE item_id = ?`,
        [rawItemId]
      );

      if (!dbRes.rows || dbRes.rows.length === 0) {
        allCanFulfill = false;
        validationResults.push({
          item_id: rawItemId,
          valid: false,
          can_fulfill: false,
          error: `Item #${rawItemId} not found`
        });
        continue;
      }

      const dbItem = dbRes.rows[0];
      const currentStock = dbItem.stock !== null && dbItem.stock !== undefined ? Math.max(0, Number(dbItem.stock)) : 0;
      const isAvail = (dbItem.in_stock !== false && dbItem.is_available !== false && dbItem.is_available !== 0);
      const canFulfill = isAvail && currentStock >= requestedQty;

      if (!canFulfill) {
        allCanFulfill = false;
      }

      validationResults.push({
        item_id: Number(dbItem.item_id),
        merchant_id: Number(dbItem.vendor_id),
        vendor_id: Number(dbItem.vendor_id),
        item_name: dbItem.item_name,
        price: Number(dbItem.price || 0),
        requested_quantity: requestedQty,
        available_stock: currentStock,
        max_allowed: currentStock,
        remaining_after_order: Math.max(0, currentStock - requestedQty),
        in_stock: isAvail && currentStock > 0,
        is_available: isAvail,
        can_fulfill: canFulfill,
        error: !isAvail || currentStock <= 0
          ? `'${dbItem.item_name}' is currently out of stock`
          : (currentStock < requestedQty
            ? `Only ${currentStock} available in stock (requested ${requestedQty})`
            : null)
      });
    }

    // Evaluate cart payment eligibility & multi-merchant subscription order eligibility
    const targetVendorId = req.body.vendor_id || req.body.vendorId || validationResults[0]?.vendor_id || null;
    const allVendorIds = Array.from(new Set([
      ...(targetVendorId ? [Number(targetVendorId)] : []),
      ...validationResults.map((r) => Number(r.vendor_id)).filter((id) => id > 0 && !isNaN(id))
    ]));
    const subscriptionService = require('../../services/subscriptionService');
    const multiEligibility = await subscriptionService.checkMultiMerchantOrderEligibility(allVendorIds);

    const cartEligibility = await checkOrderPaymentEligibility({
      vendor_id: targetVendorId,
      items: validationResults
    }).catch(() => null);

    const validatedSubtotal = validationResults.reduce((acc, r) => acc + ((Number(r.price) || 0) * (Number(r.requested_quantity) || 0)), 0);
    let vendorDelivery = 0;
    if (targetVendorId) {
      const vDelRes = await query(`SELECT delivery_charge FROM vendors WHERE vendor_id = ? LIMIT 1`, [targetVendorId]).catch(() => ({ rows: [] }));
      if (vDelRes.rows?.[0]?.delivery_charge !== undefined && vDelRes.rows[0].delivery_charge !== null) {
        vendorDelivery = Math.max(0, Number(vDelRes.rows[0].delivery_charge) || 0);
      }
    }
    const checkoutSummary = await commissionService.calculateCheckoutBreakdown({
      itemSubtotal: validatedSubtotal,
      couponDiscount: 0,
      deliveryCharge: vendorDelivery,
      applicableGst: 0,
      outstandingCancellationCharge: 0
    }).catch(() => null);

    const finalCanFulfill = allCanFulfill && multiEligibility.eligible;
    return res.status(200).json({
      success: true,
      can_fulfill: finalCanFulfill,
      valid: finalCanFulfill,
      order_eligible: multiEligibility.eligible,
      ineligible_merchants: multiEligibility.ineligible_merchants,
      ...(multiEligibility.eligible ? {} : { code: 'MERCHANT_SUBSCRIPTION_REQUIRED' }),
      message: !multiEligibility.eligible
        ? 'This store is currently unable to accept orders.'
        : (allCanFulfill ? 'All items are in stock and available for order' : 'Some items exceed available stock or are out of stock'),
      payment_eligibility: cartEligibility,
      is_online_eligible: Boolean(cartEligibility?.is_online_eligible),
      eligible_methods: cartEligibility?.eligible_methods || ['COD'],
      default_payment_method: cartEligibility?.default_method || 'COD',
      checkout_summary: checkoutSummary,
      items: validationResults
    });
  } catch (err) {
    console.error('Error validating cart stock:', err);
    return res.status(500).json({ success: false, error: 'Failed to validate stock', message: err.message });
  }
}

/**
 * POST /api/orders/checkout-summary (also /api/checkout/summary, /api/cart/summary)
 * Authoritative server-side Checkout Bill Summary including 5% platform fee on net item subtotal.
 */
async function getCheckoutSummary(req, res) {
  try {
    const body = req.body || {};
    const items = body.items || body.order_items || body.cart_items;
    let vendorId = body.vendor_id || body.merchant_id || body.vendorId || body.merchantId || null;
    const rawCouponCode = body.coupon_code !== undefined ? body.coupon_code
      : (body.couponCode !== undefined ? body.couponCode : (body.promo_code || body.promoCode || null));
    const userId = body.user_id || req.user?.user_id || req.user?.id || null;
    const customerPhone = body.customer_phone || body.phone || req.user?.phone || null;

    let itemSubtotal = 0;
    const cartVendorIds = [];
    if (vendorId) cartVendorIds.push(Number(vendorId));
    if (Array.isArray(items) && items.length > 0) {
      for (const item of items) {
        const rawItemId = item.item_id || item.itemId || item.id;
        const qty = Number(item.quantity || item.qty || 1);
        if (!rawItemId || Number.isNaN(qty) || qty <= 0) {
          return res.status(400).json({ success: false, error: 'Each item must have a valid item_id and positive quantity.' });
        }
        const itemRes = await query(`SELECT item_id, vendor_id, price FROM items WHERE item_id = ? LIMIT 1`, [rawItemId]);
        if (!itemRes.rows || itemRes.rows.length === 0) {
          return res.status(404).json({ success: false, error: `Item #${rawItemId} not found in catalog.` });
        }
        const dbItem = itemRes.rows[0];
        if (!vendorId) vendorId = dbItem.vendor_id;
        if (dbItem.vendor_id) cartVendorIds.push(Number(dbItem.vendor_id));
        itemSubtotal += Math.round(Number(dbItem.price || 0) * 100) / 100 * qty;
      }
      itemSubtotal = Math.round(itemSubtotal * 100) / 100;
    } else if (body.item_subtotal !== undefined || body.subtotal !== undefined || body.order_amount !== undefined) {
      itemSubtotal = Math.max(0, Number(body.item_subtotal ?? body.subtotal ?? body.order_amount) || 0);
    } else {
      return res.status(400).json({ success: false, error: 'items array or item_subtotal is required.' });
    }

    if (cartVendorIds.length > 0) {
      const subscriptionService = require('../../services/subscriptionService');
      const multiElig = await subscriptionService.checkMultiMerchantOrderEligibility(cartVendorIds);
      if (!multiElig.eligible) {
        return res.status(403).json({
          success: false,
          code: 'MERCHANT_SUBSCRIPTION_REQUIRED',
          error: 'This store is currently unable to accept orders.',
          message: 'This store is currently unable to accept orders.',
          order_eligible: false,
          ineligible_merchants: multiElig.ineligible_merchants
        });
      }
    }

    let deliveryCharge = 0;
    if (vendorId) {
      const vRes = await query(`SELECT delivery_charge FROM vendors WHERE vendor_id = ? LIMIT 1`, [vendorId]).catch(() => ({ rows: [] }));
      if (vRes.rows?.[0]?.delivery_charge !== undefined && vRes.rows[0].delivery_charge !== null) {
        deliveryCharge = Math.max(0, Number(vRes.rows[0].delivery_charge) || 0);
      }
    } else if (body.delivery_charge !== undefined) {
      deliveryCharge = Math.max(0, Number(body.delivery_charge) || 0);
    }

    let couponDiscount = 0;
    let appliedCouponCode = null;
    if (rawCouponCode && String(rawCouponCode).trim()) {
      const cpnVal = await couponService.validateCouponForOrder({
        couponCode: rawCouponCode,
        orderAmount: itemSubtotal,
        deliveryCharge,
        userId,
        customerPhone,
        vendorId
      });
      couponDiscount = cpnVal.discount_amount;
      appliedCouponCode = cpnVal.coupon_code;
    }

    let outstandingCancellationCharge = 0;
    if (userId || customerPhone) {
      const chg = await cancellationService.getOutstandingCancellationCharges({ userId, customerPhone }).catch(() => ({ total_outstanding_charge: 0 }));
      outstandingCancellationCharge = Number(chg.total_outstanding_charge || 0);
    }

    const summary = await commissionService.calculateCheckoutBreakdown({
      itemSubtotal,
      couponDiscount,
      deliveryCharge,
      applicableGst: 0,
      outstandingCancellationCharge
    });

    const responseData = {
      ...summary,
      coupon_code: appliedCouponCode
    };

    return res.status(200).json({
      success: true,
      ...responseData,
      data: responseData,
      summary: responseData
    });
  } catch (err) {
    if (err instanceof CouponError) {
      return res.status(err.statusCode || 400).json({
        success: false,
        error: err.message,
        code: err.errorCode,
        details: err.details
      });
    }
    console.error('Error computing checkout summary:', err);
    return res.status(500).json({ success: false, error: 'Failed to compute checkout summary' });
  }
}

/**
 * GET /api/orders/payment-eligibility or POST /api/orders/payment-eligibility
 * Unified checkout payment eligibility check for Website and Mobile App
 */
async function getPaymentEligibility(req, res) {
  try {
    const vendor_id = req.query.vendor_id || req.query.vendorId || req.params.vendorId || req.body?.vendor_id || req.body?.vendorId;
    const items = req.body?.items || [];
    const order_id = req.query.order_id || req.query.orderId || req.body?.order_id || req.body?.orderId;

    if (!vendor_id && items.length === 0 && !order_id) {
      return res.status(400).json({
        success: false,
        error: 'vendor_id or items array is required to check payment eligibility',
        code: 'MISSING_ELIGIBILITY_PARAMS'
      });
    }

    const eligibility = await checkOrderPaymentEligibility({ vendor_id, items, order_id });
    return res.status(200).json({
      success: true,
      data: eligibility,
      ...eligibility
    });
  } catch (err) {
    console.error('Error checking payment eligibility:', err);
    return res.status(500).json({ success: false, error: 'Failed to check payment eligibility: ' + err.message });
  }
}


/**
 * GET /api/orders/:id/whatsapp or /api/orders/:orderId/whatsapp
 * Redirects the customer directly to the vendor's WhatsApp contact with order details.
 */
async function redirectToWhatsAppOrder(req, res) {
  try {
    const orderId = req.params.id || req.params.orderId;
    if (!orderId) {
      return res.status(400).json({ success: false, error: 'Order ID is required' });
    }

    const orderRes = await query(
      `SELECT o.*, v.store_name, v.vendor_name, v.whatsapp_number, v.phone_number as vendor_phone
       FROM orders o
       LEFT JOIN vendors v ON o.vendor_id = v.vendor_id
       WHERE o.order_id = ? OR CAST(o.order_id AS TEXT) = ?`,
      [orderId, String(orderId)]
    );

    if (!orderRes.rows || orderRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: `Order #${orderId} not found` });
    }

    const order = orderRes.rows[0];
    const rawWa = order.whatsapp_number || order.vendor_phone || '';
    const cleanWaDigits = String(rawWa).replace(/[^0-9]/g, '');

    if (!cleanWaDigits || cleanWaDigits.length < 10) {
      return res.status(400).json({
        success: false,
        error: `Cannot redirect: Store "${order.store_name || 'Vendor'}" does not have a valid WhatsApp contact number configured.`,
        message: `Cannot redirect: Store "${order.store_name || 'Vendor'}" does not have a valid WhatsApp contact number configured.`,
        code: 'VENDOR_WHATSAPP_UNAVAILABLE',
        whatsapp_available: false
      });
    }

    const waPhone = cleanWaDigits.length === 10 ? `91${cleanWaDigits}` : (cleanWaDigits.length === 11 && cleanWaDigits.startsWith('0') ? `91${cleanWaDigits.slice(1)}` : cleanWaDigits);

    const itemsRes = await query(
      `SELECT item_name, quantity, COALESCE(price, unit_price, 0) as price FROM order_details WHERE order_id = ?`,
      [order.order_id]
    ).catch(() => ({ rows: [] }));

    const orderMessage = buildWhatsAppOrderMessage({
      orderId: order.order_id,
      storeName: order.store_name,
      customerName: order.customer_name,
      customerPhone: order.customer_phone,
      deliveryAddress: order.delivery_address,
      items: itemsRes.rows || [],
      totalAmount: Number(order.total_amount || 0),
      paymentMethod: order.payment_method || 'COD',
      remarks: order.remarks
    });

    const encodedMessage = encodeURIComponent(orderMessage);
    const whatsappUrl = `https://wa.me/${waPhone}?text=${encodedMessage}`;

    if (req.query.format === 'json' || req.query.json === 'true' || (req.headers.accept && req.headers.accept.includes('application/json') && !req.headers.accept.includes('text/html'))) {
      return res.status(200).json({
        success: true,
        order_id: order.order_id,
        whatsapp_url: whatsappUrl,
        whatsapp_link: whatsappUrl,
        redirect_url: whatsappUrl,
        whatsapp_number: waPhone,
        order_message: orderMessage
      });
    }

    return res.redirect(302, whatsappUrl);
  } catch (err) {
    console.error('Error redirecting order to WhatsApp:', err);
    return res.status(500).json({ success: false, error: 'Failed to process WhatsApp redirect: ' + err.message });
  }
}

/**
 * GET /api/orders/:orderId/commission-breakdown
 * Returns auditable platform commission, GST, Cashfree fee, and merchant payable breakdown for an order.
 */
async function getOrderCommissionBreakdown(req, res) {
  try {
    const orderId = req.params.orderId || req.params.id;
    if (!orderId) {
      return res.status(400).json({ success: false, error: 'Order ID is required' });
    }
    const breakdown = await commissionService.getOrderCommissionBreakdown(orderId);
    if (!breakdown) {
      return res.status(404).json({ success: false, error: `Order '${orderId}' not found` });
    }
    if (req.user && req.user.role === 'vendor' && Number(req.user.vendor_id || req.user.id) !== Number(breakdown.vendor_id)) {
      return res.status(403).json({ success: false, error: 'Access denied to this order breakdown' });
    }
    if (req.user && req.user.role === 'user' && breakdown.user_id && String(req.user.id) !== String(breakdown.user_id)) {
      return res.status(403).json({ success: false, error: 'Access denied to this order breakdown' });
    }
    return res.status(200).json({ success: true, data: breakdown });
  } catch (err) {
    console.error('Error fetching order commission breakdown:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch order commission breakdown' });
  }
}

/**
 * GET /api/orders/:orderId/cancellation-preview
 * Previews exact backend-calculated refund or COD cancellation charge before confirmation.
 */
async function getCancellationPreview(req, res) {
  try {
    const orderId = req.params.orderId || req.params.id;
    const roleLower = String(req.user?.role || '').toLowerCase();
    const initiatedBy = roleLower === 'vendor' ? 'VENDOR' : (['admin', 'super_admin', 'sub_admin'].includes(roleLower) ? 'ADMIN' : 'CUSTOMER');
    const preview = await cancellationService.previewCancellation({ orderId, initiatedBy });
    if (!preview) {
      return res.status(404).json({ success: false, error: `Order '${orderId}' not found` });
    }
    return res.status(200).json({ success: true, data: preview });
  } catch (err) {
    console.error('Error previewing cancellation:', err);
    return res.status(500).json({ success: false, error: 'Failed to preview cancellation policy' });
  }
}

/**
 * GET /api/orders/cancellation-charges/outstanding
 * Fetches outstanding COD cancellation charges for the authenticated customer.
 */
async function getCustomerCancellationCharges(req, res) {
  try {
    const userId = req.query.user_id || req.params.userId || req.user?.user_id || req.user?.id || null;
    const customerPhone = req.query.phone || req.query.customer_phone || req.user?.phone || null;
    const data = await cancellationService.getOutstandingCancellationCharges({ userId, customerPhone });
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('Error fetching outstanding cancellation charges:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch outstanding cancellation charges' });
  }
}

/**
 * GET /api/orders/track/:token (also /api/public/orders/track/:token)
 * Securely returns order tracking details for a signed, order-scoped tracking token.
 */
async function trackOrderByToken(req, res) {
  try {
    const { token } = req.params;
    const { verifyOrderTrackingToken } = require('../../utils/orderTrackingToken');
    const verified = verifyOrderTrackingToken(token);

    if (!verified.valid) {
      return res.status(401).json({
        success: false,
        code: verified.reason || 'INVALID_TRACKING_TOKEN',
        error: 'Invalid or expired order tracking link.'
      });
    }

    const whereParams = [String(verified.orderId)];
    let sql = `
      SELECT o.order_id, o.user_id, o.vendor_id, o.status, o.payment_method, o.payment_status,
             o.total_amount, o.subtotal_amount, o.discount_amount, o.coupon_code,
             o.delivery_charge, o.created_at,
             v.store_name, v.city AS store_city, v.area AS store_area
      FROM orders o
      LEFT JOIN vendors v ON o.vendor_id = v.vendor_id
      WHERE CAST(o.order_id AS TEXT) = ?
    `;
    if (verified.userId) {
      sql += ` AND CAST(o.user_id AS TEXT) = ?`;
      whereParams.push(String(verified.userId));
    }
    sql += ` LIMIT 1`;

    const orderRes = await query(sql, whereParams);
    if (!orderRes.rows || orderRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        code: 'ORDER_NOT_FOUND',
        error: 'Order not found for this tracking link.'
      });
    }

    const o = orderRes.rows[0];
    const itemsRes = await query(
      `SELECT od.item_id, od.quantity, od.unit_price, od.item_total, i.item_name
       FROM order_details od
       LEFT JOIN items i ON od.item_id = i.item_id
       WHERE od.order_id = ?`,
      [o.order_id]
    ).catch(() => ({ rows: [] }));

    return res.status(200).json({
      success: true,
      data: {
        order_id: /^\d+$/.test(String(o.order_id)) ? Number(o.order_id) : String(o.order_id),
        order_number: String(o.order_id).startsWith('ORD-') ? `#${o.order_id}` : `#ORD-${o.order_id}`,
        status: o.status,
        payment_method: o.payment_method,
        payment_status: o.payment_status,
        total_amount: parseFloat(o.total_amount || 0),
        subtotal_amount: parseFloat(o.subtotal_amount || 0),
        discount_amount: parseFloat(o.discount_amount || 0),
        delivery_charge: parseFloat(o.delivery_charge || 0),
        store_name: o.store_name || 'InPinch Store',
        store_area: o.store_area || null,
        store_city: o.store_city || null,
        created_at: formatISTISO(o.created_at),
        created_at_readable: formatISTReadable(o.created_at),
        items: (itemsRes.rows || []).map((it) => ({
          item_id: Number(it.item_id),
          item_name: it.item_name || 'Item',
          quantity: Number(it.quantity || 1),
          unit_price: parseFloat(it.unit_price || 0),
          item_total: parseFloat(it.item_total || 0)
        }))
      }
    });
  } catch (err) {
    console.error('[trackOrderByToken Error]:', err);
    return res.status(500).json({ success: false, error: 'Failed to load order tracking details.' });
  }
}

module.exports = {
  redirectToWhatsAppOrder,
  buildWhatsAppOrderMessage,
  getUserOrders,
  getVendorOrders,
  getOrdersByQuery,
  createOrder,
  updateOrderStatus,
  cancelOrder,
  getCancellationPreview,
  getCustomerCancellationCharges,
  getOrderById,
  getOrderCommissionBreakdown,
  notifyOrderVendor,
  validateCartStock,
  getCheckoutSummary,
  getOrderRefundStatus,
  getUserRefunds,
  getPaymentEligibility,
  trackOrderByToken
};
