const { Pool, types } = require('pg');
const path = require('path');
const fs = require('fs');

// Ensure PostgreSQL NUMERIC/DECIMAL types (OID 1700) parse as JS floats
types.setTypeParser(1700, parseFloat);

// PostgreSQL runs in UTC (CURRENT_TIMESTAMP stores UTC in TIMESTAMP WITHOUT TIME ZONE columns).
// Parse OID 1114 as UTC so Node (TZ=Asia/Kolkata) does not double-subtract 05:30.
types.setTypeParser(1114, (stringValue) => {
  if (!stringValue) return null;
  if (stringValue.includes('Z') || /[+-]\d{2}:?\d{2}$/.test(stringValue)) {
    return new Date(stringValue);
  }
  return new Date(stringValue.replace(' ', 'T') + 'Z');
});

let pgPool = null;

/**
 * Custom Error class for Database exceptions.
 */
class DatabaseError extends Error {
  constructor(message, originalError = null, queryText = '') {
    super(message);
    this.name = 'DatabaseError';
    this.originalError = originalError;
    this.queryText = queryText;
  }
}

/**
 * Generates a unique alphanumeric public ID (e.g., GW4K2, VND9A).
 * Omits ambiguous characters (I, O, 0, 1).
 */
function genPublicId(length = 5) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id = '';
  for (let i = 0; i < length; i++) id += chars[Math.floor(Math.random() * chars.length)];
  return id;
}

/**
 * Returns current database dialect.
 */
function getDbType() {
  return 'postgres';
}

let initPromise = null;

/**
 * Initializes PostgreSQL Database Pool, executes schema migrations, and seeds initial data.
 */
