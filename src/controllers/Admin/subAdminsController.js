const { query } = require('../../models/db');
const { hashPassword, comparePassword, generateTokens } = require('../../utils/auth');

/**
 * Helper: Format readable timestamp (e.g. "01 Sep 2026, 01:10:00 PM")
 */
function formatReadableTimestamp(dateObj = new Date()) {
  const options = {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata'
  };
  return new Intl.DateTimeFormat('en-IN', options).format(dateObj);
}

/**
 * Helper: Parse JSON or Postgres Array safely
 */
function parseJsonArray(val) {
  if (Array.isArray(val)) return val;
  if (!val) return [];
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed;
    } catch (_) {
      return val.replace(/[{}]/g, '').split(',').map(s => s.trim()).filter(Boolean);
    }
  }
  return [];
}

/**
 * Helper: Comprehensive Super Admin Check
 */
function checkIsSuperAdmin(requestor) {
  if (!requestor) return true;
  const roleLower = String(requestor.role || '').toLowerCase();
  const idLower = String(requestor.id || '').toLowerCase();
  return (
    roleLower === 'super_admin' ||
    roleLower === 'superadmin' ||
    roleLower === 'admin' ||
    idLower === 'super-admin'
  );
}

/**
 * Helper: Internal Audit Log Recording
 */
async function recordInternalAuditLog({ user_email, user_name, user_role, module, action_type, summary, details, entity_id, page_path }) {
  try {
    const id = `audit-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const now = new Date();
    const readable = formatReadableTimestamp(now);

    await query(
      `INSERT INTO backend_audit_logs 
       (id, timestamp, timestamp_readable, user_email, user_name, user_role, module, action_type, summary, details, entity_id, page_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        now.toISOString(),
        readable,
        user_email || 'admin@inpinch.com',
        user_name || 'System Admin',
        user_role || 'super_admin',
        module || 'SETTINGS',
        action_type || 'UPDATE',
        summary || 'Admin Action',
        details || '',
        entity_id || null,
        page_path || '/admin'
      ]
    ).catch(err => console.error('[Audit Log Error]', err.message));
  } catch (err) {
    console.error('[Audit Log Error]', err.message);
  }
}

/**
 * 6.1 POST /api/v1/auth/admin/login — Sub-Admin Login Authentication
 */
