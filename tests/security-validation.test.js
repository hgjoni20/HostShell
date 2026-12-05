const test = require('node:test');
const assert = require('node:assert/strict');
const {
    validateServicePayload,
    validateServicePatchPayload,
    validateServiceNameParam
} = require('../src/middlewares/validateService');

function runMiddleware(middleware, reqOverrides = {}) {
    return new Promise((resolve) => {
        const req = { body: {}, params: {}, ...reqOverrides };
        const res = {
            statusCode: 200,
            status(code) {
                this.statusCode = code;
                return this;
            },
            json(data) {
                resolve({ status: this.statusCode, body: data, nextCalled: false });
            }
        };
        middleware(req, res, () => resolve({ status: 200, body: null, nextCalled: true }));
    });
}

function validBasePayload() {
    return {
        general: { name: 'demo-service', computePlan: 'standard' },
        build: { repoUrl: 'https://github.com/octocat/Hello-World.git', branch: 'main' },
        deploy: { startCommand: 'node server.js' },
        networking: { internalPort: 3000 },
        environment: { NODE_ENV: 'production' }
    };
}

test('validateServiceNameParam accepts valid slugs and rejects unsafe characters', async () => {
    const ok = await runMiddleware(validateServiceNameParam, { params: { name: 'my-app-01' } });
    assert.equal(ok.nextCalled, true);

    for (const bad of ['../etc', 'My_App', '-leading', 'trailing-', 'a'.repeat(51)]) {
        const res = await runMiddleware(validateServiceNameParam, { params: { name: bad } });
        assert.equal(res.status, 400, `Expected rejection for slug: ${bad}`);
    }
});

test('validateServicePayload accepts a valid service payload', async () => {
    const res = await runMiddleware(validateServicePayload, { body: validBasePayload() });
    assert.equal(res.nextCalled, true);
});

test('validateServicePayload blocks SSRF targets (localhost, private IPs, non-HTTPS)', async () => {
    const blockedUrls = [
        'http://github.com/user/repo.git',
        'file:///etc/passwd',
        'https://localhost/repo.git',
        'https://127.0.0.1/repo.git',
        'https://10.0.0.5/repo.git',
        'https://192.168.1.10/repo.git',
        'https://172.16.0.1/repo.git',
        'https://169.254.169.254/latest/meta-data/',
        'https://service.internal/repo.git'
    ];

    for (const url of blockedUrls) {
        const payload = validBasePayload();
        payload.build.repoUrl = url;
        const res = await runMiddleware(validateServicePayload, { body: payload });
        assert.equal(res.status, 400, `Expected URL to be blocked: ${url}`);
    }
});

test('validateServicePayload blocks path traversal in rootDirectory and publishDirectory', async () => {
    for (const badPath of ['../secret', 'app/../../etc', '/etc/passwd', 'app\\win']) {
        const p1 = validBasePayload();
        p1.build.rootDirectory = badPath;
        const r1 = await runMiddleware(validateServicePayload, { body: p1 });
        assert.equal(r1.status, 400, `Expected rootDirectory to be blocked: ${badPath}`);

        const p2 = validBasePayload();
        p2.general.computePlan = 'static';
        p2.build.publishDirectory = badPath;
        const r2 = await runMiddleware(validateServicePayload, { body: p2 });
        assert.equal(r2.status, 400, `Expected publishDirectory to be blocked: ${badPath}`);
    }
});

test('validateServicePayload blocks multi-line command injection (CRLF / null byte)', async () => {
    const payload = validBasePayload();
    payload.deploy.startCommand = 'node index.js\nRUN rm -rf /';
    const res = await runMiddleware(validateServicePayload, { body: payload });
    assert.equal(res.status, 400);
});

test('validateServicePayload blocks databaseDraftId for static sites', async () => {
    const payload = validBasePayload();
    payload.general.computePlan = 'static';
    payload.databaseDraftId = 'dbd_0123456789abcdef01234567';
    const res = await runMiddleware(validateServicePayload, { body: payload });
    assert.equal(res.status, 400);
});

test('validateServicePayload validates environment variable keys', async () => {
    const payload = validBasePayload();
    payload.environment = { 'INVALID-KEY': '123' };
    const res = await runMiddleware(validateServicePayload, { body: payload });
    assert.equal(res.status, 400);
});

test('validateServicePatchPayload rejects empty body and accepts partial updates', async () => {
    const emptyRes = await runMiddleware(validateServicePatchPayload, { body: {} });
    assert.equal(emptyRes.status, 400);

    const okRes = await runMiddleware(validateServicePatchPayload, {
        body: { networking: { customDomain: 'app.example.com' } }
    });
    assert.equal(okRes.nextCalled, true);
});