const { query } = require('../../models/db');
const memoryCache = require('../../utils/cache');
const { performance } = require('perf_hooks');
const { resolveSocietyId } = require('../../utils/societyContext');
const { calculateHaversineDistance } = require('../../utils/geoUtils');
const { normalizeSocietyName, resolveCanonicalSocietyName } = require('../../data/jaipurSocieties');

function resolveSocietyPincode(rawPin, address = '', location = '') {
  const cleanPin = String(rawPin || '').trim();
  if (/^[1-9]\d{5}$/.test(cleanPin)) return cleanPin;
  const textMatch = `${address || ''} ${location || ''}`.match(/\b([1-9]\d{5})\b/);
  if (textMatch) return textMatch[1];
  return '201310';
}

function normalizeSocietyKey(name) {
  return resolveCanonicalSocietyName(name);
}

/**
 * A1. List Housing Societies (with Search & Filter)
 * GET /api/societies
 */
async function getAllSocieties(req, res) {
  try {
    const {
      search,
      q: qParam,
      city,
      locality,
      area,
      area_id,
      location_id,
      status,
      verified,
      verification_status,
      autocomplete,
      page,
      limit,
      pincode,
      radius_km,
      radiusKm,
      lat,
      lng,
      latitude,
      longitude
    } = req.query;
    const isAutocomplete = String(autocomplete || '').toLowerCase() === 'true' || autocomplete === '1';
    const isPaginated = page !== undefined || limit !== undefined;

    const pageNum = Math.max(1, parseInt(page || 1, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit || (isAutocomplete ? 15 : 24), 10) || 24));
    const offset = (pageNum - 1) * limitNum;

    const startTime = performance.now();

    const targetStatus = String(status || 'active').trim().toLowerCase();
    const searchKeyword = String(search || qParam || '').trim().toLowerCase();
    const targetCity = String(city || '').trim().toLowerCase();
    const targetLocality = String(locality || area || '').trim().toLowerCase();
    const targetAreaIdRaw = area_id !== undefined ? area_id : location_id;
    const targetAreaId = targetAreaIdRaw !== undefined && String(targetAreaIdRaw).trim() !== '' && !isNaN(Number(targetAreaIdRaw))
      ? Number(targetAreaIdRaw)
      : null;
    const targetVerification = String(
      verification_status || (String(verified || '').toLowerCase() === 'true' ? 'verified' : '')
    ).trim().toLowerCase();

    let sql = `
      SELECT s.society_id, 
             s.society_name, 
             COALESCE(NULLIF(TRIM(s.normalized_name), ''), LOWER(TRIM(s.society_name))) as normalized_name,
             s.location, 
             s.location_id,
             COALESCE(s.address, s.location) as address,
             COALESCE(s.city, 'Noida') as city,
             COALESCE(s.state, 'Uttar Pradesh') as state,
             COALESCE(NULLIF(TRIM(s.country), ''), 'India') as country,
             COALESCE(s.public_id, 'SOC-' || s.society_id) as public_id,
             COALESCE(NULLIF(TRIM(s.pincode), ''), '201310') as pincode,
             s.latitude,
             s.longitude,
             COALESCE(NULLIF(TRIM(s.verification_status), ''), 'verified') as verification_status,
             s.source_reference,
             s.aliases,
             COALESCE(NULLIF(TRIM(s.status), ''), 'active') as status,
             COALESCE(s.total_flats, 500) as total_flats,
             COALESCE(s.secretary_name, 'Society Secretary') as secretary_name,
             COALESCE(s.secretary_mobile, '9876543210') as secretary_mobile,
             COUNT(DISTINCT CASE WHEN v.status = 'ACTIVE' THEN v.vendor_id END) as vendor_count
      FROM societies s
      LEFT JOIN vendors v ON s.society_id = v.society_id AND v.status = 'ACTIVE'
      WHERE LOWER(COALESCE(s.status, 'active')) = ?
    `;
    const params = [targetStatus];

    if (targetCity) {
      sql += ` AND LOWER(TRIM(COALESCE(s.city, ''))) = ?`;
      params.push(targetCity);
    }

    if (targetLocality) {
      sql += ` AND (LOWER(TRIM(COALESCE(s.location, ''))) LIKE ? OR LOWER(COALESCE(s.address, '')) LIKE ?)`;
      params.push(`%${targetLocality}%`, `%${targetLocality}%`);
    }

    if (targetAreaId !== null) {
      sql += ` AND (s.location_id = ? OR LOWER(TRIM(COALESCE(s.location, ''))) = (SELECT LOWER(TRIM(l.area)) FROM locations l WHERE l.location_id = ? LIMIT 1))`;
      params.push(targetAreaId, targetAreaId);
    }

    if (targetVerification) {
      sql += ` AND LOWER(TRIM(COALESCE(s.verification_status, 'verified'))) = ?`;
      params.push(targetVerification);
    }

    if (searchKeyword) {
      const q = `%${searchKeyword}%`;
      sql += `
        AND (
          LOWER(s.society_name) LIKE ?
          OR LOWER(COALESCE(s.normalized_name, '')) LIKE ?
          OR LOWER(COALESCE(s.location, '')) LIKE ?
          OR LOWER(COALESCE(s.city, '')) LIKE ?
          OR LOWER(COALESCE(s.pincode, '')) LIKE ?
          OR LOWER(COALESCE(s.secretary_name, '')) LIKE ?
          OR LOWER(ARRAY_TO_STRING(COALESCE(s.aliases, '{}'), ' ')) LIKE ?
          OR EXISTS (
              SELECT 1 FROM vendors sv
              WHERE sv.society_id = s.society_id
                AND sv.status = 'ACTIVE'
                AND (LOWER(sv.store_name) LIKE ? OR LOWER(sv.vendor_name) LIKE ?)
          )
        )
      `;
      params.push(q, q, q, q, q, q, q, q, q);
    }
    sql += ` GROUP BY s.society_id, s.society_name, s.normalized_name, s.location, s.location_id, s.address, s.city, s.state, s.country, s.public_id, s.pincode, s.latitude, s.longitude, s.verification_status, s.source_reference, s.aliases, s.status, s.total_flats, s.secretary_name, s.secretary_mobile ORDER BY s.society_name ASC`;

    const result = await query(sql, params);

    const rawSocieties = result.rows.map(soc => ({
      society_id: Number(soc.society_id),
      society_name: String(soc.society_name || '').trim().replace(/\s+/g, ' '),
      normalized_name: String(soc.normalized_name || soc.society_name || '').trim().replace(/\s+/g, ' ').toLowerCase(),
      location: soc.location,
      location_id: soc.location_id !== undefined && soc.location_id !== null ? Number(soc.location_id) : null,
      area_id: soc.location_id !== undefined && soc.location_id !== null ? Number(soc.location_id) : null,
      locality: soc.location || '',
      address: soc.address || soc.location,
      city: soc.city || '',
      state: soc.state || '',
      country: soc.country || 'India',
      public_id: soc.public_id || `GW-${soc.society_id}`,
      pincode: resolveSocietyPincode(soc.pincode, soc.address, soc.location),
      latitude: soc.latitude !== undefined && soc.latitude !== null ? Number(soc.latitude) : null,
      longitude: soc.longitude !== undefined && soc.longitude !== null ? Number(soc.longitude) : null,
      verification_status: soc.verification_status || 'verified',
      source_reference: soc.source_reference || null,
      aliases: Array.isArray(soc.aliases) ? soc.aliases : [],
      status: soc.status || 'active',
      total_flats: Number(soc.total_flats || 0),
      image_url: soc.image_url || '',
      secretary_name: soc.secretary_name || '',
      secretary_mobile: soc.secretary_mobile || '',
      vendor_count: Number(soc.vendor_count || 0)
    }));

    // Deduplicate by primary normalized identity + verified aliases within the same city.
    // Never merge distinct societies merely because they share a pincode.
    const aliasToCanonicalKey = new Map();
    for (const soc of rawSocieties) {
      const normName = normalizeSocietyKey(soc.society_name);
      const normCity = String(soc.city || '').trim().toLowerCase();
      if (!normName) continue;
      const canonicalKey = `${normName}::${normCity}`;
      for (const alias of soc.aliases || []) {
        const normAlias = normalizeSocietyKey(alias);
        if (normAlias && normAlias !== normName) {
          const aliasKey = `${normAlias}::${normCity}`;
          if (!aliasToCanonicalKey.has(aliasKey)) {
            aliasToCanonicalKey.set(aliasKey, canonicalKey);
          }
        }
      }
    }

    const dedupedMap = new Map();
    for (const soc of rawSocieties) {
      const normName = normalizeSocietyKey(soc.society_name);
      const normCity = String(soc.city || '').trim().toLowerCase();
      if (!normName) continue;
      const rawKey = `${normName}::${normCity}`;
      const resolvedKey = aliasToCanonicalKey.get(rawKey) || rawKey;

      if (dedupedMap.has(resolvedKey)) {
        const existing = dedupedMap.get(resolvedKey);
        existing.vendor_count += soc.vendor_count;
        // Prefer verified record and lowest canonical society_id if both are verified
        if (
          soc.verification_status === 'verified' &&
          existing.verification_status !== 'verified'
        ) {
          existing.society_id = soc.society_id;
          existing.society_name = soc.society_name;
          existing.verification_status = soc.verification_status;
        }
        const mergedAliases = new Set([...(existing.aliases || []), ...(soc.aliases || [])]);
        if (normalizeSocietyKey(soc.society_name) !== normalizeSocietyKey(existing.society_name)) {
          mergedAliases.add(soc.society_name);
        }
        existing.aliases = Array.from(mergedAliases);
      } else {
        dedupedMap.set(resolvedKey, { ...soc });
      }
    }
    let societies = Array.from(dedupedMap.values());

    // Optional server-side pincode + coordinate distance filtering (?pincode=302022&radius_km=5)
    const targetPincode = String(pincode || '').trim();
    if (targetPincode) {
      const maxRadiusKm = Math.max(0.5, Number(radius_km || radiusKm || 5) || 5);
      const qLat = lat !== undefined ? lat : latitude;
      const qLng = lng !== undefined ? lng : longitude;
      let originLat = qLat !== undefined && qLat !== '' && !isNaN(Number(qLat)) ? Number(qLat) : null;
      let originLon = qLng !== undefined && qLng !== '' && !isNaN(Number(qLng)) ? Number(qLng) : null;

      if (originLat === null || originLon === null) {
        const exactWithCoords = societies.find(
          s => s.pincode === targetPincode && s.latitude !== null && s.longitude !== null
        );
        if (exactWithCoords) {
          originLat = exactWithCoords.latitude;
          originLon = exactWithCoords.longitude;
        }
      }

      const filtered = [];
      for (const soc of societies) {
        if (soc.pincode === targetPincode) {
          filtered.push({ ...soc, match_type: 'exact', distance_km: 0 });
        } else if (originLat !== null && originLon !== null && soc.latitude !== null && soc.longitude !== null) {
          const dist = calculateHaversineDistance(originLat, originLon, soc.latitude, soc.longitude);
          if (dist <= maxRadiusKm) {
            filtered.push({ ...soc, match_type: 'nearby', distance_km: dist });
          }
        } else if (/^\d{6}$/.test(targetPincode) && /^\d{6}$/.test(soc.pincode)) {
          if (Math.abs(Number(targetPincode) - Number(soc.pincode)) <= 5) {
            filtered.push({ ...soc, match_type: 'nearby_pincode', distance_km: null });
          }
        }
      }

      filtered.sort((a, b) => {
        if (a.match_type === 'exact' && b.match_type !== 'exact') return -1;
        if (a.match_type !== 'exact' && b.match_type === 'exact') return 1;
        if (a.distance_km !== null && b.distance_km !== null && a.distance_km !== b.distance_km) {
          return a.distance_km - b.distance_km;
        }
        return a.society_name.localeCompare(b.society_name);
      });

      societies = filtered;
    }

    const total_records = societies.length;
    if (isPaginated || isAutocomplete) {
      societies = societies.slice(offset, offset + limitNum);
    }

    const endTime = performance.now();
    if (searchKeyword) {
      console.log(`societies search query time: ${endTime - startTime}`);
    } else {
      console.log(`societies query time: ${endTime - startTime}`);
    }

    if (isAutocomplete) {
      return res.status(200).json({
        success: true,
        total: total_records,
        suggestions: societies.map(s => ({
          society_id: s.society_id,
          society_name: s.society_name,
          locality: s.locality,
          city: s.city,
          state: s.state,
          pincode: s.pincode
        })),
        data: societies
      });
    }

    if (isPaginated) {
      const total_pages = Math.ceil(total_records / limitNum) || 1;
      const responsePayload = {
        success: true,
        data: societies,
        meta: {
          total_records,
          total_pages,
          current_page: pageNum,
          page_size: limitNum,
          has_next: pageNum < total_pages,
          has_prev: pageNum > 1
        }
      };
      return res.status(200).json(responsePayload);
    }

    return res.status(200).json(societies);
  } catch (err) {
    console.error('Error fetching societies:', err.message || err);
    res.status(500).json({ error: 'DB query failed: Unable to fetch societies' });
  }
}

