const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-220-'));
const tempDbFile = path.join(tempBase, 'hostshell-test.db');

process.env.DB_PATH = tempDbFile;
process.env.DB_FILE = tempDbFile;
process.env.SQLITE_DB_PATH = tempDbFile;
process.env.SKIP_DEFAULT_USER_SEED = 'true';

const {
    createCsrfOriginMiddleware,
    normalizeOrigin
} = require('../src/middlewares/csrfOriginMiddleware');
const { app } = require('../server');

function invokeMiddleware(middleware, reqOverrides = {}) {
    return new Promise((resolve) => {
        const headers = {};
        for (const [k, v] of Object.entries(reqOverrides.headers || {})) {
            headers[k.toLowerCase()] = v;
        }

        const req = {
            method: reqOverrides.method || 'POST',
            protocol: reqOverrides.protocol || 'https',
            secure: reqOverrides.secure ?? (reqOverrides.protocol !== 'http'),
            headers,
            get(name) {
                return headers[String(name).toLowerCase()];
            }
        };

        let statusCode = 200;
        let jsonBody = null;
        let nextCalled = false;

        const res = {
            status(code) {
                statusCode = code;
                return this;
            },
            json(payload) {
                jsonBody = payload;
                resolve({ nextCalled, statusCode, jsonBody });
                return this;
            }
        };

        middleware(req, res, () => {
            nextCalled = true;
            resolve({ nextCalled, statusCode, jsonBody });
        });
    });
}

function sendHttpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port,
                path: reqPath,
                method,
                headers
            },
            (res) => {
                let raw = '';
                res.on('data', (chunk) => {
                    raw += chunk;
                });
                res.on('end', () => {
                    let parsed = null;
                    try {
                        parsed = JSON.parse(raw);
                    } catch (_) {
                        parsed = raw;
                    }
                    resolve({ statusCode: res.statusCode, headers: res.headers, body: parsed });
                });
            }
        );

        req.on('error', reject);
        if (body !== null) {
            req.write(body);
        }
        req.end();
    });
}