async function initDb(maxRetries = 5, initialDelayMs = 2000) {
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const databaseUrl = process.env.DATABASE_URL || process.env.PG_URI;
    const pgHost = process.env.PGHOST;

    if (!databaseUrl && !pgHost) {
      throw new Error('PostgreSQL connection parameters missing. Please set DATABASE_URL or PGHOST in .env.');
    }

    const isCloudOrRender = databaseUrl && (
      databaseUrl.includes('render.com') ||
      databaseUrl.includes('sslmode=require') ||
      process.env.PGSSL === 'true' ||
      process.env.NODE_ENV === 'production'
    );

    const sslOption = isCloudOrRender ? { rejectUnauthorized: false } : undefined;

    const poolConfig = databaseUrl
      ? {
        connectionString: databaseUrl,
        ssl: sslOption,
        max: 20,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 30000
      }
      : {
        host: process.env.PGHOST || 'localhost',
        port: parseInt(process.env.PGPORT || '5432', 10),
        user: process.env.PGUSER || 'postgres',
        password: process.env.PGPASSWORD || 'postgres',
        database: process.env.PGDATABASE || 'inpinch',
        ssl: sslOption,
        max: 20,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 30000
      };

    pgPool = new Pool(poolConfig);

    pgPool.on('error', (err) => {
      console.error('[PostgreSQL Pool Error] Unexpected error on idle client:', err.message);
    });

    let attempt = 0;
    while (attempt < maxRetries) {
      try {
        attempt++;
        const client = await pgPool.connect();
        client.release();
        console.log('[Database] Connected to PostgreSQL successfully (Pool max: 20).');
        await setupTablesPg();
        await removeDuplicateVendors();
        await removeDuplicateSocieties();
        await removeDuplicateLocations();
        await createIndexes();
        await seedInitialData();
        return;
      
      } catch (err) {
        console.error(`[Database Error] Connection attempt ${attempt}/${maxRetries} failed: ${err.message}`);
        if (attempt >= maxRetries) {
          initPromise = null;
          throw new DatabaseError('Failed to connect to PostgreSQL database after multiple retries', err);
        }
        const delay = initialDelayMs * attempt;
        console.log(`[Database] Retrying connection in ${delay / 1000}s...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  })();

  return initPromise;
}

/**
 * Unified PostgreSQL query execution wrapper returning Promise<{ rows, rowCount, insertId }>.
 */
async function query(sqlText, params = []) {
  if (!pgPool && initPromise) {
    await initPromise;
  }
  if (!pgPool) {
    throw new DatabaseError('PostgreSQL database pool is not initialized');
  }

  return new Promise((resolve, reject) => {
    let paramCount = 0;
    let pgSql = sqlText.replace(/\?/g, () => `$${++paramCount}`);

    const trimmed = pgSql.trim();
    if (/^INSERT\s+INTO/i.test(trimmed) && !/RETURNING/i.test(trimmed)) {
      pgSql += ' RETURNING *';
    }

    pgPool.query(pgSql, params, (err, result) => {
      if (err) {
        console.error('[DB Query Error - PostgreSQL]:', err.message, '| Query:', sqlText);
        return reject(new DatabaseError('PostgreSQL query execution failed', err, sqlText));
      }
      const firstRow = result.rows && result.rows[0] ? result.rows[0] : null;
      let insertedId = null;
      if (firstRow) {
        const uSql = sqlText.trim().toUpperCase();
        if (uSql.includes('INTO VENDORS')) insertedId = firstRow.vendor_id;
        else if (uSql.includes('INTO SOCIETIES')) insertedId = firstRow.society_id;
        else if (uSql.includes('INTO USERS')) insertedId = firstRow.user_id;
        else if (uSql.includes('INTO ITEMS')) insertedId = firstRow.item_id;
        else if (uSql.includes('INTO ORDERS')) insertedId = firstRow.order_id;
        else if (uSql.includes('INTO SUBSCRIPTIONS')) insertedId = firstRow.subscription_id || firstRow.id;
        else if (uSql.includes('INTO PAYMENTS')) insertedId = firstRow.payment_id || firstRow.id;
        else if (uSql.includes('INTO ENQUIRIES')) insertedId = firstRow.enquiry_id || firstRow.id;
        else if (uSql.includes('INTO SERVICES')) insertedId = firstRow.service_id || firstRow.id;
        else {
          insertedId = firstRow.id || firstRow.enquiry_id || firstRow.vendor_id || firstRow.society_id || firstRow.item_id || firstRow.order_id || firstRow.subscription_id || firstRow.payment_id || null;
        }
      }

      resolve({
        rows: result.rows || [],
        rowCount: result.rowCount || 0,
        insertId: insertedId
      });
    });
  });
}

/**
 * Helper to execute multiple operations within an ACID PostgreSQL transaction.
 * @param {Function} callback - Async function receiving (txQuery)
 */
async function withTransaction(callback) {
  if (!pgPool && initPromise) {
    await initPromise;
  }
  if (!pgPool) {
    throw new DatabaseError('PostgreSQL database pool is not initialized');
  }

  const client = await pgPool.connect();
  const txQuery = (sqlText, params = []) => {
    return new Promise((resolve, reject) => {
      let paramCount = 0;
      let pgSql = sqlText.replace(/\?/g, () => `$${++paramCount}`);

      const trimmed = pgSql.trim();
      if (/^INSERT\s+INTO/i.test(trimmed) && !/RETURNING/i.test(trimmed)) {
        pgSql += ' RETURNING *';
      }

      client.query(pgSql, params, (err, result) => {
        if (err) return reject(new DatabaseError('PG Transaction Query Failed', err, sqlText));
        const firstRow = result.rows && result.rows[0] ? result.rows[0] : null;
        const insertedId = firstRow ? (
          firstRow.enquiry_id || firstRow.society_id || firstRow.vendor_id || firstRow.customer_id ||
          firstRow.order_id || firstRow.item_id || firstRow.subscription_id ||
          firstRow.payment_id || firstRow.id || null
        ) : null;

        resolve({
          rows: result.rows || [],
          rowCount: result.rowCount || 0,
          insertId: insertedId
        });
      });
    });
  };

  try {
    await client.query('BEGIN');
    const result = await callback(txQuery);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Creates targeted performance database indexes for societies and vendors.
 */
async function createIndexes() {
  try {
    await query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  } catch (_) { }

  const indexesToCreate = [
    // Indexes for Societies
    'CREATE INDEX IF NOT EXISTS idx_societies_name ON societies (society_name)',
    'CREATE INDEX IF NOT EXISTS idx_societies_status_name ON societies (status, society_name)',
    'CREATE INDEX IF NOT EXISTS idx_societies_lower_name ON societies (LOWER(society_name))',
    'CREATE INDEX IF NOT EXISTS idx_societies_trgm_name ON societies USING gin (LOWER(society_name) gin_trgm_ops)',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_societies_unique_norm_name_city_pin ON societies (LOWER(TRIM(society_name)), LOWER(TRIM(COALESCE(city, \'\'))), TRIM(COALESCE(pincode, \'\')))',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_locations_unique_norm_area_city_pin ON locations (LOWER(TRIM(area)), LOWER(TRIM(COALESCE(city, \'\'))), TRIM(COALESCE(pincode, \'\')))',
    'CREATE INDEX IF NOT EXISTS idx_societies_city ON societies (LOWER(TRIM(COALESCE(city, \'\'))))',
    'CREATE INDEX IF NOT EXISTS idx_societies_locality ON societies (LOWER(TRIM(COALESCE(location, \'\'))))',
    'CREATE INDEX IF NOT EXISTS idx_societies_verification_status ON societies (LOWER(TRIM(COALESCE(verification_status, \'\'))))',
    'CREATE INDEX IF NOT EXISTS idx_societies_normalized_name ON societies (normalized_name)',
    'CREATE INDEX IF NOT EXISTS idx_societies_location_id ON societies (location_id)',
    'CREATE INDEX IF NOT EXISTS idx_locations_city ON locations (LOWER(TRIM(COALESCE(city, \'\'))))',
    'CREATE INDEX IF NOT EXISTS idx_locations_normalized_area ON locations (normalized_area)',

    // Indexes for Vendors
    'CREATE INDEX IF NOT EXISTS idx_vendors_name ON vendors (vendor_name)',
    'CREATE INDEX IF NOT EXISTS idx_vendors_store_name ON vendors (store_name)',
    'CREATE INDEX IF NOT EXISTS idx_vendors_status ON vendors (status)',
    'CREATE INDEX IF NOT EXISTS idx_vendors_status_society ON vendors (status, society_id)',
    'CREATE INDEX IF NOT EXISTS idx_vendors_society_id ON vendors (society_id)',
    'CREATE INDEX IF NOT EXISTS idx_vendors_lower_store ON vendors (LOWER(store_name))',
    'CREATE INDEX IF NOT EXISTS idx_vendors_lower_name ON vendors (LOWER(vendor_name))',
    'CREATE INDEX IF NOT EXISTS idx_vendors_trgm_store ON vendors USING gin (LOWER(store_name) gin_trgm_ops)',
    'CREATE INDEX IF NOT EXISTS idx_vendors_trgm_name ON vendors USING gin (LOWER(vendor_name) gin_trgm_ops)',

    // Indexes for Payments & Cashfree Orders
    'CREATE INDEX IF NOT EXISTS idx_payments_vendor_id ON payments (vendor_id)',
    'CREATE INDEX IF NOT EXISTS idx_payments_order_id ON payments (order_id)',
    'CREATE INDEX IF NOT EXISTS idx_payments_cf_order_id ON payments (cashfree_order_id)',
    'CREATE INDEX IF NOT EXISTS idx_orders_cf_order_id ON orders (cashfree_order_id)',

    // Indexes for Users & Account Lookup (Optimizes /api/auth/check-account)
    'CREATE INDEX IF NOT EXISTS idx_users_phone ON users (phone)',
    'CREATE INDEX IF NOT EXISTS idx_users_lower_email ON users (LOWER(email))',
    'CREATE INDEX IF NOT EXISTS idx_vendors_phone_number ON vendors (phone_number)',
    'CREATE INDEX IF NOT EXISTS idx_vendors_lower_email ON vendors (LOWER(email))',
    'CREATE INDEX IF NOT EXISTS idx_orders_vendor_id ON orders (vendor_id)',
    'CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders (user_id)',

    // Indexes for Subscriptions, Plans & Coupons
    'CREATE INDEX IF NOT EXISTS idx_subscriptions_vendor_id ON subscriptions (vendor_id)',
    'CREATE INDEX IF NOT EXISTS idx_subscriptions_status_end_date ON subscriptions (status, end_date)',
    'CREATE INDEX IF NOT EXISTS idx_coupons_code ON coupons (LOWER(coupon_code))',
    'CREATE INDEX IF NOT EXISTS idx_coupons_vendor_id ON coupons (vendor_id)',
    'CREATE INDEX IF NOT EXISTS idx_coupons_status ON coupons (status)'
  ];

  for (const sql of indexesToCreate) {
    try {
      await query(sql);
    } catch (err) {
      console.warn(`[Index Notice] ${err.message}`);
    }
  }
}

/**
 * Setup PostgreSQL Tables using schema.sql and apply column migrations.
 */
async function setupTablesPg() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  if (fs.existsSync(schemaPath)) {
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    await pgPool.query(schemaSql).catch(() => {});
  }

  const columns = [
    `ALTER TABLE societies DROP COLUMN IF EXISTS code`,
    `ALTER TABLE societies DROP COLUMN IF EXISTS banner_image`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS address TEXT`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS city VARCHAR(100)`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS state VARCHAR(100)`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS pincode VARCHAR(20)`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS secretary_name VARCHAR(255) DEFAULT 'Society Secretary'`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS secretary_mobile VARCHAR(20) DEFAULT '9876543210'`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS normalized_name VARCHAR(255)`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS country VARCHAR(100) DEFAULT 'India'`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS source_reference TEXT`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS verification_status VARCHAR(30) DEFAULT 'verified'`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS aliases TEXT[] DEFAULT '{}'`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS location_id BIGINT REFERENCES locations(location_id) ON DELETE SET NULL`,
    `ALTER TABLE locations ADD COLUMN IF NOT EXISTS normalized_area VARCHAR(255)`,
    `ALTER TABLE locations ADD COLUMN IF NOT EXISTS country VARCHAR(100) DEFAULT 'India'`,
    `ALTER TABLE locations ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE`,
    `ALTER TABLE locations ADD COLUMN IF NOT EXISTS source_reference TEXT`,
    `ALTER TABLE locations ADD COLUMN IF NOT EXISTS verification_status VARCHAR(30) DEFAULT 'verified'`,
    `ALTER TABLE locations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS owner_name VARCHAR(255)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS banner_image TEXT`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS owner_photo TEXT`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS owner_phone VARCHAR(20)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS profile_completed BOOLEAN DEFAULT TRUE`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS business_type_selected BOOLEAN DEFAULT TRUE`,
    `ALTER TABLE vendors ALTER COLUMN email DROP NOT NULL`,
    `ALTER TABLE vendors ALTER COLUMN password DROP NOT NULL`,
    `ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS customer_whatsapp_notified BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS customer_whatsapp_notified_at TIMESTAMP`,
    `ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS merchant_whatsapp_notified BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS merchant_whatsapp_notified_at TIMESTAMP`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS gstin VARCHAR(50)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS opening_time VARCHAR(20) DEFAULT '08:00 AM'`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS closing_time VARCHAR(20) DEFAULT '10:00 PM'`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS opening_timing VARCHAR(20) DEFAULT '08:00 AM'`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS closing_timing VARCHAR(20) DEFAULT '10:00 PM'`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS min_order_value DECIMAL(10,2) DEFAULT 0.00`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS max_quantity_limit INT DEFAULT 10`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS delivery_charge DECIMAL(10,2) DEFAULT 0.00`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS gst_percentage DECIMAL(5,2) DEFAULT 5.00`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS service_charge_percentage DECIMAL(5,2) DEFAULT 0.00`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS password_hash VARCHAR(255)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS category VARCHAR(100)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS address TEXT`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS city VARCHAR(100)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS pincode VARCHAR(20)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS subscription_tier VARCHAR(50) DEFAULT 'pro'`,
    `ALTER TABLE vendors DROP COLUMN IF EXISTS renewal_date`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS total_orders INT DEFAULT 0`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS total_revenue DECIMAL(15,2) DEFAULT 0.00`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS avatar_url TEXT`,
    `ALTER TABLE users DROP COLUMN IF EXISTS person_type`,
    `ALTER TABLE users DROP COLUMN IF EXISTS joined_date`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'active'`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS society_name VARCHAR(255)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS flat VARCHAR(255) DEFAULT ''`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS area VARCHAR(255) DEFAULT ''`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS city VARCHAR(100) DEFAULT ''`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS state VARCHAR(100) DEFAULT ''`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS pincode VARCHAR(20) DEFAULT ''`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS address TEXT DEFAULT ''`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS store_name VARCHAR(255)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS flags_count INT DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS registered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP`,
    `ALTER TABLE vendors DROP CONSTRAINT IF EXISTS vendors_email_key`,
    `DROP INDEX IF EXISTS vendors_email_key`,
    `CREATE UNIQUE INDEX IF NOT EXISTS vendors_email_active_key ON vendors (email) WHERE deleted_at IS NULL AND UPPER(COALESCE(status, '')) != 'DELETED'`,
    `ALTER TABLE orders ALTER COLUMN order_id TYPE VARCHAR(100) USING order_id::text`,
    `ALTER TABLE order_details ALTER COLUMN order_id TYPE VARCHAR(100) USING order_id::text`,
    `ALTER TABLE order_details ADD COLUMN IF NOT EXISTS item_name VARCHAR(255)`,
    `ALTER TABLE items ADD COLUMN IF NOT EXISTS in_stock BOOLEAN DEFAULT TRUE`,
    `ALTER TABLE items ALTER COLUMN image_url SET DEFAULT 'https://i.imghos.co/NwtAJsPG.jpg'`,
    `UPDATE items SET image_url = 'https://i.imghos.co/NwtAJsPG.jpg' WHERE image_url IS NULL OR TRIM(image_url) = ''`,
    `ALTER TABLE services ALTER COLUMN image_url SET DEFAULT 'https://i.imghos.co/NwtAJsPG.jpg'`,
    `UPDATE services SET image_url = 'https://i.imghos.co/NwtAJsPG.jpg' WHERE image_url IS NULL OR TRIM(image_url) = ''`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS refund_id VARCHAR(100)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS refund_amount DECIMAL(10,2)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS refund_status VARCHAR(50)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMP`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS wa_order_notified BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS wa_payment_notified BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS subtotal_amount DECIMAL(10,2)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_charge DECIMAL(10,2) DEFAULT 0.00`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_id BIGINT`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_code VARCHAR(50)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_amount DECIMAL(10,2) DEFAULT 0.00`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS refund_id VARCHAR(100)`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS refund_amount DECIMAL(10,2)`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMP`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'active'`,
    `ALTER TABLE sub_admins ADD COLUMN IF NOT EXISTS phone VARCHAR(50)`,
    `ALTER TABLE sub_admins DROP COLUMN IF EXISTS assigned_society_id`,
    `ALTER TABLE support_tickets DROP COLUMN IF EXISTS master_ticket_number`,
    `ALTER TABLE sub_admins ADD COLUMN IF NOT EXISTS created_by VARCHAR(120) DEFAULT 'Super Admin'`,
    `ALTER TABLE sub_admins ADD COLUMN IF NOT EXISTS creator_id VARCHAR(64) DEFAULT 'super-admin'`,
    `ALTER TABLE sub_admins ADD COLUMN IF NOT EXISTS created_role VARCHAR(50) DEFAULT 'super_admin'`,
    `ALTER TABLE sub_admins ADD COLUMN IF NOT EXISTS powers TEXT[] DEFAULT '{}'`,
    `ALTER TABLE sub_admins ADD COLUMN IF NOT EXISTS allowed_delegation_powers TEXT[] DEFAULT '{}'`,
    `ALTER TABLE sub_admins ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS id VARCHAR(64)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS ticket_number VARCHAR(50)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS subject VARCHAR(255)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS description TEXT`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS category VARCHAR(100)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS priority VARCHAR(32) DEFAULT 'medium'`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS status VARCHAR(32) DEFAULT 'open'`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS user_type VARCHAR(32) DEFAULT 'user'`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS source VARCHAR(64) DEFAULT 'landing_website'`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS reporter_name VARCHAR(128)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS reporter_email VARCHAR(128)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS reporter_user_id VARCHAR(64)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS entity_name VARCHAR(128)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS target_vendor VARCHAR(128)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS order_id VARCHAR(64)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS order_amount DECIMAL(10,2)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS assigned_to VARCHAR(128) DEFAULT 'Super Admin'`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS sla_minutes_remaining INT DEFAULT 120`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS sla_start_time TIMESTAMP WITH TIME ZONE`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS sla_extension_minutes INT DEFAULT 0`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS followers TEXT[] DEFAULT '{}'`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS merged_into VARCHAR(64)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS merged_children TEXT[] DEFAULT '{}'`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS created_at_ist TIMESTAMP WITH TIME ZONE DEFAULT NOW()`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS created_at_readable VARCHAR(64)`,
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()`,
    `ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS sender_name VARCHAR(128)`,
    `ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS sender_role VARCHAR(32)`,
    `ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS sender_avatar VARCHAR(255)`,
    `ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS is_internal_note BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS created_at_ist TIMESTAMP WITH TIME ZONE DEFAULT NOW()`,
    `ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS created_at_readable VARCHAR(64)`,
    `ALTER TABLE ticket_attachments ADD COLUMN IF NOT EXISTS file_name VARCHAR(255)`,
    `ALTER TABLE ticket_attachments ADD COLUMN IF NOT EXISTS file_size_bytes INT`,
    `ALTER TABLE ticket_attachments ADD COLUMN IF NOT EXISTS file_url VARCHAR(512)`,
    `ALTER TABLE ticket_attachments ADD COLUMN IF NOT EXISTS uploaded_by VARCHAR(128)`,
    `ALTER TABLE ticket_attachments ADD COLUMN IF NOT EXISTS uploaded_at_ist TIMESTAMP WITH TIME ZONE DEFAULT NOW()`,

    `ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS platform_name VARCHAR(255) DEFAULT 'InPinch'`,
    `ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS platform_logo TEXT DEFAULT 'https://imgh.in/host/ucila6'`,
    `ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS admin_password_hash VARCHAR(255)`,
    `ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS gst_percentage DECIMAL(5,2) DEFAULT 18.00`,
    `ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS maintenance_mode BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS currency VARCHAR(10) DEFAULT 'INR'`,
    `ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS user_id VARCHAR(100)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS society_id INT`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS push_token TEXT`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS fcm_token TEXT`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS device_token TEXT`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS account_number VARCHAR(50)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS bank_account_number VARCHAR(50)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS ifsc_code VARCHAR(20)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS bank_name VARCHAR(100)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS account_holder_name VARCHAR(255)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS upi_id VARCHAR(100)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS qr_code TEXT`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS whatsapp_number VARCHAR(20)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS accepted_payment_methods VARCHAR(255) DEFAULT 'COD,UPI,BANK_TRANSFER,QR_CODE'`,
    `ALTER TABLE vendors DROP COLUMN IF EXISTS ifsc`,
    `ALTER TABLE vendors DROP COLUMN IF EXISTS upi_qr_code`,
    `ALTER TABLE vendors DROP COLUMN IF EXISTS qr_code_url`,
    `ALTER TABLE vendors DROP COLUMN IF EXISTS opening_timing`,
    `ALTER TABLE vendors DROP COLUMN IF EXISTS closing_timing`,
    `ALTER TABLE vendors DROP COLUMN IF EXISTS payment_instructions`,

    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS device_type VARCHAR(50) DEFAULT 'android'`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS location_id BIGINT`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS shop_number VARCHAR(100)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS shop_image TEXT`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS pan_number VARCHAR(50)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS area VARCHAR(255)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS platform VARCHAR(50) DEFAULT 'android'`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS hold_reason TEXT`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS hold_email_subject VARCHAR(255)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS has_resubmitted BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS resubmitted_at TIMESTAMP`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS vendor_type VARCHAR(20) DEFAULT 'product'`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS can_add_items BOOLEAN DEFAULT TRUE`,
    `ALTER TABLE vendors DROP COLUMN IF EXISTS location_type`,
    `ALTER TABLE vendors DROP COLUMN IF EXISTS is_global_coverage`,
    `ALTER TABLE vendors DROP COLUMN IF EXISTS delivery_radius_km`,
    `ALTER TABLE vendors DROP COLUMN IF EXISTS selected_zones`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS latitude DECIMAL(10,7)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS longitude DECIMAL(10,7)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS location_address TEXT`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS location VARCHAR(255)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS city VARCHAR(100)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS state VARCHAR(100)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS pincode VARCHAR(20)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS working_days VARCHAR(100) DEFAULT 'Mon – Sun'`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS business_type VARCHAR(50) DEFAULT 'PRODUCT'`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS opening_time VARCHAR(20) DEFAULT '08:00 AM'`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS closing_time VARCHAR(20) DEFAULT '10:00 PM'`,
    `ALTER TABLE items ADD COLUMN IF NOT EXISTS stock INT DEFAULT 50`,
    `ALTER TABLE items ADD COLUMN IF NOT EXISTS unit VARCHAR(50) DEFAULT '1 piece'`,
    `ALTER TABLE items ADD COLUMN IF NOT EXISTS is_available BOOLEAN DEFAULT TRUE`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS latitude DECIMAL(10,7) DEFAULT 28.6270`,
    `ALTER TABLE societies ADD COLUMN IF NOT EXISTS longitude DECIMAL(10,7) DEFAULT 77.3720`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS avg_rating DECIMAL(3,2) DEFAULT 0.00`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS rating_count INT DEFAULT 0`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS total_ratings_sum DECIMAL(10,2) DEFAULT 0.00`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS state VARCHAR(100)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS strikes INT DEFAULT 0`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS strikes INT DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS public_id VARCHAR(50)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS public_id VARCHAR(50)`,
    `CREATE INDEX IF NOT EXISTS idx_users_public_id ON users(public_id)`,
    `CREATE INDEX IF NOT EXISTS idx_vendors_public_id ON vendors(public_id)`,
    `ALTER TABLE users ALTER COLUMN email DROP NOT NULL`,
    `ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_key`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50) DEFAULT 'PENDING'`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50) DEFAULT 'COD'`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS cashfree_order_id VARCHAR(100)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS cashfree_payment_id VARCHAR(100)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMP`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_phone VARCHAR(50)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS vendor_notified BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS vendor_notified_at TIMESTAMP`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS remarks TEXT DEFAULT ''`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS notes TEXT DEFAULT ''`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_instructions TEXT DEFAULT ''`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS order_id VARCHAR(100)`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS vendor_id BIGINT`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS user_id VARCHAR(100)`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS amount DECIMAL(10,2) DEFAULT 0.00`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS currency VARCHAR(10) DEFAULT 'INR'`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50) DEFAULT 'PENDING'`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50) DEFAULT 'CASHFREE'`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_gateway VARCHAR(50) DEFAULT 'CASHFREE'`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS cashfree_order_id VARCHAR(100)`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS cashfree_payment_id VARCHAR(100)`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS customer_name VARCHAR(255)`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS customer_phone VARCHAR(50)`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS customer_email VARCHAR(255)`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS notes TEXT`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE plans ADD COLUMN IF NOT EXISTS billing_interval VARCHAR(20) DEFAULT 'MONTHLY'`,
    `ALTER TABLE plans ADD COLUMN IF NOT EXISTS sort_order INT DEFAULT 0`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_interval VARCHAR(20) DEFAULT 'MONTHLY'`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cashfree_order_id VARCHAR(100)`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cashfree_payment_id VARCHAR(100)`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS auto_renewal BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS vendor_notified BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS vendor_notified_at TIMESTAMP`,
    `ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS email_sent BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS email_sent_at TIMESTAMP`,
    `CREATE INDEX IF NOT EXISTS idx_subscriptions_cf_order ON subscriptions (cashfree_order_id)`
  ];

  await Promise.all(columns.map(colSql => pgPool.query(colSql).catch(() => { })));

  // Ensure user_favorites and user_recently_viewed tables
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS user_favorites (
      favorite_id BIGSERIAL PRIMARY KEY,
      user_id VARCHAR(100) NOT NULL,
      item_type VARCHAR(20) NOT NULL CHECK (item_type IN ('product', 'service', 'store')),
      target_id VARCHAR(100) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (user_id, item_type, target_id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_favorites_user_id ON user_favorites (user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS user_recently_viewed (
      view_id BIGSERIAL PRIMARY KEY,
      user_id VARCHAR(100) NOT NULL,
      item_type VARCHAR(20) NOT NULL CHECK (item_type IN ('product', 'service', 'store')),
      target_id VARCHAR(100) NOT NULL,
      viewed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (user_id, item_type, target_id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_recently_viewed_user_id ON user_recently_viewed (user_id, viewed_at DESC);
  `).catch(() => {});

  // Ensure locations table
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS locations (
      location_id BIGSERIAL PRIMARY KEY,
      area VARCHAR(255) NOT NULL,
      city VARCHAR(100) NOT NULL,
      state VARCHAR(100) NOT NULL,
      pincode VARCHAR(20) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `).catch(() => { });

  // Ensure payments table
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS payments (
      payment_id BIGSERIAL PRIMARY KEY,
      order_id VARCHAR(100),
      vendor_id BIGINT REFERENCES vendors(vendor_id) ON DELETE SET NULL,
      user_id VARCHAR(100),
      amount DECIMAL(10,2) NOT NULL,
      currency VARCHAR(10) DEFAULT 'INR',
      payment_status VARCHAR(50) DEFAULT 'PENDING',
      payment_method VARCHAR(50) DEFAULT 'CASHFREE',
      payment_gateway VARCHAR(50) DEFAULT 'CASHFREE',
      cashfree_order_id VARCHAR(100),
      cashfree_payment_id VARCHAR(100),
      customer_name VARCHAR(255),
      customer_phone VARCHAR(50),
      customer_email VARCHAR(255),
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `).catch(() => { });

  // Ensure enquiries table
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS enquiries (
      enquiry_id BIGSERIAL PRIMARY KEY,
      vendor_id BIGINT REFERENCES vendors(vendor_id) ON DELETE CASCADE,
      user_id VARCHAR(100),
      user_name VARCHAR(255) NOT NULL,
      user_phone VARCHAR(50) NOT NULL,
      society_id BIGINT,
      society_name VARCHAR(255),
      sector VARCHAR(100),
      service_type VARCHAR(255),
      preferred_time VARCHAR(100),
      description TEXT,
      issue_photos TEXT[] DEFAULT '{}',
      status VARCHAR(50) DEFAULT 'NEW',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => { });

  // Ensure services table (for Service Vendors)
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS services (
      service_id BIGSERIAL PRIMARY KEY,
      vendor_id BIGINT REFERENCES vendors(vendor_id) ON DELETE CASCADE,
      service_name VARCHAR(255) NOT NULL,
      category VARCHAR(100),
      price DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      visiting_charge DECIMAL(10,2) DEFAULT 0.00,
      estimated_duration VARCHAR(100) DEFAULT '1 hour',
      service_location VARCHAR(100) DEFAULT 'At Customer''s Doorstep',
      description TEXT,
      image_url TEXT DEFAULT 'https://i.imghos.co/NwtAJsPG.jpg',
      is_available BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_services_vendor_id ON services(vendor_id);
  `).catch(() => { });

  // Ensure sub_admins table
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS sub_admins (
      id VARCHAR(100) PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      phone VARCHAR(50),
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(50) DEFAULT 'SUB_ADMIN',
      assigned_society_id BIGINT,
      powers TEXT[] DEFAULT '{}',
      status VARCHAR(20) DEFAULT 'active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => { });

  // Ensure user_strikes table for tracking strike reasons and history
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS user_strikes (
      strike_id BIGSERIAL PRIMARY KEY,
      user_id VARCHAR(100) NOT NULL,
      strike_number INT NOT NULL,
      reason TEXT NOT NULL,
      admin_id VARCHAR(100) DEFAULT 'admin',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `).catch(() => { });

  // Ensure vendor_strikes table for tracking vendor strike reasons and history
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS vendor_strikes (
      strike_id BIGSERIAL PRIMARY KEY,
      vendor_id BIGINT NOT NULL,
      strike_number INT NOT NULL,
      reason TEXT NOT NULL,
      admin_id VARCHAR(100) DEFAULT 'admin',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `).catch(() => { });

  // Ensure vendor_reapplication_changes table
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS vendor_reapplication_changes (
      change_id BIGSERIAL PRIMARY KEY,
      vendor_id BIGINT NOT NULL,
      field_name VARCHAR(100) NOT NULL,
      field_label VARCHAR(100) NOT NULL,
      old_value TEXT,
      new_value TEXT,
      changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      batch_id VARCHAR(100)
    )
  `).catch(() => { });

  // Ensure platform_config table
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS platform_config (
      id INT PRIMARY KEY DEFAULT 1,
      platform_name VARCHAR(255) DEFAULT 'InPinch',
      platform_logo TEXT DEFAULT 'https://imgh.in/host/ucila6',
      admin_password_hash VARCHAR(255),
      gst_percentage DECIMAL(5,2) DEFAULT 18.00,
      maintenance_mode BOOLEAN DEFAULT FALSE,
      currency VARCHAR(10) DEFAULT 'INR',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => { });

  // Ensure vendor_ratings table
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS vendor_ratings (
      rating_id BIGSERIAL PRIMARY KEY,
      vendor_id BIGINT NOT NULL REFERENCES vendors(vendor_id) ON DELETE CASCADE,
      user_id VARCHAR(100) NOT NULL,
      user_name VARCHAR(255) DEFAULT 'Anonymous Customer',
      rating DECIMAL(2,1) NOT NULL CHECK (rating >= 1.0 AND rating <= 5.0),
      review_text TEXT DEFAULT '',
      order_id VARCHAR(100) DEFAULT NULL,
      status VARCHAR(20) DEFAULT 'PUBLISHED',
      reply_text TEXT DEFAULT NULL,
      replied_at TIMESTAMP DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => { });

  // Ensure plans table (scalable architecture; ₹499/month active merchant plan default)
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS plans (
      plan_id BIGSERIAL PRIMARY KEY,
      plan_code VARCHAR(50) UNIQUE NOT NULL,
      name VARCHAR(100) NOT NULL,
      description TEXT,
      price DECIMAL(10,2) NOT NULL DEFAULT 499.00,
      duration_days INT NOT NULL DEFAULT 30,
      billing_cycle VARCHAR(20) DEFAULT 'MONTHLY',
      billing_interval VARCHAR(20) DEFAULT 'MONTHLY',
      sort_order INT DEFAULT 0,
      features JSONB DEFAULT '["Storefront visible on InPinch user portal", "Customers can view and buy products", "Vendor panel dashboard access", "Real-time order notifications", "Priority merchant support"]',
      is_active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `).catch(() => { });

  // Ensure coupons table (Simple schema: id, coupon_code, vendor_id, discount, type, start_date, end_date, usage_limit, status)
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS coupons (
      id BIGSERIAL PRIMARY KEY,
      coupon_code VARCHAR(8) UNIQUE NOT NULL,
      vendor_id BIGINT REFERENCES vendors(vendor_id) ON DELETE CASCADE,
      discount DECIMAL(10,2) NOT NULL,
      type VARCHAR(20) NOT NULL CHECK (type IN ('percentage', 'flat')),
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      usage_limit INT DEFAULT 1,
      times_used INT DEFAULT 0,
      status VARCHAR(20) DEFAULT 'unused' CHECK (status IN ('unused', 'used')),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `).catch(() => { });

  await pgPool.query(`ALTER TABLE coupons ALTER COLUMN coupon_code TYPE VARCHAR(50);`).catch(() => { });
  await pgPool.query(`ALTER TABLE subscriptions ALTER COLUMN coupon_code TYPE VARCHAR(50);`).catch(() => { });
  await pgPool.query(`ALTER TABLE coupons ADD COLUMN IF NOT EXISTS times_used INT DEFAULT 0;`).catch(() => { });
  await pgPool.query(`ALTER TABLE coupons ADD COLUMN IF NOT EXISTS min_order_amount DECIMAL(10,2) DEFAULT 0.00;`).catch(() => { });
  await pgPool.query(`ALTER TABLE coupons ADD COLUMN IF NOT EXISTS max_discount DECIMAL(10,2) DEFAULT NULL;`).catch(() => { });
  await pgPool.query(`ALTER TABLE coupons ADD COLUMN IF NOT EXISTS per_user_limit INT DEFAULT 1;`).catch(() => { });
  await pgPool.query(`ALTER TABLE coupons ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;`).catch(() => { });
  await pgPool.query(`ALTER TABLE coupons ADD COLUMN IF NOT EXISTS applicable_to VARCHAR(30) DEFAULT 'ALL';`).catch(() => { });
  await pgPool.query(`ALTER TABLE coupons ADD COLUMN IF NOT EXISTS description TEXT DEFAULT '';`).catch(() => { });
  await pgPool.query(`ALTER TABLE coupons ADD COLUMN IF NOT EXISTS created_by VARCHAR(100) DEFAULT 'super_admin';`).catch(() => { });
  await pgPool.query(`ALTER TABLE coupons ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;`).catch(() => { });
  await pgPool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_coupons_code_upper_unique ON coupons (UPPER(TRIM(coupon_code)));`).catch(() => { });

  // Ensure atomic coupon_redemptions table for tracking merchant & customer redemptions
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS coupon_redemptions (
      id BIGSERIAL PRIMARY KEY,
      coupon_id BIGINT REFERENCES coupons(id) ON DELETE CASCADE,
      coupon_code VARCHAR(50) NOT NULL,
      vendor_id BIGINT REFERENCES vendors(vendor_id) ON DELETE CASCADE,
      subscription_id BIGINT REFERENCES subscriptions(subscription_id) ON DELETE SET NULL,
      user_id VARCHAR(100),
      customer_phone VARCHAR(50),
      order_id VARCHAR(100) REFERENCES orders(order_id) ON DELETE SET NULL,
      original_amount DECIMAL(10,2),
      discount_amount DECIMAL(10,2) NOT NULL,
      final_amount DECIMAL(10,2),
      redemption_type VARCHAR(30) DEFAULT 'SUBSCRIPTION',
      status VARCHAR(30) DEFAULT 'APPLIED',
      redeemed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `).catch(() => { });

  // Non-destructive column & index migrations for coupon_redemptions
  const redemptionAlterSqls = [
    `ALTER TABLE coupon_redemptions ALTER COLUMN vendor_id DROP NOT NULL`,
    `ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS coupon_id BIGINT REFERENCES coupons(id) ON DELETE CASCADE`,
    `ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS user_id VARCHAR(100)`,
    `ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS customer_phone VARCHAR(50)`,
    `ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS order_id VARCHAR(100) REFERENCES orders(order_id) ON DELETE SET NULL`,
    `ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS original_amount DECIMAL(10,2)`,
    `ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS final_amount DECIMAL(10,2)`,
    `ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS redemption_type VARCHAR(30) DEFAULT 'SUBSCRIPTION'`,
    `ALTER TABLE coupon_redemptions ADD COLUMN IF NOT EXISTS status VARCHAR(30) DEFAULT 'APPLIED'`,
    `ALTER TABLE coupon_redemptions DROP CONSTRAINT IF EXISTS uq_coupon_vendor`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_coupon_vendor_subscription ON coupon_redemptions (coupon_code, vendor_id) WHERE order_id IS NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_coupon_order_redemption ON coupon_redemptions (coupon_code, order_id) WHERE order_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon_id ON coupon_redemptions (coupon_id)`,
    `CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_user_id ON coupon_redemptions (UPPER(coupon_code), user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_phone ON coupon_redemptions (UPPER(coupon_code), customer_phone)`,
    `CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_order_id ON coupon_redemptions (order_id)`
  ];
  for (const rSql of redemptionAlterSqls) {
    await pgPool.query(rSql).catch(() => { });
  }

  // Ensure cities table (Complete India City Selection across all 28 States & 8 UTs)
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS cities (
      city_id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      slug VARCHAR(120) UNIQUE NOT NULL,
      state VARCHAR(100) NOT NULL,
      state_code VARCHAR(10) NOT NULL,
      country VARCHAR(50) DEFAULT 'India',
      image_url TEXT,
      is_active BOOLEAN DEFAULT TRUE,
      sort_order INT DEFAULT 10,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT uq_city_state UNIQUE (name, state)
    );
    CREATE INDEX IF NOT EXISTS idx_cities_slug ON cities(slug);
    CREATE INDEX IF NOT EXISTS idx_cities_search ON cities(LOWER(name), LOWER(state));
    CREATE INDEX IF NOT EXISTS idx_cities_active_sort ON cities(is_active, sort_order ASC, name ASC);
  `).catch(() => { });

  // Ensure categories table (Hierarchical Justdial-Style Categories & Subcategories)
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS categories (
      category_id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      slug VARCHAR(100) UNIQUE NOT NULL,
      type VARCHAR(20) DEFAULT 'all' CHECK (type IN ('product', 'service', 'all')),
      parent_id INT REFERENCES categories(category_id) ON DELETE CASCADE,
      icon_url TEXT,
      image_url TEXT,
      display_order INT DEFAULT 0,
      is_active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_categories_slug ON categories(slug);
    CREATE INDEX IF NOT EXISTS idx_categories_parent_id ON categories(parent_id);
    CREATE INDEX IF NOT EXISTS idx_categories_type ON categories(type);
  `).catch(() => { });

  // Performance Indexes for Location and Discovery queries
  await pgPool.query(`
    CREATE INDEX IF NOT EXISTS idx_vendors_city_lower ON vendors(LOWER(city));
    CREATE INDEX IF NOT EXISTS idx_vendors_status_active ON vendors(UPPER(status));
    CREATE INDEX IF NOT EXISTS idx_items_category_lower ON items(LOWER(category));
    CREATE INDEX IF NOT EXISTS idx_services_category_lower ON services(LOWER(category));
  `).catch(() => { });

  // Ensure subscriptions table columns & non-5999 defaults
  const subscriptionColumns = [
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_id BIGINT REFERENCES plans(plan_id) ON DELETE SET NULL`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_name VARCHAR(100) DEFAULT 'Monthly Merchant Plan'`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS original_price DECIMAL(10,2) DEFAULT 499.00`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS discount_amount DECIMAL(10,2) DEFAULT 0.00`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS final_price DECIMAL(10,2) DEFAULT 499.00`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS coupon_code VARCHAR(50)`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50) DEFAULT 'ONLINE'`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS transaction_id VARCHAR(100)`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS reminders_sent JSONB DEFAULT '[]'::jsonb`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE subscriptions ALTER COLUMN plan_name SET DEFAULT 'Monthly Merchant Plan'`,
    `ALTER TABLE subscriptions ALTER COLUMN original_price SET DEFAULT 499.00`,
    `ALTER TABLE subscriptions ALTER COLUMN final_price SET DEFAULT 499.00`,
    `ALTER TABLE subscriptions ALTER COLUMN billing_interval SET DEFAULT 'MONTHLY'`,
    `ALTER TABLE plans ALTER COLUMN price SET DEFAULT 499.00`,
    `ALTER TABLE plans ALTER COLUMN duration_days SET DEFAULT 30`,
    `ALTER TABLE plans ALTER COLUMN billing_cycle SET DEFAULT 'MONTHLY'`,
    `ALTER TABLE plans ADD COLUMN IF NOT EXISTS max_products INT DEFAULT NULL`,
    `ALTER TABLE plans ADD COLUMN IF NOT EXISTS is_unlimited_products BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE plans ADD COLUMN IF NOT EXISTS can_view_customer_leads BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS contact_sharing_consent BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS contact_sharing_consent_updated_at TIMESTAMP`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP`
  ];
  await Promise.all(subscriptionColumns.map(colSql => pgPool.query(colSql).catch(() => { })));

  // Ensure the active ₹499/month plan exists without reactivating obsolete legacy ANNUAL_5999 plan
  await pgPool.query(`
    UPDATE plans
    SET is_active = FALSE,
        billing_interval = 'YEARLY'
    WHERE plan_code = 'ANNUAL_5999';
  `).catch(() => { });

  await pgPool.query(`
    INSERT INTO plans (plan_code, name, description, price, duration_days, billing_cycle, billing_interval, features, is_active, sort_order)
    VALUES ('MONTHLY_TEST_2', 'Monthly Merchant Plan', '1 Month InPinch Storefront Visibility & Resident Ordering', 499.00, 30, 'MONTHLY', 'MONTHLY', '["Storefront visible on InPinch user portal", "Customers can view and buy products", "Vendor panel dashboard access", "Real-time order notifications", "Priority merchant support"]', TRUE, 1)
    ON CONFLICT (plan_code) DO NOTHING;
  `).catch(() => { });


  
  // Auto-migrate societies into locations (area, city, state, pincode, created_at)
  try {
    await pgPool.query(`
      INSERT INTO locations (location_id, area, city, state, pincode, created_at)
      SELECT s.society_id, s.society_name, COALESCE(s.city, 'Noida'), COALESCE(s.state, 'Uttar Pradesh'), COALESCE(s.pincode, '201301'), COALESCE(s.created_at, CURRENT_TIMESTAMP)
      FROM societies s
      WHERE NOT EXISTS (
        SELECT 1 FROM locations l 
        WHERE LOWER(TRIM(l.area)) = LOWER(TRIM(s.society_name))
      )
      ON CONFLICT (location_id) DO NOTHING;
    `).catch(() => {});

    await pgPool.query(`
      UPDATE vendors SET location_id = society_id WHERE location_id IS NULL AND society_id IS NOT NULL;
    `).catch(() => {});
  } catch (_) {}

  // Backfill public_id if missing using standardized Option B format (vnd@XXXX for vendors, usr@XXXX for users)
  await pgPool.query(`UPDATE societies SET public_id = SUBSTRING(MD5(RANDOM()::text), 1, 5) WHERE public_id IS NULL`).catch(() => {});
  await pgPool.query(`
    UPDATE vendors 
    SET public_id = 'vnd@' || LPAD(FLOOR(1000 + RANDOM() * 9000)::text, 4, '0') 
    WHERE public_id IS NULL OR public_id = ''
  `).catch(() => {});
  await pgPool.query(`
    UPDATE users 
    SET public_id = 'usr@' || LPAD(FLOOR(1000 + RANDOM() * 9000)::text, 4, '0') 
    WHERE public_id IS NULL OR public_id = ''
  `).catch(() => {});

  // Allow bank account fields to be optional/nullable
  await pgPool.query('ALTER TABLE vendors ALTER COLUMN account_number DROP NOT NULL').catch(() => {});
  await pgPool.query('ALTER TABLE vendors ALTER COLUMN bank_account_number DROP NOT NULL').catch(() => {});
  await pgPool.query('ALTER TABLE vendors ALTER COLUMN ifsc_code DROP NOT NULL').catch(() => {});
  await pgPool.query('ALTER TABLE vendors ALTER COLUMN account_number DROP DEFAULT').catch(() => {});
  await pgPool.query('ALTER TABLE vendors ALTER COLUMN bank_account_number DROP DEFAULT').catch(() => {});
  await pgPool.query('ALTER TABLE vendors ALTER COLUMN ifsc_code DROP DEFAULT').catch(() => {});
  // Ensure merchants view alias exists for zero-downtime vendor-to-merchant migration
  await pgPool.query('CREATE OR REPLACE VIEW merchants AS SELECT * FROM vendors').catch(() => {});
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS subscription_upgrades (
      upgrade_id BIGSERIAL PRIMARY KEY,
      vendor_id BIGINT REFERENCES vendors(vendor_id) ON DELETE SET NULL,
      subscription_id BIGINT REFERENCES subscriptions(subscription_id) ON DELETE SET NULL,
      from_plan_id BIGINT REFERENCES plans(plan_id) ON DELETE SET NULL,
      to_plan_id BIGINT REFERENCES plans(plan_id) ON DELETE SET NULL,
      old_plan_price DECIMAL(10,2) NOT NULL,
      new_plan_price DECIMAL(10,2) NOT NULL,
      unused_credit_amount DECIMAL(10,2) NOT NULL,
      payable_amount DECIMAL(10,2) NOT NULL,
      cashfree_order_id VARCHAR(100) UNIQUE,
      cashfree_payment_id VARCHAR(100),
      status VARCHAR(50) DEFAULT 'PENDING',
      idempotency_key VARCHAR(100) UNIQUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      activated_at TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_sub_upgrades_vendor ON subscription_upgrades (vendor_id);
    CREATE INDEX IF NOT EXISTS idx_sub_upgrades_cf_order ON subscription_upgrades (cashfree_order_id);
  `).catch(() => {});

  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS subscription_reminder_logs (
      id BIGSERIAL PRIMARY KEY,
      subscription_id BIGINT NOT NULL REFERENCES subscriptions(subscription_id) ON DELETE CASCADE,
      vendor_id BIGINT NOT NULL REFERENCES vendors(vendor_id) ON DELETE CASCADE,
      masked_whatsapp_number VARCHAR(30) NOT NULL,
      template_name VARCHAR(100) NOT NULL,
      template_language VARCHAR(20) NOT NULL DEFAULT 'en_US',
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED')),
      meta_message_id VARCHAR(255),
      delivery_status VARCHAR(50),
      http_status INT,
      failure_reason TEXT,
      initiated_by_admin_id VARCHAR(100),
      initiated_by_admin_email VARCHAR(255),
      subscription_end_date DATE,
      request_idempotency_key VARCHAR(150),
      sent_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_sub_reminder_logs_sub_created ON subscription_reminder_logs (subscription_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sub_reminder_logs_vendor ON subscription_reminder_logs (vendor_id);
    CREATE INDEX IF NOT EXISTS idx_sub_reminder_logs_meta_msg_id ON subscription_reminder_logs (meta_message_id) WHERE meta_message_id IS NOT NULL;
  `).catch(() => {});

  // Commission config, merchant bank verification, and order_commission_ledger
  const commissionAndBankSqls = [
    `ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS platform_fee_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS platform_commission_rate DECIMAL(5,2) DEFAULT 5.00`,
    `ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS commission_gst_rate DECIMAL(5,2) DEFAULT 0.00`,
    `ALTER TABLE platform_config ADD COLUMN IF NOT EXISTS cashfree_fee_rate DECIMAL(5,2) DEFAULT 0.00`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS bank_verification_status VARCHAR(30) DEFAULT 'NOT_PROVIDED'`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS payout_status VARCHAR(40) DEFAULT 'BANK_DETAILS_REQUIRED'`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS bank_verified_at TIMESTAMP WITH TIME ZONE`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS cashfree_vendor_id VARCHAR(120)`,
    `ALTER TABLE vendors ADD COLUMN IF NOT EXISTS bank_details_updated_at TIMESTAMP WITH TIME ZONE`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS product_gst_amount DECIMAL(10,2) DEFAULT 0.00`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS platform_commission_rate DECIMAL(5,2)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS platform_commission_amount DECIMAL(10,2)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS commission_gst_rate DECIMAL(5,2)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS commission_gst_amount DECIMAL(10,2)`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS cashfree_fee_amount DECIMAL(10,2) DEFAULT 0.00`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS other_deductions_amount DECIMAL(10,2) DEFAULT 0.00`,
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS merchant_payable_amount DECIMAL(10,2)`
  ];
  await Promise.all(commissionAndBankSqls.map(s => pgPool.query(s).catch(() => {})));

  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS order_commission_ledger (
      id BIGSERIAL PRIMARY KEY,
      order_id VARCHAR(100) NOT NULL UNIQUE REFERENCES orders(order_id) ON DELETE CASCADE,
      vendor_id BIGINT REFERENCES vendors(vendor_id) ON DELETE SET NULL,
      payment_method VARCHAR(50) NOT NULL DEFAULT 'COD',
      order_subtotal DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      product_gst_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      delivery_charge DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      commissionable_base_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      customer_paid_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      platform_commission_rate DECIMAL(5,2) NOT NULL DEFAULT 5.00,
      platform_commission_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      commission_gst_rate DECIMAL(5,2) NOT NULL DEFAULT 0.00,
      commission_gst_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      cashfree_fee_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      other_deductions_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      merchant_payable_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      settlement_status VARCHAR(40) NOT NULL DEFAULT 'PENDING_ELIGIBILITY',
      cashfree_settlement_id VARCHAR(120),
      payout_eligible BOOLEAN NOT NULL DEFAULT FALSE,
      eligibility_reason TEXT,
      refunded_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      disputed_at TIMESTAMP WITH TIME ZONE,
      calculated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      reversed_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_order_commission_ledger_vendor ON order_commission_ledger (vendor_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_order_commission_ledger_status ON order_commission_ledger (settlement_status);

    ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS cancellation_status VARCHAR(50),
      ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(30),
      ADD COLUMN IF NOT EXISTS cancel_reason TEXT,
      ADD COLUMN IF NOT EXISTS new_order_amount DECIMAL(12, 2),
      ADD COLUMN IF NOT EXISTS cancellation_charge_applied DECIMAL(12, 2) NOT NULL DEFAULT 0.00;

    CREATE TABLE IF NOT EXISTS cancellation_charge_ledger (
      charge_id SERIAL PRIMARY KEY,
      customer_id VARCHAR(128) NOT NULL,
      customer_phone VARCHAR(30),
      original_order_id VARCHAR(100) NOT NULL UNIQUE,
      original_order_amount DECIMAL(12, 2) NOT NULL,
      cancellation_reason TEXT,
      cancellation_stage VARCHAR(50) NOT NULL,
      charge_percentage DECIMAL(5, 2) NOT NULL DEFAULT 50.00,
      charge_amount DECIMAL(12, 2) NOT NULL,
      status VARCHAR(50) NOT NULL DEFAULT 'CANCELLATION_CHARGE_PENDING',
      next_order_id VARCHAR(100),
      collected_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_cancel_charge_customer_status ON cancellation_charge_ledger (customer_id, status);
    CREATE INDEX IF NOT EXISTS idx_cancel_charge_phone_status ON cancellation_charge_ledger (customer_phone, status);
    CREATE INDEX IF NOT EXISTS idx_cancel_charge_next_order ON cancellation_charge_ledger (next_order_id);

    CREATE TABLE IF NOT EXISTS order_refund_transactions (
      refund_tx_id SERIAL PRIMARY KEY,
      order_id VARCHAR(100) NOT NULL,
      refund_id VARCHAR(120) UNIQUE,
      cf_refund_id VARCHAR(120),
      payment_method VARCHAR(30) NOT NULL,
      prepaid_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
      commission_deducted DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
      refund_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
      within_free_window BOOLEAN NOT NULL DEFAULT FALSE,
      elapsed_seconds DECIMAL(10, 2),
      refund_status VARCHAR(50) NOT NULL DEFAULT 'REFUND_PENDING',
      failure_reason TEXT,
      initiated_by VARCHAR(50),
      gateway_response JSONB,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_refund_tx_order_id ON order_refund_transactions (order_id, created_at DESC);
  `).catch(() => {});
}

