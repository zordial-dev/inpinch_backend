process.env.TZ = process.env.TZ || 'Asia/Kolkata';
const path = require('path');
const dotenv = require('dotenv');
dotenv.config();
if (!process.env.DATABASE_URL && !process.env.MESSAGECENTRAL_AUTH_TOKEN) {
  dotenv.config({ path: path.join(__dirname, 'src', 'controllers', 'Vendor', '.env') });
}
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const os = require('os');
const { initDb, closeDb, query } = require('./src/models/db');
const { validateEnv } = require('./src/config/env');
const { startSubscriptionCron } = require('./src/cron');
const { loggerMiddleware } = require('./src/middleware/loggerMiddleware');
const { compressionMiddleware } = require('./src/middleware/compression');
const { owaspSecurityHeaders } = require('./src/middleware/security');
const { istTimeMiddleware } = require('./src/middleware/istTimeMiddleware');
const logger = require('./src/utils/logger');

// ── Startup Environment Check ────────────────────────────────
validateEnv();

const routes = require('./src/routes');

// ── App Setup ────────────────────────────────────────────────
const app = express();

// Trust proxy for Render / Cloudflare SSL termination (ensures req.secure & req.protocol are https)
app.set('trust proxy', 1);

// ── OWASP Security & CORS Configuration ──────────────────────
const allowedCorsHeaders = [
    'Content-Type',
    'Authorization',
    'X-Platform-Client',
    'X-Request-ID',
    'X-Idempotency-Key',
    'Accept',
    'Access-Control-Request-Private-Network',
    'Cache-Control',
    'Pragma',
    'Expires',
    'X-Requested-With',
    'x-vendor-id',
    'x-user-id',
    'x-society-id',
    'x-society'
];

app.use(cors({
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: allowedCorsHeaders
}));

app.options(['/api/merchants/*', '/api/merchants', '/api/vendors/*', '/api/vendors', '*'], (req, res) => {
    const origin = req.headers.origin || '*';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', allowedCorsHeaders.join(', '));
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Max-Age', '86400');
    return res.sendStatus(204);
});

app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    if (req.method === 'OPTIONS') {
        const origin = req.headers.origin || '*';
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', allowedCorsHeaders.join(', '));
        res.setHeader('Access-Control-Max-Age', '86400');
        return res.sendStatus(204);
    }
    next();
});

app.use(owaspSecurityHeaders);
app.use(express.json({
    limit: '10mb',
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));

// ── Attach Performance Compression & Logging Middlewares ──────
app.use(compressionMiddleware);
app.use(loggerMiddleware);
app.use(istTimeMiddleware);

// ── Explicitly Mount Uploads & Static Directories ─────────────
const publicUploadsDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(publicUploadsDir)) {
    fs.mkdirSync(publicUploadsDir, { recursive: true });
}
const rootUploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(rootUploadsDir)) {
    fs.mkdirSync(rootUploadsDir, { recursive: true });
}

