const test = require('node:test');
const assert = require('node:assert/strict');

const { runStartupHealthCheck } = require('../src/services/pipeline/httpHealthProbe');

test('runStartupHealthCheck does NOT restart a slow-booting running container', async () => {
    let restartCalls = 0;
    let probeCalls = 0;

    const logger = { step: () => {}, internal: () => {} };

    await runStartupHealthCheck(
        'slow-spring-app',
        { deploy: { healthCheckPath: '/health' }, networking: { internalPort: 8080 } },
        10050,
        logger,
        {
            maxHealthAttempts: 4,
            waitForContainerStability: async () => ({ stable: true, state: { running: true, status: 'running' } }),
            restartContainer: async () => { restartCalls++; },
            stopContainer: async () => {},
            getContainerLogs: async () => 'Booting application...',
            verifyHttpHealthCheck: async () => {
                probeCalls++;
                if (probeCalls < 3) {
                    return { ok: false, reached: false, statusCode: null, path: '/health', error: 'ECONNREFUSED' };
                }
                return { ok: true, reached: true, statusCode: 200, path: '/health', error: null };
            }
        }
    );

    assert.equal(probeCalls, 3, 'Should re-probe until HTTP endpoint becomes ready');
    assert.equal(restartCalls, 0, 'Must NOT call restartContainer while container is still running');
});

test('runStartupHealthCheck DOES restart container when stability check detects a crash', async () => {
    let restartCalls = 0;
    let stabilityCalls = 0;

    const logger = { step: () => {}, internal: () => {} };

    await runStartupHealthCheck(
        'flaky-app',
        { deploy: { healthCheckPath: '/' }, networking: { internalPort: 3000 } },
        10051,
        logger,
        {
            maxHealthAttempts: 3,
            waitForContainerStability: async () => {
                stabilityCalls++;
                if (stabilityCalls === 1) {
                    return { stable: false, state: { running: false, status: 'exited', exitCode: 1 } };
                }
                return { stable: true, state: { running: true, status: 'running' } };
            },
            restartContainer: async () => { restartCalls++; },
            stopContainer: async () => {},
            getContainerLogs: async () => 'Crash on first boot',
            verifyHttpHealthCheck: async () => ({ ok: true, reached: true, statusCode: 200, path: '/', error: null })
        }
    );

    assert.equal(stabilityCalls, 2);
    assert.equal(restartCalls, 1, 'Must call restartContainer when previous attempt crashed');
});