/**
 * Seed initial platform data if empty.
 */
async function seedInitialData() {
  try {
    const logoCheck = await query(`SELECT config_value FROM platform_config WHERE config_key = 'platform_logo'`);
    if (!logoCheck.rows || logoCheck.rows.length === 0) {
      await query(`INSERT INTO platform_config (config_key, config_value) VALUES ('platform_logo', 'https://imgh.in/host/ucila6')`).catch(() => {});
    }
    const nameCheck = await query(`SELECT config_value FROM platform_config WHERE config_key = 'platform_name'`);
    if (!nameCheck.rows || nameCheck.rows.length === 0) {
      await query(`INSERT INTO platform_config (config_key, config_value) VALUES ('platform_name', 'InPinch')`).catch(() => {});
    }
  } catch (_) { }

  // Ensure cms_pages table
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS cms_pages (
      id SERIAL PRIMARY KEY,
      slug VARCHAR(50) UNIQUE NOT NULL,
      title VARCHAR(255) NOT NULL,
      content TEXT NOT NULL,
      meta_description TEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => { });

  // Ensure support_contacts table
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS support_contacts (
      id INT PRIMARY KEY DEFAULT 1,
      phone VARCHAR(50) NOT NULL DEFAULT '+91 800-562-5999',
      email VARCHAR(255) NOT NULL DEFAULT 'support@inpinch.com',
      toll_free VARCHAR(50) DEFAULT '1800-123-4567',
      whatsapp VARCHAR(50) DEFAULT '+91 80056 25999',
      address TEXT DEFAULT 'InPinch Tech Hub, Tower B, Sector 62, Noida, UP - 201309',
      working_hours VARCHAR(100) DEFAULT 'Monday to Saturday: 9:00 AM - 8:00 PM IST',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => { });

  // Idempotently seed Basic (₹399/mo, 20 products) and Growth (₹499/mo, unlimited products) plans and keep legacy ANNUAL_5999 disabled
  await pgPool.query(`
    INSERT INTO plans (plan_code, name, description, price, duration_days, billing_cycle, billing_interval, max_products, is_unlimited_products, features, is_active, sort_order)
    SELECT 'BASIC_399', 'Basic', '1 Month Basic Merchant Plan (Maximum 20 products)', 399.00, 30, 'MONTHLY', 'MONTHLY', 20, FALSE, '["Storefront visible on InPinch user portal", "Maximum 20 products in catalog", "Customers can view and buy products", "Vendor panel dashboard access", "Real-time order notifications"]'::jsonb, TRUE, 1
    WHERE NOT EXISTS (SELECT 1 FROM plans WHERE plan_code = 'BASIC_399');

    INSERT INTO plans (plan_code, name, description, price, duration_days, billing_cycle, billing_interval, max_products, is_unlimited_products, can_view_customer_leads, features, is_active, sort_order)
    SELECT 'MONTHLY_TEST_2', 'Growth', '1 Month Growth Merchant Plan (More than 20 products / Unlimited catalog)', 499.00, 30, 'MONTHLY', 'MONTHLY', NULL, TRUE, TRUE, '["Storefront visible on InPinch user portal", "Unlimited products (more than 20 products)", "Customers can view and buy products", "Vendor panel dashboard access", "Real-time order notifications", "Priority merchant support"]'::jsonb, TRUE, 2
    WHERE NOT EXISTS (SELECT 1 FROM plans WHERE plan_code = 'MONTHLY_TEST_2');

    UPDATE plans SET price = 499.00, name = 'Growth', description = '1 Month Growth Merchant Plan (More than 20 products / Unlimited catalog)', billing_cycle = 'MONTHLY', billing_interval = 'MONTHLY', max_products = NULL, is_unlimited_products = TRUE, is_active = TRUE, sort_order = 2 WHERE plan_code = 'MONTHLY_TEST_2' AND price <= 2.00;
    UPDATE plans SET is_active = FALSE, billing_interval = 'YEARLY' WHERE plan_code = 'ANNUAL_5999';
  `).catch(() => {});

  // Idempotently seed DIWALI300 Promotional Campaign (100% Free 1-Month Subscription, max 30 merchants, once per merchant)
  await pgPool.query(`
    INSERT INTO coupons (coupon_code, vendor_id, discount, type, start_date, end_date, usage_limit, times_used, status, is_active, applicable_to)
    SELECT 'DIWALI300', NULL, 100.00, 'percentage', CURRENT_DATE, CURRENT_DATE + INTERVAL '1 year', 30, 0, 'unused', TRUE, 'SUBSCRIPTION'
    WHERE NOT EXISTS (SELECT 1 FROM coupons WHERE UPPER(coupon_code) = 'DIWALI300');
  `).catch(() => {});

  // Non-destructively disable legacy DIWALIFEST campaign if present (preserves historical redemptions & subscriptions)
  await pgPool.query(`
    UPDATE coupons SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP
    WHERE UPPER(TRIM(coupon_code)) = 'DIWALIFEST'
      AND COALESCE(is_active, TRUE) = TRUE;
  `).catch(() => {});

  await pgPool.query(`
    UPDATE coupons SET applicable_to = 'SUBSCRIPTION'
    WHERE UPPER(coupon_code) IN ('DIWALI300', 'DIWALIFEST')
      AND (applicable_to IS NULL OR applicable_to = 'ALL');
  `).catch(() => {});

  // Idempotently seed Complete India Cities Dataset
  try {
    const { INDIA_CITIES } = require('../data/indiaCities');
    const existingCitiesRes = await pgPool.query('SELECT COUNT(*) AS total FROM cities').catch(() => ({ rows: [{ total: 0 }] }));
    const existingCityCount = parseInt(existingCitiesRes.rows?.[0]?.total || 0, 10);

    if (Array.isArray(INDIA_CITIES) && existingCityCount < INDIA_CITIES.length) {
      // Batch insert in chunks of 50 to avoid parameter limit
      const chunkSize = 50;
      for (let i = 0; i < INDIA_CITIES.length; i += chunkSize) {
        const chunk = INDIA_CITIES.slice(i, i + chunkSize);
        const valuePlaceholders = [];
        const params = [];
        chunk.forEach((city, idx) => {
          const o = idx * 5;
          valuePlaceholders.push(`($${o + 1}, $${o + 2}, $${o + 3}, $${o + 4}, 'India', $${o + 5}, TRUE)`);
          params.push(city.name, city.slug, city.state, city.state_code, city.sort_order || 10);
        });

        await pgPool.query(`
          INSERT INTO cities (name, slug, state, state_code, country, sort_order, is_active)
          VALUES ${valuePlaceholders.join(', ')}
          ON CONFLICT (slug) DO UPDATE SET 
            name = EXCLUDED.name,
            state = EXCLUDED.state,
            state_code = EXCLUDED.state_code,
            sort_order = EXCLUDED.sort_order;
        `, params).catch((err) => { console.warn('[Seed Chunk Error Cities]:', err.message); });
      }
    }
  } catch (citySeedErr) {
    console.warn('[Seed Error Cities]:', citySeedErr.message);
  }

  // Idempotently seed Verified Jaipur Residential Societies Dataset
  try {
    const { seedJaipurSocieties } = require('../data/jaipurSocieties');
    await seedJaipurSocieties(query);
  } catch (jaipurSeedErr) {
    console.warn('[Seed Error Jaipur Societies]:', jaipurSeedErr.message);
  }

  // Idempotently seed & reorganize Consolidated Business Categories & Subcategories
  try {
    const { DISCOVERY_CATEGORIES } = require('../data/discoveryCategories');

    // Deactivate removed/consolidated legacy slugs without deleting referenced rows
    await pgPool.query(
      `UPDATE categories SET is_active = FALSE WHERE slug IN ('hobbies', 'scrap-buyers', 'registration-consultants')`
    ).catch(() => {});

    if (Array.isArray(DISCOVERY_CATEGORIES)) {
      for (const cat of DISCOVERY_CATEGORIES) {
        const catRes = await pgPool.query(`
          INSERT INTO categories (name, slug, type, parent_id, icon_url, image_url, display_order, is_active)
          VALUES ($1, $2, $3, NULL, $4, $5, $6, TRUE)
          ON CONFLICT (slug) DO UPDATE SET 
            name = EXCLUDED.name,
            type = EXCLUDED.type,
            parent_id = NULL,
            icon_url = COALESCE(EXCLUDED.icon_url, categories.icon_url),
            image_url = COALESCE(EXCLUDED.image_url, categories.image_url),
            display_order = EXCLUDED.display_order,
            is_active = TRUE
          RETURNING category_id;
        `, [cat.name, cat.slug, cat.type || 'all', cat.icon_url, cat.image_url, cat.display_order || 0]).catch(() => ({ rows: [] }));

        const parentId = catRes.rows?.[0]?.category_id;
        if (parentId && Array.isArray(cat.subcategories) && cat.subcategories.length > 0) {
          for (let sIdx = 0; sIdx < cat.subcategories.length; sIdx++) {
            const sub = cat.subcategories[sIdx];
            await pgPool.query(`
              INSERT INTO categories (name, slug, type, parent_id, display_order, is_active)
              VALUES ($1, $2, $3, $4, $5, TRUE)
              ON CONFLICT (slug) DO UPDATE SET
                name = EXCLUDED.name,
                parent_id = EXCLUDED.parent_id,
                display_order = EXCLUDED.display_order,
                is_active = TRUE;
            `, [sub.name, sub.slug, cat.type || 'all', parentId, sIdx + 1]).catch(() => {});
          }
        }
      }
    }
  } catch (catSeedErr) {
    console.warn('[Seed Error Categories]:', catSeedErr.message);
  }


}