/**
 * A2. Get Society Details by ID
 * GET /api/societies/:id
 */
async function getSocietyById(req, res) {
  try {
    const { id } = req.params;
    const result = await query(`SELECT * FROM societies WHERE society_id = ?`, [id]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Society ID not found' });

    const soc = result.rows[0];

    // Blocked societies are not visible to users
    if (soc.status && soc.status !== 'active') {
      return res.status(404).json({ error: 'Society not found' });
    }

    res.status(200).json({
      society_id: Number(soc.society_id),
      society_name: soc.society_name,
      location: soc.location,
      address: soc.address || soc.location,
      city: soc.city || '',
      state: soc.state || '',
      pincode: soc.pincode || '',
      secretary_name: soc.secretary_name || soc.rwa_name || '',
      secretary_mobile: soc.secretary_mobile || soc.rwa_phone || ''
    });
  } catch (err) {
    console.error('Error fetching society details:', err);
    res.status(500).json({ error: 'DB query failed' });
  }
}

/**
 * A3. Request / Onboard Unlisted Society
 * POST /api/societies
 * Required Fields: society_name, location, secretary_name, secretary_mobile
 */
async function createSociety(req, res) {
  try {
    const body = req.body || {};
    const society_name = String(body.society_name || body.societyName || body.name || '').trim().replace(/\s+/g, ' ');
    const location = String(body.location || body.address || '').trim();
    const secretary_name = String(body.secretary_name || body.secretaryName || body.rwa_name || body.rwaName || '').trim();
    const secretary_mobile = String(body.secretary_mobile || body.secretaryMobile || body.secretary_phone || body.secretaryPhone || body.rwa_phone || body.rwaPhone || body.mobile || body.phone || '').trim();
    const city = String(body.city || 'Noida').trim();
    const state = String(body.state || 'Uttar Pradesh').trim();
    const address = String(body.address || location || `${society_name}, ${city}`).trim();
    const pincode = String(body.pincode || '201310').trim();

    if (!society_name || !location || !secretary_name || !secretary_mobile) {
      return res.status(400).json({
        error: 'Society name, location, secretary name, and secretary mobile number are required'
      });
    }

    const existing = await query(
      `SELECT society_id FROM societies
       WHERE (LOWER(TRIM(society_name)) = LOWER(TRIM(?)) OR LOWER(TRIM(COALESCE(normalized_name, ''))) = LOWER(TRIM(?)))
         AND (
           LOWER(TRIM(COALESCE(city, ''))) = LOWER(TRIM(?))
           OR (TRIM(COALESCE(pincode, '')) != '' AND TRIM(COALESCE(pincode, '')) = TRIM(?))
         )`,
      [society_name, normalizeSocietyKey(society_name), city, pincode]
    );

    if (existing.rows && existing.rows.length > 0) {
      return res.status(409).json({
        success: false,
        error: `A society named "${society_name}" already exists in this city/pincode.`
      });
    }

    const normalized_name = society_name.toLowerCase();
    const result = await query(
      `INSERT INTO societies (society_name, normalized_name, location, address, city, state, country, pincode, secretary_name, secretary_mobile, verification_status) 
       VALUES (?, ?, ?, ?, ?, ?, 'India', ?, ?, ?, 'pending') RETURNING *`,
      [society_name, normalized_name, location, address, city, state, pincode, secretary_name, secretary_mobile]
    );
    memoryCache.clear();

    const newId = Number(result.insertId || result.rows[0]?.society_id);

    res.status(201).json({
      message: 'Society onboarded successfully',
      society_id: newId,
      society: {
        society_id: newId,
        society_name,
        location,
        address,
        city,
        state,
        pincode,
        secretary_name,
        secretary_mobile
      }
    });
  } catch (err) {
    if (err && err.code === '23505') {
      return res.status(409).json({
        success: false,
        error: 'A society with this name already exists in this city/pincode.'
      });
    }
    console.error('Error creating society:', err);
    res.status(500).json({ error: 'Failed to create society' });
  }
}

/**
 * C1. Fetch Approved Vendors for a Housing Society
 * GET /api/societies/:id/vendors
 */
async function getSocietyVendors(req, res) {
  try {
    const { id } = req.params;
    const { search, page, limit } = req.query;
    const isPaginated = page !== undefined || limit !== undefined;

    const pageNum = parseInt(page || 1, 10);
    const limitNum = parseInt(limit || 24, 10);
    const offset = (pageNum - 1) * limitNum;

    const startTime = performance.now();
    const targetSocId = await resolveSocietyId(req);

    // Strict society isolation: Missing or invalid society context returns empty list, never leaks other societies
    if (!targetSocId) {
      if (isPaginated) {
        return res.status(200).json({
          success: true,
          data: [],
          meta: {
            total_records: 0,
            total_pages: 1,
            current_page: pageNum,
            page_size: limitNum,
            has_next: false,
            has_prev: false
          }
        });
      }
      return res.status(200).json([]);
    }

    let sql = `
      SELECT v.*, s.society_name
      FROM vendors v
      LEFT JOIN societies s ON v.society_id = s.society_id
      WHERE UPPER(v.status) = 'ACTIVE' AND v.society_id = ?
    `;
    const params = [targetSocId];

    if (search) {
      sql += ` AND (LOWER(v.store_name) LIKE ? OR LOWER(v.vendor_name) LIKE ? OR LOWER(v.description) LIKE ? OR LOWER(s.society_name) LIKE ? OR LOWER(v.category) LIKE ?)`;
      const q = `%${search.toLowerCase()}%`;
      params.push(q, q, q, q, q);
    }

    const countSql = `SELECT COUNT(*) as total FROM (${sql}) sub`;
    const countRes = await query(countSql, params);
    const total_records = parseInt(countRes.rows[0]?.total || 0, 10);

    sql += ` ORDER BY v.vendor_id ASC`;

    if (isPaginated) {
      sql += ` LIMIT ${limitNum} OFFSET ${offset}`;
    }

    const result = await query(sql, params);

    const endTime = performance.now();
    if (search) {
      console.log(`vendors search query time: ${endTime - startTime}`);
      console.log(`shop search query time: ${endTime - startTime}`);
    } else {
      console.log(`vendors query time: ${endTime - startTime}`);
    }

    const vendors = result.rows.map(v => ({
      vendor_id: Number(v.vendor_id),
      id: Number(v.vendor_id),
      store_name: v.store_name,
      vendor_name: v.vendor_name || v.owner_name || '',
      owner_name: v.owner_name || v.vendor_name || '',
      email: v.email || '',
      phone_number: v.phone_number || '',
      phone: v.phone_number || '',
      gst_number: v.gst_number || v.gstin || '',
      opening_time: v.opening_time || '',
      closing_time: v.closing_time || '',
      logo: v.logo || v.avatar_url || '',
      description: v.description || '',
      category: v.category || '',
      society_id: v.society_id ? Number(v.society_id) : null,
      society_name: v.society_name || v.area || '',
      status: v.status || 'ACTIVE'
    }));

    if (isPaginated) {
      const total_pages = Math.ceil(total_records / limitNum) || 1;
      return res.status(200).json({
        success: true,
        data: vendors,
        meta: {
          total_records,
          total_pages,
          current_page: pageNum,
          page_size: limitNum,
          has_next: pageNum < total_pages,
          has_prev: pageNum > 1
        }
      });
    }

    return res.status(200).json(vendors);
  } catch (err) {
    console.error('Error fetching vendors for society:', err);
    res.status(500).json({ error: 'Failed to fetch vendors for society' });
  }
}

/**
 * Approve or update status for a society
 * POST/PUT /api/societies/:societyId/approve or /status
 */
async function approveSociety(req, res) {
  try {
    const societyId = req.params.societyId || req.params.id;
    const status = req.body.status || 'active';

    const existing = await query(`SELECT * FROM societies WHERE society_id = ?`, [societyId]);
    if (!existing.rows || existing.rows.length === 0) {
      return res.status(404).json({ error: 'Society not found' });
    }

    await query(`UPDATE societies SET status = ? WHERE society_id = ?`, [status.toLowerCase(), societyId]);

    // Clear cache so block/unblock is reflected immediately to users
    memoryCache.clear();

    res.status(200).json({
      message: 'Society approved successfully',
      society_id: Number(societyId),
      status: status.toLowerCase()
    });
  } catch (err) {
    console.error('Error approving society:', err);
    res.status(500).json({ error: 'Failed to approve society' });
  }
}

module.exports = {
  getAllSocieties,
  getSocietyById,
  createSociety,
  getSocietyVendors,
  approveSociety
};
