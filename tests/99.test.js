const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const containerPath = path.resolve(__dirname, '../src/services/docker/container.js');
const containerMod = require(containerPath);

test('[RESILIENCE] Crash-loop containment, RestartPolicy & SQLite bind mount', async (t) => {
    await t.test('container.js uses bounded on-failure RestartPolicy instead of unbounded unless-stopped', () => {
        const src = fs.readFileSync(containerPath, 'utf8');
        assert.doesNotMatch(
            src,
            /RestartPolicy:\s*\{\s*Name:\s*['"]unless-stopped['"]\s*\}/,
            'Unbounded unless-stopped policy allows infinite crash loops'
        );
        assert.match(src, /Name:\s*['"]on-failure['"]/, 'Expected on-failure RestartPolicy');
        assert.match(src, /MaximumRetryCount/, 'Expected MaximumRetryCount on RestartPolicy');
    });

    await t.test('container.js mounts SQLite storage with :rw when database.engine === sqlite', () => {
        const src = fs.readFileSync(containerPath, 'utf8');
        assert.match(src, /database\?\.engine === 'sqlite'/);
        assert.match(src, /:rw`/);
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