async function removeDuplicateVendors() {
  try {
    const res = await query(`SELECT vendor_id, society_id, store_name FROM vendors ORDER BY vendor_id ASC`);
    if (!res.rows || res.rows.length === 0) return { removedCount: 0 };

    const seenStoreNames = new Map();
    const duplicatesToRemove = [];

    for (const v of res.rows) {
      const societyId = String(v.society_id || 1);
      const sNameNorm = v.store_name ? String(v.store_name).trim().toLowerCase().replace(/\s+/g, ' ') : '';
      const currentVendorId = Number(v.vendor_id);

      if (!sNameNorm) continue;

      const sKey = `${societyId}:${sNameNorm}`;

      // Skip deduplication for core seed vendors (IDs 1-20, 79, 89, 90, 104, 1409, 1410) to strictly protect production & seed data
      const isProtectedSeedVendor = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 79, 89, 90, 104, 1409, 1410].includes(currentVendorId);

      if (seenStoreNames.has(sKey)) {
        const keptVendorId = seenStoreNames.get(sKey);
        if (!isProtectedSeedVendor) {
          duplicatesToRemove.push({ duplicateVendorId: currentVendorId, keptVendorId });
        }
      } else {
        seenStoreNames.set(sKey, currentVendorId);
      }
    }

    for (const dup of duplicatesToRemove) {
      const { duplicateVendorId, keptVendorId } = dup;
      await query(`UPDATE items SET vendor_id = ? WHERE vendor_id = ?`, [keptVendorId, duplicateVendorId]).catch(() => {});
      await query(`UPDATE orders SET vendor_id = ? WHERE vendor_id = ?`, [keptVendorId, duplicateVendorId]).catch(() => {});
      await query(`UPDATE subscriptions SET vendor_id = ? WHERE vendor_id = ?`, [keptVendorId, duplicateVendorId]).catch(() => {});
      await query(`UPDATE payments SET vendor_id = ? WHERE vendor_id = ?`, [keptVendorId, duplicateVendorId]).catch(() => {});

      await query(`DELETE FROM vendors WHERE vendor_id = ?`, [duplicateVendorId]);
    }

    return { removedCount: duplicatesToRemove.length };
  } catch (err) {
    console.error('[Deduplication Error] Failed to remove duplicate shops:', err.message);
    return { removedCount: 0, error: err.message };
  }
}

