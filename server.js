const express = require('express');
const cors = require('cors');
const path = require('path');
const authRoutes = require('./src/routes/authRoutes');
const deployRoutes = require('./src/routes/deployRoutes');
const { proxyToService } = require('./src/controllers/deployController');
const { errorHandler } = require('./src/middlewares/errorHandler');
const { resolveTrustProxy } = require('./src/middlewares/rateLimit');
const {
    normalizeOrigin,
    getConfiguredAllowedOrigins,
    requireSameOriginForMutations
} = require('./src/middlewares/csrfOriginMiddleware');
const { startContainerMonitor } = require('./src/services/healthService');
const { startBackupScheduler } = require('./src/services/backupService');
const {
    startClientBackupScheduler,
    stopClientBackupScheduler
} = require('./src/services/clientBackupService');
const { startDockerCleanupScheduler } = require('./src/services/dockerService');

const app = express();
const PORT = process.env.PORT || 4000;
const DEFAULT_HOST =
    process.env.NODE_ENV === 'production' && process.env.ENABLE_CADDY === 'true'
        ? '127.0.0.1'
        : '0.0.0.0';
const HOST = (process.env.HOST && process.env.HOST.trim()) || DEFAULT_HOST;
app.disable('x-powered-by');
app.set('trust proxy', resolveTrustProxy(process.env));

const PREVIEW_SANDBOX_CSP = 'sandbox allow-forms allow-scripts';

// Internal preview proxy (disabled in production when Caddy subdomains are active)
const enablePreviewProxy =
    process.env.ENABLE_CADDY !== 'true' || process.env.ALLOW_SAME_ORIGIN_PREVIEW === 'true';

if (enablePreviewProxy) {
    if (process.env.ALLOW_SAME_ORIGIN_PREVIEW === 'true') {
        console.warn(
            '[SECURITY WARNING] ALLOW_SAME_ORIGIN_PREVIEW=true is active. ' +
            'User apps on /preview/:name share the control panel host (sandbox CSP enforced). ' +
            'Disable this in production and use Caddy subdomain isolation.'
        );
    }

    app.use('/preview/:name', (_req, res, next) => {
        res.setHeader('Content-Security-Policy', PREVIEW_SANDBOX_CSP);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');

        // Defense-in-depth: strip Set-Cookie and prevent upstream apps from overriding sandbox CSP
        const origWriteHead = res.writeHead.bind(res);
        res.writeHead = (statusCode, statusMessage, headers) => {
            const rawHeaders = typeof statusMessage === 'object' ? statusMessage : headers;
            if (rawHeaders && typeof rawHeaders === 'object') {
                const sanitized = {};
                for (const [k, v] of Object.entries(rawHeaders)) {
                    const lower = k.toLowerCase();
                    if (lower === 'set-cookie' || lower === 'content-security-policy') continue;
                    sanitized[k] = v;
                }
                sanitized['Content-Security-Policy'] = PREVIEW_SANDBOX_CSP;
                sanitized['X-Content-Type-Options'] = 'nosniff';
                sanitized['Referrer-Policy'] = 'no-referrer';

                return typeof statusMessage === 'object'
                    ? origWriteHead(statusCode, sanitized)
                    : origWriteHead(statusCode, statusMessage, sanitized);
            }

            res.removeHeader('set-cookie');
            res.setHeader('Content-Security-Policy', PREVIEW_SANDBOX_CSP);
            return origWriteHead(statusCode, statusMessage, headers);
        };

        next();
    }, proxyToService);
} else {
    app.use('/preview/:name', (_req, res) => {
        res.status(404).type('text/plain').send('Preview proxy is disabled when Caddy subdomains are enabled.');
    });
}

// Security headers for control panel UI & API
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'"
    );
    if (process.env.CADDY_HTTPS === 'true') {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
});

app.use(cors({
    credentials: true,
    origin(origin, callback) {
        if (!origin) return callback(null, true);
        const allowedOrigins = getConfiguredAllowedOrigins(process.env);
        const normalized = normalizeOrigin(origin);
        if (normalized && allowedOrigins.size > 0 && allowedOrigins.has(normalized)) {
            return callback(null, true);
        }
        return callback(null, false);
    }
}));

app.use(express.json({ limit: '512kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api', requireSameOriginForMutations);
app.use('/api/auth', authRoutes);
app.use('/api', deployRoutes);

app.use(errorHandler);

if (require.main === module) {
    const server = app.listen(PORT, HOST, () => {
        console.log(`HostShell listening on http://${HOST}:${PORT}`);
        startContainerMonitor(30000);

        const parsedHours = parseInt(process.env.BACKUP_INTERVAL_HOURS || '24', 10);
        const backupHours = Number.isFinite(parsedHours) && parsedHours > 0 ? parsedHours : 24;
        startBackupScheduler(backupHours * 60 * 60 * 1000);

        startClientBackupScheduler();
        startDockerCleanupScheduler();
    });

    function handleShutdown() {
        stopClientBackupScheduler();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 5000).unref();
    }

    process.on('SIGTERM', handleShutdown);
    process.on('SIGINT', handleShutdown);
}

module.exports = { app };