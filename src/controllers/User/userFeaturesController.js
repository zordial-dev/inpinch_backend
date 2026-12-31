'use strict';

const { query } = require('../../models/db');
const { normalizeImageUrl, DEFAULT_PRODUCT_SERVICE_IMAGE } = require('../../utils/imageUtils');

const VALID_ITEM_TYPES = ['product', 'service', 'store'];
const RECENT_HISTORY_LIMIT = 50;

function normalizeFavoriteInput(body = {}, q = {}) {
  const rawType = String(
    body.item_type || body.itemType || body.type || body.entity_type ||
    q.item_type || q.itemType || q.type || q.entity_type || ''
  ).trim().toLowerCase();

  let itemType = rawType;
  if (['item', 'items', 'products'].includes(itemType)) itemType = 'product';
  if (['services'].includes(itemType)) itemType = 'service';
  if (['vendor', 'vendors', 'merchant', 'merchants', 'shop', 'stores'].includes(itemType)) itemType = 'store';

  const rawTargetId = body.target_id ?? body.targetId ?? body.item_id ?? body.product_id ?? body.service_id ?? body.vendor_id ?? body.store_id ??
    q.target_id ?? q.targetId ?? q.item_id ?? q.product_id ?? q.service_id ?? q.vendor_id ?? q.store_id;
  const targetId = rawTargetId !== undefined && rawTargetId !== null ? String(rawTargetId).trim() : '';

  return { itemType, targetId };
}

async function hydrateRecords(rows) {
  const productIds = [];
  const serviceIds = [];
  const storeIds = [];

  for (const r of rows) {
    if (r.item_type === 'product' && /^\d+$/.test(String(r.target_id))) productIds.push(Number(r.target_id));
    else if (r.item_type === 'service' && /^\d+$/.test(String(r.target_id))) serviceIds.push(Number(r.target_id));
    else if (r.item_type === 'store' && /^\d+$/.test(String(r.target_id))) storeIds.push(Number(r.target_id));
  }

  const productsMap = new Map();
  const servicesMap = new Map();
  const storesMap = new Map();

  if (productIds.length > 0) {
    const pRes = await query(
      `SELECT i.item_id, i.vendor_id, i.item_name, i.price, i.category, i.description, i.image_url, i.in_stock, i.stock, i.unit, i.is_available,
              v.store_name, v.city, v.area, v.location
       FROM items i
       LEFT JOIN vendors v ON i.vendor_id = v.vendor_id
       WHERE i.item_id = ANY(?)`,
      [productIds]
    ).catch(() => ({ rows: [] }));
    for (const p of pRes.rows || []) {
      productsMap.set(String(p.item_id), {
        item_id: Number(p.item_id),
        vendor_id: Number(p.vendor_id),
        item_name: p.item_name,
        price: Number(p.price || 0),
        category: p.category || '',
        description: p.description || '',
        image_url: p.image_url ? normalizeImageUrl(p.image_url, DEFAULT_PRODUCT_SERVICE_IMAGE) : null,
        in_stock: Boolean(p.in_stock),
        stock: Number(p.stock || 0),
        unit: p.unit || 'piece',
        store_name: p.store_name || '',
        city: p.city || ''
      });
    }
  }

  if (serviceIds.length > 0) {
    const sRes = await query(
      `SELECT s.service_id, s.vendor_id, s.service_name, s.category, s.price, s.visiting_charge, s.estimated_duration, s.image_url, s.is_available,
              v.store_name, v.city
       FROM services s
       LEFT JOIN vendors v ON s.vendor_id = v.vendor_id
       WHERE s.service_id = ANY(?)`,
      [serviceIds]
    ).catch(() => ({ rows: [] }));
    for (const s of sRes.rows || []) {
      servicesMap.set(String(s.service_id), {
        service_id: Number(s.service_id),
        vendor_id: Number(s.vendor_id),
        service_name: s.service_name,
        category: s.category || '',
        price: Number(s.price || 0),
        visiting_charge: Number(s.visiting_charge || 0),
        estimated_duration: s.estimated_duration || '1 hour',
        image_url: s.image_url ? normalizeImageUrl(s.image_url, DEFAULT_PRODUCT_SERVICE_IMAGE) : null,
        is_available: s.is_available !== false,
        store_name: s.store_name || '',
        city: s.city || ''
      });
    }
  }

  if (storeIds.length > 0) {
    const vRes = await query(
      `SELECT vendor_id, public_id, store_name, vendor_name, owner_name, category, vendor_type,
              shop_image, logo, banner_image, owner_photo, city, state, area, location, pincode, average_rating, status
       FROM vendors
       WHERE vendor_id = ANY(?)`,
      [storeIds]
    ).catch(() => ({ rows: [] }));
    for (const v of vRes.rows || []) {
      storesMap.set(String(v.vendor_id), {
        vendor_id: Number(v.vendor_id),
        public_id: v.public_id || null,
        store_name: v.store_name || v.vendor_name || '',
        owner_name: v.owner_name || v.vendor_name || '',
        category: v.category || '',
        vendor_type: v.vendor_type || 'product',
        shop_image: v.shop_image ? normalizeImageUrl(v.shop_image) : null,
        logo_url: v.logo || v.shop_image || null,
        banner_image: v.banner_image ? normalizeImageUrl(v.banner_image) : null,
        owner_photo: v.owner_photo ? normalizeImageUrl(v.owner_photo) : null,
        city: v.city || '',
        state: v.state || '',
        area: v.area || v.location || '',
        pincode: v.pincode || '',
        average_rating: Number(v.average_rating || 0),
        status: v.status || 'ACTIVE'
      });
    }
  }

  return rows.map(r => {
    const key = String(r.target_id);
    let details = null;
    if (r.item_type === 'product') details = productsMap.get(key) || null;
    else if (r.item_type === 'service') details = servicesMap.get(key) || null;
    else if (r.item_type === 'store') details = storesMap.get(key) || null;

    return {
      ...(r.favorite_id !== undefined ? { favorite_id: Number(r.favorite_id) } : {}),
      ...(r.view_id !== undefined ? { view_id: Number(r.view_id) } : {}),
      item_type: r.item_type,
      target_id: r.target_id,
      ...(r.created_at ? { created_at: r.created_at } : {}),
      ...(r.viewed_at ? { viewed_at: r.viewed_at } : {}),
      details
    };
  });
}