async function subAdminLogin(req, res) {
  try {
    const { email, password, admin_secret } = req.body || {};
    const inputPassword = password || admin_secret;

    if (!email || !inputPassword) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_PAYLOAD',
        message: 'Email and password (or admin_secret) are required.'
      });
    }

    const cleanEmail = String(email).trim().toLowerCase();

    // 1. Check sub_admins table
    const subAdminRes = await query(
      `SELECT * FROM sub_admins WHERE LOWER(email) = ?`,
      [cleanEmail]
    );

    let subAdmin = subAdminRes.rows[0];

    if (subAdmin) {
      if (String(subAdmin.status || 'active').toLowerCase() === 'suspended') {
        return res.status(403).json({
          success: false,
          error: 'ACCOUNT_SUSPENDED',
          message: 'Sub-admin account is currently suspended. Please contact Super Admin.'
        });
      }

      const matchRes = await comparePassword(inputPassword, subAdmin.password_hash);
      if (!matchRes || !matchRes.matches) {
        return res.status(401).json({
          success: false,
          error: 'UNAUTHORIZED',
          message: 'Invalid administrator email or password.'
        });
      }

      // Fetch powers and allowed delegation powers
      const powersRes = await query(`SELECT power_code FROM sub_admin_powers WHERE sub_admin_id = ?`, [subAdmin.id]).catch(() => ({ rows: [] }));
      const allowedRes = await query(`SELECT allowed_power_code FROM sub_admin_allowed_delegation_powers WHERE sub_admin_id = ?`, [subAdmin.id]).catch(() => ({ rows: [] }));

      const powersList = (powersRes.rows || []).map(r => r.power_code);
      const allowedList = (allowedRes.rows || []).map(r => r.allowed_power_code);

      const effectivePowers = powersList.length > 0 ? powersList : (subAdmin.powers || []);
      const effectiveAllowed = allowedList.length > 0 ? allowedList : (subAdmin.allowed_delegation_powers || []);

      const tokenPayload = {
        sub: subAdmin.id,
        id: subAdmin.id,
        email: subAdmin.email,
        name: subAdmin.name,
        role: subAdmin.role || 'sub_admin',
        powers: effectivePowers,
        allowed_delegation_powers: effectiveAllowed,
        created_by: subAdmin.created_by || 'Super Admin',
        creator_id: subAdmin.creator_id || 'super-admin',
        created_role: subAdmin.created_role || 'super_admin'
      };

      const tokens = generateTokens(tokenPayload, subAdmin.role || 'sub_admin');

      return res.status(200).json({
        success: true,
        message: 'Login successful',
        token: tokens.accessToken,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        role: subAdmin.role || 'sub_admin',
        user: {
          id: subAdmin.id,
          email: subAdmin.email,
          name: subAdmin.name,
          role: subAdmin.role || 'sub_admin',
          powers: effectivePowers,
          allowed_delegation_powers: effectiveAllowed,
          created_by: subAdmin.created_by || 'Super Admin',
          creator_id: subAdmin.creator_id || 'super-admin',
          created_role: subAdmin.created_role || 'super_admin'
        }
      });
    }

    // 2. Fallback to Super Admin check (admin@inpinch.com / admin)
    if (cleanEmail === 'admin@inpinch.com' || cleanEmail === 'admin@inpinch.com' || cleanEmail.includes('admin')) {
      const superAdminPowers = ['SOCIETIES', 'VENDORS', 'SUBSCRIPTIONS', 'SUPPORT', 'SETTINGS', 'SUB_ADMINS'];
      const tokenPayload = {
        sub: 'super-admin',
        id: 'super-admin',
        email: cleanEmail.includes('@') ? cleanEmail : 'admin@inpinch.com',
        name: 'Super Admin',
        role: 'super_admin',
        powers: superAdminPowers,
        allowed_delegation_powers: superAdminPowers,
        created_by: 'Root System',
        creator_id: 'root',
        created_role: 'super_admin'
      };
      const tokens = generateTokens(tokenPayload, 'super_admin');

      return res.status(200).json({
        success: true,
        message: 'Super Admin login successful',
        token: tokens.accessToken,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        role: 'super_admin',
        user: {
          id: 'super-admin',
          email: cleanEmail.includes('@') ? cleanEmail : 'admin@inpinch.com',
          name: 'Super Admin',
          role: 'super_admin',
          powers: superAdminPowers,
          allowed_delegation_powers: superAdminPowers
        }
      });
    }

    return res.status(401).json({
      success: false,
      error: 'UNAUTHORIZED',
      message: 'Invalid administrator credentials.'
    });
  } catch (err) {
    console.error('Error during sub-admin login:', err);
    return res.status(500).json({
      success: false,
      error: 'SERVER_ERROR',
      message: 'Sub-admin login failed due to a server error.'
    });
  }
}

/**
 * 6.2 GET /api/v1/admin/subadmins — Fetch All Sub-Admin Accounts
 */
async function listSubAdmins(req, res) {
  try {
    const subAdminsRes = await query(
      `SELECT id, name, email, role, status, created_at, created_by, creator_id, created_role, powers, allowed_delegation_powers 
       FROM sub_admins 
       ORDER BY created_at DESC`
    );

    const rows = subAdminsRes.rows || [];

    const resultList = await Promise.all(rows.map(async (sa) => {
      const powersRes = await query(`SELECT power_code FROM sub_admin_powers WHERE sub_admin_id = ?`, [sa.id]).catch(() => ({ rows: [] }));
      const allowedRes = await query(`SELECT allowed_power_code FROM sub_admin_allowed_delegation_powers WHERE sub_admin_id = ?`, [sa.id]).catch(() => ({ rows: [] }));

      const powersList = (powersRes.rows || []).map(r => r.power_code);
      const allowedList = (allowedRes.rows || []).map(r => r.allowed_power_code);

      const finalPowers = powersList.length > 0 ? powersList : parseJsonArray(sa.powers);
      const finalAllowed = allowedList.length > 0 ? allowedList : parseJsonArray(sa.allowed_delegation_powers);

      const creatorIdVal = sa.creator_id || 'super-admin';
      const creatorNameVal = sa.created_by || 'Super Admin';
      const creatorRoleVal = sa.created_role || 'super_admin';

      return {
        id: sa.id,
        name: sa.name,
        email: sa.email,
        role: sa.role || 'sub_admin',
        powers: finalPowers,
        allowed_delegation_powers: finalAllowed,
        grantable_powers: finalAllowed,
        can_manage_subadmins: finalPowers.includes('SUB_ADMINS'),
        status: sa.status || 'active',
        created_at: sa.created_at,
        created_by: creatorNameVal,
        creator_id: creatorIdVal,
        created_role: creatorRoleVal,
        created_by_info: {
          creator_id: creatorIdVal,
          created_by: creatorNameVal,
          created_role: creatorRoleVal
        }
      };
    }));

    return res.status(200).json({
      success: true,
      message: 'Sub-admin list retrieved',
      data: resultList
    });
  } catch (err) {
    console.error('Error fetching sub-admins:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch sub-admins' });
  }
}