async function removeDuplicateSocieties() {
  try {
    const res = await query(
      `SELECT society_id, society_name, city, pincode, status
       FROM societies
       ORDER BY CASE WHEN LOWER(COALESCE(status, '')) = 'active' THEN 0 ELSE 1 END, society_id ASC`
    );
    if (!res.rows || res.rows.length === 0) return { removedCount: 0 };

    const seenSocieties = new Map();
    const duplicatesToRemove = [];

    for (const soc of res.rows) {
      const nameNorm = soc.society_name ? String(soc.society_name).trim().replace(/\s+/g, ' ').toLowerCase() : '';
      const cityNorm = soc.city ? String(soc.city).trim().toLowerCase() : '';
      const pinNorm = soc.pincode ? String(soc.pincode).trim() : '';
      if (!nameNorm) continue;

      const key = `${nameNorm}::${cityNorm}::${pinNorm}`;
      const currentSocId = Number(soc.society_id);

      if (seenSocieties.has(key)) {
        const keptSocId = seenSocieties.get(key);
        duplicatesToRemove.push({ duplicateSocId: currentSocId, keptSocId });
      } else {
        seenSocieties.set(key, currentSocId);
      }
    }

    for (const dup of duplicatesToRemove) {
      const { duplicateSocId, keptSocId } = dup;
      await query(`UPDATE vendors SET society_id = ? WHERE society_id = ?`, [keptSocId, duplicateSocId]).catch(() => {});
      await query(`UPDATE users SET society_id = ? WHERE society_id = ?`, [keptSocId, duplicateSocId]).catch(() => {});
      await query(`DELETE FROM societies WHERE society_id = ?`, [duplicateSocId]).catch(() => {});
    }

    return { removedCount: duplicatesToRemove.length };
  } catch (err) {
    console.error('[Deduplication Error] Failed to remove duplicate societies:', err.message);
    return { removedCount: 0, error: err.message };
  }
}