/**
 * POST /api/users/favorites
 */
async function addFavorite(req, res) {
  try {
    const userId = String(req.user?.user_id || req.user?.id || '').trim();
    if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized: Customer authentication required.' });

    const { itemType, targetId } = normalizeFavoriteInput(req.body, req.query);
    if (!VALID_ITEM_TYPES.includes(itemType)) {
      return res.status(400).json({ success: false, error: 'Invalid item_type. Must be product, service, or store.' });
    }
    if (!targetId) {
      return res.status(400).json({ success: false, error: 'target_id is required.' });
    }

    const existing = await query(
      `SELECT favorite_id, user_id, item_type, target_id, created_at
       FROM user_favorites
       WHERE user_id = ? AND item_type = ? AND target_id = ?
       LIMIT 1`,
      [userId, itemType, targetId]
    );

    if (existing.rows && existing.rows.length > 0) {
      return res.status(200).json({
        success: true,
        is_favorited: true,
        already_exists: true,
        message: 'Item is already in favorites.',
        data: existing.rows[0]
      });
    }

    const ins = await query(
      `INSERT INTO user_favorites (user_id, item_type, target_id)
       VALUES (?, ?, ?)
       ON CONFLICT (user_id, item_type, target_id) DO NOTHING
       RETURNING favorite_id, user_id, item_type, target_id, created_at`,
      [userId, itemType, targetId]
    );

    return res.status(201).json({
      success: true,
      is_favorited: true,
      message: 'Added to favorites.',
      data: ins.rows?.[0] || { user_id: userId, item_type: itemType, target_id: targetId }
    });
  } catch (err) {
    console.error('addFavorite error:', err);
    return res.status(500).json({ success: false, error: 'Failed to add favorite.' });
  }
}

/**
 * DELETE /api/users/favorites & DELETE /api/users/favorites/:favoriteId
 */
async function removeFavorite(req, res) {
  try {
    const userId = String(req.user?.user_id || req.user?.id || '').trim();
    if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized: Customer authentication required.' });

    const favoriteId = req.params.favoriteId;
    if (favoriteId && /^\d+$/.test(String(favoriteId))) {
      const del = await query(
        `DELETE FROM user_favorites WHERE favorite_id = ? AND user_id = ? RETURNING favorite_id`,
        [Number(favoriteId), userId]
      );
      if (!del.rows || del.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Favorite item not found.' });
      }
      return res.status(200).json({ success: true, is_favorited: false, message: 'Removed from favorites.' });
    }

    const { itemType, targetId } = normalizeFavoriteInput(req.body, req.query);
    if (!VALID_ITEM_TYPES.includes(itemType) || !targetId) {
      return res.status(400).json({ success: false, error: 'favoriteId or valid item_type and target_id are required.' });
    }

    await query(
      `DELETE FROM user_favorites WHERE user_id = ? AND item_type = ? AND target_id = ?`,
      [userId, itemType, targetId]
    );

    return res.status(200).json({ success: true, is_favorited: false, message: 'Removed from favorites.' });
  } catch (err) {
    console.error('removeFavorite error:', err);
    return res.status(500).json({ success: false, error: 'Failed to remove favorite.' });
  }
}

/**
 * GET /api/users/favorites
 */
