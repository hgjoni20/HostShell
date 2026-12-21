const net = require('net');

const DEFAULT_MAX_ENTRIES = 10000;
const ALLOWED_TRUST_PROXY_PRESETS = new Set(['loopback', 'linklocal', 'uniquelocal']);

function isValidTrustedProxyEntry(entry) {
    const value = String(entry || '').trim().toLowerCase();
    if (!value) return false;
    if (ALLOWED_TRUST_PROXY_PRESETS.has(value)) return true;

    const slashIndex = value.indexOf('/');
    if (slashIndex === -1) {
        return net.isIP(value) !== 0;
    }

    const addr = value.slice(0, slashIndex);
    const prefixStr = value.slice(slashIndex + 1);
    if (!/^\d+$/.test(prefixStr)) return false;

    const ipVersion = net.isIP(addr);
    const prefix = Number(prefixStr);
    // Reject /0 catch-all ranges (equivalent to unrestricted trust proxy)
    if (ipVersion === 4) return prefix >= 1 && prefix <= 32;
    if (ipVersion === 6) return prefix >= 1 && prefix <= 128;
    return false;
}

function resolveTrustProxy(env = process.env, options = {}) {
    const onWarn = typeof options.onWarn === 'function' ? options.onWarn : (msg) => console.warn(msg);
    const raw = String(env?.TRUST_PROXY ?? '').trim();

    if (!raw) {
        if (env?.ENABLE_CADDY === 'true' && env?.CADDY_IN_DOCKER !== 'true') {
            return 'loopback';
        }
        return false;
    }

    if (/^(false|0|off|none)$/i.test(raw)) {
        return false;
    }

    if (/^(true|\*|all)$/i.test(raw)) {
        onWarn(
            '[SECURITY WARNING] Unrestricted TRUST_PROXY ("' + raw + '") is rejected. ' +
            'Use explicit trusted proxy IPs/CIDRs or "loopback". Falling back to false.'
        );
        return false;
    }

    const entries = raw
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);

    if (entries.length === 0 || !entries.every(isValidTrustedProxyEntry)) {
        onWarn(
            '[SECURITY WARNING] Invalid or overly broad TRUST_PROXY ("' + raw + '") rejected. ' +
            'Specify trusted IPs, CIDRs, or presets (loopback, linklocal, uniquelocal). Falling back to false.'
        );
        return false;
    }

    return entries.length === 1 ? entries[0] : entries;
}

function normalizeIp(rawIp) {
    const value = String(rawIp || '').trim();
    if (!value) return '';
    if (value.startsWith('::ffff:')) {
        const mapped = value.slice(7);
        if (net.isIP(mapped) === 4) {
            return mapped;
        }
    }
    return value;
}

function getVerifiedClientIp(req) {
    const socketAddr = req?.socket?.remoteAddress || req?.connection?.remoteAddress || '';
    const hasApp = typeof req?.app?.get === 'function';
    const trustProxy = hasApp ? req.app.get('trust proxy') : false;

    if (hasApp && !trustProxy) {
        return normalizeIp(socketAddr || req?.ip) || 'unknown';
    }

    if (hasApp && trustProxy) {
        return normalizeIp(req?.ip || socketAddr) || 'unknown';
    }

    return normalizeIp(socketAddr || req?.ip) || 'unknown';
}

function getAuthenticatedIdentity(req) {
    const userId =
        req?.user?.id ??
        req?.user?.userId ??
        req?.user?.sub ??
        req?.auth?.userId ??
        req?.auth?.id ??
        req?.session?.userId ??
        null;

    if (userId !== null && userId !== undefined && String(userId).trim() !== '') {
        return `user:${String(userId).trim()}`;
    }

    const email = req?.user?.email;
    if (typeof email === 'string' && email.trim() !== '') {
        return `user:${email.trim().toLowerCase()}`;
    }

    return null;
}

function deriveRateLimitKey(req, options = {}) {
    if (typeof options.keyGenerator === 'function') {
        const customKey = options.keyGenerator(req);
        if (customKey !== undefined && customKey !== null && String(customKey).trim() !== '') {
            return String(customKey).trim();
        }
    }

    const mode = String(options.keyBy || 'auto').trim().toLowerCase();
    const prefix = options.keyPrefix ? `${String(options.keyPrefix).trim()}:` : '';

    if (mode === 'ip') {
        return `${prefix}ip:${getVerifiedClientIp(req)}`;
    }

    const identity = getAuthenticatedIdentity(req);
    if (identity) {
        return `${prefix}${identity}`;
    }

    return `${prefix}ip:${getVerifiedClientIp(req)}`;
}

function createRateLimit(maxRequests, windowMs, options = {}) {
    const hits = new Map();
    const message = options.message || 'Too many requests. Please wait before trying again.';
    const cleanupIntervalMs = options.cleanupIntervalMs || Math.min(windowMs, 60 * 1000);
    const parsedMaxEntries = Number(options.maxEntries);
    const maxEntries =
        Number.isFinite(parsedMaxEntries) && parsedMaxEntries >= 1
            ? Math.floor(parsedMaxEntries)
            : DEFAULT_MAX_ENTRIES;

    const timer = setInterval(() => {
        const now = Date.now();
        for (const [key, record] of hits.entries()) {
            if (now > record.resetAt) {
                hits.delete(key);
            }
        }
    }, cleanupIntervalMs);

    if (typeof timer.unref === 'function') {
        timer.unref();
    }

    return (req, res, next) => {
        const key = deriveRateLimitKey(req, options);
        const now = Date.now();
        const record = hits.get(key);

        if (!record || now > record.resetAt) {
            if (hits.has(key)) {
                hits.delete(key);
            }

            while (hits.size >= maxEntries) {
                const oldestKey = hits.keys().next().value;
                hits.delete(oldestKey);
            }

            hits.set(key, { count: 1, resetAt: now + windowMs });
            return next();
        }

        if (record.count >= maxRequests) {
            const retryAfterSeconds = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
            if (typeof res.setHeader === 'function') {
                res.setHeader('Retry-After', String(retryAfterSeconds));
            }
            return res.status(429).json({
                success: false,
                error: message
            });
        }

        record.count++;
        next();
    };
}

module.exports = {
    createRateLimit,
    resolveTrustProxy,
    isValidTrustedProxyEntry,
    normalizeIp,
    getVerifiedClientIp,
    getAuthenticatedIdentity,
    deriveRateLimitKey,
    DEFAULT_MAX_ENTRIES
};