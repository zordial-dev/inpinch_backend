const { query, withTransaction } = require('../models/db');

class CouponError extends Error {
  constructor(message, statusCode = 400, errorCode = 'COUPON_ERROR', details = null) {
    super(message);
    this.name = 'CouponError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.details = details;
  }
}

function getTodayIST() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

/**
 * Parses and validates YYYY-MM-DD or ISO date string into YYYY-MM-DD.
 */
function parseDateOnly(rawDate, fieldName = 'date') {
  if (rawDate === undefined || rawDate === null || String(rawDate).trim() === '') {
    throw new CouponError(`${fieldName} is required.`, 400, 'INVALID_DATE');
  }

  let str = String(rawDate).trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(str)) {
    str = str.slice(0, 10);
  } else if (/^\d{2}[-/]\d{2}[-/]\d{4}$/.test(str)) {
    // Support DD-MM-YYYY or DD/MM/YYYY format from UI date inputs
    const [dd, mm, yyyy] = str.split(/[-/]/);
    str = `${yyyy}-${mm}-${dd}`;
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const parsed = new Date(rawDate);
    if (Number.isNaN(parsed.getTime())) {
      throw new CouponError(`${fieldName} must be a valid date in YYYY-MM-DD format.`, 400, 'INVALID_DATE');
    }
    str = parsed.toISOString().slice(0, 10);
  }

  const [y, m, d] = str.split('-').map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== m ||
    check.getUTCDate() !== d
  ) {
    throw new CouponError(`${fieldName} is not a valid calendar date.`, 400, 'INVALID_DATE');
  }

  return str;
}

/**
 * Normalizes and sanitizes coupon code consistently without imposing prefix/format restrictions.
 */
