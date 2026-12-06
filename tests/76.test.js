const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const authRoutesPath = path.resolve(__dirname, '../src/routes/authRoutes.js');
const deployRoutesPath = path.resolve(__dirname, '../src/routes/deployRoutes.js');

test('[SECURITY #76] Shared rate limiter with periodic cleanup and route coverage', async (t) => {
    const authSrc = fs.readFileSync(authRoutesPath, 'utf8');
    const deploySrc = fs.readFileSync(deployRoutesPath, 'utf8');

    await t.test('Shared rateLimit middleware exists with periodic prune and timer.unref()', () => {
        const candidates = [
            path.resolve(__dirname, '../src/middlewares/rateLimit.js'),
            path.resolve(__dirname, '../src/middlewares/rateLimiter.js')
        ];
        const found = candidates.find((p) => fs.existsSync(p));
        assert.ok(found, 'Expected a shared rate limit middleware in src/middlewares/');

        const mwSrc = fs.readFileSync(found, 'utf8');
        assert.match(mwSrc, /setInterval\s*\(/, 'Expected periodic cleanup via setInterval');
        assert.match(mwSrc, /\.unref\s*\(\)/, 'Expected interval handle .unref() so event loop is not blocked');
    });

    await t.test('authRoutes and deployRoutes do not keep unbounded local hits Map', () => {
        assert.doesNotMatch(authSrc, /new\s+Map\s*\(\)/, 'authRoutes should use shared rate limiter instead of local Map');
        assert.doesNotMatch(deploySrc, /new\s+Map\s*\(\)/, 'deployRoutes should use shared rate limiter instead of local Map');
    });

    await t.test('deployRoutes applies rate limiting to check-name, rename, and restart routes', () => {
        const checkNameLine = deploySrc.split(/\r?\n/).find((l) => l.includes('/services/check-name'));
        const renameLine = deploySrc.split(/\r?\n/).find((l) => l.includes('/services/:name/rename'));
        const restartLine = deploySrc.split(/\r?\n/).find((l) => l.includes('/services/:name/restart'));

        assert.ok(checkNameLine, 'Missing /services/check-name route in deployRoutes.js');
        assert.ok(renameLine, 'Missing /services/:name/rename route in deployRoutes.js');
        assert.ok(restartLine, 'Missing /services/:name/restart route in deployRoutes.js');

        assert.match(checkNameLine, /RateLimit|rateLimit/i, 'Expected rate limit on /services/check-name');
        assert.match(renameLine, /RateLimit|rateLimit/i, 'Expected rate limit on /services/:name/rename');
        assert.match(restartLine, /RateLimit|rateLimit/i, 'Expected rate limit on /services/:name/restart');
    });
});