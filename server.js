const express = require('express');
const cors = require('cors');
const path = require('path');
const authRoutes = require('./src/routes/authRoutes');
const deployRoutes = require('./src/routes/deployRoutes');
const { proxyToService } = require('./src/controllers/deployController');
const { errorHandler } = require('./src/middlewares/errorHandler');
const { startContainerMonitor } = require('./src/services/healthService');
const { startBackupScheduler } = require('./src/services/backupService');
const {
    startClientBackupScheduler,
    stopClientBackupScheduler
} = require('./src/services/clientBackupService');
const { startDockerCleanupScheduler } = require('./src/services/dockerService');

const app = express();
const PORT = process.env.PORT || 4000;

app.disable('x-powered-by');
app.set('trust proxy', 1);

// Internal preview proxy (disabled in production when Caddy subdomains are active)
const enablePreviewProxy = process.env.ENABLE_CADDY !== 'true' || process.env.ALLOW_SAME_ORIGIN_PREVIEW === 'true';

if (enablePreviewProxy) {
    app.use('/preview/:name', proxyToService);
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

const allowedOrigins = (process.env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

app.use(cors({
    credentials: true,
    origin(origin, callback) {
        if (!origin) return callback(null, true);
        if (allowedOrigins.length > 0 && allowedOrigins.includes(origin)) {
            return callback(null, true);
        }
        return callback(null, false);
    }
}));

app.use(express.json({ limit: '512kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api/auth', authRoutes);
app.use('/api', deployRoutes);

app.use(errorHandler);

if (require.main === module) {
    const server = app.listen(PORT, '0.0.0.0', () => {
        console.log(`HostShell listening on http://0.0.0.0:${PORT}`);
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