async function listFavorites(req, res) {
  try {
    const userId = String(req.user?.user_id || req.user?.id || '').trim();
    if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized: Customer authentication required.' });

    const { itemType } = normalizeFavoriteInput({}, req.query);
    const page = Math.max(1, parseInt(req.query.page || 1, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || 20, 10) || 20));
    const offset = (page - 1) * limit;

    let whereSql = `WHERE user_id = ?`;
    const params = [userId];
    if (itemType && VALID_ITEM_TYPES.includes(itemType)) {
      whereSql += ` AND item_type = ?`;
      params.push(itemType);
    }

    const countRes = await query(`SELECT COUNT(*) AS total FROM user_favorites ${whereSql}`, params);
    const totalRecords = parseInt(countRes.rows?.[0]?.total || 0, 10);

    const rowsRes = await query(
      `SELECT favorite_id, user_id, item_type, target_id, created_at
       FROM user_favorites
       ${whereSql}
       ORDER BY created_at DESC, favorite_id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    const hydrated = await hydrateRecords(rowsRes.rows || []);

    return res.status(200).json({
      success: true,
      data: hydrated,
      meta: {
        total_records: totalRecords,
        total_pages: Math.ceil(totalRecords / limit) || 1,
        current_page: page,
        page_size: limit
      }
    });
  } catch (err) {
    console.error('listFavorites error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch favorites.' });
  }
}

/**
 * GET /api/users/favorites/check
 */
async function checkFavorite(req, res) {
  try {
    const userId = String(req.user?.user_id || req.user?.id || '').trim();
    if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized: Customer authentication required.' });

    const { itemType, targetId } = normalizeFavoriteInput({}, req.query);
    if (!VALID_ITEM_TYPES.includes(itemType) || !targetId) {
      return res.status(400).json({ success: false, error: 'Valid item_type and target_id query parameters are required.' });
    }

    const r = await query(
      `SELECT favorite_id FROM user_favorites WHERE user_id = ? AND item_type = ? AND target_id = ? LIMIT 1`,
      [userId, itemType, targetId]
    );
    const favId = r.rows && r.rows[0] ? Number(r.rows[0].favorite_id) : null;

    return res.status(200).json({
      success: true,
      is_favorited: Boolean(favId),
      favorite_id: favId
    });
  } catch (err) {
    console.error('checkFavorite error:', err);
    return res.status(500).json({ success: false, error: 'Failed to check favorite status.' });
  }
}

/**
 * POST /api/users/recently-viewed
 */
async function trackRecentlyViewed(req, res) {
  try {
    const userId = String(req.user?.user_id || req.user?.id || '').trim();
    if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized: Customer authentication required.' });

    const { itemType, targetId } = normalizeFavoriteInput(req.body, req.query);
    if (!VALID_ITEM_TYPES.includes(itemType)) {
      return res.status(400).json({ success: false, error: 'Invalid item_type. Must be product, service, or store.' });
    }
    if (!targetId) {
      return res.status(400).json({ success: false, error: 'target_id is required.' });
    }

    const upsertRes = await query(
      `INSERT INTO user_recently_viewed (user_id, item_type, target_id, viewed_at)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, item_type, target_id) DO UPDATE SET viewed_at = CURRENT_TIMESTAMP
       RETURNING view_id, user_id, item_type, target_id, viewed_at`,
      [userId, itemType, targetId]
    );

    // Keep history bounded to latest RECENT_HISTORY_LIMIT records per user
    await query(
      `DELETE FROM user_recently_viewed
       WHERE user_id = ?
         AND view_id NOT IN (
           SELECT view_id FROM user_recently_viewed
           WHERE user_id = ?
           ORDER BY viewed_at DESC, view_id DESC
           LIMIT ?
         )`,
      [userId, userId, RECENT_HISTORY_LIMIT]
    ).catch(() => {});

    return res.status(200).json({
      success: true,
      message: 'Recently viewed item recorded.',
      data: upsertRes.rows?.[0] || { user_id: userId, item_type: itemType, target_id: targetId }
    });
  } catch (err) {
    console.error('trackRecentlyViewed error:', err);
    return res.status(500).json({ success: false, error: 'Failed to track recently viewed item.' });
  }
}

/**
 * GET /api/users/recently-viewed
 */
async function listRecentlyViewed(req, res) {
  try {
    const userId = String(req.user?.user_id || req.user?.id || '').trim();
    if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized: Customer authentication required.' });

    const { itemType } = normalizeFavoriteInput({}, req.query);
    const limit = Math.min(RECENT_HISTORY_LIMIT, Math.max(1, parseInt(req.query.limit || 20, 10) || 20));

    let whereSql = `WHERE user_id = ?`;
    const params = [userId];
    if (itemType && VALID_ITEM_TYPES.includes(itemType)) {
      whereSql += ` AND item_type = ?`;
      params.push(itemType);
    }

    const rowsRes = await query(
      `SELECT view_id, user_id, item_type, target_id, viewed_at
       FROM user_recently_viewed
       ${whereSql}
       ORDER BY viewed_at DESC, view_id DESC
       LIMIT ?`,
      [...params, limit]
    );

    const hydrated = await hydrateRecords(rowsRes.rows || []);

    return res.status(200).json({
      success: true,
      total: hydrated.length,
      data: hydrated
    });
  } catch (err) {
    console.error('listRecentlyViewed error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch recently viewed items.' });
  }
}

module.exports = {
  addFavorite,
  removeFavorite,
  listFavorites,
  checkFavorite,
  trackRecentlyViewed,
  listRecentlyViewed
};
