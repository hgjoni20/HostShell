const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const gitServicePath = require.resolve('../src/services/gitService');
const caddyServicePath = require.resolve('../src/services/caddyService');

function loadWithEnv(modulePath, overrides) {
    const saved = {};
    for (const key of Object.keys(overrides)) {
        saved[key] = process.env[key];
        if (overrides[key] === undefined) delete process.env[key];
        else process.env[key] = overrides[key];
    }

    delete require.cache[modulePath];
    try {
        return require(modulePath);
    } finally {
        for (const [key, val] of Object.entries(saved)) {
            if (val === undefined) delete process.env[key];
            else process.env[key] = val;
        }
        delete require.cache[modulePath];
    }
}

test('gitService supports BUILDS_DIR with fallback to BUILDS_ROOT', () => {
    const withDir = loadWithEnv(gitServicePath, {
        BUILDS_DIR: '/tmp/hs-builds-dir',
        BUILDS_ROOT: '/tmp/hs-builds-root'
    });
    assert.equal(withDir.BUILDS_ROOT, path.resolve('/tmp/hs-builds-dir'));

    const withFallback = loadWithEnv(gitServicePath, {
        BUILDS_DIR: undefined,
        BUILDS_ROOT: '/tmp/hs-builds-root'
    });
    assert.equal(withFallback.BUILDS_ROOT, path.resolve('/tmp/hs-builds-root'));
});

test('caddyService supports STATIC_DIR with fallback to STATIC_SERVE_ROOT', () => {
    const withDir = loadWithEnv(caddyServicePath, {
        STATIC_DIR: '/tmp/hs-static-dir',
        STATIC_SERVE_ROOT: '/tmp/hs-static-root'
    });
    assert.equal(withDir.STATIC_SERVE_ROOT, path.resolve('/tmp/hs-static-dir'));

    const withFallback = loadWithEnv(caddyServicePath, {
        STATIC_DIR: undefined,
        STATIC_SERVE_ROOT: '/tmp/hs-static-root'
    });
    assert.equal(withFallback.STATIC_SERVE_ROOT, path.resolve('/tmp/hs-static-root'));
});