describe('Issue #220 — Origin/CSRF validation on state-changing API routes', () => {
    let server;
    let serverPort;

    before(async () => {
        await new Promise((resolve) => {
            server = app.listen(0, '127.0.0.1', () => {
                serverPort = server.address().port;
                resolve();
            });
        });
    });

    after(async () => {
        if (server) {
            await new Promise((resolve) => server.close(resolve));
        }
        fs.rmSync(tempBase, { recursive: true, force: true });
    });

    describe('1. Middleware unit tests (csrfOriginMiddleware.js)', () => {
        it('allows safe methods (GET, HEAD, OPTIONS) without Origin or Referer', async () => {
            const middleware = createCsrfOriginMiddleware({
                getEnv: () => ({ ALLOWED_ORIGIN: 'https://panel.example.com' })
            });

            for (const method of ['GET', 'HEAD', 'OPTIONS']) {
                const res = await invokeMiddleware(middleware, {
                    method,
                    headers: { host: 'panel.example.com' }
                });
                assert.equal(res.nextCalled, true);
            }
        });

        it('allows mutating requests from configured ALLOWED_ORIGIN (normalizing trailing slash)', async () => {
            const middleware = createCsrfOriginMiddleware({
                getEnv: () => ({ ALLOWED_ORIGIN: 'https://panel.example.com/' })
            });

            for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
                const res = await invokeMiddleware(middleware, {
                    method,
                    headers: {
                        host: 'panel.example.com',
                        origin: 'https://panel.example.com',
                        'sec-fetch-site': 'same-origin'
                    }
                });
                assert.equal(res.nextCalled, true);
            }
        });

        it('blocks hostile sibling-subdomain Origin on POST /redeploy and other mutations', async () => {
            const middleware = createCsrfOriginMiddleware({
                getEnv: () => ({ ALLOWED_ORIGIN: 'https://panel.example.com' })
            });

            const res = await invokeMiddleware(middleware, {
                method: 'POST',
                headers: {
                    host: 'panel.example.com',
                    origin: 'https://evil-app.example.com',
                    'sec-fetch-site': 'same-site'
                }
            });

            assert.equal(res.nextCalled, false);
            assert.equal(res.statusCode, 403);
            assert.equal(res.jsonBody.success, false);
        });

        it('blocks missing Origin and Referer on mutating requests', async () => {
            const middleware = createCsrfOriginMiddleware({
                getEnv: () => ({ ALLOWED_ORIGIN: 'https://panel.example.com' })
            });

            const res = await invokeMiddleware(middleware, {
                method: 'POST',
                headers: { host: 'panel.example.com' }
            });

            assert.equal(res.nextCalled, false);
            assert.equal(res.statusCode, 403);
        });

        it('blocks Origin: null (sandboxed iframe) even if Referer is spoofed or valid', async () => {
            const middleware = createCsrfOriginMiddleware({
                getEnv: () => ({ ALLOWED_ORIGIN: 'https://panel.example.com' })
            });

            const res = await invokeMiddleware(middleware, {
                method: 'POST',
                headers: {
                    host: 'panel.example.com',
                    origin: 'null',
                    referer: 'https://panel.example.com/dashboard'
                }
            });

            assert.equal(res.nextCalled, false);
            assert.equal(res.statusCode, 403);
        });

        it('supports Referer fallback when Origin is absent, and rejects hostile sibling Referer', async () => {
            const middleware = createCsrfOriginMiddleware({
                getEnv: () => ({ ALLOWED_ORIGIN: 'https://panel.example.com' })
            });

            const validRes = await invokeMiddleware(middleware, {
                method: 'POST',
                headers: {
                    host: 'panel.example.com',
                    referer: 'https://panel.example.com/services/demo'
                }
            });
            assert.equal(validRes.nextCalled, true);

            const hostileRes = await invokeMiddleware(middleware, {
                method: 'POST',
                headers: {
                    host: 'panel.example.com',
                    referer: 'https://evil.example.com/attack'
                }
            });
            assert.equal(hostileRes.nextCalled, false);
            assert.equal(hostileRes.statusCode, 403);
        });

        it('derives exact panel target origin when ALLOWED_ORIGIN is unset and blocks scheme/port/subdomain mismatches', async () => {
            const middleware = createCsrfOriginMiddleware({
                getEnv: () => ({ CADDY_HTTPS: 'true' })
            });

            const valid = await invokeMiddleware(middleware, {
                method: 'POST',
                protocol: 'http',
                secure: false,
                headers: {
                    host: 'panel.example.com',
                    origin: 'https://panel.example.com'
                }
            });
            assert.equal(valid.nextCalled, true);

            const sibling = await invokeMiddleware(middleware, {
                method: 'POST',
                protocol: 'http',
                secure: false,
                headers: {
                    host: 'panel.example.com',
                    origin: 'https://tenant.example.com'
                }
            });
            assert.equal(sibling.nextCalled, false);
            assert.equal(sibling.statusCode, 403);

            const downgrade = await invokeMiddleware(middleware, {
                method: 'POST',
                protocol: 'http',
                secure: false,
                headers: {
                    host: 'panel.example.com',
                    origin: 'http://panel.example.com'
                }
            });
            assert.equal(downgrade.nextCalled, false);
            assert.equal(downgrade.statusCode, 403);
        });

        it('rejects non-HTTP(S) schemes in normalizeOrigin', () => {
            assert.equal(normalizeOrigin('javascript:alert(1)'), null);
            assert.equal(normalizeOrigin('file:///etc/passwd'), null);
            assert.equal(normalizeOrigin('null'), null);
            assert.equal(normalizeOrigin('HTTPS://Panel.Example.COM:443/path'), 'https://panel.example.com');
        });
    });

    describe('2. Integration tests against Express app (server.js)', () => {
        it('rejects POST /api/services/demo-app/redeploy with sibling-subdomain Origin (403)', async () => {
            const prevAllowed = process.env.ALLOWED_ORIGIN;
            process.env.ALLOWED_ORIGIN = `http://127.0.0.1:${serverPort}`;

            try {
                const res = await sendHttpRequest(serverPort, {
                    method: 'POST',
                    reqPath: '/api/services/demo-app/redeploy',
                    headers: {
                        Origin: 'http://evil-app.127.0.0.1.nip.io',
                        'Sec-Fetch-Site': 'same-site',
                        Cookie: 'minipaas_sid=dummy-session-token-for-csrf-test-1234567890'
                    }
                });

                assert.equal(res.statusCode, 403);
                assert.equal(res.body.success, false);
            } finally {
                if (prevAllowed === undefined) delete process.env.ALLOWED_ORIGIN;
                else process.env.ALLOWED_ORIGIN = prevAllowed;
            }
        });

        it('rejects POST /api/services/demo-app/redeploy when Origin and Referer are missing (403)', async () => {
            const res = await sendHttpRequest(serverPort, {
                method: 'POST',
                reqPath: '/api/services/demo-app/redeploy',
                headers: {
                    Cookie: 'minipaas_sid=dummy-session-token-for-csrf-test-1234567890'
                }
            });

            assert.equal(res.statusCode, 403);
            assert.equal(res.body.success, false);
        });

        it('allows valid panel Origin through CSRF middleware (reaches auth middleware -> 401 instead of 403)', async () => {
            const res = await sendHttpRequest(serverPort, {
                method: 'POST',
                reqPath: '/api/services/demo-app/redeploy',
                headers: {
                    Origin: `http://127.0.0.1:${serverPort}`,
                    'Sec-Fetch-Site': 'same-origin'
                }
            });

            // 401 proves the CSRF/Origin guard passed and requireAuth ran normally
            assert.equal(res.statusCode, 401);
        });

        it('allows safe GET /api/auth/me without Origin header', async () => {
            const res = await sendHttpRequest(serverPort, {
                method: 'GET',
                reqPath: '/api/auth/me'
            });

            assert.notEqual(res.statusCode, 403);
            assert.equal(res.statusCode, 401);
        });
    });
});