async function removeDuplicateLocations() {
  try {
    const res = await query(`SELECT location_id, area, city, state, pincode FROM locations ORDER BY location_id ASC`);
    if (!res.rows || res.rows.length === 0) return { removedCount: 0 };

    const seenLocations = new Map();
    const duplicatesToRemove = [];

    for (const loc of res.rows) {
      const areaNorm = loc.area ? String(loc.area).trim().replace(/\s+/g, ' ').toLowerCase() : '';
      const cityNorm = loc.city ? String(loc.city).trim().toLowerCase() : '';
      const pinNorm = loc.pincode ? String(loc.pincode).trim() : '';
      if (!areaNorm) continue;

      const key = `${areaNorm}::${cityNorm}::${pinNorm}`;
      const currentLocId = Number(loc.location_id);

      if (seenLocations.has(key)) {
        const keptLocId = seenLocations.get(key);
        duplicatesToRemove.push({ duplicateLocId: currentLocId, keptLocId });
      } else {
        seenLocations.set(key, currentLocId);
      }
    }

    for (const dup of duplicatesToRemove) {
      const { duplicateLocId, keptLocId } = dup;
      await query(`UPDATE vendors SET location_id = ? WHERE location_id = ?`, [keptLocId, duplicateLocId]).catch(() => {});
      await query(`DELETE FROM locations WHERE location_id = ?`, [duplicateLocId]).catch(() => {});
    }

    return { removedCount: duplicatesToRemove.length };
  } catch (err) {
    console.error('[Deduplication Error] Failed to remove duplicate locations:', err.message);
    return { removedCount: 0, error: err.message };
  }
}

