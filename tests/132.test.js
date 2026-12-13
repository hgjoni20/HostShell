const test = require('node:test');
const assert = require('node:assert/strict');

const { docker } = require('../src/services/docker/client');
const { renameServiceImage } = require('../src/services/dockerService');

test('renameServiceImage re-tags old image to newName:latest and removes old tag', async () => {
    const prevPrefix = process.env.IMAGE_PREFIX;
    process.env.IMAGE_PREFIX = 'minipaas';

    const origGetImage = docker.getImage;
    const calls = [];

    docker.getImage = (ref) => {
        calls.push({ op: 'getImage', ref });
        return {
            inspect: async () => ({ Id: 'sha256:abc123' }),
            tag: async (opts) => {
                calls.push({ op: 'tag', opts });
            },
            remove: async (opts) => {
                calls.push({ op: 'remove', opts });
            }
        };
    };

    try {
        const renamed = await renameServiceImage('old-api', 'new-api');
        assert.equal(renamed, true);
        assert.deepEqual(calls, [
            { op: 'getImage', ref: 'minipaas/old-api:latest' },
            { op: 'tag', opts: { repo: 'minipaas/new-api', tag: 'latest' } },
            { op: 'remove', opts: { force: false } }
        ]);
    } finally {
        docker.getImage = origGetImage;
        if (prevPrefix === undefined) delete process.env.IMAGE_PREFIX;
        else process.env.IMAGE_PREFIX = prevPrefix;
    }
});

test('renameServiceImage returns false when old image does not exist (404)', async () => {
    const origGetImage = docker.getImage;
    docker.getImage = () => ({
        inspect: async () => {
            const err = new Error('No such image');
            err.statusCode = 404;
            throw err;
        }
    });

    try {
        const renamed = await renameServiceImage('missing-app', 'new-app');
        assert.equal(renamed, false);
    } finally {
        docker.getImage = origGetImage;
    }
});