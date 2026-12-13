const test = require('node:test');
const assert = require('node:assert/strict');

const {
    activeDeploys,
    getBuildQueueStats,
    runDeployPipeline
} = require('../src/services/deployPipelineService');

test('FIFO build queue enforces MAX_CONCURRENT_BUILDS and drains queued deploys on completion or failure', async () => {
    let activeNow = 0;
    let peakActive = 0;
    const startOrder = [];
    const statusHistory = new Map();
    const logHistory = new Map();

    const makeLogger = (name) => {
        logHistory.set(name, []);
        return {
            step(stage, msg) {
                logHistory.get(name).push(`[${stage}] ${msg}`);
            },
            internal() {},
            fail(stage, msg) {
                logHistory.get(name).push(`[FAILED] Stage [${stage}]: ${msg}`);
            }
        };
    };

    const setProjectStatus = (name, status) => {
        if (!statusHistory.has(name)) statusHistory.set(name, []);
        statusHistory.get(name).push(status);
    };

    const updateProjectDeployResult = (name, { status }) => {
        setProjectStatus(name, status);
    };

    const baseConfig = (name) => ({
        general: { serviceName: name, computePlan: 'standard' },
        build: { repoUrl: 'https://github.com/example/app.git', branch: 'main' },
        networking: { internalPort: 3000 }
    });

    const deps = {
        maxConcurrentBuilds: 2,
        createBuildLogger: makeLogger,
        setProjectStatus,
        updateProjectDeployResult,
        checkDockerHealth: async () => ({ ok: true }),
        cloneRepository: async (name) => `/tmp/fake-${name}`,
        prepareHardcodedSqlitePersistence: () => ({
            baseMount: { containerDir: '/app/data' },
            extraBinds: [],
            symlinks: []
        }),
        buildAndRunContainer: async (_dir, cfg) => {
            const name = cfg.general.serviceName;
            activeNow++;
            peakActive = Math.max(peakActive, activeNow);
            startOrder.push(name);

            try {
                await new Promise((r) => setTimeout(r, 35));
                if (name === 'svc-2') {
                    throw new Error('Simulated build failure on svc-2');
                }
                return { containerId: 'abcdef1234567890', dockerfilePath: '/tmp/Dockerfile' };
            } finally {
                activeNow--;
            }
        },
        runStartupHealthCheck: async () => {},
        applyCaddyRoute: async (_cfg, _port) => ({ domains: ['http://localhost'] }),
        stopContainer: async () => {},
        removeCaddyRoute: async () => {}
    };

    const services = ['svc-1', 'svc-2', 'svc-3', 'svc-4', 'svc-5'];
    const promises = services.map((name, idx) =>
        runDeployPipeline(name, baseConfig(name), 10000 + idx, false, deps)
    );

    // Immediately after synchronous dispatch: 2 active, 3 queued
    const midStats = getBuildQueueStats();
    assert.equal(midStats.runningBuilds, 2);
    assert.equal(midStats.queuedCount, 3);
    assert.deepEqual(midStats.queuedServices, ['svc-3', 'svc-4', 'svc-5']);
    assert.equal(activeDeploys.size, 5);

    await Promise.all(promises);

    assert.equal(peakActive, 2, `Expected at most 2 concurrent builds, peaked at ${peakActive}`);
    assert.deepEqual(startOrder, services, 'Queued builds must execute in strict FIFO order');

    // Verify queued status & queue position logs for svc-3, svc-4, svc-5
    assert.deepEqual(statusHistory.get('svc-3'), ['queued', 'building', 'live']);
    assert.deepEqual(statusHistory.get('svc-4'), ['queued', 'building', 'live']);
    assert.deepEqual(statusHistory.get('svc-5'), ['queued', 'building', 'live']);
    assert.deepEqual(statusHistory.get('svc-2'), ['failed']);

    assert.ok(logHistory.get('svc-3').some((l) => l.includes('[QUEUE]') && l.includes('position 1')));
    assert.ok(logHistory.get('svc-4').some((l) => l.includes('[QUEUE]') && l.includes('position 2')));
    assert.ok(logHistory.get('svc-5').some((l) => l.includes('[QUEUE]') && l.includes('position 3')));

    const endStats = getBuildQueueStats();
    assert.equal(endStats.runningBuilds, 0);
    assert.equal(endStats.queuedCount, 0);
    assert.equal(activeDeploys.size, 0);
});