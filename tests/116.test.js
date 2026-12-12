const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const { docker, checkDockerHealth } = require('../src/services/docker/client');
const {
    buildAndRunContainer,
    removeContainer
} = require('../src/services/docker/container');

function randomName(prefix) {
    return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

async function pickLocalBaseImage() {
    const images = await docker.listImages();
    const candidates = ['alpine:latest', 'busybox:latest', 'node:22-alpine', 'node:20-alpine'];
    for (const candidate of candidates) {
        if (images.some((img) => Array.isArray(img.RepoTags) && img.RepoTags.includes(candidate))) {
            return candidate;
        }
    }
    return null;
}

async function buildDockerfileImage(imageTag, dir) {
    await execFileAsync('docker', ['build', '-t', imageTag, dir], { timeout: 60000 });
}

test('Automatic rollback on failed deployment (real Docker Engine integration)', async (t) => {
    const health = await checkDockerHealth();
    if (!health.ok) {
        t.skip(`Docker daemon is not available: ${health.error}`);
        return;
    }

    const baseImage = await pickLocalBaseImage();
    if (!baseImage) {
        t.skip('No local base image (alpine/busybox/node-alpine) available to build test images');
        return;
    }

    const serviceName = randomName('hs-rollback');
    const imagePrefix = (process.env.IMAGE_PREFIX || 'minipaas').trim() || 'minipaas';
    const imageRepo = `${imagePrefix}/${serviceName}`;
    const v1Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-v1-'));
    const v2Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-v2-'));
    const hostPort = 20000 + Math.floor(Math.random() * 20000);

    fs.writeFileSync(
        path.join(v1Dir, 'Dockerfile'),
        `FROM ${baseImage}\nCMD ["sh", "-c", "sleep 60"]\n`
    );
    fs.writeFileSync(
        path.join(v2Dir, 'Dockerfile'),
        `FROM ${baseImage}\nCMD ["sh", "-c", "exit 1"]\n`
    );

    const makeConfig = (version) => ({
        general: { name: serviceName, computePlan: 'micro' },
        networking: { internalPort: 3000 },
        environment: { APP_VERSION: version },
        database: { engine: 'none' }
    });

    try {
        // 1. Deploy working v1
        const v1Res = await buildAndRunContainer(v1Dir, makeConfig('v1'), hostPort, {
            generateDockerfileFn: (dir) => path.join(dir, 'Dockerfile'),
            runDockerBuildFn: (tag, dir) => buildDockerfileImage(tag, dir),
            verifyStability: true,
            stabilityMs: 400,
            pollIntervalMs: 100
        });
        assert.equal(v1Res.rolledBack, false);

        const v1Info = await docker.getContainer(serviceName).inspect();
        assert.equal(v1Info.State.Running, true, 'v1 container must be running');
        assert.ok(v1Info.Config.Env.includes('APP_VERSION=v1'), 'v1 env must be active');

        // 2. Deploy broken v2 over LIVE v1
        const stepLogs = [];
        const rawLogs = [];

        let caughtErr = null;
        try {
            await buildAndRunContainer(v2Dir, makeConfig('v2'), hostPort, {
                generateDockerfileFn: (dir) => path.join(dir, 'Dockerfile'),
                runDockerBuildFn: (tag, dir) => buildDockerfileImage(tag, dir),
                verifyStability: true,
                stabilityMs: 600,
                pollIntervalMs: 100,
                onStep: (stage, msg) => stepLogs.push(`[${stage}] ${msg}`),
                onRaw: (msg) => rawLogs.push(msg)
            });
        } catch (err) {
            caughtErr = err;
        }

        // 3. Verify deployment failed and rolled back automatically
        assert.ok(caughtErr, 'Deploying broken v2 must reject');
        assert.equal(caughtErr.rolledBack, true, 'Error must indicate rolledBack=true');
        assert.equal(caughtErr.deploymentStatus, 'FAILED', 'Deployment status must be FAILED');

        const allLogs = [...stepLogs, ...rawLogs].join('\n');
        assert.match(allLogs, /ROLLBACK/i, 'Build/deploy logs must clearly indicate automatic rollback');

        // 4. Verify previous working v1 container is back online
        const restoredInfo = await docker.getContainer(serviceName).inspect();
        assert.equal(restoredInfo.State.Running, true, 'Rolled-back container must be running');
        assert.ok(
            restoredInfo.Config.Env.includes('APP_VERSION=v1'),
            'Rolled-back container must restore v1 environment'
        );
        assert.equal(
            restoredInfo.HostConfig.RestartPolicy.Name,
            'unless-stopped',
            'Rolled-back container must keep unless-stopped restart policy'
        );
    } finally {
        await removeContainer(serviceName).catch(() => {});
        await docker.getImage(`${imageRepo}:previous`).remove({ force: true }).catch(() => {});
        fs.rmSync(v1Dir, { recursive: true, force: true });
        fs.rmSync(v2Dir, { recursive: true, force: true });
    }
});