const z = require('../utils/zod');

function normalizeCouponCreatePayload(data = {}) {
  const normalized = { ...data };

  if (normalized.code !== undefined && normalized.coupon_code === undefined) normalized.coupon_code = normalized.code;
  if (normalized.name !== undefined && normalized.coupon_code === undefined) normalized.coupon_code = normalized.name;

  if (normalized.type !== undefined && normalized.discount_type === undefined) normalized.discount_type = normalized.type;
  if (normalized.discount !== undefined && normalized.discount_value === undefined) normalized.discount_value = normalized.discount;
  if (normalized.value !== undefined && normalized.discount_value === undefined) normalized.discount_value = normalized.value;

  if (normalized.minOrderAmount !== undefined && normalized.min_order_amount === undefined) normalized.min_order_amount = normalized.minOrderAmount;
  if (normalized.maxDiscount !== undefined && normalized.max_discount === undefined) normalized.max_discount = normalized.maxDiscount;
  if (normalized.max_discount_amount !== undefined && normalized.max_discount === undefined) normalized.max_discount = normalized.max_discount_amount;

  if (normalized.valid_from !== undefined && normalized.start_date === undefined) normalized.start_date = normalized.valid_from;
  if (normalized.startDate !== undefined && normalized.start_date === undefined) normalized.start_date = normalized.startDate;

  if (normalized.expiry_date !== undefined && normalized.end_date === undefined) normalized.end_date = normalized.expiry_date;
  if (normalized.expiryDate !== undefined && normalized.end_date === undefined) normalized.end_date = normalized.expiryDate;
  if (normalized.valid_until !== undefined && normalized.end_date === undefined) normalized.end_date = normalized.valid_until;
  if (normalized.endDate !== undefined && normalized.end_date === undefined) normalized.end_date = normalized.endDate;

  if (normalized.total_usage_limit !== undefined && normalized.usage_limit === undefined) normalized.usage_limit = normalized.total_usage_limit;
  if (normalized.usageLimit !== undefined && normalized.usage_limit === undefined) normalized.usage_limit = normalized.usageLimit;

  if (normalized.per_user_usage_limit !== undefined && normalized.per_user_limit === undefined) normalized.per_user_limit = normalized.per_user_usage_limit;
  if (normalized.perUserLimit !== undefined && normalized.per_user_limit === undefined) normalized.per_user_limit = normalized.perUserLimit;

  if (normalized.isActive !== undefined && normalized.is_active === undefined) normalized.is_active = normalized.isActive;
  if (normalized.active !== undefined && normalized.is_active === undefined) normalized.is_active = normalized.active;

  return normalized;
}

function normalizeValidateCouponPayload(data = {}) {
  const normalized = { ...data };

  if (normalized.code !== undefined && normalized.coupon_code === undefined) normalized.coupon_code = normalized.code;
  if (normalized.couponCode !== undefined && normalized.coupon_code === undefined) normalized.coupon_code = normalized.couponCode;
  if (normalized.promo_code !== undefined && normalized.coupon_code === undefined) normalized.coupon_code = normalized.promo_code;

  if (normalized.orderAmount !== undefined && normalized.order_amount === undefined) normalized.order_amount = normalized.orderAmount;
  if (normalized.subtotal !== undefined && normalized.order_amount === undefined) normalized.order_amount = normalized.subtotal;
  if (normalized.amount !== undefined && normalized.order_amount === undefined) normalized.order_amount = normalized.amount;
  if (normalized.total_amount !== undefined && normalized.order_amount === undefined) normalized.order_amount = normalized.total_amount;

  if (normalized.deliveryCharge !== undefined && normalized.delivery_charge === undefined) normalized.delivery_charge = normalized.deliveryCharge;
  if (normalized.vendorId !== undefined && normalized.vendor_id === undefined) normalized.vendor_id = normalized.vendorId;
  if (normalized.merchant_id !== undefined && normalized.vendor_id === undefined) normalized.vendor_id = normalized.merchant_id;
  if (normalized.userId !== undefined && normalized.user_id === undefined) normalized.user_id = normalized.userId;
  if (normalized.phone !== undefined && normalized.customer_phone === undefined) normalized.customer_phone = normalized.phone;

  return normalized;
}

const createCouponSchema = {
  body: z.object({
    coupon_code: z.string().trim().min(1, 'Coupon code is required and cannot be empty').max(50, 'Coupon code must not exceed 50 characters'),
    discount_type: z.string().trim().min(1, 'discount_type is required (FLAT or PERCENTAGE)'),
    discount_value: z.coerce.number().positive('discount_value must be greater than 0').max(999999.99, 'discount_value cannot exceed 999999.99'),
    min_order_amount: z.coerce.number().min(0, 'min_order_amount must be 0 or greater').optional(),
    max_discount: z.coerce.number().positive('max_discount must be greater than 0').nullable().optional(),
    start_date: z.string().trim().min(1, 'start_date is required'),
    end_date: z.string().trim().min(1, 'end_date (expiry date) is required'),
    usage_limit: z.coerce.number().int('usage_limit must be an integer').min(1, 'usage_limit must be at least 1').nullable().optional(),
    per_user_limit: z.coerce.number().int('per_user_limit must be an integer').min(1, 'per_user_limit must be at least 1').nullable().optional(),
    is_active: z.coerce.boolean().optional(),
    applicable_to: z.string().trim().optional(),
    vendor_id: z.coerce.number().int().positive().nullable().optional(),
    description: z.string().trim().max(500).optional()
  }).passthrough().preprocess(normalizeCouponCreatePayload)
};

const updateCouponSchema = {
  body: z.object({
    coupon_code: z.string().trim().min(1, 'Coupon code cannot be empty').max(50, 'Coupon code must not exceed 50 characters').optional(),
    discount_type: z.string().trim().optional(),
    discount_value: z.coerce.number().positive('discount_value must be greater than 0').max(999999.99).optional(),
    min_order_amount: z.coerce.number().min(0, 'min_order_amount must be 0 or greater').nullable().optional(),
    max_discount: z.coerce.number().positive('max_discount must be greater than 0').nullable().optional(),
    start_date: z.string().trim().optional(),
    end_date: z.string().trim().optional(),
    usage_limit: z.coerce.number().int('usage_limit must be an integer').min(1, 'usage_limit must be at least 1').nullable().optional(),
    per_user_limit: z.coerce.number().int('per_user_limit must be an integer').min(1, 'per_user_limit must be at least 1').nullable().optional(),
    is_active: z.coerce.boolean().optional(),
    applicable_to: z.string().trim().optional(),
    vendor_id: z.coerce.number().int().positive().nullable().optional(),
    description: z.string().trim().max(500).optional()
  }).passthrough().preprocess(normalizeCouponCreatePayload)
};

const validateCouponSchema = {
  body: z.object({
    coupon_code: z.string().trim().min(1, 'Coupon code is required and cannot be empty').max(50, 'Coupon code must not exceed 50 characters'),
    order_amount: z.coerce.number().positive('order_amount must be greater than 0').optional(),
    delivery_charge: z.coerce.number().min(0).optional(),
    vendor_id: z.coerce.number().int().positive().optional(),
    items: z.array(z.any()).optional()
  }).passthrough().preprocess(normalizeValidateCouponPayload)
};

module.exports = {
  createCouponSchema,
  updateCouponSchema,
  validateCouponSchema,
  normalizeCouponCreatePayload,
  normalizeValidateCouponPayload
};