/**
 * Cleans non-sensitive transactional database tables while strictly preserving 
 * admin credentials, sub_admins, platform_config, support_contacts, and CMS pages.
 */
async function cleanDatabaseTables(options = {}) {
  const cleanedTables = [];
  const preservedTables = [
    'platform_config (Admin Password Hash, GST, Platform Settings)',
    'sub_admins (Super Admin & Sub-Admin Credentials/RBAC)',
    'support_contacts (Support Phone, Email & Address)',
    'support_sla_config (SLA Policy Settings)',
    'support_tags (Support Tags)',
    'cms_pages (Legal & CMS Text Pages)'
  ];

  const tablesToClean = [
    'order_details',
    'orders',
    'payments',
    'subscriptions',
    'items',
    'enquiries',
    'support_tickets',
    'ticket_messages',
    'ticket_attachments',
    'backend_audit_logs',
    'notifications',
    'vendors',
    'societies',
    'locations',
    'users'
  ];

  for (const table of tablesToClean) {
    try {
      await query(`TRUNCATE TABLE ${table} CASCADE`);
      cleanedTables.push(table);
    } catch (err) {
      try {
        await query(`DELETE FROM ${table}`);
        cleanedTables.push(table);
      } catch (_) {}
    }
  }



  // Clear in-memory fallback stores
  try {
    const supportController = require('../controllers/Support/supportController');
    if (supportController && supportController.memoryStore) {
      supportController.memoryStore.tickets = [];
      supportController.memoryStore.messages = [];
      supportController.memoryStore.attachments = [];
    }
  } catch (_) {}

  console.log('[Database Cleanup] Successfully cleaned transactional tables while preserving admin credentials.');

  return {
    success: true,
    message: 'Database data cleaned successfully while preserving sensitive admin credentials, sub_admins, platform_config, support_contacts, and CMS pages.',
    cleanedTables,
    preservedTables
  };
}

