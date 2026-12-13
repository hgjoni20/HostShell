const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { validateServicePayload } = require('../src/middlewares/validate/serviceValidators');
const { generateDockerfile } = require('../src/services/docker/builder');

function makeMockRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
}

test('validateServicePayload allows omitting deploy.startCommand for non-static services', () => {
    const req = {
        body: {
            general: { name: 'custom-docker-app', computePlan: 'standard' },
            build: { repoUrl: 'https://github.com/example/custom-docker-app.git', branch: 'main' },
            deploy: {},
            networking: { internalPort: 8080 }
        }
    };
    const res = makeMockRes();
    let nextCalled = false;

    validateServicePayload(req, res, () => {
        nextCalled = true;
    });

    assert.equal(nextCalled, true, 'Payload without startCommand must pass validation');
    assert.equal(res.statusCode, 200);
    assert.equal(req.body.deploy.startCommand, '');
});

test('generateDockerfile allows missing startCommand when repository has its own Dockerfile', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-custom-df-'));
    const existingDockerfile = path.join(tmpDir, 'Dockerfile');
    fs.writeFileSync(existingDockerfile, 'FROM alpine:latest\nCMD ["sh", "-c", "sleep 1"]\n', 'utf8');

    try {
        const resultPath = generateDockerfile(tmpDir, {
            build: {},
            deploy: { startCommand: '' },
            networking: { internalPort: 8080 }
        });
        assert.equal(resultPath, existingDockerfile);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('generateDockerfile throws when auto-generating without deploy.startCommand', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-autogen-df-'));
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"demo"}', 'utf8');

    try {
        assert.throws(
            () => generateDockerfile(tmpDir, {
                build: {},
                deploy: { startCommand: '' },
                networking: { internalPort: 3000 }
            }),
            /deploy\.startCommand is required/i
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});