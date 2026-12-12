const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { docker, checkDockerHealth } = require('../src/services/docker/client');
const {
    waitForContainerStability,
    setContainerRestartPolicy
} = require('../src/services/docker/container');

function randomName(prefix) {
    return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

async function pickLocalTestImage() {
    const images = await docker.listImages();
    const candidates = ['alpine:latest', 'busybox:latest', 'node:22-alpine', 'node:20-alpine'];

    for (const candidate of candidates) {
        const found = images.some((img) => Array.isArray(img.RepoTags) && img.RepoTags.includes(candidate));
        if (found) return candidate;
    }

    // Fallback to any tagged local image that has /bin/sh
    for (const img of images) {
        if (Array.isArray(img.RepoTags) && img.RepoTags.length > 0 && img.RepoTags[0] !== '<none>:<none>') {
            return img.RepoTags[0];
        }
    }

    return null;
}

test('Container restart policy promotion (real Docker Engine integration)', async (t) => {
    const health = await checkDockerHealth();
    if (!health.ok) {
        t.skip(`Docker daemon is not available: ${health.error}`);
        return;
    }

    const testImage = await pickLocalTestImage();
    if (!testImage) {
        t.skip('No local Docker image available (pull alpine:latest to run this test)');
        return;
    }

    await t.test('promotes RestartPolicy from "no" to "unless-stopped" after stability check passes', async () => {
        const name = randomName('hs-stable');
        const container = await docker.createContainer({
            Image: testImage,
            name,
            Cmd: ['sh', '-c', 'sleep 30'],
            HostConfig: {
                RestartPolicy: { Name: 'no' }
            }
        });

        try {
            await container.start();

            const before = await container.inspect();
            assert.equal(before.HostConfig.RestartPolicy.Name, 'no');

            const res = await waitForContainerStability(name, {
                stabilityMs: 400,
                pollIntervalMs: 100
            });
            assert.equal(res.stable, true, 'Stable container should pass stability check');

            const after = await container.inspect();
            assert.equal(
                after.HostConfig.RestartPolicy.Name,
                'unless-stopped',
                'Stable container must be promoted to unless-stopped'
            );
        } finally {
            await container.stop({ t: 1 }).catch(() => {});
            await container.remove({ force: true }).catch(() => {});
        }
    });

    await t.test('keeps RestartPolicy as "no" when container crashes during startup', async () => {
        const name = randomName('hs-crash');
        const container = await docker.createContainer({
            Image: testImage,
            name,
            Cmd: ['sh', '-c', 'exit 1'],
            HostConfig: {
                RestartPolicy: { Name: 'no' }
            }
        });

        try {
            await container.start();

            const res = await waitForContainerStability(name, {
                stabilityMs: 800,
                pollIntervalMs: 100
            });
            assert.equal(res.stable, false, 'Crashing container must fail stability check');

            const after = await container.inspect();
            assert.equal(
                after.HostConfig.RestartPolicy.Name,
                'no',
                'Crashing container must NOT be promoted to unless-stopped'
            );
            assert.equal(after.State.Running, false, 'Crashing container must remain stopped');
        } finally {
            await container.remove({ force: true }).catch(() => {});
        }
    });

    await t.test('setContainerRestartPolicy updates an existing container directly', async () => {
        const name = randomName('hs-policy');
        const container = await docker.createContainer({
            Image: testImage,
            name,
            Cmd: ['sh', '-c', 'sleep 30'],
            HostConfig: {
                RestartPolicy: { Name: 'no' }
            }
        });

        try {
            await setContainerRestartPolicy(name, 'unless-stopped');
            const info = await container.inspect();
            assert.equal(info.HostConfig.RestartPolicy.Name, 'unless-stopped');
        } finally {
            await container.remove({ force: true }).catch(() => {});
        }
    });
});