function normalizeCouponCode(rawCode) {
  if (rawCode === undefined || rawCode === null || typeof rawCode !== 'string' && typeof rawCode !== 'number') {
    throw new CouponError('Coupon code is required.', 400, 'INVALID_COUPON_CODE');
  }

  const trimmed = String(rawCode).trim();
  if (!trimmed) {
    throw new CouponError('Coupon code cannot be empty.', 400, 'EMPTY_COUPON_CODE');
  }

  if (trimmed.length > 50) {
    throw new CouponError('Coupon code must not exceed 50 characters.', 400, 'COUPON_CODE_TOO_LONG');
  }

  // Prevent unsafe control characters, HTML/script injection, or SQL/quote metacharacters
  if (/[\x00-\x1F\x7F<>'"`\\;]/.test(trimmed) || /javascript:/i.test(trimmed)) {
    throw new CouponError('Coupon code contains invalid or unsafe characters.', 400, 'UNSAFE_COUPON_CODE');
  }

  return trimmed.toUpperCase();
}

/**
 * Normalizes discount type to DB value ('flat' | 'percentage') and API value ('FLAT' | 'PERCENTAGE').
 */
function normalizeDiscountType(rawType) {
  if (!rawType || typeof rawType !== 'string') {
    throw new CouponError('discount_type is required and must be FLAT or PERCENTAGE.', 400, 'INVALID_DISCOUNT_TYPE');
  }
  const upper = rawType.trim().toUpperCase();
  if (upper === 'FLAT' || upper === 'FIXED' || upper === 'AMOUNT') {
    return { dbType: 'flat', apiType: 'FLAT' };
  }
  if (upper === 'PERCENTAGE' || upper === 'PERCENT') {
    return { dbType: 'percentage', apiType: 'PERCENTAGE' };
  }
  throw new CouponError(`Invalid discount_type '${rawType}'. Allowed values: FLAT, PERCENTAGE.`, 400, 'INVALID_DISCOUNT_TYPE');
}

function normalizeApplicableTo(rawScope, defaultScope = 'ORDER') {
  if (rawScope === undefined || rawScope === null || String(rawScope).trim() === '') {
    return defaultScope;
  }
  const upper = String(rawScope).trim().toUpperCase();
  if (['ORDER', 'ORDERS', 'CHECKOUT', 'CUSTOMER'].includes(upper)) return 'ORDER';
  if (['SUBSCRIPTION', 'SUBSCRIPTIONS', 'VENDOR', 'MERCHANT'].includes(upper)) return 'SUBSCRIPTION';
  if (upper === 'ALL' || upper === 'BOTH') return 'ALL';
  throw new CouponError(`Invalid applicable_to '${rawScope}'. Allowed values: ORDER, SUBSCRIPTION, ALL.`, 400, 'INVALID_APPLICABLE_TO');
}

function roundMoney(num) {
  return Math.round((Number(num) || 0) * 100) / 100;
}

function formatDateField(val) {
  if (!val) return null;
  if (val instanceof Date) {
    // Use en-CA in IST or UTC slice safely depending on how pg parsed DATE
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const str = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
    return str.slice(0, 10);
  }
  return str;
}

function computeLifecycleStatus(row, todayIST = getTodayIST()) {
  const isActiveFlag = row.is_active !== false;
  const timesUsed = Number(row.times_used || 0);
  const usageLimit = row.usage_limit !== null && row.usage_limit !== undefined ? Number(row.usage_limit) : null;
  const endDate = formatDateField(row.end_date);
  const startDate = formatDateField(row.start_date);

  if (!isActiveFlag) return 'INACTIVE';
  if (endDate && todayIST > endDate) return 'EXPIRED';
  if (usageLimit !== null && timesUsed >= usageLimit) return 'EXHAUSTED';
  if (String(row.status || '').toLowerCase() === 'used' && usageLimit !== null && timesUsed >= usageLimit) return 'EXHAUSTED';
  if (startDate && todayIST < startDate) return 'SCHEDULED';
  return 'ACTIVE';
}

function formatCouponRecord(row) {
  if (!row) return null;
  const todayIST = getTodayIST();
  const startDate = formatDateField(row.start_date);
  const endDate = formatDateField(row.end_date);
  const dbType = String(row.type || 'flat').toLowerCase();
  const apiType = dbType === 'percentage' ? 'PERCENTAGE' : 'FLAT';
  const timesUsed = Number(row.times_used || 0);
  const usageLimit = row.usage_limit !== null && row.usage_limit !== undefined ? Number(row.usage_limit) : null;
  const perUserLimit = row.per_user_limit !== null && row.per_user_limit !== undefined ? Number(row.per_user_limit) : null;
  const isActive = row.is_active !== false;
  const lifecycleStatus = computeLifecycleStatus(row, todayIST);

  return {
    id: Number(row.id),
    coupon_code: row.coupon_code,
    code: row.coupon_code,
    discount_type: apiType,
    type: dbType,
    discount_value: roundMoney(row.discount),
    discount: roundMoney(row.discount),
    min_order_amount: roundMoney(row.min_order_amount || 0),
    max_discount: row.max_discount !== null && row.max_discount !== undefined ? roundMoney(row.max_discount) : null,
    start_date: startDate,
    end_date: endDate,
    expiry_date: endDate,
    usage_limit: usageLimit,
    total_usage_limit: usageLimit,
    times_used: timesUsed,
    remaining_uses: usageLimit !== null ? Math.max(0, usageLimit - timesUsed) : null,
    per_user_limit: perUserLimit,
    per_user_usage_limit: perUserLimit,
    is_active: isActive,
    status: lifecycleStatus,
    db_status: row.status || 'unused',
    applicable_to: String(row.applicable_to || 'ALL').toUpperCase(),
    vendor_id: row.vendor_id !== null && row.vendor_id !== undefined ? Number(row.vendor_id) : null,
    description: row.description || '',
    created_by: row.created_by || 'super_admin',
    created_at: row.created_at,
    updated_at: row.updated_at || row.created_at
  };
}

/**
 * Pure monetary coupon calculation using integer paise arithmetic to avoid floating-point rounding drift.
 */
function calculateCouponDiscount({ coupon, orderAmount, deliveryCharge = 0 }) {
  const numOrderAmount = Number(orderAmount);
  if (Number.isNaN(numOrderAmount) || !Number.isFinite(numOrderAmount) || numOrderAmount < 0) {
    throw new CouponError('order_amount must be a valid non-negative number.', 400, 'INVALID_ORDER_AMOUNT');
  }

  const numDelivery = Math.max(0, Number(deliveryCharge || 0));
  const eligiblePaise = Math.max(0, Math.round(numOrderAmount * 100));
  const deliveryPaise = Math.round(numDelivery * 100);

  const { dbType, apiType } = normalizeDiscountType(coupon.type || coupon.discount_type);
  const discountValue = Number(coupon.discount !== undefined ? coupon.discount : coupon.discount_value);

  let rawDiscountPaise = 0;
  if (dbType === 'percentage') {
    rawDiscountPaise = Math.round((eligiblePaise * discountValue) / 100);
    if (coupon.max_discount !== null && coupon.max_discount !== undefined && Number(coupon.max_discount) > 0) {
      const capPaise = Math.round(Number(coupon.max_discount) * 100);
      rawDiscountPaise = Math.min(rawDiscountPaise, capPaise);
    }
  } else {
    rawDiscountPaise = Math.round(discountValue * 100);
  }

  // Discount must never exceed eligible order amount
  const discountPaise = Math.max(0, Math.min(rawDiscountPaise, eligiblePaise));
  const finalSubtotalPaise = Math.max(0, eligiblePaise - discountPaise);
  const totalBeforeDiscountPaise = eligiblePaise + deliveryPaise;
  const finalPayablePaise = finalSubtotalPaise + deliveryPaise;

  return {
    discount_type: apiType,
    discount_value: roundMoney(discountValue),
    max_discount: coupon.max_discount !== null && coupon.max_discount !== undefined ? roundMoney(coupon.max_discount) : null,
    eligible_amount: eligiblePaise / 100,
    original_amount: eligiblePaise / 100,
    delivery_charge: deliveryPaise / 100,
    total_before_discount: totalBeforeDiscountPaise / 100,
    discount_amount: discountPaise / 100,
    final_subtotal: finalSubtotalPaise / 100,
    final_amount: finalPayablePaise / 100,
    final_payable_amount: finalPayablePaise / 100
  };
}

class CouponService {
  /**
   * 1. CREATE COUPON (Super Admin)
   */
  async createCoupon(payload = {}, adminActor = {}) {
    const rawCode = payload.coupon_code !== undefined ? payload.coupon_code
      : (payload.code !== undefined ? payload.code : payload.name);
    const couponCode = normalizeCouponCode(rawCode);

    const rawType = payload.discount_type !== undefined ? payload.discount_type : payload.type;
    const { dbType } = normalizeDiscountType(rawType);

    const rawDiscount = payload.discount_value !== undefined ? payload.discount_value
      : (payload.discount !== undefined ? payload.discount : payload.value);
    const discountValue = Number(rawDiscount);
    if (Number.isNaN(discountValue) || !Number.isFinite(discountValue) || discountValue <= 0) {
      throw new CouponError('discount_value must be a positive number greater than 0.', 400, 'INVALID_DISCOUNT_VALUE');
    }
    if (dbType === 'percentage' && discountValue > 100) {
      throw new CouponError('Percentage discount cannot exceed 100%.', 400, 'INVALID_PERCENTAGE_DISCOUNT');
    }

    const minOrderAmount = payload.min_order_amount !== undefined && payload.min_order_amount !== null && payload.min_order_amount !== ''
      ? Number(payload.min_order_amount)
      : 0;
    if (Number.isNaN(minOrderAmount) || !Number.isFinite(minOrderAmount) || minOrderAmount < 0) {
      throw new CouponError('min_order_amount must be 0 or greater.', 400, 'INVALID_MIN_ORDER_AMOUNT');
    }

    let maxDiscount = null;
    const rawMaxDiscount = payload.max_discount !== undefined ? payload.max_discount : payload.max_discount_amount;
    if (rawMaxDiscount !== undefined && rawMaxDiscount !== null && rawMaxDiscount !== '') {
      maxDiscount = Number(rawMaxDiscount);
      if (Number.isNaN(maxDiscount) || !Number.isFinite(maxDiscount) || maxDiscount <= 0) {
        throw new CouponError('max_discount must be greater than 0 when specified.', 400, 'INVALID_MAX_DISCOUNT');
      }
    }

    const startDate = parseDateOnly(
      payload.start_date !== undefined ? payload.start_date : payload.valid_from,
      'start_date'
    );
    const endDate = parseDateOnly(
      payload.end_date !== undefined ? payload.end_date : (payload.expiry_date !== undefined ? payload.expiry_date : payload.valid_until),
      'end_date'
    );
    if (endDate < startDate) {
      throw new CouponError('end_date (expiry date) cannot be earlier than start_date.', 400, 'INVALID_DATE_RANGE');
    }

    let usageLimit = null;
    const rawUsageLimit = payload.usage_limit !== undefined ? payload.usage_limit : payload.total_usage_limit;
    if (rawUsageLimit !== undefined && rawUsageLimit !== null && rawUsageLimit !== '') {
      usageLimit = Number(rawUsageLimit);
      if (!Number.isInteger(usageLimit) || usageLimit < 1) {
        throw new CouponError('usage_limit must be an integer greater than or equal to 1 (or null for unlimited).', 400, 'INVALID_USAGE_LIMIT');
      }
    }

    let perUserLimit = 1;
    const rawPerUserLimit = payload.per_user_limit !== undefined ? payload.per_user_limit : payload.per_user_usage_limit;
    if (rawPerUserLimit === null) {
      perUserLimit = null;
    } else if (rawPerUserLimit !== undefined && rawPerUserLimit !== '') {
      perUserLimit = Number(rawPerUserLimit);
      if (!Number.isInteger(perUserLimit) || perUserLimit < 1) {
        throw new CouponError('per_user_limit must be an integer greater than or equal to 1 (or null for unlimited).', 400, 'INVALID_PER_USER_LIMIT');
      }
    }

    let isActive = true;
    if (payload.is_active !== undefined) {
      isActive = Boolean(payload.is_active === true || payload.is_active === 'true' || payload.is_active === 1 || payload.is_active === '1');
    } else if (payload.status !== undefined) {
      const sUpper = String(payload.status).trim().toUpperCase();
      if (['INACTIVE', 'DISABLED', 'PAUSED'].includes(sUpper)) isActive = false;
      else if (['ACTIVE', 'ENABLED', 'UNUSED'].includes(sUpper)) isActive = true;
    }

    const applicableTo = normalizeApplicableTo(payload.applicable_to, 'ORDER');
    const vendorId = (payload.vendor_id !== undefined && payload.vendor_id !== null && payload.vendor_id !== '')
      ? Number(payload.vendor_id)
      : null;
    if (vendorId !== null && (!Number.isInteger(vendorId) || vendorId <= 0)) {
      throw new CouponError('vendor_id must be a valid positive integer when specified.', 400, 'INVALID_VENDOR_ID');
    }

    if (vendorId !== null) {
      const vCheck = await query(`SELECT vendor_id FROM vendors WHERE vendor_id = ? LIMIT 1`, [vendorId]);
      if (!vCheck.rows || vCheck.rows.length === 0) {
        throw new CouponError(`Vendor #${vendorId} not found.`, 404, 'VENDOR_NOT_FOUND');
      }
    }

    const description = payload.description ? String(payload.description).trim().slice(0, 500) : '';
    const createdBy = String(adminActor?.email || adminActor?.name || 'super_admin').slice(0, 100);

    // Check duplicate case-insensitively
    const existing = await query(
      `SELECT id, coupon_code FROM coupons WHERE UPPER(TRIM(coupon_code)) = UPPER(?) LIMIT 1`,
      [couponCode]
    );
    if (existing.rows && existing.rows.length > 0) {
      throw new CouponError(`Coupon code "${couponCode}" already exists.`, 409, 'DUPLICATE_COUPON_CODE');
    }

    try {
      const insertRes = await query(
        `INSERT INTO coupons (
           coupon_code, vendor_id, discount, type, min_order_amount, max_discount,
           start_date, end_date, usage_limit, per_user_limit, times_used,
           status, is_active, applicable_to, description, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?::date, ?::date, ?, ?, 0, 'unused', ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         RETURNING *`,
        [
          couponCode,
          vendorId,
          roundMoney(discountValue),
          dbType,
          roundMoney(minOrderAmount),
          maxDiscount !== null ? roundMoney(maxDiscount) : null,
          startDate,
          endDate,
          usageLimit,
          perUserLimit,
          isActive,
          applicableTo,
          description,
          createdBy
        ]
      );

      return formatCouponRecord(insertRes.rows[0]);
    } catch (err) {
      if (err?.originalError?.code === '23505' || String(err?.message || '').includes('unique')) {
        throw new CouponError(`Coupon code "${couponCode}" already exists.`, 409, 'DUPLICATE_COUPON_CODE');
      }
      throw err;
    }
  }

  /**
   * 2. LIST COUPONS (Super Admin)
   */
  async listCoupons(filters = {}) {
    const page = Math.max(1, parseInt(filters.page || 1, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(filters.limit || 50, 10) || 50));
    const offset = (page - 1) * limit;

    const conditions = [];
    const params = [];

    if (filters.is_active !== undefined && filters.is_active !== '') {
      const activeBool = filters.is_active === true || String(filters.is_active).toLowerCase() === 'true' || filters.is_active === '1';
      conditions.push(`COALESCE(c.is_active, TRUE) = ?`);
      params.push(activeBool);
    }

    if (filters.discount_type || filters.type) {
      const { dbType } = normalizeDiscountType(filters.discount_type || filters.type);
      conditions.push(`LOWER(c.type) = ?`);
      params.push(dbType);
    }

    if (filters.applicable_to) {
      const scope = normalizeApplicableTo(filters.applicable_to);
      conditions.push(`UPPER(COALESCE(c.applicable_to, 'ALL')) = ?`);
      params.push(scope);
    }

    if (filters.vendor_id) {
      conditions.push(`c.vendor_id = ?`);
      params.push(Number(filters.vendor_id));
    }

    if (filters.search) {
      const q = `%${String(filters.search).trim()}%`;
      conditions.push(`(UPPER(c.coupon_code) LIKE UPPER(?) OR COALESCE(c.description, '') ILIKE ?)`);
      params.push(q, q);
    }

    if (filters.status) {
      const st = String(filters.status).trim().toUpperCase();
      if (st === 'ACTIVE') {
        conditions.push(`COALESCE(c.is_active, TRUE) = TRUE AND c.end_date >= CURRENT_DATE AND (c.usage_limit IS NULL OR COALESCE(c.times_used, 0) < c.usage_limit)`);
      } else if (st === 'INACTIVE') {
        conditions.push(`COALESCE(c.is_active, TRUE) = FALSE`);
      } else if (st === 'EXPIRED') {
        conditions.push(`c.end_date < CURRENT_DATE`);
      } else if (st === 'EXHAUSTED') {
        conditions.push(`c.usage_limit IS NOT NULL AND COALESCE(c.times_used, 0) >= c.usage_limit`);
      }
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await query(`SELECT COUNT(*) as total FROM coupons c ${whereClause}`, params);
    const total = parseInt(countRes.rows?.[0]?.total || 0, 10);

    const listRes = await query(
      `SELECT c.*,
              (SELECT COUNT(*) FROM coupon_redemptions cr WHERE (cr.coupon_id = c.id OR UPPER(TRIM(cr.coupon_code)) = UPPER(TRIM(c.coupon_code))) AND COALESCE(cr.status, 'APPLIED') = 'APPLIED') as applied_redemptions_count,
              (SELECT COALESCE(SUM(cr.discount_amount), 0) FROM coupon_redemptions cr WHERE (cr.coupon_id = c.id OR UPPER(TRIM(cr.coupon_code)) = UPPER(TRIM(c.coupon_code))) AND COALESCE(cr.status, 'APPLIED') = 'APPLIED') as total_discount_given
       FROM coupons c
       ${whereClause}
       ORDER BY c.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    const coupons = (listRes.rows || []).map(row => ({
      ...formatCouponRecord(row),
      applied_redemptions_count: parseInt(row.applied_redemptions_count || 0, 10),
      total_discount_given: roundMoney(row.total_discount_given || 0)
    }));

    return {
      coupons,
      pagination: {
        total,
        page,
        limit,
        total_pages: Math.max(1, Math.ceil(total / limit))
      }
    };
  }

  /**
   * Helper: Find coupon by numeric ID or coupon code
   */
  async findCouponRaw(idOrCode, txQuery = null) {
    const exec = txQuery || query;
    const raw = String(idOrCode || '').trim();
    if (!raw) {
      throw new CouponError('Coupon ID or code is required.', 400, 'MISSING_COUPON_IDENTIFIER');
    }

    const isNumericId = /^\d+$/.test(raw);
    const res = isNumericId
      ? await exec(`SELECT * FROM coupons WHERE id = ? LIMIT 1`, [Number(raw)])
      : await exec(`SELECT * FROM coupons WHERE UPPER(TRIM(coupon_code)) = UPPER(?) LIMIT 1`, [raw]);

    return res.rows?.[0] || null;
  }

  /**
   * 3. GET COUPON DETAILS (Super Admin)
   */
  async getCouponDetails(idOrCode) {
    const row = await this.findCouponRaw(idOrCode);
    if (!row) {
      throw new CouponError(`Coupon "${idOrCode}" not found.`, 404, 'COUPON_NOT_FOUND');
    }

    const statsRes = await query(
      `SELECT 
         COUNT(*) FILTER (WHERE COALESCE(status, 'APPLIED') = 'APPLIED') as applied_count,
         COUNT(*) FILTER (WHERE status = 'REVERSED') as reversed_count,
         COALESCE(SUM(discount_amount) FILTER (WHERE COALESCE(status, 'APPLIED') = 'APPLIED'), 0) as total_discount_given
       FROM coupon_redemptions
       WHERE coupon_id = ? OR UPPER(TRIM(coupon_code)) = UPPER(?)`,
      [row.id, row.coupon_code]
    ).catch(() => ({ rows: [{ applied_count: 0, reversed_count: 0, total_discount_given: 0 }] }));

    const redemptionsRes = await query(
      `SELECT cr.*, o.status as order_status, o.payment_status, v.store_name
       FROM coupon_redemptions cr
       LEFT JOIN orders o ON cr.order_id = o.order_id
       LEFT JOIN vendors v ON cr.vendor_id = v.vendor_id
       WHERE cr.coupon_id = ? OR UPPER(TRIM(cr.coupon_code)) = UPPER(?)
       ORDER BY cr.redeemed_at DESC, cr.id DESC
       LIMIT 25`,
      [row.id, row.coupon_code]
    ).catch(() => ({ rows: [] }));

    const stats = statsRes.rows?.[0] || {};
    return {
      ...formatCouponRecord(row),
      stats: {
        applied_redemptions: parseInt(stats.applied_count || 0, 10),
        reversed_redemptions: parseInt(stats.reversed_count || 0, 10),
        total_discount_given: roundMoney(stats.total_discount_given || 0)
      },
      recent_redemptions: redemptionsRes.rows || []
    };
  }

  /**
   * 4. UPDATE COUPON (Super Admin)
   */
  async updateCoupon(idOrCode, updates = {}) {
    return withTransaction(async (txQuery) => {
      const raw = String(idOrCode || '').trim();
      if (!raw) {
        throw new CouponError('Coupon ID or code is required.', 400, 'MISSING_COUPON_IDENTIFIER');
      }
      const isNumericId = /^\d+$/.test(raw);
      const existingRes = isNumericId
        ? await txQuery(`SELECT * FROM coupons WHERE id = ? FOR UPDATE`, [Number(raw)])
        : await txQuery(`SELECT * FROM coupons WHERE UPPER(TRIM(coupon_code)) = UPPER(?) FOR UPDATE`, [raw]);

      if (!existingRes.rows || existingRes.rows.length === 0) {
        throw new CouponError(`Coupon "${idOrCode}" not found.`, 404, 'COUPON_NOT_FOUND');
      }

      const existing = existingRes.rows[0];

      // Determine merged values
      let newCode = existing.coupon_code;
      const rawCodeInput = updates.coupon_code !== undefined ? updates.coupon_code
        : (updates.code !== undefined ? updates.code : updates.name);
      if (rawCodeInput !== undefined) {
        newCode = normalizeCouponCode(rawCodeInput);
        if (newCode !== String(existing.coupon_code).trim().toUpperCase()) {
          const dupRes = await txQuery(
            `SELECT id FROM coupons WHERE UPPER(TRIM(coupon_code)) = UPPER(?) AND id <> ? LIMIT 1`,
            [newCode, existing.id]
          );
          if (dupRes.rows && dupRes.rows.length > 0) {
            throw new CouponError(`Coupon code "${newCode}" already exists.`, 409, 'DUPLICATE_COUPON_CODE');
          }
        }
      }

      const rawTypeInput = updates.discount_type !== undefined ? updates.discount_type : updates.type;
      const { dbType } = rawTypeInput !== undefined
        ? normalizeDiscountType(rawTypeInput)
        : normalizeDiscountType(existing.type);

      const rawDiscountInput = updates.discount_value !== undefined ? updates.discount_value
        : (updates.discount !== undefined ? updates.discount : updates.value);
      const discountValue = rawDiscountInput !== undefined ? Number(rawDiscountInput) : Number(existing.discount);
      if (Number.isNaN(discountValue) || !Number.isFinite(discountValue) || discountValue <= 0) {
        throw new CouponError('discount_value must be a positive number greater than 0.', 400, 'INVALID_DISCOUNT_VALUE');
      }
      if (dbType === 'percentage' && discountValue > 100) {
        throw new CouponError('Percentage discount cannot exceed 100%.', 400, 'INVALID_PERCENTAGE_DISCOUNT');
      }

      const minOrderAmount = updates.min_order_amount !== undefined
        ? (updates.min_order_amount === null || updates.min_order_amount === '' ? 0 : Number(updates.min_order_amount))
        : Number(existing.min_order_amount || 0);
      if (Number.isNaN(minOrderAmount) || !Number.isFinite(minOrderAmount) || minOrderAmount < 0) {
        throw new CouponError('min_order_amount must be 0 or greater.', 400, 'INVALID_MIN_ORDER_AMOUNT');
      }

      let maxDiscount = existing.max_discount !== null && existing.max_discount !== undefined ? Number(existing.max_discount) : null;
      const rawMaxDiscount = updates.max_discount !== undefined ? updates.max_discount : updates.max_discount_amount;
      if (rawMaxDiscount !== undefined) {
        if (rawMaxDiscount === null || rawMaxDiscount === '') {
          maxDiscount = null;
        } else {
          maxDiscount = Number(rawMaxDiscount);
          if (Number.isNaN(maxDiscount) || !Number.isFinite(maxDiscount) || maxDiscount <= 0) {
            throw new CouponError('max_discount must be greater than 0 when specified.', 400, 'INVALID_MAX_DISCOUNT');
          }
        }
      }

      const rawStart = updates.start_date !== undefined ? updates.start_date : updates.valid_from;
      const startDate = rawStart !== undefined ? parseDateOnly(rawStart, 'start_date') : formatDateField(existing.start_date);

      const rawEnd = updates.end_date !== undefined ? updates.end_date
        : (updates.expiry_date !== undefined ? updates.expiry_date : updates.valid_until);
      const endDate = rawEnd !== undefined ? parseDateOnly(rawEnd, 'end_date') : formatDateField(existing.end_date);

      if (endDate < startDate) {
        throw new CouponError('end_date (expiry date) cannot be earlier than start_date.', 400, 'INVALID_DATE_RANGE');
      }

      let usageLimit = existing.usage_limit !== null && existing.usage_limit !== undefined ? Number(existing.usage_limit) : null;
      const rawUsageLimit = updates.usage_limit !== undefined ? updates.usage_limit : updates.total_usage_limit;
      if (rawUsageLimit !== undefined) {
        if (rawUsageLimit === null || rawUsageLimit === '') {
          usageLimit = null;
        } else {
          usageLimit = Number(rawUsageLimit);
          if (!Number.isInteger(usageLimit) || usageLimit < 1) {
            throw new CouponError('usage_limit must be an integer >= 1 (or null for unlimited).', 400, 'INVALID_USAGE_LIMIT');
          }
        }
      }

      let perUserLimit = existing.per_user_limit !== null && existing.per_user_limit !== undefined ? Number(existing.per_user_limit) : null;
      const rawPerUser = updates.per_user_limit !== undefined ? updates.per_user_limit : updates.per_user_usage_limit;
      if (rawPerUser !== undefined) {
        if (rawPerUser === null || rawPerUser === '') {
          perUserLimit = null;
        } else {
          perUserLimit = Number(rawPerUser);
          if (!Number.isInteger(perUserLimit) || perUserLimit < 1) {
            throw new CouponError('per_user_limit must be an integer >= 1 (or null for unlimited).', 400, 'INVALID_PER_USER_LIMIT');
          }
        }
      }

      let isActive = existing.is_active !== false;
      if (updates.is_active !== undefined) {
        isActive = Boolean(updates.is_active === true || updates.is_active === 'true' || updates.is_active === 1 || updates.is_active === '1');
      } else if (updates.status !== undefined) {
        const sUpper = String(updates.status).trim().toUpperCase();
        if (['INACTIVE', 'DISABLED', 'PAUSED'].includes(sUpper)) isActive = false;
        else if (['ACTIVE', 'ENABLED', 'UNUSED'].includes(sUpper)) isActive = true;
      }

      const applicableTo = updates.applicable_to !== undefined
        ? normalizeApplicableTo(updates.applicable_to)
        : String(existing.applicable_to || 'ALL').toUpperCase();

      const vendorId = updates.vendor_id !== undefined
        ? (updates.vendor_id === null || updates.vendor_id === '' ? null : Number(updates.vendor_id))
        : (existing.vendor_id !== null && existing.vendor_id !== undefined ? Number(existing.vendor_id) : null);

      const description = updates.description !== undefined
        ? String(updates.description || '').trim().slice(0, 500)
        : (existing.description || '');

      const timesUsed = Number(existing.times_used || 0);
      const dbStatus = (usageLimit !== null && timesUsed >= usageLimit) ? 'used' : 'unused';

      const updRes = await txQuery(
        `UPDATE coupons
         SET coupon_code = ?,
             vendor_id = ?,
             discount = ?,
             type = ?,
             min_order_amount = ?,
             max_discount = ?,
             start_date = ?::date,
             end_date = ?::date,
             usage_limit = ?,
             per_user_limit = ?,
             status = ?,
             is_active = ?,
             applicable_to = ?,
             description = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
         RETURNING *`,
        [
          newCode,
          vendorId,
          roundMoney(discountValue),
          dbType,
          roundMoney(minOrderAmount),
          maxDiscount !== null ? roundMoney(maxDiscount) : null,
          startDate,
          endDate,
          usageLimit,
          perUserLimit,
          dbStatus,
          isActive,
          applicableTo,
          description,
          existing.id
        ]
      );

      if (newCode !== existing.coupon_code) {
        await txQuery(
          `UPDATE coupon_redemptions SET coupon_code = ? WHERE coupon_id = ?`,
          [newCode, existing.id]
        ).catch(() => {});
      }

      return formatCouponRecord(updRes.rows[0]);
    });
  }

  /**
   * 5. ACTIVATE / DEACTIVATE / TOGGLE COUPON (Super Admin)
   */
  async setCouponActiveStatus(idOrCode, targetActive = null) {
    const existing = await this.findCouponRaw(idOrCode);
    if (!existing) {
      throw new CouponError(`Coupon "${idOrCode}" not found.`, 404, 'COUPON_NOT_FOUND');
    }

    const nextActive = targetActive === null || targetActive === undefined
      ? !(existing.is_active !== false)
      : Boolean(targetActive);

    const updRes = await query(
      `UPDATE coupons SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? RETURNING *`,
      [nextActive, existing.id]
    );
    return formatCouponRecord(updRes.rows[0]);
  }

  /**
   * 6. DELETE COUPON IF PERMITTED (Super Admin)
   * Blocks deletion if the coupon has already been redeemed so historical order/redemption audit integrity is preserved.
   */
  async deleteCoupon(idOrCode) {
    return withTransaction(async (txQuery) => {
      const raw = String(idOrCode || '').trim();
      if (!raw) {
        throw new CouponError('Coupon ID or code is required.', 400, 'MISSING_COUPON_IDENTIFIER');
      }
      const isNumericId = /^\d+$/.test(raw);
      const existingRes = isNumericId
        ? await txQuery(`SELECT * FROM coupons WHERE id = ? FOR UPDATE`, [Number(raw)])
        : await txQuery(`SELECT * FROM coupons WHERE UPPER(TRIM(coupon_code)) = UPPER(?) FOR UPDATE`, [raw]);

      if (!existingRes.rows || existingRes.rows.length === 0) {
        throw new CouponError(`Coupon "${idOrCode}" not found.`, 404, 'COUPON_NOT_FOUND');
      }

      const coupon = existingRes.rows[0];
      const redRes = await txQuery(
        `SELECT COUNT(*) as total FROM coupon_redemptions WHERE coupon_id = ? OR UPPER(TRIM(coupon_code)) = UPPER(?)`,
        [coupon.id, coupon.coupon_code]
      );
      const redCount = parseInt(redRes.rows?.[0]?.total || 0, 10);
      const timesUsed = Number(coupon.times_used || 0);

      if (timesUsed > 0 || redCount > 0) {
        throw new CouponError(
          `Cannot delete coupon "${coupon.coupon_code}" because it has already been redeemed (${Math.max(timesUsed, redCount)} usage(s)). Deactivate it instead.`,
          409,
          'COUPON_HAS_REDEMPTIONS'
        );
      }

      await txQuery(`DELETE FROM coupons WHERE id = ?`, [coupon.id]);
      return {
        deleted: true,
        id: Number(coupon.id),
        coupon_code: coupon.coupon_code
      };
    });
  }

  /**
   * 7. VALIDATE COUPON FOR CUSTOMER ORDER CHECKOUT (Read-only or inside locked tx)
   */
  async validateCouponForOrder({
    couponCode,
    orderAmount,
    deliveryCharge = 0,
    userId = null,
    customerPhone = null,
    vendorId = null,
    txQuery = null,
    forUpdate = false
  }) {
    const exec = txQuery || query;
    const cleanCode = normalizeCouponCode(couponCode);
    const numOrderAmount = Number(orderAmount);

    if (Number.isNaN(numOrderAmount) || !Number.isFinite(numOrderAmount) || numOrderAmount <= 0) {
      throw new CouponError('A positive order_amount is required to validate a coupon.', 400, 'INVALID_ORDER_AMOUNT');
    }

    const lockClause = forUpdate ? 'FOR UPDATE' : '';
    const couponRes = await exec(
      `SELECT * FROM coupons WHERE UPPER(TRIM(coupon_code)) = UPPER(?) LIMIT 1 ${lockClause}`,
      [cleanCode]
    );

    if (!couponRes.rows || couponRes.rows.length === 0) {
      throw new CouponError(`Coupon code "${cleanCode}" is invalid.`, 404, 'COUPON_NOT_FOUND');
    }

    const coupon = couponRes.rows[0];

    if (coupon.is_active === false) {
      throw new CouponError(`Coupon "${cleanCode}" is currently inactive.`, 400, 'COUPON_INACTIVE');
    }

    const scope = String(coupon.applicable_to || 'ALL').toUpperCase();
    if (!['ORDER', 'ALL'].includes(scope)) {
      throw new CouponError(`Coupon "${cleanCode}" is not applicable for customer orders.`, 400, 'COUPON_SCOPE_MISMATCH');
    }

    if (coupon.vendor_id !== null && coupon.vendor_id !== undefined) {
      if (!vendorId || Number(coupon.vendor_id) !== Number(vendorId)) {
        throw new CouponError(`Coupon "${cleanCode}" is not valid for this store.`, 400, 'COUPON_VENDOR_MISMATCH');
      }
    }

    const todayIST = getTodayIST();
    const startDate = formatDateField(coupon.start_date);
    const endDate = formatDateField(coupon.end_date);

    if (startDate && todayIST < startDate) {
      throw new CouponError(`Coupon "${cleanCode}" is not active yet. Starts on ${startDate}.`, 400, 'COUPON_NOT_STARTED');
    }

    if (endDate && todayIST > endDate) {
      throw new CouponError(`Coupon "${cleanCode}" expired on ${endDate}.`, 400, 'COUPON_EXPIRED');
    }

    const minOrderAmount = Number(coupon.min_order_amount || 0);
    if (minOrderAmount > 0 && Math.round(numOrderAmount * 100) < Math.round(minOrderAmount * 100)) {
      throw new CouponError(
        `Minimum order amount of ₹${minOrderAmount.toFixed(2)} is required to apply coupon "${cleanCode}".`,
        400,
        'MIN_ORDER_AMOUNT_NOT_MET',
        { min_order_amount: minOrderAmount, order_amount: numOrderAmount }
      );
    }

    const timesUsed = Number(coupon.times_used || 0);
    const usageLimit = coupon.usage_limit !== null && coupon.usage_limit !== undefined ? Number(coupon.usage_limit) : null;
    if ((usageLimit !== null && timesUsed >= usageLimit) || (String(coupon.status || '').toLowerCase() === 'used' && usageLimit !== null && timesUsed >= usageLimit)) {
      throw new CouponError(`Coupon "${cleanCode}" has reached its maximum usage limit.`, 400, 'COUPON_USAGE_LIMIT_REACHED');
    }

    // Per-user usage limit enforcement
    const perUserLimit = coupon.per_user_limit !== null && coupon.per_user_limit !== undefined ? Number(coupon.per_user_limit) : null;
    const cleanUserId = userId ? String(userId).trim() : '';
    const cleanPhone = customerPhone ? String(customerPhone).replace(/\D/g, '') : '';

    if (perUserLimit !== null && (cleanUserId || cleanPhone)) {
      const userConds = [];
      const userParams = [coupon.id, cleanCode];

      if (cleanUserId && cleanUserId !== 'usr_anonymous') {
        userConds.push(`cr.user_id = ?`);
        userParams.push(cleanUserId);
      }
      if (cleanPhone && cleanPhone.length >= 10) {
        const last10 = cleanPhone.slice(-10);
        userConds.push(`RIGHT(REGEXP_REPLACE(COALESCE(cr.customer_phone, ''), '[^0-9]', '', 'g'), 10) = ?`);
        userParams.push(last10);
      }

      if (userConds.length > 0) {
        const uRes = await exec(
          `SELECT COUNT(*) as user_uses
           FROM coupon_redemptions cr
           WHERE (cr.coupon_id = ? OR UPPER(TRIM(cr.coupon_code)) = UPPER(?))
             AND COALESCE(cr.status, 'APPLIED') = 'APPLIED'
             AND (${userConds.join(' OR ')})`,
          userParams
        );
        const userUses = parseInt(uRes.rows?.[0]?.user_uses || 0, 10);
        if (userUses >= perUserLimit) {
          throw new CouponError(
            `You have already used coupon "${cleanCode}" the maximum allowed ${perUserLimit} time(s).`,
            400,
            'COUPON_PER_USER_LIMIT_REACHED',
            { per_user_limit: perUserLimit, user_uses: userUses }
          );
        }
      }
    }

    const calculation = calculateCouponDiscount({
      coupon,
      orderAmount: numOrderAmount,
      deliveryCharge
    });

    return {
      valid: true,
      coupon: formatCouponRecord(coupon),
      coupon_id: Number(coupon.id),
      coupon_code: coupon.coupon_code,
      ...calculation,
      message: `Coupon "${coupon.coupon_code}" applied! You save ₹${calculation.discount_amount.toFixed(2)}.`
    };
  }

  /**
   * 8. RECORD REDEMPTION & ATOMICALLY INCREMENT USAGE INSIDE CHECKOUT TRANSACTION
   * Assumes the coupon row was already locked (`FOR UPDATE`) and order row was already inserted in `txQuery`.
   */
  async commitCouponRedemptionTx(txQuery, {
    validationResult,
    orderId,
    vendorId = null,
    userId = null,
    customerPhone = null
  }) {
    const coupon = validationResult.coupon;
    const couponId = Number(validationResult.coupon_id);
    const couponCode = validationResult.coupon_code;
    const cleanPhone = customerPhone ? String(customerPhone).trim() : null;
    const cleanUserId = userId ? String(userId).trim() : null;

    // Atomic conditional increment guarding against concurrency / exceeding usage_limit
    const updRes = await txQuery(
      `UPDATE coupons
       SET times_used = COALESCE(times_used, 0) + 1,
           status = CASE
             WHEN usage_limit IS NOT NULL AND (COALESCE(times_used, 0) + 1) >= usage_limit THEN 'used'
             ELSE 'unused'
           END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?
         AND COALESCE(is_active, TRUE) = TRUE
         AND (usage_limit IS NULL OR COALESCE(times_used, 0) < usage_limit)
       RETURNING *`,
      [couponId]
    );

    if (!updRes.rows || updRes.rows.length === 0) {
      throw new CouponError(`Coupon "${couponCode}" has reached its maximum usage limit.`, 409, 'COUPON_USAGE_LIMIT_REACHED');
    }

    try {
      const redRes = await txQuery(
        `INSERT INTO coupon_redemptions (
           coupon_id, coupon_code, vendor_id, subscription_id, user_id, customer_phone,
           order_id, original_amount, discount_amount, final_amount,
           redemption_type, status, redeemed_at
         ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'ORDER', 'APPLIED', CURRENT_TIMESTAMP)
         RETURNING *`,
        [
          couponId,
          couponCode,
          vendorId ? Number(vendorId) : null,
          cleanUserId,
          cleanPhone,
          String(orderId),
          validationResult.original_amount,
          validationResult.discount_amount,
          validationResult.final_amount
        ]
      );

      return {
        coupon: formatCouponRecord(updRes.rows[0]),
        redemption: redRes.rows[0]
      };
    } catch (err) {
      if (err?.originalError?.code === '23505' || String(err?.message || '').includes('unique')) {
        throw new CouponError(`Duplicate coupon redemption prevented for order #${orderId}.`, 409, 'DUPLICATE_COUPON_REDEMPTION');
      }
      throw err;
    }
  }

  /**
   * 9. REVERSE COUPON REDEMPTION ON ORDER CANCELLATION
   */
  async reverseCouponRedemptionForOrder(orderId, existingTxQuery = null) {
    if (!orderId) return { reversed: false };

    const runner = async (txQuery) => {
      const redRes = await txQuery(
        `SELECT * FROM coupon_redemptions
         WHERE order_id = ? AND COALESCE(status, 'APPLIED') = 'APPLIED'
         FOR UPDATE`,
        [String(orderId)]
      );

      if (!redRes.rows || redRes.rows.length === 0) {
        return { reversed: false, count: 0 };
      }

      let reversedCount = 0;
      for (const red of redRes.rows) {
        await txQuery(
          `UPDATE coupon_redemptions SET status = 'REVERSED' WHERE id = ?`,
          [red.id]
        );

        await txQuery(
          `UPDATE coupons
           SET times_used = GREATEST(0, COALESCE(times_used, 0) - 1),
               status = CASE
                 WHEN usage_limit IS NULL OR GREATEST(0, COALESCE(times_used, 0) - 1) < usage_limit THEN 'unused'
                 ELSE status
               END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ? OR UPPER(TRIM(coupon_code)) = UPPER(?)`,
          [red.coupon_id || -1, red.coupon_code]
        );
        reversedCount++;
      }

      return { reversed: reversedCount > 0, count: reversedCount };
    };

    if (existingTxQuery) {
      return runner(existingTxQuery);
    }
    return withTransaction(runner);
  }

  /**
   * 10. CUSTOMER AVAILABLE COUPONS LIST
   */
  async listAvailableOrderCoupons({ vendorId = null, orderAmount = null, userId = null, customerPhone = null } = {}) {
    const todayIST = getTodayIST();
    const res = await query(
      `SELECT *
       FROM coupons
       WHERE COALESCE(is_active, TRUE) = TRUE
         AND UPPER(COALESCE(applicable_to, 'ALL')) IN ('ORDER', 'ALL')
         AND start_date <= ?::date
         AND end_date >= ?::date
         AND (usage_limit IS NULL OR COALESCE(times_used, 0) < usage_limit)
         AND (vendor_id IS NULL OR vendor_id = ?)
       ORDER BY id DESC`,
      [todayIST, todayIST, vendorId ? Number(vendorId) : -1]
    );

    const rows = res.rows || [];
    const results = [];

    for (const c of rows) {
      const formatted = formatCouponRecord(c);
      let isEligible = true;
      let reason = null;
      let preview = null;

      if (orderAmount !== null && orderAmount !== undefined && orderAmount !== '') {
        try {
          const val = await this.validateCouponForOrder({
            couponCode: c.coupon_code,
            orderAmount: Number(orderAmount),
            userId,
            customerPhone,
            vendorId
          });
          preview = {
            discount_amount: val.discount_amount,
            final_amount: val.final_amount
          };
        } catch (err) {
          isEligible = false;
          reason = err.message;
        }
      }

      results.push({
        ...formatted,
        is_eligible: isEligible,
        ineligibility_reason: reason,
        preview
      });
    }

    return results;
  }

  /**
   * 11. TRACKING / REDEMPTIONS LISTING (Super Admin)
   */
  async listRedemptions(filters = {}) {
    const page = Math.max(1, parseInt(filters.page || 1, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(filters.limit || 50, 10) || 50));
    const offset = (page - 1) * limit;

    const conditions = [];
    const params = [];

    if (filters.coupon_id) {
      conditions.push(`cr.coupon_id = ?`);
      params.push(Number(filters.coupon_id));
    }
    if (filters.coupon_code) {
      conditions.push(`UPPER(TRIM(cr.coupon_code)) = UPPER(?)`);
      params.push(String(filters.coupon_code).trim());
    }
    if (filters.user_id) {
      conditions.push(`cr.user_id = ?`);
      params.push(String(filters.user_id));
    }
    if (filters.order_id) {
      conditions.push(`cr.order_id = ?`);
      params.push(String(filters.order_id));
    }
    if (filters.redemption_type) {
      conditions.push(`UPPER(COALESCE(cr.redemption_type, 'SUBSCRIPTION')) = UPPER(?)`);
      params.push(String(filters.redemption_type).trim());
    }
    if (filters.status) {
      conditions.push(`UPPER(COALESCE(cr.status, 'APPLIED')) = UPPER(?)`);
      params.push(String(filters.status).trim());
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRes = await query(`SELECT COUNT(*) as total FROM coupon_redemptions cr ${whereClause}`, params);
    const total = parseInt(countRes.rows?.[0]?.total || 0, 10);

    const rowsRes = await query(
      `SELECT cr.*,
              o.status as order_status, o.payment_status as order_payment_status, o.total_amount as order_total,
              v.store_name
       FROM coupon_redemptions cr
       LEFT JOIN orders o ON cr.order_id = o.order_id
       LEFT JOIN vendors v ON cr.vendor_id = v.vendor_id
       ${whereClause}
       ORDER BY cr.redeemed_at DESC, cr.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    return {
      redemptions: rowsRes.rows || [],
      pagination: {
        total,
        page,
        limit,
        total_pages: Math.max(1, Math.ceil(total / limit))
      }
    };
  }
}

module.exports = {
  couponService: new CouponService(),
  CouponService,
  CouponError,
  normalizeCouponCode,
  normalizeDiscountType,
  normalizeApplicableTo,
  parseDateOnly,
  calculateCouponDiscount,
  formatCouponRecord,
  getTodayIST
};