/**
 * Recalculates and updates avg_rating, rating_count, and total_ratings_sum on vendors table.
 */
async function recalculateVendorRating(vendorId) {
  try {
    const vId = Number(vendorId);
    if (!vId || isNaN(vId)) return { avg_rating: 0, rating_count: 0 };

    const res = await query(
      `SELECT COUNT(*) as count, COALESCE(AVG(rating), 0) as avg, COALESCE(SUM(rating), 0) as sum FROM vendor_ratings WHERE vendor_id = ? AND status = 'PUBLISHED'`,
      [vId]
    );

    const count = parseInt(res.rows[0]?.count || 0, 10);
    const rawAvg = parseFloat(res.rows[0]?.avg || 0);
    const sum = parseFloat(res.rows[0]?.sum || 0);
    const avgRating = Math.round(rawAvg * 100) / 100;

    await query(
      `UPDATE vendors SET avg_rating = ?, rating_count = ?, total_ratings_sum = ? WHERE vendor_id = ?`,
      [avgRating, count, sum, vId]
    );

    return { avg_rating: avgRating, rating_count: count, total_ratings_sum: sum };
  } catch (err) {
    console.error('[Recalculate Rating Error]:', err.message);
    return { avg_rating: 0, rating_count: 0 };
  }
}

/**
 * Closes PostgreSQL database connection pool cleanly during process termination.
 */
async function closeDb() {
  if (pgPool) {
    await pgPool.end();
  }
}

function setPool(pool) {
  pgPool = pool;
}

module.exports = {
  initDb,
  setPool,
  query,
  withTransaction,
  closeDb,
  genPublicId,
  getDbType,
  removeDuplicateVendors,
  removeDuplicateSocieties,
  removeDuplicateLocations,
  recalculateVendorRating,
  cleanDatabaseTables,
  DatabaseError
};

