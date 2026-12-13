const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { resolveSafeBuildDir } = require('../src/services/gitService');
const { runDeployPipeline } = require('../src/services/deployPipelineService');

function makeSilentLogger() {
    return {
        step() {},
        internal() {},
        fail() {}
    };
}

function makeConfig(serviceName) {
    return {
        general: { serviceName, computePlan: 'standard' },
        build: { repoUrl: 'https://github.com/example/app.git', branch: 'main' },
        networking: { internalPort: 3000 }
    };
}

test('runDeployPipeline removes cloned build directory after successful deployment while preserving metadata', async () => {
    const serviceName = `cleanup-ok-${crypto.randomBytes(4).toString('hex')}`;
    const targetDir = resolveSafeBuildDir(serviceName);
    let recordedResult = null;

    await runDeployPipeline(serviceName, makeConfig(serviceName), 10501, false, {
        createBuildLogger: makeSilentLogger,
        setProjectStatus: () => {},
        updateProjectDeployResult: (_name, payload) => {
            recordedResult = payload;
        },
        checkDockerHealth: async () => ({ ok: true }),
        cloneRepository: async () => {
            fs.mkdirSync(targetDir, { recursive: true });
            fs.writeFileSync(path.join(targetDir, 'index.js'), 'console.log("ok");', 'utf8');
            return targetDir;
        },
        prepareHardcodedSqlitePersistence: () => ({
            baseMount: { containerDir: '/app/data' },
            extraBinds: [],
            symlinks: []
        }),
        buildAndRunContainer: async () => {
            assert.equal(fs.existsSync(targetDir), true, 'Build directory must exist during docker build');
            return {
                containerId: '1234567890abcdef',
                dockerfilePath: path.join(targetDir, 'Dockerfile')
            };
        },
        runStartupHealthCheck: async () => {},
        applyCaddyRoute: async () => ({ domains: ['http://localhost'] })
    });

    assert.equal(fs.existsSync(targetDir), false, 'Temporary build directory should be removed after deploy');
    assert.equal(recordedResult.status, 'live');
    assert.equal(recordedResult.dockerfilePath, path.join(targetDir, 'Dockerfile'));
});

test('runDeployPipeline removes cloned build directory even when deployment fails', async () => {
    const serviceName = `cleanup-fail-${crypto.randomBytes(4).toString('hex')}`;
    const targetDir = resolveSafeBuildDir(serviceName);
    let recordedResult = null;

    await runDeployPipeline(serviceName, makeConfig(serviceName), 10502, false, {
        createBuildLogger: makeSilentLogger,
        setProjectStatus: () => {},
        updateProjectDeployResult: (_name, payload) => {
            recordedResult = payload;
        },
        checkDockerHealth: async () => ({ ok: true }),
        cloneRepository: async () => {
            fs.mkdirSync(targetDir, { recursive: true });
            fs.writeFileSync(path.join(targetDir, 'broken.js'), 'throw new Error("boom")', 'utf8');
            return targetDir;
        },
        prepareHardcodedSqlitePersistence: () => ({
            baseMount: { containerDir: '/app/data' },
            extraBinds: [],
            symlinks: []
        }),
        buildAndRunContainer: async () => {
            throw new Error('Docker build exited with code 1.');
        },
        stopContainer: async () => {},
        removeCaddyRoute: async () => {}
    });

    assert.equal(fs.existsSync(targetDir), false, 'Temporary build directory must be cleaned up on failure');
    assert.equal(recordedResult.status, 'failed');
});

test('runDeployPipeline preserves build directory when cleanBuildDirAfterDeploy is disabled', async () => {
    const serviceName = `cleanup-keep-${crypto.randomBytes(4).toString('hex')}`;
    const targetDir = resolveSafeBuildDir(serviceName);

    try {
        await runDeployPipeline(serviceName, makeConfig(serviceName), 10503, false, {
            cleanBuildDirAfterDeploy: false,
            createBuildLogger: makeSilentLogger,
            setProjectStatus: () => {},
            updateProjectDeployResult: () => {},
            checkDockerHealth: async () => ({ ok: true }),
            cloneRepository: async () => {
                fs.mkdirSync(targetDir, { recursive: true });
                fs.writeFileSync(path.join(targetDir, 'index.js'), 'console.log("keep");', 'utf8');
                return targetDir;
            },
            prepareHardcodedSqlitePersistence: () => ({
                baseMount: { containerDir: '/app/data' },
                extraBinds: [],
                symlinks: []
            }),
            buildAndRunContainer: async () => ({
                containerId: 'fedcba9876543210',
                dockerfilePath: path.join(targetDir, 'Dockerfile')
            }),
            runStartupHealthCheck: async () => {},
            applyCaddyRoute: async () => ({ domains: ['http://localhost'] })
        });

        assert.equal(fs.existsSync(targetDir), true, 'Build directory should remain when cleanup is disabled');
    } finally {
        fs.rmSync(targetDir, { recursive: true, force: true });
    }
});