// Serve /uploads from public/uploads as primary, src/public/uploads and root ./uploads as fallbacks
app.use('/uploads', express.static(publicUploadsDir, { maxAge: '1d', etag: true }));
const srcPublicUploadsDir = path.join(__dirname, 'src', 'public', 'uploads');
if (fs.existsSync(srcPublicUploadsDir)) {
    app.use('/uploads', express.static(srcPublicUploadsDir, { maxAge: '1d', etag: true }));
}
app.use('/uploads', express.static(rootUploadsDir, { maxAge: '1d', etag: true }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 5000;

// ── OpenAPI 3.1 & Interactive Swagger UI Documentation ──────
const openApiSpecPath = path.join(__dirname, 'docs', 'openapi.json');

app.get('/openapi.json', (req, res) => {
    if (fs.existsSync(openApiSpecPath)) {
        res.setHeader('Content-Type', 'application/json');
        res.sendFile(openApiSpecPath);
    } else {
        res.status(404).json({ error: 'OpenAPI specification file not found' });
    }
});

app.get('/api-docs', (req, res) => {
    const swaggerHtml = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <title>InPinch API Documentation - Swagger UI</title>
      <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
      <style>
        body { margin: 0; padding: 0; background: #FAF9F6; }
        .swagger-ui .topbar { background-color: #0A1428; border-bottom: 3px solid #C5A880; }
        .swagger-ui .topbar a { max-width: 300px; }
      </style>
    </head>
    <body>
      <div id="swagger-ui"></div>
      <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
      <script>
        window.onload = function() {
          SwaggerUIBundle({
            url: "/openapi.json",
            dom_id: '#swagger-ui',
            deepLinking: true,
            presets: [
              SwaggerUIBundle.presets.apis,
              SwaggerUIBundle.SwaggerUIStandalonePreset
            ]
          });
        };
      </script>
    </body>
    </html>
    `;
    res.setHeader('Content-Type', 'text/html');
    res.send(swaggerHtml);
});

// ── Mount Centralized Routes Architecture ─────────────────────
app.use(routes);

// ── Legacy Backward-Compatibility Routes ─────────────────────
app.post('/registerVender', (req, res) => {
    req.url = '/api/vendors/register';
    app._router.handle(req, res);
});

app.get('/venderPanel/:venderId', (req, res) => {
    res.redirect(`/api/vendorPanel/${req.params.venderId}`);
});

// ── QR Code Shop Direct Link ─────────────────────────────────
app.get('/shop/:vendorId', async (req, res) => {
    try {
        const { vendorId } = req.params;
        const result = await query(
            `SELECT vendor_id, society_id, store_name FROM vendors WHERE vendor_id = ?`,
            [vendorId]
        );
        if (result.rows.length === 0) {
            return res.status(404).send('<h2>Shop not found</h2>');
        }
        const vendor = result.rows[0];
        const frontendOrigin = process.env.FRONTEND_URL || 'http://localhost:3000';
        res.redirect(`${frontendOrigin}/${vendor.society_id}/${vendor.vendor_id}`);
    } catch (err) {
        logger.error('QR shop redirect error', { error: err.message, vendorId: req.params.vendorId });
        res.status(500).send('<h2>Server error</h2>');
    }
});

// ── Global Error Handling Middleware ─────────────────────────
app.use((err, req, res, next) => {
    logger.error('Unhandled Application Error', {
        error: err.message,
        stack: err.stack,
        url: req.originalUrl,
        method: req.method,
        requestId: req.id
    });
    res.status(err.status || 500).json({
        error: process.env.NODE_ENV === 'production' ? 'Internal Server Error' : err.message,
        requestId: req.id
    });
});

// ── Database Init & Server Boot ──────────────────────────────
async function bootServer() {
    try {
        await initDb();

        startSubscriptionCron();

        const { initSocket } = require('./src/socket');

        const server = app.listen(PORT, '0.0.0.0', () => {
            const addr = server.address();
            const boundHost = typeof addr === 'object' && addr ? addr.address : '0.0.0.0';
            const boundPort = typeof addr === 'object' && addr ? addr.port : PORT;
            const nets = os.networkInterfaces();
            const lanIps = [];
            for (const ifaceList of Object.values(nets)) {
                for (const net of (ifaceList || [])) {
                    if (net.family === 'IPv4' && !net.internal) {
                        lanIps.push(net.address);
                    }
                }
            }
            console.log(`🚀 InPinch Server listening on ${boundHost}:${boundPort}`);
            console.log(`   ➜ Local:   http://localhost:${boundPort} (127.0.0.1:${boundPort})`);
            if (lanIps.length > 0) {
                lanIps.forEach((ip) => console.log(`   ➜ Network: http://${ip}:${boundPort}`));
            }
            console.log(`   ➜ Docs:    http://localhost:${boundPort}/api-docs`);
        }).on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                logger.error(`Port ${PORT} is already in use by another Node process. Run 'npx kill-port ${PORT}' or 'taskkill /F /IM node.exe' to free port ${PORT}.`);
                process.exit(1);
            } else {
                logger.error('Server boot error', { error: err.message });
                process.exit(1);
            }
        });

        initSocket(server);

        const gracefulShutdown = (signal) => {
            server.close(async () => {
                await closeDb();
                process.exit(0);
            });
        };

        process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
        process.on('SIGINT', () => gracefulShutdown('SIGINT'));
    } catch (err) {
        logger.error('Fatal Database initialization error', { error: err.message });
        process.exit(1);
    }
}

// ── Uncaught Exception Handlers ──────────────────────────────
process.on('unhandledRejection', (reason, promise) => {
    logger.error('Unhandled Rejection at Promise', { reason: reason?.message || reason });
});

process.on('uncaughtException', (err) => {
    logger.error('Uncaught Exception thrown', { error: err.message, stack: err.stack });
});

if (require.main === module) {
    bootServer();
}

module.exports = app;