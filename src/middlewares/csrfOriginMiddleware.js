const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function normalizeOrigin(rawValue) {
    if (typeof rawValue !== 'string') return null;
    const trimmed = rawValue.trim();
    if (!trimmed || trimmed.toLowerCase() === 'null') return null;

    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
        return parsed.origin.toLowerCase();
    } catch (_) {
        return null;
    }
}

function getConfiguredAllowedOrigins(env = process.env) {
    const raw = env.ALLOWED_ORIGIN || env.CORS_ORIGIN || '';
    const origins = new Set();

    for (const part of String(raw).split(',')) {
        const normalized = normalizeOrigin(part);
        if (normalized) {
            origins.add(normalized);
        }
    }

    return origins;
}

function deriveRequestTargetOrigin(req, env = process.env) {
    const rawHost = typeof req.get === 'function'
        ? req.get('host')
        : req.headers?.host;

    if (typeof rawHost !== 'string' || !rawHost.trim()) {
        return null;
    }

    const host = rawHost.trim();
    const isLoopbackHost = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host);
    const isHttps =
        Boolean(req.secure) ||
        req.protocol === 'https' ||
        (env.CADDY_HTTPS === 'true' && !isLoopbackHost);

    return normalizeOrigin(`${isHttps ? 'https' : 'http'}://${host}`);
}

function extractRequestOrigin(req) {
    const headers = req.headers || {};

    // If Origin is explicitly present (including "null" from sandboxed iframes),
    // never fall back to Referer.
    if (headers.origin !== undefined) {
        return {
            origin: normalizeOrigin(String(headers.origin)),
            source: 'origin',
            rawPresent: true
        };
    }

    if (headers.referer !== undefined) {
        return {
            origin: normalizeOrigin(String(headers.referer)),
            source: 'referer',
            rawPresent: true
        };
    }

    return {
        origin: null,
        source: null,
        rawPresent: false
    };
}

function createCsrfOriginMiddleware(options = {}) {
    const getEnv = typeof options.getEnv === 'function'
        ? options.getEnv
        : () => process.env;

    return function requireSameOriginForMutations(req, res, next) {
        const method = String(req.method || 'GET').toUpperCase();
        if (SAFE_METHODS.has(method)) {
            return next();
        }

        const env = getEnv();
        const { origin: requestOrigin } = extractRequestOrigin(req);

        if (!requestOrigin) {
            return res.status(403).json({
                success: false,
                error: 'Forbidden: missing or invalid Origin header for state-changing request.'
            });
        }

        const configuredOrigins = getConfiguredAllowedOrigins(env);
        const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();

        // Reject sibling-subdomain ("same-site") or cross-site requests unless explicitly allowlisted
        if (secFetchSite === 'same-site' || secFetchSite === 'cross-site') {
            if (!configuredOrigins.has(requestOrigin)) {
                return res.status(403).json({
                    success: false,
                    error: 'Forbidden: cross-origin or sibling-subdomain request rejected.'
                });
            }
        }

        if (configuredOrigins.size > 0) {
            if (!configuredOrigins.has(requestOrigin)) {
                return res.status(403).json({
                    success: false,
                    error: 'Forbidden: untrusted request origin.'
                });
            }
            return next();
        }

        const targetOrigin = deriveRequestTargetOrigin(req, env);
        if (!targetOrigin || requestOrigin !== targetOrigin) {
            return res.status(403).json({
                success: false,
                error: 'Forbidden: cross-origin or sibling-subdomain request rejected.'
            });
        }

        return next();
    };
}

const requireSameOriginForMutations = createCsrfOriginMiddleware();

module.exports = {
    SAFE_METHODS,
    normalizeOrigin,
    getConfiguredAllowedOrigins,
    deriveRequestTargetOrigin,
    extractRequestOrigin,
    createCsrfOriginMiddleware,
    requireSameOriginForMutations
};