function createRateLimit(maxRequests, windowMs, options = {}) {
    const hits = new Map();
    const message = options.message || 'Too many requests. Please wait before trying again.';
    const cleanupIntervalMs = options.cleanupIntervalMs || Math.min(windowMs, 60 * 1000);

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
            hits.set(key, { count: 1, resetAt: now + windowMs });
            return next();
        }

        if (record.count >= maxRequests) {
            return res.status(429).json({
                success: false,
                error: message
            });
        }

        record.count++;
        next();
    };
}

module.exports = { createRateLimit };