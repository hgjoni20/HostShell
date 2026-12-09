const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const containerMod = require('../src/services/docker/container');
const dockerServiceMod = require('../src/services/dockerService');
const dbProvisionMod = require('../src/services/dbProvisionService');

const httpProbePath = require.resolve('../src/services/pipeline/httpHealthProbe');
const pipelinePath = require.resolve('../src/services/deployPipelineService');
const dockerServicePath = require.resolve('../src/services/dockerService');
const caddyServicePath = require.resolve('../src/services/caddyService');
const gitServicePath = require.resolve('../src/services/gitService');
const dbServicePath = require.resolve('../src/services/dbService');
const dbProvisionPath = require.resolve('../src/services/dbProvisionService');
const buildLoggerPath = require.resolve('../src/services/buildLogger');
const staticPipelinePath = require.resolve('../src/services/pipeline/staticPipeline');

function swapCache(t, entries, clearPaths = []) {
    const saved = new Map();
    for (const p of [...entries.keys(), ...clearPaths]) {
        saved.set(p, require.cache[p]);
    }
    for (const [p, exportsObj] of entries.entries()) {
        require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
    }
    for (const p of clearPaths) {
        delete require.cache[p];
    }
    t.after(() => {
        for (const [p, orig] of saved.entries()) {
            if (orig) require.cache[p] = orig;
            else delete require.cache[p];
        }
    });
}