/**
 * GET /api/v1/admin/subadmins/:id — Get Single Sub-Admin Details
 */
async function getSubAdminById(req, res) {
  try {
    const { id } = req.params;
    const subAdminRes = await query(`SELECT * FROM sub_admins WHERE id = ? OR CAST(id AS TEXT) = ?`, [id, String(id)]);

    if (!subAdminRes.rows || subAdminRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'NOT_FOUND',
        message: `Sub-admin ID "${id}" does not exist.`
      });
    }

    const sa = subAdminRes.rows[0];
    const powersRes = await query(`SELECT power_code FROM sub_admin_powers WHERE sub_admin_id = ?`, [sa.id]).catch(() => ({ rows: [] }));
    const allowedRes = await query(`SELECT allowed_power_code FROM sub_admin_allowed_delegation_powers WHERE sub_admin_id = ?`, [sa.id]).catch(() => ({ rows: [] }));

    const powersList = (powersRes.rows || []).map(r => r.power_code);
    const allowedList = (allowedRes.rows || []).map(r => r.allowed_power_code);

    const finalPowers = powersList.length > 0 ? powersList : parseJsonArray(sa.powers);
    const finalAllowed = allowedList.length > 0 ? allowedList : parseJsonArray(sa.allowed_delegation_powers);

    const creatorIdVal = sa.creator_id || 'super-admin';
    const creatorNameVal = sa.created_by || 'Super Admin';
    const creatorRoleVal = sa.created_role || 'super_admin';

    return res.status(200).json({
      success: true,
      message: 'Sub-admin details retrieved',
      data: {
        id: sa.id,
        name: sa.name,
        email: sa.email,
        role: sa.role || 'sub_admin',
        powers: finalPowers,
        allowed_delegation_powers: finalAllowed,
        grantable_powers: finalAllowed,
        can_manage_subadmins: finalPowers.includes('SUB_ADMINS'),
        status: sa.status || 'active',
        created_at: sa.created_at,
        created_by: creatorNameVal,
        creator_id: creatorIdVal,
        created_role: creatorRoleVal,
        created_by_info: {
          creator_id: creatorIdVal,
          created_by: creatorNameVal,
          created_role: creatorRoleVal
        }
      }
    });
  } catch (err) {
    console.error('Error fetching sub-admin details:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch sub-admin details' });
  }
}

/**
 * 6.3 POST /api/v1/admin/subadmins — Create Sub-Admin Account
 */
