const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const containerPath = path.resolve(__dirname, '../src/services/docker/container.js');
const dockerServicePath = path.resolve(__dirname, '../src/services/dockerService.js');
const deployPipelinePath = path.resolve(__dirname, '../src/services/deployPipelineService.js');
const healthServicePath = path.resolve(__dirname, '../src/services/healthService.js');
const dbProvisionPath = path.resolve(__dirname, '../src/services/dbProvisionService.js');

const containerMod = require(containerPath);
const dockerServiceMod = require(dockerServicePath);
const dbProvisionMod = require(dbProvisionPath);

test('[RESILIENCE #99] Bounded startup health checks, RestartPolicy & SQLite ownership', async (t) => {
    await t.test('container.js sets RestartPolicy Name: no so deploy pipeline controls retries', () => {
        const src = fs.readFileSync(containerPath, 'utf8');
        assert.doesNotMatch(
            src,
            /RestartPolicy:\s*\{\s*Name:\s*['"]unless-stopped['"]\s*\}/,
            'Unbounded unless-stopped policy allows infinite crash loops'
        );
        assert.match(
            src,
            /RestartPolicy:\s*\{\s*Name:\s*['"]no['"]\s*\}/,
            'Expected RestartPolicy Name: no so Docker does not spin uncontrolled loops'
        );
    });

    await t.test('dockerService.js re-exports waitForContainerStability, stopContainer & max attempts', () => {
        assert.equal(typeof dockerServiceMod.waitForContainerStability, 'function');
        assert.equal(typeof dockerServiceMod.stopContainer, 'function');
        assert.equal(typeof dockerServiceMod.restartContainer, 'function');
        assert.ok(
            Number.isInteger(dockerServiceMod.CONTAINER_HEALTH_MAX_ATTEMPTS) &&
                dockerServiceMod.CONTAINER_HEALTH_MAX_ATTEMPTS >= 1,
            `Expected valid positive integer for CONTAINER_HEALTH_MAX_ATTEMPTS, got ${dockerServiceMod.CONTAINER_HEALTH_MAX_ATTEMPTS}`
        );
    });

    await t.test('container.js mounts SQLite storage with :rw when database.engine === sqlite', () => {
        const src = fs.readFileSync(containerPath, 'utf8');
        assert.match(src, /database\?\.engine === 'sqlite'/);
        assert.match(src, /:rw`/);
    });

    await t.test('dbProvisionService.js defaults SQLite storage ownership to 1000:1000 (node:node)', () => {
        assert.equal(typeof dbProvisionMod.resolveContainerOwnerIds, 'function');
        assert.equal(typeof dbProvisionMod.applySqliteOwnershipAndModes, 'function');

        const prevUid = process.env.SQLITE_UID;
        const prevGid = process.env.SQLITE_GID;
        try {
            delete process.env.SQLITE_UID;
            delete process.env.SQLITE_GID;
            const ids = dbProvisionMod.resolveContainerOwnerIds();
            assert.deepEqual(ids, { uid: 1000, gid: 1000 });
        } finally {
            if (prevUid !== undefined) process.env.SQLITE_UID = prevUid;
            if (prevGid !== undefined) process.env.SQLITE_GID = prevGid;
        }
    });

    await t.test('deployPipelineService.js runs bounded health attempts before routing and aborts with app logs', () => {
        const src = fs.readFileSync(deployPipelinePath, 'utf8');
        assert.match(src, /CONTAINER_HEALTH_MAX_ATTEMPTS/, 'Expected bounded max health attempts');
        assert.match(src, /for\s*\(\s*let\s+attempt\s*=\s*1;\s*attempt\s*<=\s*maxHealthAttempts;\s*attempt\+\+\s*\)/);
        assert.match(src, /getContainerLogs\s*\(/, 'Expected container logs to be surfaced to user on failure');

        const deployFnStart = src.indexOf('async function runDeployPipeline');
        assert.notEqual(deployFnStart, -1, 'Expected runDeployPipeline function');
        const deploySrc = src.slice(deployFnStart);

        const healthIdx = deploySrc.indexOf("currentStage = 'HEALTH'");
        const routeIdx = deploySrc.indexOf("currentStage = 'ROUTE'");
        assert.ok(healthIdx !== -1 && routeIdx !== -1 && healthIdx < routeIdx, 'HEALTH stage must run before ROUTE stage');
    });

    await t.test('healthService.js stops uncontrolled restart loops and never restarts failed exits', () => {
        const src = fs.readFileSync(healthServicePath, 'utf8');
        assert.match(src, /state\.restarting/, 'Expected healthService to detect state.restarting');
        assert.match(src, /stopContainer\s*\(/, 'Expected healthService to stop runaway containers');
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

    await t.test('waitForContainerStability passes for healthy running container (testo baseline)', async () => {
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
});