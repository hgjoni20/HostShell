const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const gitServicePath = path.resolve(__dirname, '../src/services/gitService.js');

function loadGitServiceWithMockSpawn(onSpawn) {
    delete require.cache[gitServicePath];
    const originalLoad = Module._load;

    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'child_process') {
            return {
                spawn(cmd, args, options) {
                    onSpawn({ cmd, args, options });
                    const child = new EventEmitter();
                    child.stdout = new PassThrough();
                    child.stderr = new PassThrough();
                    queueMicrotask(() => {
                        child.emit('close', 1);
                    });
                    return child;
                }
            };
        }
        return originalLoad.apply(this, arguments);
    };

    try {
        return require(gitServicePath);
    } finally {
        Module._load = originalLoad;
    }
}

test('[SECURITY #74] spawn("git") receives only sanitized minimal env without host secrets', async () => {
    const secretKey = 'HOSTSHELL_TEST_SECRET_XYZ';
    process.env[secretKey] = 'leaked-secret-value';

    let capturedCall = null;
    const { cloneRepository } = loadGitServiceWithMockSpawn((call) => {
        capturedCall = call;
    });

    await assert.rejects(
        () => cloneRepository('demo-svc', 'https://example.com/org/repo.git', 'main')
    );

    delete process.env[secretKey];

    assert.ok(capturedCall, 'Expected spawn to be called during cloneRepository');
    assert.equal(capturedCall.cmd, 'git');
    assert.ok(capturedCall.options && capturedCall.options.env, 'Expected env object in spawn options');

    const envKeys = Object.keys(capturedCall.options.env).sort();
    const expectedKeys = [
        'GIT_CONFIG_NOSYSTEM',
        'GIT_LFS_SKIP_SMUDGE',
        'GIT_TERMINAL_PROMPT',
        'HOME',
        'LANG',
        'PATH'
    ].sort();

    assert.deepEqual(envKeys, expectedKeys, 'git env must contain only the allowed minimal keys');
    assert.equal(capturedCall.options.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(capturedCall.options.env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(capturedCall.options.env.GIT_LFS_SKIP_SMUDGE, '1');
    assert.equal(Object.values(capturedCall.options.env).includes('leaked-secret-value'), false);
});