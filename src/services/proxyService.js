const http = require('http');
const {
    normalizeServiceName,
    CADDY_IN_DOCKER
} = require('./caddyService');
const { getProjectByName } = require('./dbService');
const { getStaticPreviewMiddleware } = require('./staticService');
const { SERVICE_NAME_REGEX } = require('../middlewares/validateService');

const PREVIEW_SANDBOX_CSP = 'sandbox allow-forms allow-scripts';

function sanitizeUpstreamResponseHeaders(rawHeaders = {}) {
    const sanitized = {};
    for (const [key, value] of Object.entries(rawHeaders)) {
        const lower = key.toLowerCase();
        if (lower === 'set-cookie' || lower === 'content-security-policy') {
            continue;
        }
        sanitized[key] = value;
    }
    sanitized['content-security-policy'] = PREVIEW_SANDBOX_CSP;
    sanitized['x-content-type-options'] = 'nosniff';
    sanitized['referrer-policy'] = 'no-referrer';
    return sanitized;
}

function proxyToService(req, res, next) {
    const { name } = req.params;

    if (typeof name !== 'string' || !SERVICE_NAME_REGEX.test(name)) {
        return res.status(400).type('text/plain').send('400 Bad Request: Invalid service name.');
    }

    const project = getProjectByName(name);
    if (!project) {
        return res.status(404).type('text/plain').send('404 Not Found: Service does not exist.');
    }

    if (req.originalUrl === `/preview/${name}`) {
        return res.redirect(301, `/preview/${name}/`);
    }

    if (project.maintenance_mode) {
        res.setHeader('Retry-After', '60');
        return res.status(503).type('text/plain').send('503 Service Unavailable: Service is under maintenance.');
    }

    res.setHeader('Content-Security-Policy', PREVIEW_SANDBOX_CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    if (project.compute_plan === 'static') {
        const middleware = getStaticPreviewMiddleware(name);
        return middleware(req, res, (err) => {
            if (err) return next(err);
            if (!res.headersSent) {
                res.status(404).type('text/plain').send('404 Not Found: Static asset not found.');
            }
        });
    }

    const containerName = normalizeServiceName(project.name);
    const targetHost = CADDY_IN_DOCKER ? containerName : '127.0.0.1';
    const targetPort = CADDY_IN_DOCKER ? project.container_port : project.host_port;

    const forwardHeaders = { ...req.headers };
    delete forwardHeaders.cookie;
    delete forwardHeaders.authorization;
    delete forwardHeaders['proxy-authorization'];
    forwardHeaders.host = req.headers.host || `${targetHost}:${targetPort}`;

    const proxyReq = http.request(
        {
            hostname: targetHost,
            port: targetPort,
            path: req.url || '/',
            method: req.method,
            timeout: 30000,
            headers: forwardHeaders
        },
        (proxyRes) => {
            const safeHeaders = sanitizeUpstreamResponseHeaders(proxyRes.headers);
            res.writeHead(proxyRes.statusCode || 200, safeHeaders);
            proxyRes.pipe(res, { end: true });
        }
    );

    proxyReq.on('timeout', () => {
        proxyReq.destroy();
        if (!res.headersSent) {
            res.status(504).type('text/plain').send('504 Gateway Timeout: Upstream service did not respond in time.');
        }
    });

    proxyReq.on('error', () => {
        if (!res.headersSent) {
            res.status(502).type('text/plain').send(
                `502 Bad Gateway: Service "${project.name}" is currently unavailable (status: ${project.status}).`
            );
        }
    });

    req.on('aborted', () => proxyReq.destroy());
    req.pipe(proxyReq, { end: true });
}

module.exports = {
    PREVIEW_SANDBOX_CSP,
    sanitizeUpstreamResponseHeaders,
    proxyToService
};