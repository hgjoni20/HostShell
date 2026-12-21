const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const rateLimitPath = require.resolve('../src/middlewares/rateLimit');
const deployRoutesPath = require.resolve('../src/routes/deployRoutes');
const authRoutesPath = require.resolve('../src/routes/authRoutes');
const authMiddlewarePath = require.resolve('../src/middlewares/authMiddleware');
const deployControllerPath = require.resolve('../src/controllers/deployController');

const { createRateLimit } = require(rateLimitPath);

test('[SECURITY #76] Shared rate limiter enforcement, cleanup timer unref() & route coverage', async (t) => {
    await t.test('createRateLimit enforces 429 per IP, resets after window, and calls unref() on cleanup interval', async (sub) => {
        const origSetInterval = global.setInterval;
        let unrefCalled = false;
        let capturedTimer = null;

        global.setInterval = (...args) => {
            const timer = origSetInterval(...args);
            capturedTimer = timer;
            const origUnref = timer.unref.bind(timer);
            timer.unref = () => {
                unrefCalled = true;
                return origUnref();
            };
            return timer;
        };

        let limiter;
        try {
            limiter = createRateLimit(2, 120, { cleanupIntervalMs: 50 });
        } finally {
            global.setInterval = origSetInterval;
        }

        sub.after(() => {
            if (capturedTimer) clearInterval(capturedTimer);
        });

        assert.equal(unrefCalled, true, 'Cleanup interval timer must call .unref()');

        const invoke = (ip) => {
            let nextCalled = false;
            let statusCode = 200;
            let jsonBody = null;
            limiter(
                { ip },
                {
                    status(code) { statusCode = code; return this; },
                    json(body) { jsonBody = body; return this; }
                },
                () => { nextCalled = true; }
            );
            return { nextCalled, statusCode, jsonBody };
        };

        assert.equal(invoke('10.0.0.1').nextCalled, true);
        assert.equal(invoke('10.0.0.1').nextCalled, true);

        const blocked = invoke('10.0.0.1');
        assert.equal(blocked.nextCalled, false);
        assert.equal(blocked.statusCode, 429);

        // Separate IP must not be affected
        assert.equal(invoke('10.0.0.2').nextCalled, true);

        // After window expires, IP 10.0.0.1 is allowed again
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(invoke('10.0.0.1').nextCalled, true);
    });

    await t.test('deployRoutes enforces rate limiting on check-name, rename, and restart, and authRoutes uses shared createRateLimit', async (sub) => {
        let rateLimitFactoryCalls = 0;

        const okHandler = (_req, res) => res.json({ success: true });
        const stubController = {
            systemStatus: okHandler,
            listServices: okHandler,
            checkServiceNameAvailability: okHandler,
            listProjectDrafts: okHandler,
            saveProjectDraft: okHandler,
            deleteProjectDraft: okHandler,
            previewDatabaseUrl: okHandler,
            uploadDatabaseSeed: okHandler,
            createOrDeployService: okHandler,
            downloadSqliteBackup: okHandler,
            restartService: okHandler,
            redeployService: okHandler,
            setMaintenanceMode: okHandler,
            updateServiceSettings: okHandler,
            renameService: okHandler,
            deleteService: okHandler,
            fetchBuildLogs: okHandler,
            fetchLogs: okHandler,
            checkContainersEndpoint: okHandler
        };

        const mocks = new Map([
            [rateLimitPath, {
                createRateLimit: (_max, _windowMs, opts) => {
                    rateLimitFactoryCalls++;
                    // Clamp maxRequests to 2 so HTTP tests verify 429 immediately
                    return createRateLimit(2, 60_000, opts);
                }
            }],
            [authMiddlewarePath, {
                requireAuth: (req, _res, next) => {
                    const uid = Number(req.headers['x-test-user-id'] || 1);
                    req.user = { id: uid, email: `tester${uid}@example.com` };
                    next();
                }
            }],
            [deployControllerPath, stubController]
        ]);

        const saved = new Map();
        for (const p of [...mocks.keys(), deployRoutesPath, authRoutesPath]) {
            saved.set(p, require.cache[p]);
        }
        for (const [p, exportsObj] of mocks.entries()) {
            require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
        }
        delete require.cache[deployRoutesPath];
        delete require.cache[authRoutesPath];

        sub.after(() => {
            for (const [p, orig] of saved.entries()) {
                if (orig) require.cache[p] = orig;
                else delete require.cache[p];
            }
        });

        const deployRoutes = require(deployRoutesPath);
        const deployFactoryCalls = rateLimitFactoryCalls;
        require(authRoutesPath);
        assert.ok(rateLimitFactoryCalls > deployFactoryCalls, 'authRoutes must use shared createRateLimit');

        const app = express();
        app.set('trust proxy', 'loopback');
        app.use(express.json());
        app.use('/api', deployRoutes);

        const server = await new Promise((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        sub.after(() => new Promise((resolve) => server.close(resolve)));

        const baseUrl = `http://127.0.0.1:${server.address().port}`;

        const cases = [
            { method: 'GET', path: '/api/services/check-name?name=demo-app', userId: 10, ip: '203.0.113.10' },
            { method: 'PATCH', path: '/api/services/demo-app/rename', userId: 11, ip: '203.0.113.11', body: { newName: 'demo-app-2' } },
            { method: 'POST', path: '/api/services/demo-app/restart', userId: 12, ip: '203.0.113.12' }
        ];

        for (const c of cases) {
            const send = () => fetch(`${baseUrl}${c.path}`, {
                method: c.method,
                headers: {
                    'Content-Type': 'application/json',
                    'x-test-user-id': String(c.userId),
                    'X-Forwarded-For': c.ip
                },
                body: c.body ? JSON.stringify(c.body) : undefined
            });

            assert.equal((await send()).status, 200, `${c.method} ${c.path} #1 should pass`);
            assert.equal((await send()).status, 200, `${c.method} ${c.path} #2 should pass`);
            assert.equal((await send()).status, 429, `${c.method} ${c.path} #3 must return 429`);
        }
    });
});