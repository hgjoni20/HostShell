const DEFAULT_MAX_ENTRIES = 10000;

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
        const key = req.ip || 'unknown';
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

module.exports = { createRateLimit, DEFAULT_MAX_ENTRIES };