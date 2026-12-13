const test = require('node:test');
const assert = require('node:assert/strict');

const { docker } = require('../src/services/docker/client');
const { buildAndRunContainer, DEFAULT_LOG_CONFIG } = require('../src/services/docker/container');

test('buildAndRunContainer enforces Docker json-file log rotation (10m x 3)', async () => {
    let capturedCreateOpts = null;

    const origGetContainer = docker.getContainer;
    const origCreateContainer = docker.createContainer;
    const origListNetworks = docker.listNetworks;
    const origCreateNetwork = docker.createNetwork;

    docker.getContainer = () => ({
        inspect: async () => {
            const err = new Error('not found');
            err.statusCode = 404;
            throw err;
        }
    });
    docker.listNetworks = async () => [{ Name: 'hs-s-log-rotation-test' }];
    docker.createNetwork = async () => ({});
    docker.createContainer = async (opts) => {
        capturedCreateOpts = opts;
        return {
            id: 'abcdef1234567890',
            start: async () => {}
        };
    };

    try {
        await buildAndRunContainer(
            '/tmp/fake-build',
            {
                general: { name: 'log-rotation-test', computePlan: 'micro' },
                networking: { internalPort: 3000 },
                environment: {},
                database: { engine: 'none' }
            },
            41234,
            {
                generateDockerfileFn: () => '/tmp/fake-build/Dockerfile',
                runDockerBuildFn: async () => {}
            }
        );

        assert.ok(capturedCreateOpts, 'docker.createContainer must be called');
        assert.deepEqual(capturedCreateOpts.HostConfig.LogConfig, {
            Type: 'json-file',
            Config: {
                'max-size': '10m',
                'max-file': '3'
            }
        });
        assert.deepEqual(capturedCreateOpts.HostConfig.LogConfig, DEFAULT_LOG_CONFIG);
    } finally {
        docker.getContainer = origGetContainer;
        docker.createContainer = origCreateContainer;
        docker.listNetworks = origListNetworks;
        docker.createNetwork = origCreateNetwork;
    }
});