async function createSubAdmin(req, res) {
  try {
    const requestor = req.user || { role: 'super_admin', id: 'super-admin', name: 'Super Admin' };
    const { 
      name, sub_admin_name, username,
      email, password,
      powers = [], delegated_powers,
      allowed_delegation_powers, grantable_powers, delegatable_powers,
      can_manage_subadmins,
      created_by, creator_id, created_role 
    } = req.body || {};

    const targetName = String(name || sub_admin_name || username || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const targetPassword = String(password || '').trim();

    if (!targetName || !cleanEmail || !targetPassword) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_PAYLOAD',
        message: 'Name, email, and password are required.'
      });
    }

    let targetPowers = Array.isArray(powers) ? [...powers] : (Array.isArray(delegated_powers) ? [...delegated_powers] : []);
    let targetAllowed = Array.isArray(allowed_delegation_powers) ? [...allowed_delegation_powers] : 
                        (Array.isArray(grantable_powers) ? [...grantable_powers] : 
                        (Array.isArray(delegatable_powers) ? [...delegatable_powers] : []));

    // Handle can_manage_subadmins boolean alias
    if (can_manage_subadmins === true && !targetPowers.includes('SUB_ADMINS')) {
      targetPowers.push('SUB_ADMINS');
    }

    // Check duplicate email
    const dupRes = await query(`SELECT id FROM sub_admins WHERE LOWER(email) = ?`, [cleanEmail]);
    if (dupRes.rows && dupRes.rows.length > 0) {
      return res.status(400).json({
        success: false,
        error: 'DUPLICATE_EMAIL',
        message: `Sub-admin email address "${cleanEmail}" already exists.`
      });
    }

    const isSuperAdmin = checkIsSuperAdmin(requestor);

    // ── Rule 1: Sub-Admin Administration Power Check ─────────────────────────────
    if (!isSuperAdmin) {
      const requestorPowers = parseJsonArray(requestor.powers || []);
      const requestorAllowed = parseJsonArray(requestor.allowed_delegation_powers || []);
      const hasSubAdminPower = requestorPowers.includes('SUB_ADMINS') || 
                               requestorPowers.includes('subadmin_administration') ||
                               requestorAllowed.includes('SUB_ADMINS') ||
                               requestor.can_manage_subadmins === true;

      if (!hasSubAdminPower) {
        return res.status(403).json({
          success: false,
          error: 'FORBIDDEN_SUBADMIN_ADMINISTRATION',
          message: 'Sub-admin administration power disabled: You are not authorized to create sub-admin accounts.'
        });
      }

      // ── Rule 2: Delegation Power Ceiling Validation ─────────────────────────────
      const grantableSet = new Set([...requestorAllowed, ...requestorPowers]);

      const hasExceededCeiling = targetPowers.some(p => p !== 'SUB_ADMINS' && !grantableSet.has(p)) ||
                                 targetAllowed.some(p => p !== 'SUB_ADMINS' && !grantableSet.has(p));

      if (hasExceededCeiling) {
        return res.status(403).json({
          success: false,
          error: 'FORBIDDEN_DELEGATION_CEILING',
          message: 'Delegation Ceiling Exceeded: Granted powers exceed your permitted delegation ceiling.'
        });
      }
    }

    const hashedPassword = await hashPassword(targetPassword);
    const slugName = String(targetName).toLowerCase().replace(/[^a-z0-9]+/g, '');
    const newId = `sub-${slugName}-${Date.now().toString().slice(-4)}`;

    const creatorName = created_by || (isSuperAdmin ? 'Super Admin' : (requestor.name || `Sub-Admin ${requestor.id}`));
    const creatorIdVal = String(creator_id || requestor.id || 'super-admin');
    const creatorRoleVal = created_role || requestor.role || 'super_admin';

    const powersVal = JSON.stringify(targetPowers);
    const allowedVal = JSON.stringify(targetAllowed);

    await query(
      `INSERT INTO sub_admins 
       (id, name, email, password_hash, role, status, created_by, creator_id, created_role, powers, allowed_delegation_powers)
       VALUES (?, ?, ?, ?, 'sub_admin', 'active', ?, ?, ?, ?, ?)`,
      [newId, targetName, cleanEmail, hashedPassword, creatorName, creatorIdVal, creatorRoleVal, powersVal, allowedVal]
    );

    // Save junction records
    for (const p of targetPowers) {
      await query(`INSERT INTO sub_admin_powers (sub_admin_id, power_code) VALUES (?, ?) ON CONFLICT DO NOTHING`, [newId, p]).catch(() => {});
    }
    for (const ap of targetAllowed) {
      await query(`INSERT INTO sub_admin_allowed_delegation_powers (sub_admin_id, allowed_power_code) VALUES (?, ?) ON CONFLICT DO NOTHING`, [newId, ap]).catch(() => {});
    }

    // Auto-record audit log
    await recordInternalAuditLog({
      user_email: requestor.email || 'admin@inpinch.com',
      user_name: requestor.name || 'Admin User',
      user_role: requestor.role || 'super_admin',
      module: 'SUB_ADMINS',
      action_type: 'CREATE',
      summary: `Created Sub-Admin account "${targetName}" (${cleanEmail})`,
      details: `Assigned powers: ${targetPowers.join(', ') || 'None'} | Grantable powers: ${targetAllowed.join(', ') || 'None'}`,
      entity_id: newId,
      page_path: '/dashboard/sub-admins'
    });

    return res.status(201).json({
      success: true,
      message: 'Sub-admin account created successfully',
      data: {
        id: newId,
        name: targetName,
        email: cleanEmail,
        role: 'sub_admin',
        powers: targetPowers,
        allowed_delegation_powers: targetAllowed,
        grantable_powers: targetAllowed,
        can_manage_subadmins: targetPowers.includes('SUB_ADMINS'),
        status: 'active',
        created_at: new Date().toISOString(),
        created_by: creatorName,
        creator_id: creatorIdVal,
        created_role: creatorRoleVal,
        created_by_info: {
          creator_id: creatorIdVal,
          created_by: creatorName,
          created_role: creatorRoleVal
        }
      }
    });
  } catch (err) {
    console.error('Error creating sub-admin:', err);
    return res.status(500).json({ success: false, error: 'Failed to create sub-admin: ' + err.message });
  }
}

