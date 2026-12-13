const test = require('node:test');
const assert = require('node:assert/strict');

const { createRateLimit } = require('../src/middlewares/rateLimit');
const deployRoutes = require('../src/routes/deployRoutes');

function makeMockRes() {
    const headers = {};
    return {
        statusCode: 200,
        body: null,
        headers,
        setHeader(k, v) {
            headers[k.toLowerCase()] = v;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
}

test('createRateLimit returns 429 with Retry-After header when limit is exceeded', () => {
    const limiter = createRateLimit(2, 60_000);
    const req = { ip: '10.0.0.1' };
    let nextCalls = 0;

    limiter(req, makeMockRes(), () => nextCalls++);
    limiter(req, makeMockRes(), () => nextCalls++);
    assert.equal(nextCalls, 2);

    const res = makeMockRes();
    limiter(req, res, () => nextCalls++);

    assert.equal(nextCalls, 2);
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.success, false);

    const retryAfter = Number(res.headers['retry-after']);
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60);
});

test('createRateLimit caps hits Map and evicts oldest entry under distributed IPs', () => {
    const limiter = createRateLimit(1, 60_000, { maxEntries: 3 });

    // Fill cache with 3 distinct IPs (each hits its limit of 1)
    for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
        let passed = false;
        limiter({ ip }, makeMockRes(), () => { passed = true; });
        assert.equal(passed, true);
    }

    // 4th distinct IP must evict the oldest ('1.1.1.1')
    let fourthPassed = false;
    limiter({ ip: '4.4.4.4' }, makeMockRes(), () => { fourthPassed = true; });
    assert.equal(fourthPassed, true);

    // '1.1.1.1' was evicted, so it is allowed again
    let evictedAllowed = false;
    limiter({ ip: '1.1.1.1' }, makeMockRes(), () => { evictedAllowed = true; });
    assert.equal(evictedAllowed, true);

    // '3.3.3.3' is still tracked, so a 2nd request must be rejected with 429
    const blockedRes = makeMockRes();
    limiter({ ip: '3.3.3.3' }, blockedRes, () => {
        assert.fail('3.3.3.3 should still be rate limited');
    });
    assert.equal(blockedRes.statusCode, 429);
});

test('deployRoutes attaches rate limiting to all sensitive service endpoints', () => {
    const requiredRoutes = [
        { method: 'get', path: '/services/check' },
        { method: 'patch', path: '/services/:name' },
        { method: 'patch', path: '/services/:name/maintenance' },
        { method: 'delete', path: '/services/:name' },
        { method: 'get', path: '/services/:name/logs' }
    ];

    for (const { method, path } of requiredRoutes) {
        const layer = deployRoutes.stack.find(
            (l) => l.route && l.route.path === path && l.route.methods[method]
        );
        assert.ok(layer, `Route ${method.toUpperCase()} ${path} must exist`);

        // First handler on each of these routes should be the rate limiter middleware
        assert.ok(
            layer.route.stack.length >= 2,
            `Route ${method.toUpperCase()} ${path} must have rate-limit middleware before controller`
        );
    }
});