const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');

const {
    createRateLimit,
    resolveTrustProxy,
    deriveRateLimitKey
} = require('../src/middlewares/rateLimit');

async function startTestServer(app) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(app);
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                server,
                baseUrl: `http://127.0.0.1:${addr.port}`
            });
        });
    });
}

async function closeServer(server) {
    return new Promise((resolve) => server.close(resolve));
}

test('[SECURITY #191] Explicit trust proxy resolution rejects unrestricted values', () => {
    const warnings = [];
    const onWarn = (msg) => warnings.push(msg);

    // Defaults: false without local Caddy, loopback when host Caddy is active
    assert.equal(resolveTrustProxy({}, { onWarn }), false);
    assert.equal(resolveTrustProxy({ ENABLE_CADDY: 'true', CADDY_IN_DOCKER: 'false' }, { onWarn }), 'loopback');
    assert.equal(resolveTrustProxy({ ENABLE_CADDY: 'true', CADDY_IN_DOCKER: 'true' }, { onWarn }), false);

    // Explicit disables
    assert.equal(resolveTrustProxy({ TRUST_PROXY: 'false', ENABLE_CADDY: 'true' }, { onWarn }), false);
    assert.equal(resolveTrustProxy({ TRUST_PROXY: '0' }, { onWarn }), false);

    // Explicit trusted proxies / CIDRs
    assert.equal(resolveTrustProxy({ TRUST_PROXY: 'loopback' }, { onWarn }), 'loopback');
    assert.deepEqual(
        resolveTrustProxy({ TRUST_PROXY: '127.0.0.1, 10.0.0.0/8' }, { onWarn }),
        ['127.0.0.1', '10.0.0.0/8']
    );

    // Unrestricted or unsafe values must be rejected
    assert.equal(resolveTrustProxy({ TRUST_PROXY: 'true' }, { onWarn }), false);
    assert.equal(resolveTrustProxy({ TRUST_PROXY: '*' }, { onWarn }), false);
    assert.equal(resolveTrustProxy({ TRUST_PROXY: '1' }, { onWarn }), false);
    assert.equal(resolveTrustProxy({ TRUST_PROXY: '0.0.0.0/0' }, { onWarn }), false);
    assert.equal(resolveTrustProxy({ TRUST_PROXY: '::/0' }, { onWarn }), false);
    assert.ok(warnings.length >= 5);
});

test('[SECURITY #191] Spoofed X-Forwarded-For headers cannot bypass rate limit when trust proxy is false', async (t) => {
    const app = express();
    app.set('trust proxy', resolveTrustProxy({}));
    app.get('/login', createRateLimit(2, 60_000), (req, res) => {
        res.json({ ok: true, ip: req.ip });
    });

    const { server, baseUrl } = await startTestServer(app);
    t.after(() => closeServer(server));

    const r1 = await fetch(`${baseUrl}/login`, { headers: { 'X-Forwarded-For': '203.0.113.10' } });
    const r2 = await fetch(`${baseUrl}/login`, { headers: { 'X-Forwarded-For': '203.0.113.11' } });
    const r3 = await fetch(`${baseUrl}/login`, { headers: { 'X-Forwarded-For': '203.0.113.12' } });

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
});

test('[SECURITY #191] Spoofed X-Forwarded-For headers from untrusted peers are ignored even with explicit proxy IP', async (t) => {
    const app = express();
    // Only 10.10.0.5 is trusted — our direct test connection from 127.0.0.1 is NOT trusted
    app.set('trust proxy', resolveTrustProxy({ TRUST_PROXY: '10.10.0.5' }));
    app.get('/login', createRateLimit(2, 60_000), (_req, res) => res.json({ ok: true }));

    const { server, baseUrl } = await startTestServer(app);
    t.after(() => closeServer(server));

    const r1 = await fetch(`${baseUrl}/login`, { headers: { 'X-Forwarded-For': '198.51.100.1' } });
    const r2 = await fetch(`${baseUrl}/login`, { headers: { 'X-Forwarded-For': '198.51.100.2' } });
    const r3 = await fetch(`${baseUrl}/login`, { headers: { 'X-Forwarded-For': '198.51.100.3' } });

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
});

test('[SECURITY #191] Behind trusted loopback proxy, leftmost spoofed X-Forwarded-For cannot bypass throttling', async (t) => {
    const app = express();
    app.set('trust proxy', resolveTrustProxy({ ENABLE_CADDY: 'true', CADDY_IN_DOCKER: 'false' }));
    app.get('/login', createRateLimit(2, 60_000), (req, res) => {
        res.json({ ok: true, key: deriveRateLimitKey(req) });
    });

    const { server, baseUrl } = await startTestServer(app);
    t.after(() => closeServer(server));

    // Trusted proxy (127.0.0.1) appends real client IP 198.51.100.77 on the right;
    // attacker rotates spoofed leftmost entries
    const r1 = await fetch(`${baseUrl}/login`, { headers: { 'X-Forwarded-For': '1.1.1.1, 198.51.100.77' } });
    const r2 = await fetch(`${baseUrl}/login`, { headers: { 'X-Forwarded-For': '2.2.2.2, 198.51.100.77' } });
    const r3 = await fetch(`${baseUrl}/login`, { headers: { 'X-Forwarded-For': '3.3.3.3, 198.51.100.77' } });

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);

    const body1 = await r1.json();
    assert.equal(body1.key, 'ip:198.51.100.77');
});

test('[SECURITY #191] Authenticated endpoints derive rate-limit key from user identity regardless of IP/header rotation', async (t) => {
    const app = express();
    app.set('trust proxy', resolveTrustProxy({ TRUST_PROXY: 'loopback' }));

    app.use((req, _res, next) => {
        const uid = req.headers['x-test-user-id'];
        if (uid) {
            req.user = { id: Number(uid) };
        }
        next();
    });

    app.post('/sensitive', createRateLimit(2, 60_000), (req, res) => {
        res.json({ ok: true, key: deriveRateLimitKey(req) });
    });

    const { server, baseUrl } = await startTestServer(app);
    t.after(() => closeServer(server));

    // Same user rotating IPs behind proxy still hits user:42 bucket
    const u42a = await fetch(`${baseUrl}/sensitive`, {
        method: 'POST',
        headers: { 'x-test-user-id': '42', 'X-Forwarded-For': '198.51.100.1' }
    });
    const u42b = await fetch(`${baseUrl}/sensitive`, {
        method: 'POST',
        headers: { 'x-test-user-id': '42', 'X-Forwarded-For': '198.51.100.2' }
    });
    const u42c = await fetch(`${baseUrl}/sensitive`, {
        method: 'POST',
        headers: { 'x-test-user-id': '42', 'X-Forwarded-For': '198.51.100.3' }
    });

    assert.equal(u42a.status, 200);
    assert.equal(u42b.status, 200);
    assert.equal(u42c.status, 429);

    const body = await u42a.json();
    assert.equal(body.key, 'user:42');

    // Different authenticated user gets an independent bucket
    const u99 = await fetch(`${baseUrl}/sensitive`, {
        method: 'POST',
        headers: { 'x-test-user-id': '99', 'X-Forwarded-For': '198.51.100.1' }
    });
    assert.equal(u99.status, 200);
});