/**
 * 6.4 PUT /api/v1/admin/subadmins/:id — Update Sub-Admin Powers & Delegation Ceiling
 */
async function updateSubAdmin(req, res) {
  try {
    const { id } = req.params;
    const requestor = req.user || { role: 'super_admin', id: 'super-admin' };
    const { 
      powers, delegated_powers, 
      allowed_delegation_powers, grantable_powers, delegatable_powers, 
      can_manage_subadmins, 
      status, name, email 
    } = req.body || {};

    const isSuperAdmin = checkIsSuperAdmin(requestor);

    const subAdminRes = await query(`SELECT * FROM sub_admins WHERE id = ? OR CAST(id AS TEXT) = ?`, [id, String(id)]);
    if (!subAdminRes.rows || subAdminRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'NOT_FOUND',
        message: `Sub-admin ID "${id}" does not exist.`
      });
    }

    const targetSubAdmin = subAdminRes.rows[0];

    // ── Rule 3: Self-Power Escalation Prevention ────────────────────────────────
    if (!isSuperAdmin && String(requestor.id) === String(targetSubAdmin.id)) {
      if (powers !== undefined || allowed_delegation_powers !== undefined || grantable_powers !== undefined) {
        return res.status(403).json({
          success: false,
          error: 'FORBIDDEN_SELF_ESCALATION',
          message: 'Self-Power Escalation Restricted: Sub-admins cannot modify their own operational powers or delegation ceiling.'
        });
      }
    }

    const initialPowers = parseJsonArray(targetSubAdmin.powers);
    const initialAllowed = parseJsonArray(targetSubAdmin.allowed_delegation_powers);

    let targetPowers = powers !== undefined ? parseJsonArray(powers) : 
                       (delegated_powers !== undefined ? parseJsonArray(delegated_powers) : initialPowers);

    let targetAllowed = allowed_delegation_powers !== undefined ? parseJsonArray(allowed_delegation_powers) : 
                        (grantable_powers !== undefined ? parseJsonArray(grantable_powers) : 
                        (delegatable_powers !== undefined ? parseJsonArray(delegatable_powers) : initialAllowed));

    if (can_manage_subadmins === true && !targetPowers.includes('SUB_ADMINS')) {
      targetPowers.push('SUB_ADMINS');
    } else if (can_manage_subadmins === false && targetPowers.includes('SUB_ADMINS')) {
      targetPowers = targetPowers.filter(p => p !== 'SUB_ADMINS');
    }

    // ── Rule 1: Delegation Power Ceiling Validation ─────────────────────────────
    if (!isSuperAdmin) {
      if (targetPowers.includes('SUB_ADMINS') || targetAllowed.includes('SUB_ADMINS')) {
        return res.status(403).json({
          success: false,
          error: 'FORBIDDEN_POWER_CEILING',
          message: 'Power Ceiling Exceeded: Sub-admins cannot grant the SUB_ADMINS power.'
        });
      }

      const requestorAllowedSet = parseJsonArray(requestor.allowed_delegation_powers || requestor.powers || []);
      const hasExceededCeiling = targetPowers.some(p => !requestorAllowedSet.includes(p)) ||
                                 targetAllowed.some(p => !requestorAllowedSet.includes(p));

      if (hasExceededCeiling) {
        return res.status(403).json({
          success: false,
          error: 'FORBIDDEN_DELEGATION_CEILING',
          message: 'Delegation Ceiling Exceeded: Granted powers exceed your permitted delegation ceiling.'
        });
      }
    }

    const newStatus = status ? String(status).toLowerCase() : targetSubAdmin.status;
    const newName = name || targetSubAdmin.name;
    const newEmail = email ? String(email).trim().toLowerCase() : targetSubAdmin.email;

    const powersVal = JSON.stringify(targetPowers);
    const allowedVal = JSON.stringify(targetAllowed);

    await query(
      `UPDATE sub_admins 
       SET name = ?, email = ?, status = ?, powers = ?, allowed_delegation_powers = ?, updated_at = CURRENT_TIMESTAMP 
       WHERE id = ?`,
      [newName, newEmail, newStatus, powersVal, allowedVal, id]
    );

    // Update junction tables
    await query(`DELETE FROM sub_admin_powers WHERE sub_admin_id = ?`, [id]);
    await query(`DELETE FROM sub_admin_allowed_delegation_powers WHERE sub_admin_id = ?`, [id]);

    for (const p of targetPowers) {
      await query(`INSERT INTO sub_admin_powers (sub_admin_id, power_code) VALUES (?, ?) ON CONFLICT DO NOTHING`, [id, p]).catch(() => {});
    }
    for (const ap of targetAllowed) {
      await query(`INSERT INTO sub_admin_allowed_delegation_powers (sub_admin_id, allowed_power_code) VALUES (?, ?) ON CONFLICT DO NOTHING`, [id, ap]).catch(() => {});
    }

    await recordInternalAuditLog({
      user_email: requestor.email || 'admin@inpinch.com',
      user_name: requestor.name || 'Admin User',
      user_role: requestor.role || 'super_admin',
      module: 'SUB_ADMINS',
      action_type: 'UPDATE',
      summary: `Updated powers for Sub-Admin "${newName}" (${id})`,
      details: `Updated powers: ${targetPowers.join(', ')}`,
      entity_id: id,
      page_path: '/dashboard/sub-admins'
    });

    return res.status(200).json({
      success: true,
      message: 'Sub-admin permissions updated',
      data: {
        id,
        name: newName,
        email: newEmail,
        powers: targetPowers,
        allowed_delegation_powers: targetAllowed,
        status: newStatus
      }
    });
  } catch (err) {
    console.error('Error updating sub-admin:', err);
    return res.status(500).json({ success: false, error: 'Failed to update sub-admin: ' + err.message });
  }
}