test('[RESILIENCE #99] Bounded startup health checks, RestartPolicy & SQLite ownership', async (t) => {
    await t.test('dockerService.js re-exports waitForContainerStability, stopContainer & positive max attempts', () => {
        assert.equal(typeof dockerServiceMod.waitForContainerStability, 'function');
        assert.equal(typeof dockerServiceMod.stopContainer, 'function');
        assert.equal(typeof dockerServiceMod.restartContainer, 'function');
        assert.ok(
            Number.isInteger(dockerServiceMod.CONTAINER_HEALTH_MAX_ATTEMPTS) &&
                dockerServiceMod.CONTAINER_HEALTH_MAX_ATTEMPTS >= 1,
            `Expected valid positive integer for CONTAINER_HEALTH_MAX_ATTEMPTS, got ${dockerServiceMod.CONTAINER_HEALTH_MAX_ATTEMPTS}`
        );
    });

    await t.test('container.js buildPersistentBinds mounts SQLite storage with :rw when database.engine === sqlite', () => {
        const binds = containerMod.buildPersistentBinds({
            database: {
                engine: 'sqlite',
                mountHostDir: '/var/lib/hostshell/service-dbs/notes-app',
                mountContainerDir: '/data'
            }
        });
        assert.deepEqual(binds, ['/var/lib/hostshell/service-dbs/notes-app:/data:rw']);
    });

    await t.test('dbProvisionService.js defaults SQLite storage ownership to 1000:1000 (node:node)', () => {
        const prevUid = process.env.SQLITE_UID;
        const prevGid = process.env.SQLITE_GID;
        try {
            delete process.env.SQLITE_UID;
            delete process.env.SQLITE_GID;
            assert.deepEqual(dbProvisionMod.resolveContainerOwnerIds(), { uid: 1000, gid: 1000 });
        } finally {
            if (prevUid !== undefined) process.env.SQLITE_UID = prevUid;
            if (prevGid !== undefined) process.env.SQLITE_GID = prevGid;
        }
    });

    await t.test('waitForContainerStability detects crash loop (SQLITE_CANTOPEN) and stops container', async () => {
        let stopCalled = false;
        let polls = 0;

        const result = await containerMod.waitForContainerStability('todoo', {
            stabilityMs: 300,
            pollIntervalMs: 50,
            inspectFn: async () => {
                polls += 1;
                if (polls === 1) {
                    return { exists: true, running: true, restarting: false, restartCount: 0, status: 'running' };
                }
                return { exists: true, running: false, restarting: true, restartCount: 1, exitCode: 1, status: 'restarting' };
            },
            stopFn: async () => {
                stopCalled = true;
            }
        });

        assert.equal(result.stable, false);
        assert.equal(result.state.status, 'restarting');
        assert.equal(stopCalled, true, 'Crash-looping container must be stopped automatically');
    });

    await t.test('waitForContainerStability passes for healthy running container', async () => {
        let stopCalled = false;

        const result = await containerMod.waitForContainerStability('testo', {
            stabilityMs: 150,
            pollIntervalMs: 50,
            inspectFn: async () => ({
                exists: true,
                running: true,
                restarting: false,
                restartCount: 0,
                exitCode: 0,
                status: 'running'
            }),
            stopFn: async () => {
                stopCalled = true;
            }
        });

        assert.equal(result.stable, true);
        assert.equal(stopCalled, false);
    });

    await t.test('runStartupHealthCheck retries up to max attempts, stops container, and surfaces app logs on failure', async (sub) => {
        let stabilityCalls = 0;
        let restartCalls = 0;
        let stopCalls = 0;
        const loggedSteps = [];

        swapCache(
            sub,
            new Map([
                [dockerServicePath, {
                    CONTAINER_HEALTH_MAX_ATTEMPTS: 3,
                    waitForContainerStability: async () => {
                        stabilityCalls++;
                        return { stable: false, state: { status: 'exited', exitCode: 1, oomKilled: false } };
                    },
                    restartContainer: async () => { restartCalls++; },
                    stopContainer: async () => { stopCalls++; },
                    getContainerLogs: async () => 'Error: SQLITE_CANTOPEN\nProcess exiting with code 1'
                }],
                [caddyServicePath, {
                    normalizeServiceName: (n) => n
                }]
            ]),
            [httpProbePath]
        );

        const { runStartupHealthCheck } = require(httpProbePath);
        const logger = {
            step: (stage, msg) => loggedSteps.push({ stage, msg }),
            internal: () => {}
        };

        await assert.rejects(
            () => runStartupHealthCheck('crash-app', { deploy: { healthCheckPath: '/health' }, networking: { internalPort: 3000 } }, 19999, logger),
            (err) => {
                assert.match(err.message, /after 3\/3 attempts/i);
                assert.match(err.rawOutput, /SQLITE_CANTOPEN/);
                return true;
            }
        );

        assert.equal(stabilityCalls, 3);
        assert.equal(restartCalls, 2);
        assert.equal(stopCalls, 1);
        assert.ok(loggedSteps.some((s) => s.stage === 'APP' && s.msg.includes('SQLITE_CANTOPEN')));
    });

    await t.test('runStartupHealthCheck recovers on retry when local HTTP health endpoint returns 200', async (sub) => {
        const server = http.createServer((req, res) => {
            if (req.url === '/health') {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end('ok');
                return;
            }
            res.writeHead(404);
            res.end();
        });

        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address();
        sub.after(() => new Promise((resolve) => server.close(resolve)));

        let attempts = 0;
        let restartCalls = 0;
        let stopCalls = 0;

        swapCache(
            sub,
            new Map([
                [dockerServicePath, {
                    CONTAINER_HEALTH_MAX_ATTEMPTS: 3,
                    waitForContainerStability: async () => {
                        attempts++;
                        if (attempts === 1) {
                            return { stable: false, state: { status: 'exited', exitCode: 1 } };
                        }
                        return { stable: true, state: { status: 'running', exitCode: 0 } };
                    },
                    restartContainer: async () => { restartCalls++; },
                    stopContainer: async () => { stopCalls++; },
                    getContainerLogs: async () => ''
                }],
                [caddyServicePath, {
                    normalizeServiceName: (n) => n
                }]
            ]),
            [httpProbePath]
        );

        const { runStartupHealthCheck } = require(httpProbePath);
        const logger = { step: () => {}, internal: () => {} };

        await runStartupHealthCheck(
            'healthy-app',
            { deploy: { healthCheckPath: '/health' }, networking: { internalPort: port } },
            port,
            logger
        );

        assert.equal(attempts, 2);
        assert.equal(restartCalls, 1);
        assert.equal(stopCalls, 0);
    });

    await t.test('runDeployPipeline aborts before Caddy routing and marks project failed when HEALTH fails', async (sub) => {
        let caddyCalled = false;
        let stopCalled = false;
        let deployResult = null;

        swapCache(
            sub,
            new Map([
                [gitServicePath, {
                    cloneRepository: async () => '/tmp/fake-build'
                }],
                [dockerServicePath, {
                    checkDockerHealth: async () => ({ ok: true }),
                    buildAndRunContainer: async () => ({ containerId: 'abcdef1234567890', dockerfilePath: 'Dockerfile' }),
                    stopContainer: async () => { stopCalled = true; }
                }],
                [caddyServicePath, {
                    applyCaddyRoute: async () => {
                        caddyCalled = true;
                        return { domains: ['http://fail-app.local'] };
                    },
                    removeCaddyRoute: async () => {},
                    normalizeServiceName: (n) => n,
                    BASE_DOMAIN: 'localhost',
                    CADDY_ENABLED: false,
                    USE_HTTPS: false
                }],
                [dbServicePath, {
                    updateProjectDeployResult: (name, payload) => {
                        deployResult = { name, ...payload };
                    }
                }],
                [dbProvisionPath, {
                    prepareHardcodedSqlitePersistence: () => ({
                        baseMount: { hostDir: '/tmp/data', containerDir: '/data' },
                        extraBinds: [],
                        symlinks: []
                    })
                }],
                [buildLoggerPath, {
                    createBuildLogger: () => ({
                        step: () => {},
                        internal: () => {},
                        fail: () => {}
                    }),
                    classifyError: (_stage, msg) => msg
                }],
                [httpProbePath, {
                    runStartupHealthCheck: async () => {
                        throw new Error('health check failed after 3/3 attempts');
                    }
                }],
                [staticPipelinePath, {
                    runStaticDeployPipeline: async () => {}
                }]
            ]),
            [pipelinePath]
        );

        const { activeDeploys, runDeployPipeline } = require(pipelinePath);
        activeDeploys.add('fail-app');

        await runDeployPipeline(
            'fail-app',
            {
                general: { name: 'fail-app', computePlan: 'standard' },
                build: { repoUrl: 'https://github.com/example/fail-app.git', branch: 'main' },
                deploy: { healthCheckPath: '/health' },
                networking: { internalPort: 3000 }
            },
            10055,
            false
        );

        assert.equal(caddyCalled, false, 'Caddy route must not be applied if HEALTH check fails');
        assert.equal(stopCalled, true, 'Container must be stopped on HEALTH failure');
        assert.equal(deployResult?.status, 'failed');
        assert.match(deployResult?.lastError || '', /^\[HEALTH\]/);
        assert.equal(activeDeploys.has('fail-app'), false);
    });
});