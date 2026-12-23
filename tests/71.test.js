const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

const builderPath = require.resolve('../src/services/docker/builder');
const builder = require(builderPath);

test('[SECURITY #71] Docker build CLI compatibility, isolated env, non-root Dockerfile & safe resolveNodeVersion', async (t) => {
    await t.test('runDockerBuild omits legacy BuildKit-rejected resource flags and passes isolated CLI env', async (sub) => {
        const origSpawn = cp.spawn;
        const origCached = require.cache[builderPath];
        const prevMem = process.env.DOCKER_BUILD_MEMORY;
        const prevCpus = process.env.DOCKER_BUILD_CPUS;
        const calls = [];

        delete process.env.DOCKER_BUILD_MEMORY;
        delete process.env.DOCKER_BUILD_CPUS;

        cp.spawn = (cmd, args, options) => {
            calls.push({ cmd, args: [...args], options });
            const child = new EventEmitter();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.kill = () => {};
            queueMicrotask(() => child.emit('close', 0));
            return child;
        };

        sub.after(() => {
            cp.spawn = origSpawn;
            if (prevMem === undefined) delete process.env.DOCKER_BUILD_MEMORY;
            else process.env.DOCKER_BUILD_MEMORY = prevMem;
            if (prevCpus === undefined) delete process.env.DOCKER_BUILD_CPUS;
            else process.env.DOCKER_BUILD_CPUS = prevCpus;
            if (origCached) require.cache[builderPath] = origCached;
            else delete require.cache[builderPath];
        });

        delete require.cache[builderPath];
        const freshBuilder = require(builderPath);

        await freshBuilder.runDockerBuild('minipaas/demo:latest', '/tmp/fake-build', () => {}, 'micro');
        await freshBuilder.runDockerBuild('minipaas/pro:latest', '/tmp/fake-build', () => {}, 'pro');

        assert.equal(calls.length, 2);
        assert.equal(calls[0].cmd, 'docker');
        assert.deepEqual(calls[0].args, [
            'build',
            '-t', 'minipaas/demo:latest',
            '/tmp/fake-build'
        ]);
        assert.deepEqual(calls[1].args, [
            'build',
            '-t', 'minipaas/pro:latest',
            '/tmp/fake-build'
        ]);

        for (const call of calls) {
            assert.equal(call.args.includes('--memory'), false, 'Legacy --memory flag must not be passed to docker build');
            assert.equal(call.args.includes('--cpu-period'), false, 'Legacy --cpu-period flag must not be passed to docker build');
            assert.equal(call.args.includes('--cpu-quota'), false, 'Legacy --cpu-quota flag must not be passed to docker build');
            assert.ok(call.options && call.options.env, 'spawn must receive an explicit env object');
            assert.ok(call.options.env.DOCKER_CONFIG, 'env.DOCKER_CONFIG must be set');
            assert.ok(call.options.env.XDG_CONFIG_HOME, 'env.XDG_CONFIG_HOME must be set');
        }
    });

    await t.test('generateDockerfile uses COPY --chown=node:node and switches to USER node before CMD', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-71-df-'));
        try {
            fs.writeFileSync(
                path.join(tmpDir, 'package.json'),
                JSON.stringify({ name: 'demo', scripts: { start: 'node index.js' } })
            );
            const dockerfilePath = builder.generateDockerfile(tmpDir, {
                general: { name: 'demo', computePlan: 'standard' },
                build: { buildCommand: 'npm ci' },
                deploy: { startCommand: 'npm start' },
                networking: { internalPort: 3000 }
            });

            const dockerfileContent = fs.readFileSync(dockerfilePath, 'utf8');
            assert.match(dockerfileContent, /COPY\s+--chown=node:node\s+\.\s+\./, 'Missing COPY --chown=node:node . .');
            const userIdx = dockerfileContent.indexOf('USER node');
            const buildIdx = dockerfileContent.indexOf('RUN npm ci');
            const cmdIdx = dockerfileContent.indexOf('CMD');
            assert.ok(userIdx !== -1, 'Missing USER node in generated Dockerfile');
            assert.ok(buildIdx !== -1 && userIdx < buildIdx, 'USER node must appear before user build commands');
            assert.ok(cmdIdx !== -1 && userIdx < cmdIdx, 'USER node must appear before CMD');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await t.test('resolveNodeVersion reads valid .nvmrc while blocking symlinks and files larger than 64 KB', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-71-node-'));
        const outsideFile = path.join(os.tmpdir(), `hs-71-outside-${Date.now()}.txt`);
        try {
            // 1) Valid .nvmrc works normally
            fs.writeFileSync(path.join(tmpDir, '.nvmrc'), 'v20.11.1\n', 'utf8');
            assert.equal(builder.resolveNodeVersion(tmpDir), '20.11.1');

            // 2) Symlink pointing outside repo must be rejected (falls back to default 22)
            fs.unlinkSync(path.join(tmpDir, '.nvmrc'));
            fs.writeFileSync(outsideFile, '18\n', 'utf8');
            fs.symlinkSync(outsideFile, path.join(tmpDir, '.nvmrc'));
            assert.equal(builder.resolveNodeVersion(tmpDir), '22');

            // 3) Oversized file (> 64 KB) must be rejected
            fs.unlinkSync(path.join(tmpDir, '.nvmrc'));
            fs.writeFileSync(path.join(tmpDir, '.nvmrc'), '18\n' + ' '.repeat(70 * 1024), 'utf8');
            assert.equal(builder.resolveNodeVersion(tmpDir), '22');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            fs.rmSync(outsideFile, { force: true });
        }
    });
});