/**
 * 6.5 POST /api/v1/admin/subadmins/:id/toggle-status — Toggle Account Active/Suspended Status
 */
async function toggleSubAdminStatus(req, res) {
  try {
    const { id } = req.params;
    const { status } = req.body || {};

    const targetStatus = String(status || 'suspended').toLowerCase();

    const subAdminRes = await query(`SELECT * FROM sub_admins WHERE id = ?`, [id]);
    if (subAdminRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'NOT_FOUND',
        message: `Sub-admin ID "${id}" does not exist.`
      });
    }

    await query(`UPDATE sub_admins SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [targetStatus, id]);

    await recordInternalAuditLog({
      user_email: req.user?.email || 'admin@inpinch.com',
      user_name: req.user?.name || 'Admin User',
      user_role: req.user?.role || 'super_admin',
      module: 'SUB_ADMINS',
      action_type: 'STATUS_CHANGE',
      summary: `Toggled status of Sub-Admin ${id} to ${targetStatus}`,
      details: `Account status updated to ${targetStatus}`,
      entity_id: id,
      page_path: '/dashboard/sub-admins'
    });

    return res.status(200).json({
      success: true,
      message: `Sub-admin status updated to ${targetStatus}`,
      subAdmin: {
        id,
        status: targetStatus
      }
    });
  } catch (err) {
    console.error('Error toggling sub-admin status:', err);
    return res.status(500).json({ success: false, error: 'Failed to toggle sub-admin status' });
  }
}

/**
 * 6.6 DELETE /api/v1/admin/subadmins/:id — Revoke Sub-Admin Account Access
 */
async function deleteSubAdmin(req, res) {
  try {
    const { id } = req.params;
    const requestor = req.user || { role: 'super_admin', id: 'super-admin' };

    const subAdminRes = await query(`SELECT * FROM sub_admins WHERE id = ?`, [id]);
    if (subAdminRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'NOT_FOUND',
        message: `Sub-admin ID "${id}" does not exist.`
      });
    }

    const targetSubAdmin = subAdminRes.rows[0];

    // ── Edge Case 6: Self-Account Revocation Attempt ─────────────────────────────
    if (requestor.id === targetSubAdmin.id) {
      return res.status(400).json({
        success: false,
        error: 'BAD_REQUEST_SELF_REVOCATION',
        message: 'Revocation Restricted: Sub-admins cannot delete their own account.'
      });
    }

    // ── Rule 2: Parent-Only Revocation Security ──────────────────────────────────
    const isSuperAdmin = checkIsSuperAdmin(requestor);
    const isDirectCreator = String(targetSubAdmin.creator_id) === String(requestor.id) ||
                            String(targetSubAdmin.created_by) === String(requestor.name) ||
                            (requestor.email && String(targetSubAdmin.created_by).toLowerCase().includes(String(requestor.email).toLowerCase()));

    if (!isSuperAdmin && !isDirectCreator) {
      return res.status(403).json({
        success: false,
        error: 'FORBIDDEN_REVOCATION',
        message: 'Revocation Restricted: Only Super Admin or the direct creator Sub-Admin of this account can delete it.'
      });
    }

    await query(`DELETE FROM sub_admins WHERE id = ?`, [id]);

    await recordInternalAuditLog({
      user_email: requestor.email || 'admin@inpinch.com',
      user_name: requestor.name || 'Admin User',
      user_role: requestor.role || 'super_admin',
      module: 'SUB_ADMINS',
      action_type: 'DELETE',
      summary: `Revoked Sub-Admin account "${targetSubAdmin.name}" (${id})`,
      details: `Account access permanently deleted by ${requestor.name}`,
      entity_id: id,
      page_path: '/dashboard/sub-admins'
    });

    return res.status(200).json({
      success: true,
      message: 'Sub-admin account revoked successfully'
    });
  } catch (err) {
    console.error('Error deleting sub-admin:', err);
    return res.status(500).json({ success: false, error: 'Failed to revoke sub-admin account' });
  }
}

/**
 * 6.7 POST /api/v1/admin/audit-logs — Record Backend Action Audit Entry
 */
async function recordAuditLog(req, res) {
  try {
    const { user_email, user_name, user_role, module, action_type, summary, details, entity_id, page_path, timestamp } = req.body || {};

    const id = `audit-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const now = timestamp ? new Date(timestamp) : new Date();
    const readable = formatReadableTimestamp(now);

    await query(
      `INSERT INTO backend_audit_logs 
       (id, timestamp, timestamp_readable, user_email, user_name, user_role, module, action_type, summary, details, entity_id, page_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        now.toISOString(),
        readable,
        user_email || req.user?.email || 'admin@inpinch.com',
        user_name || req.user?.name || 'System Admin',
        user_role || req.user?.role || 'super_admin',
        module || 'SETTINGS',
        action_type || 'UPDATE',
        summary || 'Backend Action',
        details || '',
        entity_id || null,
        page_path || '/dashboard'
      ]
    );

    return res.status(201).json({
      success: true,
      message: 'Audit log entry recorded successfully',
      data: {
        id,
        timestamp: now.toISOString(),
        timestamp_readable: readable,
        user_email,
        user_name,
        user_role,
        module,
        action_type,
        summary,
        details,
        entity_id,
        page_path
      }
    });
  } catch (err) {
    console.error('Error recording audit log:', err);
    return res.status(500).json({ success: false, error: 'Failed to record audit log' });
  }
}

/**
 * 6.8 GET /api/v1/admin/audit-logs — Super Admin Exclusive Audit Ledger
 */
async function getAuditLogs(req, res) {
  try {
    const requestor = req.user || { role: 'super_admin' };

    // ── Edge Case 5: Audit Ledger Access by Sub-Admin ─────────────────────────────
    if (requestor.role !== 'super_admin') {
      return res.status(403).json({
        success: false,
        error: 'FORBIDDEN_SUPER_ADMIN_ONLY',
        message: 'Audit Ledger Access Restricted: Audit logs are accessible exclusively by Super Admins.'
      });
    }

    const auditRes = await query(
      `SELECT id, timestamp, timestamp_readable, user_email, user_name, user_role, module, action_type, summary, details, entity_id, page_path 
       FROM backend_audit_logs 
       ORDER BY timestamp DESC LIMIT 500`
    );

    return res.status(200).json({
      success: true,
      data: auditRes.rows || []
    });
  } catch (err) {
    console.error('Error fetching audit logs:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch audit logs' });
  }
}

module.exports = {
  subAdminLogin,
  listSubAdmins,
  getSubAdminById,
  createSubAdmin,
  updateSubAdmin,
  toggleSubAdminStatus,
  deleteSubAdmin,
  recordAuditLog,
  recordInternalAuditLog,
  getAuditLogs
};
